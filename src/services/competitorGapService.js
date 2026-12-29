/**
 * Project gap matrix assembly (Stage 1 data truth).
 *
 * Extracted from the competitors gap route so the SQL scoping + exact
 * hostname matching + evidence classification can be covered by disposable
 * database integration tests. Table names are unqualified on purpose: tests
 * point this at an isolated schema via search_path, never production data.
 */

const { extractDomain } = require('../utils/domainUtils');
const { isSameSite } = require('../utils/domainMatch');
const { classifyGap, compareSearchContext, STALE_AFTER_MS, GAP_COMPARISON_WINDOW_MS } = require('../utils/competitorGap');
const { assessKeywordCacheTrust } = require('./keywordService');
const { createLogger } = require('../utils/logger');

const log = createLogger('competitor-gap-service');

// Rank-tracker collection depth: ranks are checked against the top 50 SERP
// results, so a checked-but-absent keyword is a valid no-match within depth
// 50 — never a collection failure.
const CLIENT_CHECK_DEPTH = 50;

class ProjectNotFoundError extends Error {
    constructor(projectId) {
        super(`Project not found or access denied: ${projectId}`);
        this.code = 'PROJECT_NOT_FOUND';
    }
}

function observationContext(row) {
    if (!row) return null;
    const ctx = {
        location: row.location ?? null,
        language: row.language ?? null,
        device: row.device ?? null,
        engine: row.engine ?? null,
        depth: row.depth ?? null,
        provider: row.provider ?? null,
    };
    return Object.values(ctx).every((v) => v === null || v === undefined) ? null : ctx;
}

/**
 * Choose the top competitor as the basis for classification: comparable
 * observations first (by rank), then unknown-context rows, never an
 * incompatible row when any alternative exists. Returns
 * { top, compatibility } where compatibility is the 3-state verdict for the
 * chosen row (or 'unknown' when nothing was observed).
 */
function selectTopCompetitor(sortedRows, clientContext) {
    if (!sortedRows.length) return { top: null, compatibility: { status: 'unknown', reason: 'No competitor observed for this keyword', limitations: [] } };
    let firstUnknown = null;
    let firstUnknownCompat = null;
    for (const row of sortedRows) {
        const compat = compareSearchContext(clientContext, observationContext(row));
        if (compat.status === 'compatible') return { top: row, compatibility: compat };
        if (!firstUnknown && compat.status === 'unknown') {
            firstUnknown = row;
            firstUnknownCompat = compat;
        }
    }
    if (firstUnknown) return { top: firstUnknown, compatibility: firstUnknownCompat };
    const top = sortedRows[0];
    return { top, compatibility: compareSearchContext(clientContext, observationContext(top)) };
}

