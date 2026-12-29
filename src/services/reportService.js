const { readCompletedTaskEvidence } = require('./reportTaskEvidence');
/**
 * Agency Report Service
 * Aggregates SEO data from all modules into comprehensive client-ready reports.
 */

const { buildDataEvidence, readSearchEvidenceRows, readGa4Evidence, readSavedPageSpeed } = require('./dataEvidence');
const { resilientLlmRequest, extractJson } = require('../utils/aiHelper');
const { safeRunPageSpeed } = require('./pageSpeedService');
const { buildSummary: buildGscSummary } = require('./gscService');
const seoPerformanceService = require('./seoPerformanceService');
const { buildReportProvenance } = require('./reportProvenance');
const { assessKeywordCacheTrust } = require('./keywordService');
const { createLogger } = require('../utils/logger');

const log = createLogger('report-service');

/**
 * One trust policy shared with cache reads and gap analysis: a search volume
 * counts only when provider-reported AND freshly collected. Anything else is
 * withheld (stale retained with its date, unknown shown as unavailable).
 */
function volumeTrustOf(row) {
    const assessed = assessKeywordCacheTrust({
        search_volume: row?.search_volume,
        competition: row?.competition,
        cpc: row?.cpc,
        difficulty: row?.difficulty,
        data_source: row?.data_source ?? null,
        is_real: row?.is_real ?? null,
        collected_at: row?.collected_at || null,
        updated_at: row?.updated_at || null,
    });
    if (!assessed.trusted) return { state: 'unknown', collectedAt: assessed.collectedAt };
    if (assessed.stale) return { state: 'stale', collectedAt: assessed.collectedAt };
    return { state: 'trusted', collectedAt: assessed.collectedAt };
}

function normalizeDomain(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try {
        return new URL(raw.startsWith('http') ? raw : `https://${raw}`).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
        return raw.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').toLowerCase();
    }
}

function normalizeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    return raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
}

function toJsonArray(value) {
    return Array.isArray(value) ? value : [];
}

function buildPageSpeedFallback(technicalAudits) {
    const latest = technicalAudits?.[0];
    if (!latest) return null;
    const pages = toJsonArray(latest.pages);
    const loadTimes = pages.map(page => Number(page.loadMs)).filter(ms => ms > 0);
    if (!loadTimes.length) return null;
    const avgLoadMs = Math.round(loadTimes.reduce((sum, ms) => sum + ms, 0) / loadTimes.length);
    const slowPages = pages
        .filter(page => Number(page.loadMs) > 1500)
        .sort((a, b) => Number(b.loadMs) - Number(a.loadMs))
        .slice(0, 5)
        .map(page => ({ url: page.url, loadMs: Number(page.loadMs) }));

    return {
        source: 'technical-crawl',
        url: latest.site_url,
        fetchedAt: latest.audit_date || latest.created_at,
        scores: {
            performance: Math.max(0, Math.min(100, Math.round(100 - avgLoadMs / 50))),
            accessibility: null,
            bestPractices: null,
            seo: Number(latest.overall_score) || null,
        },
        metrics: {
            avgLoad: { title: 'Average crawled page load', displayValue: `${avgLoadMs} ms`, numericValue: avgLoadMs, score: null },
        },
        opportunities: slowPages.map(page => ({
            title: `Speed up ${page.url.replace(/^https?:\/\//, '')}`,
            displayValue: `${page.loadMs} ms crawl response`,
            savingsMs: Math.max(0, page.loadMs - 1000),
        })),
    };
}

async function readReportTaskProgress(db, clientId, agencyId, periodDays, projectId = null) {
    const { rows } = await db.query(
        `SELECT COUNT(*) FILTER (WHERE t.status = 'completed'
                    AND t.completed_at > NOW() - make_interval(days => $3))::int AS completed,
                COUNT(*) FILTER (WHERE t.status = 'completed' AND t.completed_at IS NULL)::int AS legacy_completed,
                COUNT(*) FILTER (WHERE t.finding_status = 'not_detected'
                    AND verified.comparison -> 'summary' ? 'unverifiedCount')::int AS verified
         FROM seo_tasks t
         JOIN seo_projects p ON p.id = t.project_id AND p.client_id = $1
         JOIN seo_clients c ON c.id = p.client_id AND c.agency_id = $2
         LEFT JOIN technical_audits verified
                ON verified.id = t.finding_checked_audit_id AND verified.agency_id = $2
               AND verified.project_id = p.id AND verified.client_id = $1
               AND t.finding_checked_at > NOW() - make_interval(days => $3)
         WHERE t.client_id = $1 AND (t.agency_id = $2 OR t.agency_id IS NULL)
           AND ($4::uuid IS NULL OR p.id = $4)`,
        [clientId, agencyId, periodDays, projectId]
    );
    return rows[0] || null;
}

async function gatherReportData(db, { clientId, projectId, domain, agencyId, periodDays = 30, includePageSpeed = true }) {
    const safePeriodDays = Math.max(1, Math.min(365, parseInt(periodDays, 10) || 30));
    const since = `NOW() - INTERVAL '${safePeriodDays} days'`;
    const clientResult = clientId
        ? await db.query('SELECT * FROM seo_clients WHERE id = $1 AND agency_id = $2', [clientId, agencyId])
        : { rows: [{ name: normalizeDomain(domain) || domain || 'Your Website', website_url: domain }] };
    if (clientId && !clientResult.rows.length) {
        const error = new Error('Client not found or access denied');
        error.statusCode = 404;
        throw error;
    }
    const client = clientResult.rows[0] || {};
    const reportDomain = normalizeDomain(clientId ? client.website_url : domain || client.website_url);
    const reportUrl = normalizeUrl(client.website_url || domain || reportDomain);
    const hasClient = !!clientId;

    const projectKeywordJoin = hasClient
        ? `JOIN seo_project_keywords pk ON pk.keyword_id = k.id
           JOIN seo_projects p ON p.id = pk.project_id AND p.client_id = $1`
        : '';
    const clientParam = hasClient ? [clientId] : [];
    const domainParam = hasClient ? [clientId, reportDomain] : [reportDomain];
    const scopedPlaceholder = hasClient ? 2 : 1;
    const sitePlaceholder = 1;

    const [projectsResult, keywordsResult, rankingsResult, rankHistoryResult, alertsResult, competitorsResult, technicalResult, pageOptimizationResult, contentBriefResult, savedPageSpeed, gscResult, searchVisibilityResult, ga4, taskProgress, onpageResult, markupResult] = await Promise.all([
        hasClient
            ? db.query(
                `SELECT p.id, p.name, p.project_type, p.target_location, p.goals, p.status,
                        COUNT(pk.keyword_id) AS keyword_count
                 FROM seo_projects p
                 LEFT JOIN seo_project_keywords pk ON pk.project_id = p.id
                 WHERE p.client_id = $1
                 GROUP BY p.id
                 ORDER BY p.updated_at DESC`,
                [clientId]
            )
            : Promise.resolve({ rows: [] }),
        db.query(
            `SELECT DISTINCT k.id, k.keyword, k.search_volume, k.competition, k.difficulty, k.location,
                    k.data_source, k.is_real, k.collected_at, k.updated_at
             FROM keywords k
             ${projectKeywordJoin}
             ORDER BY k.search_volume DESC NULLS LAST
             LIMIT 150`,
            clientParam
        ),
        reportDomain
            ? db.query(
                `SELECT DISTINCT ON (LOWER(TRIM(k.keyword))) dr.domain, dr.rank_position, dr.checked_at, dr.url, k.keyword, k.search_volume,
                        k.data_source, k.is_real, k.collected_at, k.updated_at
                 FROM domain_rankings dr
                 JOIN keywords k ON dr.keyword_id = k.id
                 ${projectKeywordJoin}
                 WHERE LOWER(REPLACE(dr.domain, 'www.', '')) = $${scopedPlaceholder}
                   ${hasClient ? 'AND dr.project_id = pk.project_id' : ''}
                 ORDER BY LOWER(TRIM(k.keyword)), dr.rank_position ASC, dr.checked_at DESC`,
                domainParam
            )
            : Promise.resolve({ rows: [] }),
        reportDomain
            ? db.query(
                `SELECT rh.keyword_id, rh.previous_rank AS old_rank, rh.rank_position AS new_rank,
                        (rh.previous_rank - rh.rank_position) AS rank_change, rh.change_direction,
                        rh.checked_at, k.keyword, k.search_volume
                 FROM rank_history rh
                 JOIN keywords k ON rh.keyword_id = k.id
                 ${projectKeywordJoin}
                 WHERE LOWER(REPLACE(rh.domain, 'www.', '')) = $${scopedPlaceholder}
                   ${hasClient ? 'AND rh.project_id = pk.project_id' : ''}
                   AND rh.checked_at > ${since}
                   AND rh.previous_rank IS NOT NULL
                   AND rh.previous_rank > 0
                 ORDER BY ABS(rh.previous_rank - rh.rank_position) DESC`,
                domainParam
            )
            : Promise.resolve({ rows: [] }),
        reportDomain
            ? db.query(
                `SELECT a.*, k.keyword
                 FROM alerts a
                 JOIN keywords k ON a.keyword_id = k.id
                 ${projectKeywordJoin}
                 WHERE LOWER(REPLACE(a.domain, 'www.', '')) = $${scopedPlaceholder}
                   ${hasClient ? 'AND a.project_id = pk.project_id' : ''}
                   AND a.created_at > ${since}
                 ORDER BY a.created_at DESC
                 LIMIT 50`,
                domainParam
            )
            : Promise.resolve({ rows: [] }),
        db.query(
            `SELECT c.domain, COUNT(DISTINCT c.keyword_id) as keyword_count,
                    ROUND(AVG(c.rank_position), 1) as avg_position,
                    MIN(c.rank_position) as best_position
             FROM competitors c
             JOIN keywords k ON k.id = c.keyword_id
             ${projectKeywordJoin}
             ${hasClient ? 'WHERE c.project_id = pk.project_id' : ''}
             GROUP BY c.domain
             ORDER BY keyword_count DESC
             LIMIT 10`,
            clientParam
        ),
        reportDomain
            ? db.query(
                `SELECT ta.*, ta.created_at as audit_date
                 FROM technical_audits ta
                 WHERE SUBSTRING(LOWER(TRIM(ta.site_url)) FROM '^(?:https?://)?(?:www[.])?([^/:?#]+)') = $${sitePlaceholder}
                   AND ta.agency_id = $2
                 ORDER BY ta.created_at DESC
                 LIMIT 5`,
                [reportDomain, agencyId]
            ).catch(() => ({ rows: [] }))
            : Promise.resolve({ rows: [] }),
        reportDomain
            ? db.query(
                `SELECT po.url, po.keyword, po.location, po.my_score, po.avg_competitor_score,
                         po.gaps, po.summary, po.created_at
                 FROM page_optimizations po
                 WHERE po.created_at > ${since}
                   AND SUBSTRING(LOWER(TRIM(po.url)) FROM '^(?:https?://)?(?:www[.])?([^/:?#]+)') = $${sitePlaceholder}
                   AND po.agency_id = $2
                 ORDER BY po.created_at DESC
                 LIMIT 10`,
                [reportDomain, agencyId]
            ).catch(() => ({ rows: [] }))
            : Promise.resolve({ rows: [] }),
        hasClient
            ? db.query(
                `SELECT cb.keyword, cb.location,
                        (SELECT jsonb_agg(jsonb_build_object('engine', item->>'engine', 'domain', item->>'domain',
                            'recordedAt', item->>'recordedAt', 'cited', item->'cited', 'mentioned', item->'mentioned'))
                         FROM jsonb_array_elements(cb.source_metrics->'geo') item
                         WHERE (item->>'recordedAt')::timestamptz > ${since}) AS geo, cb.source_metrics->'evidence' AS evidence, cb.created_at, p.name AS project_name,
                        EXISTS (SELECT 1 FROM seo_tasks t WHERE t.content_brief_id = cb.id AND
                            t.agency_id = cb.agency_id AND t.project_id = p.id) AS task_linked
                 FROM content_briefs cb
                 LEFT JOIN seo_projects p ON p.id = cb.project_id
                 WHERE p.client_id = $1 AND cb.agency_id = $2 AND ($3::uuid IS NULL OR p.id = $3)
                   AND (cb.created_at > ${since} OR
                        (cb.source_metrics->'geo'->-1->>'recordedAt')::timestamptz > ${since})
                 ORDER BY GREATEST(cb.created_at, (cb.source_metrics->'geo'->-1->>'recordedAt')::timestamptz) DESC
                 LIMIT 10`,
                [clientId, agencyId, projectId || null]
            ).catch(() => ({ rows: [] }))
            : Promise.resolve({ rows: [] }),
        hasClient ? readSavedPageSpeed(db, clientId, agencyId) : Promise.resolve(null),
        hasClient
            ? readSearchEvidenceRows(db, clientId)
            : Promise.resolve({ rows: [] }),
        hasClient
            ? db.query(
                `SELECT provider, action_type, status, url, sitemap_url, recommendations, error_message, created_at
                 FROM indexing_actions
                 WHERE client_id = $1 AND created_at > ${since}
                 ORDER BY created_at DESC
                 LIMIT 25`,
                [clientId]
            ).catch(() => ({ rows: [] }))
            : Promise.resolve({ rows: [] }),
        hasClient ? readGa4Evidence(db, clientId, agencyId) : Promise.resolve(null),
        hasClient ? readReportTaskProgress(db, clientId, agencyId, safePeriodDays, projectId).catch(error => {
            if (projectId) throw error;
            return null;
        }) : Promise.resolve(null),
        hasClient ? db.query(
            `SELECT a.id, a.url, a.overall_score, a.created_at, a.issues, p.name AS project_name,
                linked.task_count AS linked_tasks, linked.issue_indexes AS linked_issue_indexes
             FROM onpage_audits a JOIN seo_projects p ON p.id = a.project_id
             JOIN seo_clients c ON c.id = p.client_id
             LEFT JOIN LATERAL (
                SELECT COUNT(*)::int AS task_count,
                       COALESCE(array_agg(t.onpage_issue_index), ARRAY[]::int[]) AS issue_indexes
                FROM seo_tasks t WHERE t.onpage_audit_id = a.id
                  AND t.project_id = p.id AND t.agency_id = c.agency_id
             ) linked ON TRUE
             WHERE c.id = $1 AND c.agency_id = $2 AND a.created_at > ${since}
               AND a.summary->>'version' = '1'
             ORDER BY a.created_at DESC, a.id DESC LIMIT 10`,
            [clientId, agencyId]
        ).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
        hasClient ? db.query(
            `SELECT v.id, v.kind, v.checked_at, v.findings, p.name AS project_name,
                    (SELECT COUNT(*)::int FROM seo_tasks t
                     WHERE t.markup_validation_id = v.id AND t.project_id = p.id AND t.agency_id = c.agency_id) AS linked_tasks
             FROM markup_validations v JOIN seo_projects p ON p.id = v.project_id
             JOIN seo_clients c ON c.id = p.client_id
             WHERE c.id = $1 AND c.agency_id = $2 AND v.checked_at > ${since}
             ORDER BY v.checked_at DESC, v.id DESC LIMIT 10`,
            [clientId, agencyId]
        ) : Promise.resolve({ rows: [] }),
    ]);

    const pageSpeed = includePageSpeed
        ? savedPageSpeed || (await safeRunPageSpeed(reportUrl)) || buildPageSpeedFallback(technicalResult.rows)
        : savedPageSpeed || buildPageSpeedFallback(technicalResult.rows);
    const gscRows = gscResult.rows.map(row => ({
        dimensionType: row.dimension_type,
        query: row.query,
        page: row.page,
        device: row.device,
        country: row.country,
        clicks: parseInt(row.clicks, 10) || 0,
        impressions: parseInt(row.impressions, 10) || 0,
        ctr: parseFloat(row.ctr) || 0,
        position: parseFloat(row.position) || 0,
    }));
    const gsc = gscRows.length ? buildGscSummary(gscRows) : null;
    let seoPerformance = null;
    if (hasClient) {
        try {
            seoPerformance = {
                overview: await seoPerformanceService.getOverview(db, clientId),
                opportunities: await seoPerformanceService.getOpportunities(db, clientId, { limit: 20 }),
                keywordPages: await seoPerformanceService.getKeywordPagePerformance(db, clientId, { limit: 30 }),
            };
        } catch (err) {
            log.warn({ err: err.message, clientId }, 'combined SEO performance report data unavailable');
        }
    }

    return { client, projects: projectsResult.rows, keywords: keywordsResult.rows, rankings: rankingsResult.rows, rankHistory: rankHistoryResult.rows, alerts: alertsResult.rows, competitors: competitorsResult.rows, technicalAudits: technicalResult.rows, contentHistory: [], pageOptimizations: pageOptimizationResult.rows, contentBriefs: contentBriefResult.rows, pageSpeed, ga4, taskProgress, onpageAudits: onpageResult.rows, markupValidations: markupResult.rows, gsc, gscRows, gscSourceRows: gscResult.rows, gscReadFailed: gscResult.readFailed, seoPerformance, searchVisibility: searchVisibilityResult.rows, reportDomain };
}