async function getProjectGapMatrix(db, { projectId, agencyId }) {
    const projectRes = await db.query(
        `SELECT p.id, p.name, p.client_id, c.website_url, c.competitors, c.name AS client_name
          FROM seo_projects p
          JOIN seo_clients c ON c.id = p.client_id
          WHERE p.id = $1 AND c.agency_id = $2`,
        [projectId, agencyId]
    );
    if (!projectRes.rows.length) throw new ProjectNotFoundError(projectId);
    const project = projectRes.rows[0];
    const clientDomain = extractDomain(project.website_url || '');

    const keywordsRes = await db.query(
        `SELECT k.id AS keyword_id, k.keyword, k.location,
                k.search_volume, k.cpc, k.competition, k.difficulty,
                k.data_source, k.is_real, k.collected_at, k.updated_at,
                spk.intent
          FROM seo_project_keywords spk
          JOIN keywords k ON k.id = spk.keyword_id
          WHERE spk.project_id = $1
          ORDER BY k.search_volume DESC NULLS LAST, k.keyword ASC`,
        [projectId]
    ).catch(async (err) => {
        // Legacy databases without the provenance migration.
        if (!/data_source|is_real|column/i.test(err.message || '')) throw err;
        return db.query(
            `SELECT k.id AS keyword_id, k.keyword, k.location,
                    k.search_volume, k.cpc, k.competition, k.difficulty,
                    spk.intent
              FROM seo_project_keywords spk
              JOIN keywords k ON k.id = spk.keyword_id
              WHERE spk.project_id = $1
              ORDER BY k.search_volume DESC NULLS LAST, k.keyword ASC`,
            [projectId]
        );
    });

    // Primary client evidence: context-bearing collection attempts (observed,
    // valid no-match within a known depth, or failed — kept distinct).
    const observationsRes = await db.query(
        `SELECT keyword_id, domain, rank_position, url, checked_at,
                location, language, device, engine, depth, provider,
                outcome, error_message
          FROM rank_check_observations
          WHERE project_id = $1
          ORDER BY checked_at DESC
          LIMIT 5000`,
        [projectId]
    ).catch(() => ({ rows: [] }));
    const observationByKeyword = new Map();
    for (const r of observationsRes.rows) {
        if (observationByKeyword.has(r.keyword_id)) continue;
        if (!isSameSite(r.domain, clientDomain)) continue;
        observationByKeyword.set(r.keyword_id, r);
    }

    const clientRanksRes = await db.query(
        `SELECT keyword_id, domain, rank_position, url, checked_at
          FROM domain_rankings
          WHERE project_id = $1`,
        [projectId]
    ).catch(() => ({ rows: [] }));
    const clientByKeyword = new Map();
    for (const row of clientRanksRes.rows) {
        if (!isSameSite(row.domain, clientDomain)) continue;
        const list = clientByKeyword.get(row.keyword_id) || [];
        list.push(row);
        clientByKeyword.set(row.keyword_id, list);
    }
    for (const list of clientByKeyword.values()) {
        list.sort((a, b) => new Date(b.checked_at) - new Date(a.checked_at));
    }

    // Latest rank-check outcome per keyword AND domain: history rows carry the
    // checked domain, so filter with the same exact-hostname rule before
    // picking the latest — otherwise another domain's check could be
    // misattributed to this client.
    const historyRes = await db.query(
        `SELECT keyword_id, domain, rank_position,
                change_direction, checked_at
          FROM rank_history
          WHERE project_id = $1
          ORDER BY checked_at DESC
          LIMIT 5000`,
        [projectId]
    ).catch(() => ({ rows: [] }));
    const historyByKeyword = new Map();
    for (const r of historyRes.rows) {
        if (historyByKeyword.has(r.keyword_id)) continue;
        if (!isSameSite(r.domain, clientDomain)) continue;
        historyByKeyword.set(r.keyword_id, r);
    }

    const keywordIds = keywordsRes.rows.map((r) => r.keyword_id);
    let competitorRows = [];
    if (keywordIds.length) {
        // Legacy databases without the scoping/context migration fall back to
        // the old column set (pre-existing behaviour there: no row-level
        // attribution possible). Migrated databases always take the primary
        // path because initializeDatabase runs at boot; only missing-column
        // errors trigger the fallback, never arbitrary failures.
        let compRes;
        try {
            compRes = await db.query(
                `SELECT keyword_id, domain, rank_position, url, description,
                        discovered_at, location, language, device, engine, depth,
                        provider, agency_id, project_id
                  FROM competitors
                  WHERE keyword_id = ANY($1)
                    AND ((project_id = $2 AND agency_id = $3) OR (project_id IS NULL AND agency_id = $3)
                         OR (project_id IS NULL AND agency_id IS NULL))
                  ORDER BY rank_position ASC`,
                [keywordIds, projectId, agencyId]
            );
        } catch (migrationErr) {
            if (!/language|device|engine|depth|provider|agency_id|project_id|column/i.test(migrationErr.message || '')) throw migrationErr;
            compRes = await db.query(
                `SELECT keyword_id, domain, rank_position, url, description,
                        discovered_at, location, agency_id, project_id
                  FROM competitors
                  WHERE keyword_id = ANY($1)
                    AND ((project_id = $2 AND agency_id = $3) OR project_id IS NULL AND (agency_id = $3 OR agency_id IS NULL))
                  ORDER BY rank_position ASC`,
                [keywordIds, projectId, agencyId]
            ).catch(() => ({ rows: [] }));
        }
        competitorRows = compRes.rows;
    }
    const competitorsByKeyword = new Map();
    for (const row of competitorRows) {
        if (isSameSite(row.domain, clientDomain)) continue;
        const list = competitorsByKeyword.get(row.keyword_id) || [];
        list.push(row);
        competitorsByKeyword.set(row.keyword_id, list);
    }

    const gapItems = [];
    let missingCount = 0;
    let weakCount = 0;
    let winningCount = 0;
    let opportunityCount = 0;
    let unavailableCount = 0;
    let unknownContextCount = 0;

    for (const row of keywordsRes.rows) {
        const attempt = observationByKeyword.get(row.keyword_id) || null;
        const clientObs = (clientByKeyword.get(row.keyword_id) || [])[0] || null;
        const lastCheck = historyByKeyword.get(row.keyword_id) || null;
        // Metric provenance: legacy unknown-origin volumes/difficulties are
        // surfaced as null (unavailable), never as trusted prioritisation data.
        // Genuine provider-reported zeros pass through untouched.
        const metricTrust = assessKeywordCacheTrust({
            search_volume: row.search_volume,
            competition: row.competition,
            cpc: row.cpc,
            difficulty: row.difficulty,
            data_source: row.data_source ?? null,
            is_real: row.is_real ?? null,
            collected_at: row.collected_at || null,
            updated_at: row.updated_at || null,
        });
        const trustedMetrics = metricTrust.trusted && !metricTrust.stale;

        // ── Client evidence: context-bearing attempts first ──
        let clientStatus;
        let clientRank = null;
        let clientCheckedAt = null;
        let clientContext = null;
        if (attempt) {
            clientCheckedAt = attempt.checked_at;
            clientContext = observationContext(attempt);
            const age = clientCheckedAt ? Date.now() - new Date(clientCheckedAt).getTime() : Infinity;
            if (attempt.outcome === 'failed') {
                clientStatus = 'failed';
            } else if (attempt.outcome === 'no_match') {
                clientStatus = age <= GAP_COMPARISON_WINDOW_MS ? 'no_match' : 'stale';
            } else if (Number(attempt.rank_position) > 0) {
                clientRank = Number(attempt.rank_position);
                clientStatus = age <= GAP_COMPARISON_WINDOW_MS ? 'observed' : 'stale';
            } else {
                clientStatus = age <= GAP_COMPARISON_WINDOW_MS ? 'no_match' : 'stale';
            }
        } else if (clientObs && Number(clientObs.rank_position) > 0) {
            // Legacy observation: position preserved for display, but with no
            // recorded search context it can never verify a gap.
            clientRank = Number(clientObs.rank_position);
            clientCheckedAt = clientObs.checked_at;
            const age = clientCheckedAt ? Date.now() - new Date(clientCheckedAt).getTime() : Infinity;
            clientStatus = age > STALE_AFTER_MS ? 'stale' : 'observed';
        } else if (lastCheck && lastCheck.checked_at) {
            const age = Date.now() - new Date(lastCheck.checked_at).getTime();
            if (age <= STALE_AFTER_MS) {
                clientStatus = 'no_match';
                clientCheckedAt = lastCheck.checked_at;
            } else {
                clientStatus = 'stale';
                clientCheckedAt = lastCheck.checked_at;
            }
        } else {
            clientStatus = clientObs ? 'stale' : 'never_collected';
            clientCheckedAt = clientObs?.checked_at || null;
        }

        // ── Competitors: comparable observations first ──
        const competitors = competitorsByKeyword.get(row.keyword_id) || [];
        const { top: topCompetitor, compatibility: topCompatibility } = selectTopCompetitor(competitors, clientContext);

        let competitorStatus;
        let topCompetitorRank = null;
        let competitorCheckedAt = null;
        let competitorContext = null;
        if (topCompetitor) {
            topCompetitorRank = Number(topCompetitor.rank_position);
            competitorCheckedAt = topCompetitor.discovered_at || null;
            competitorContext = observationContext(topCompetitor);
            const age = competitorCheckedAt ? Date.now() - new Date(competitorCheckedAt).getTime() : Infinity;
            competitorStatus = age > STALE_AFTER_MS ? 'stale' : 'observed';
        } else {
            competitorStatus = 'never_collected';
        }

        const result = classifyGap(clientRank, topCompetitorRank, {
            clientStatus,
            competitorStatus,
            clientCheckedAt: clientCheckedAt ? new Date(clientCheckedAt).toISOString() : null,
            competitorCheckedAt: competitorCheckedAt ? new Date(competitorCheckedAt).toISOString() : null,
            depth: clientContext?.depth ?? CLIENT_CHECK_DEPTH,
            clientContext,
            competitorContext,
        });
        if (result.gapType === 'missing') missingCount++;
        else if (result.gapType === 'weak') weakCount++;
        else if (result.gapType === 'winning') winningCount++;
        else if (result.gapType === 'opportunity') opportunityCount++;
        else {
            unavailableCount++;
            if (result.substatus === 'unknown-context') unknownContextCount++;
        }

        gapItems.push({
            keywordId: row.keyword_id,
            keyword: row.keyword,
            searchVolume: trustedMetrics ? metricTrust.volume : null,
            volumeProvenance: trustedMetrics
                ? metricTrust.provenance
                : (metricTrust.trusted ? 'stale-withheld' : 'unknown-provenance'),
            volumeCollectedAt: trustedMetrics ? metricTrust.collectedAt : null,
            difficulty: trustedMetrics ? metricTrust.difficulty : null,
            intent: row.intent || 'commercial',
            clientRank,
            clientStatus,
            clientCheckedAt: clientCheckedAt ? new Date(clientCheckedAt).toISOString() : null,
            clientContext,
            topCompetitorDomain: topCompetitor?.domain || null,
            topCompetitorRank,
            competitorStatus,
            competitorCheckedAt: competitorCheckedAt ? new Date(competitorCheckedAt).toISOString() : null,
            competitorContext,
            compatibility: result.evidence?.compatibility || topCompatibility.status,
            competitorProvenance: !topCompetitor ? null
                : topCompetitor.project_id ? 'project'
                : topCompetitor.agency_id ? 'agency-shared' : 'legacy-shared',
            gapType: result.gapType,
            substatus: result.substatus || null,
            action: result.action,
            evidence: result.evidence,
            limitations: result.limitations || [],
            competitors: competitors.slice(0, 4).map((c) => ({
                domain: c.domain,
                rank: Number(c.rank_position),
                url: c.url,
                snippet: c.description,
                observedAt: c.discovered_at,
                context: observationContext(c),
                provenance: c.project_id ? 'project' : c.agency_id ? 'agency-shared' : 'legacy-shared',
            })),
        });
    }

    return {
        project: { id: project.id, name: project.name, clientName: project.client_name, clientDomain },
        scope: 'Sampled project keywords only — gap types describe this project set, not competitor portfolios. Client ranks are this project’s observations only; competitor rows are this agency’s discoveries plus labelled legacy shared rows.',
        collectionDepth: `Client ranks checked against top ${CLIENT_CHECK_DEPTH} results; observations older than 14 days, further apart than 14 days, or without recorded search context are reported as insufficient evidence, not classified`,
        comparisonWindow: 'Observations must each be within 14 days and within 14 days of each other to support a gap claim',
        summary: { totalKeywords: gapItems.length, missingCount, weakCount, winningCount, opportunityCount, unavailableCount, unknownContextCount },
        gapKeywords: gapItems,
    };
}

module.exports = { classifyGap, getProjectGapMatrix, ProjectNotFoundError, CLIENT_CHECK_DEPTH, STALE_AFTER_MS, GAP_COMPARISON_WINDOW_MS, selectTopCompetitor, observationContext };