function computeSummary(data, periodDays) {
    const { keywords, rankings, rankHistory, alerts, projects, technicalAudits, pageOptimizations, contentBriefs, pageSpeed, gsc, seoPerformance, searchVisibility } = data;
    const improved = rankHistory.filter(r => r.change_direction === 'up');
    const dropped = rankHistory.filter(r => r.change_direction === 'down');
    const newRankings = rankHistory.filter(r => r.change_direction === 'new');
    const lostRankings = alerts.filter(a => a.alert_type === 'lost_ranking');
    const top10 = rankings.filter(r => r.rank_position <= 10).length;
    const top3 = rankings.filter(r => r.rank_position <= 3).length;
    const top30 = rankings.filter(r => r.rank_position <= 30).length;
    const biggestGains = [...improved].sort((a, b) => Math.abs(b.rank_change) - Math.abs(a.rank_change)).slice(0, 5);
    const biggestDrops = [...dropped].sort((a, b) => Math.abs(b.rank_change) - Math.abs(a.rank_change)).slice(0, 5);
    const avgPosition = rankings.length ? Math.round(rankings.reduce((s, r) => s + Number(r.rank_position), 0) / rankings.length) : null;
    // Ranking CTR proxy: only keywords with a freshly provider-collected search
    // volume contribute (single shared trust policy). Stale trusted volumes are
    // retained with their dates but withheld from the total; unknown-provenance
    // volumes are excluded (not treated as zero) and reported via coverage.
    const CTR_BY_POS = [0.28, 0.15, 0.11, 0.08, 0.07, 0.06, 0.05, 0.04, 0.04, 0.03];
    let estimatedTraffic = null;
    let trafficVolumeCoverage = 0;
    let trafficVolumeMissing = 0;
    let trafficVolumeWithheld = 0;
    if (rankings.length) {
        let total = 0;
        for (const r of rankings) {
            const trust = volumeTrustOf(r);
            r.volumeTrust = trust.state;
            r.volumeCollectedAt = trust.collectedAt;
            if (trust.state !== 'trusted') {
                if (trust.state === 'stale') trafficVolumeWithheld++;
                else trafficVolumeMissing++;
                continue;
            }
            const volRaw = r.search_volume;
            const vol = volRaw === null || volRaw === undefined || volRaw === '' ? null : Number(volRaw);
            if (vol === null || !Number.isFinite(vol)) {
                trafficVolumeMissing++;
                continue;
            }
            trafficVolumeCoverage++;
            const pos = Math.min(Number(r.rank_position), 10) - 1;
            const ctr = CTR_BY_POS[pos] || 0.01;
            total += Math.round(vol * ctr);
        }
        estimatedTraffic = trafficVolumeCoverage > 0 ? total : null;
    }
    const trafficNote = estimatedTraffic === null
        ? 'Unavailable: no tracked keyword has a freshly collected search volume'
        : [
            `Proxy from ${trafficVolumeCoverage} of ${rankings.length} tracked keywords with freshly collected volume`,
            trafficVolumeWithheld > 0 ? `${trafficVolumeWithheld} stale withheld (see dates)` : null,
            trafficVolumeMissing > 0 ? `${trafficVolumeMissing} unavailable excluded` : null,
        ].filter(Boolean).join('; ');
    return { period: periodDays, totalKeywords: keywords.length, trackedKeywords: rankings.length, projectCount: projects.length, projectKeywords: keywords.length, top3, top10, top30, avgPosition, estimatedMonthlyTraffic: estimatedTraffic, trafficVolumeCoverage, trafficVolumeMissing, trafficVolumeWithheld, trafficNote, improved: improved.length, dropped: dropped.length, newRankings: newRankings.length, lostRankings: lostRankings.length, biggestGains, biggestDrops, totalAlerts: alerts.length, latestTechnicalScore: technicalAudits[0]?.overall_score ?? null, technicalIssueCount: toJsonArray(technicalAudits[0]?.issues).length, pageSpeedScore: pageSpeed?.scores?.performance ?? null, pageOptimizations: pageOptimizations.length, contentBriefs: contentBriefs.length, gscClicks: gsc?.clicks || 0, gscImpressions: gsc?.impressions || 0, gscCtr: gsc?.ctr || 0, gscPosition: gsc?.position || null, gscQuickWins: gsc?.quickWinKeywords?.length || 0, gscLowCtrPages: gsc?.lowCtrPages?.length || 0, organicSessions: seoPerformance?.overview?.sessions ?? null, seoConversions: seoPerformance?.overview?.conversions ?? null, seoHighPriorityIssues: seoPerformance?.overview?.highPriorityIssues || 0, searchVisibilityActions: searchVisibility?.length || 0 };
}

async function generateAiNarrative(summary, data) {
    const { client, competitors } = data;
    const clientName = client?.name || 'Client';
    const prompt = `Write a short, clearly labelled AI interpretation for an SEO client report.
Client: ${clientName}
Reporting period: ${summary.period} days
Current tracked keywords: ${summary.trackedKeywords}
Current top 3 positions: ${summary.top3}
Current top 10 positions: ${summary.top10}
Recorded ranking movements up: ${summary.improved}
Recorded ranking movements down: ${summary.dropped}
Search Console clicks in latest stored data: ${summary.gscClicks}
Search Console impressions in latest stored data: ${summary.gscImpressions}

Observed competitor overlap in our sampled tracked keywords only (not their full portfolios):
${competitors.slice(0, 5).map(c => `- ${c.domain}: ${c.keyword_count} sampled keywords, average position ${c.avg_position}`).join('\n') || 'No competitor data collected.'}

Largest recorded ranking gains:
${summary.biggestGains.map(k => `- ${k.keyword}: #${k.old_rank} to #${k.new_rank}`).join('\n') || 'No gains recorded.'}

Largest recorded ranking drops:
${summary.biggestDrops.map(k => `- ${k.keyword}: #${k.old_rank} to #${k.new_rank}`).join('\n') || 'No drops recorded.'}

Rules: mention only evidence above, do not claim that agency work caused a ranking change, do not invent wins, fixes, content ideas, schedules, health scores, or missing data. Keep the executive summary to 2 sentences. Competitor insights must describe only the sampled overlap and must not infer full competitor strength. Label output as interpretation, not measured results.

Respond ONLY with JSON: {"executiveSummary":"...","competitorInsights":"..."}`;
    try {
        const response = await resilientLlmRequest({ prompt, expectJson: true, timeoutMs: 45000 });
        const parsed = extractJson(response);
        // Strip any invented health score a model may return anyway; reports must not
        // present an arbitrary AI percentage as a measured health signal.
        if (parsed && typeof parsed === 'object' && 'overallHealthScore' in parsed) {
            delete parsed.overallHealthScore;
        }
        return parsed;
    } catch (err) {
        log.warn({ err: err.message }, 'AI narrative generation failed, using fallback');
        return {
            executiveSummary: `${clientName} has ${summary.trackedKeywords} tracked keywords; ${summary.top10} currently rank in the top 10. The tracker recorded ${summary.improved} upward and ${summary.dropped} downward ranking movements during this period.`,
            competitorInsights: competitors.length
                ? `The tracker observed ${competitors.length} competitor domains across the sampled keyword set. This is overlap in tracked terms, not a complete view of competitor performance.`
                : 'No competitor overlap data was collected for the sampled keywords.',
        };
    }
}

function buildTechnicalProgress(technicalAudits = []) {
    const latest = technicalAudits[0];
    const comparison = latest?.comparison;
    if (!latest || !comparison?.summary) return null;
    const baseline = technicalAudits.find((audit) => String(audit.id) === String(comparison.baselineAuditId || latest.recheck_of_audit_id));
    return {
        baselineAuditId: comparison.baselineAuditId || latest.recheck_of_audit_id || null,
        baselineAt: baseline?.created_at || null,
        currentAuditId: latest.id,
        currentAt: latest.audit_date || latest.created_at || null,
        summary: comparison.summary,
        notDetected: toJsonArray(comparison.notDetected),
        stillDetected: toJsonArray(comparison.stillDetected),
        newlyDetected: toJsonArray(comparison.newlyDetected),
        unverified: toJsonArray(comparison.unverified),
    };
}

function buildEvidenceBasedActions(data = {}) {
    const actions = [];
    const latestAudit = toJsonArray(data.technicalAudits)[0];
    const auditDate = latestAudit?.audit_date || latestAudit?.created_at;
    for (const issue of toJsonArray(latestAudit?.issues).filter((item) => item.severity === 'critical' || item.severity === 'important').slice(0, 3)) {
        const urls = toJsonArray(issue.affectedUrls).slice(0, 2);
        actions.push({
            title: issue.fix || `Review ${issue.name || 'the technical finding'}`,
            source: `Technical audit${latestAudit.id ? ` #${latestAudit.id}` : ''}${auditDate ? ` · ${new Date(auditDate).toLocaleDateString('en-GB')}` : ''}`,
            evidence: [issue.severity, issue.name, ...urls].filter(Boolean).join(' · '),
        });
    }
    for (const page of toJsonArray(data.gsc?.lowCtrPages).slice(0, 2)) {
        actions.push({
            title: `Review the search snippet for ${page.page || 'this page'}`,
            source: 'Google Search Console',
            evidence: `${Number(page.impressions || 0).toLocaleString()} impressions · ${(Number(page.ctr || 0) * 100).toFixed(1)}% CTR`,
        });
    }
    for (const row of toJsonArray(data.rankHistory).filter((item) => item.change_direction === 'down').slice(0, 2)) {
        actions.push({
            title: `Review the current result for “${row.keyword}”`,
            source: 'Rank tracker',
            evidence: `Recorded movement from #${row.old_rank} to #${row.new_rank}`,
        });
    }
    return actions.slice(0, 7);
}

async function buildReport(db, options) {
    const { clientId, projectId, domain, agencyId, periodDays = 30, reportTitle, includePageSpeed = true, includeAi = true } = options;
    let taskProject = null;
    if (projectId) {
        const { rows: [project] } = await db.query(
            `SELECT p.id, p.name FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
             WHERE p.id = $1 AND c.id = $2 AND c.agency_id = $3`,
            [projectId, clientId, agencyId]
        );
        if (!project) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
        taskProject = project;
    }
    log.info({ clientId, domain, periodDays, includePageSpeed }, 'Building SEO report');
    const data = await gatherReportData(db, { clientId, projectId, domain, agencyId, periodDays, includePageSpeed });
    const completedTaskEvidence = clientId ? await readCompletedTaskEvidence(db, {
        clientId, agencyId, projectId, periodDays: Math.max(1, Math.min(365, parseInt(periodDays, 10) || 30)),
    }) : [];
    const summary = computeSummary(data, periodDays);
    const aiNarrative = includeAi ? await generateAiNarrative(summary, data) : {};
    const technicalProgress = buildTechnicalProgress(data.technicalAudits);
    const recommendedActions = buildEvidenceBasedActions(data);
    const reportDate = new Date();
    const periodStart = new Date(reportDate - periodDays * 24 * 60 * 60 * 1000);
    return {
        meta: { title: reportTitle || `SEO Report - ${data.client?.name || data.reportDomain || 'Website'}`, clientName: data.client?.name || data.reportDomain || 'Website', domain: data.reportDomain || normalizeDomain(domain || data.client?.website_url) || '', generatedAt: reportDate.toISOString(), periodStart: periodStart.toISOString(), periodEnd: reportDate.toISOString(), periodDays, scope: clientId ? 'client' : 'domain' },
        summary,
        aiNarrative,
        provenance: buildReportProvenance(data),
        evidence: buildDataEvidence({ ...data, gscRows: data.gscSourceRows }),
        data: { rankings: data.rankings.slice(0, 50), biggestGains: summary.biggestGains, biggestDrops: summary.biggestDrops, competitors: data.competitors, recentAlerts: data.alerts.slice(0, 20), technicalAudits: data.technicalAudits.slice(0, 5), technicalProgress, taskProgress: data.taskProgress, taskProject, completedTaskEvidence,
            markupValidations: data.markupValidations,
            onpageAudits: data.onpageAudits.map(({ issues, linked_issue_indexes: indexes, ...audit }) => {
                const tracked = new Set(indexes);
                const findings = toJsonArray(issues);
                return { ...audit, issues: [
                    ...findings.filter((_issue, index) => tracked.has(index)),
                    ...findings.filter((issue, index) => !tracked.has(index) && ['critical', 'important'].includes(issue.severity)).slice(0, 5),
                ] };
            }), recommendedActions, pageSpeed: data.pageSpeed, gsc: data.gsc, projects: data.projects, projectKeywords: data.keywords.slice(0, 50), pageOptimizations: data.pageOptimizations, contentBriefs: data.contentBriefs, seoPerformance: data.seoPerformance },
    };
}

module.exports = { buildReport, readReportTaskProgress, computeSummary, generateAiNarrative, gatherReportData, volumeTrustOf, buildTechnicalProgress, buildEvidenceBasedActions };
