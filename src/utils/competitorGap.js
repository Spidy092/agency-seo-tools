/**
 * Competitor gap classification with collection evidence (Stage 1 data truth).
 *
 * A rank of `null` is AMBIGUOUS on its own: it can mean never collected,
 * collection failed, a stale observation, or a valid no-match within the
 * checked depth. Only a valid no-match (checked to a stated depth, recent,
 * compatible context) supports a "missing" gap. Collection failure or absence
 * of collection is reported as unavailable — never as a missing-keyword
 * opportunity — and recommendations always carry their evidence + limitations.
 *
 * Observation shape:
 *   { rank, status, checkedAt, depth, context }
 *   status: 'observed' | 'no_match' | 'never_collected' | 'failed' | 'stale'
 *   context: { location, language, device, engine, depth, provider } | null
 *     (null = legacy row predating context tracking: explicitly unknown)
 *
 * Compatibility is three-state: 'compatible' | 'incompatible' | 'unknown'.
 * Unknown context NEVER yields a verified gap — at most a labelled
 * insufficient-evidence state. Bare (number, number) calls without contexts
 * retain the legacy caller-asserted-compatible behaviour (pure math helper);
 * the gap service always passes explicit contexts (possibly null).
 */

const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
// Comparison window: both observations must be fresh AND close together in
// time. One shared constant (== stale window) so "current enough to compare"
// has a single documented meaning across gaps, caches, and reports.
const GAP_COMPARISON_WINDOW_MS = STALE_AFTER_MS;
// Device and provider affect the result set. Without them, a comparison can
// still be displayed, but it cannot be presented as verified.
const DEVICE_LIMITATION = 'device is unknown on at least one side; cross-device parity cannot be verified';

function normCtx(value) {
    if (value === null || value === undefined) return null;
    const s = String(value).trim().toLowerCase();
    return s ? s : null;
}

/**
 * Compare two search contexts. Returns
 * { status: 'compatible'|'incompatible'|'unknown', reason, limitations[] }.
 */
function compareSearchContext(clientCtx, competitorCtx) {
    if (!clientCtx || !competitorCtx) {
        const missing = !clientCtx && !competitorCtx ? 'both observations'
            : !clientCtx ? 'the client observation' : 'the competitor observation';
        return {
            status: 'unknown',
            reason: `${missing} carry no recorded search context (legacy rows predate context tracking)`,
            limitations: ['Re-collect with search-context tracking to enable comparison'],
        };
    }
    // Core identity must be fully known on BOTH sides: a single unknown core
    // field (location/language/engine) leaves the comparison unverifiable.
    const core = ['location', 'language', 'engine'];
    const unknownCore = core.filter((f) => !normCtx(clientCtx[f]) || !normCtx(competitorCtx[f]));
    if (unknownCore.length > 0) {
        return {
            status: 'unknown',
            reason: `Search context incomplete: ${unknownCore.join(', ')} unrecorded on at least one side`,
            limitations: ['Re-collect with search-context tracking to enable comparison'],
        };
    }
    for (const field of core) {
        const a = normCtx(clientCtx[field]);
        const b = normCtx(competitorCtx[field]);
        if (a !== b) {
            return {
                status: 'incompatible',
                reason: `${field} differs: client "${clientCtx[field]}" vs competitor "${competitorCtx[field]}"`,
                limitations: [],
            };
        }
    }
    const limitations = [];
    const deviceA = normCtx(clientCtx.device);
    const deviceB = normCtx(competitorCtx.device);
    if (!deviceA || !deviceB) {
        return {
            status: 'unknown',
            reason: 'Device is unrecorded on at least one side',
            limitations: [DEVICE_LIMITATION],
        };
    }
    if (deviceA && deviceB && deviceA !== deviceB) {
        return {
            status: 'incompatible',
            reason: `device differs: client "${clientCtx.device}" vs competitor "${competitorCtx.device}"`,
            limitations: [],
        };
    }
    const providerA = normCtx(clientCtx.provider);
    const providerB = normCtx(competitorCtx.provider);
    if (!providerA || !providerB) {
        return {
            status: 'unknown',
            reason: 'Search provider is unrecorded on at least one side',
            limitations: ['Provider is unknown on at least one side; result-set parity cannot be verified'],
        };
    }
    if (providerA !== providerB) {
        return {
            status: 'unknown',
            reason: `search provider differs: client "${clientCtx.provider}" vs competitor "${competitorCtx.provider}"`,
            limitations: ['Different providers can return different result sets; treat this comparison as unverified'],
        };
    }
    const depthA = Number(clientCtx.depth);
    const depthB = Number(competitorCtx.depth);
    if (!Number.isFinite(depthA) || depthA <= 0 || !Number.isFinite(depthB) || depthB <= 0) {
        return {
            status: 'unknown',
            reason: 'Checked depth is unrecorded on at least one side',
            limitations: ['Checked depth is unknown on at least one side; coverage cannot be verified'],
        };
    }
    if (depthA !== depthB) {
        limitations.push(`checked depths differ (${depthA} vs ${depthB}); compare observed positions only, and do not infer absence beyond the shallower check`);
    }
    return { status: 'compatible', reason: null, limitations };
}

function toObservation(rank, status, checkedAt, depth) {
    if (typeof rank === 'number' && Number.isFinite(rank) && rank > 0) {
        return { rank, status: status || 'observed', checkedAt: checkedAt || null, depth: depth ?? null };
    }
    return { rank: null, status: status || 'never_collected', checkedAt: checkedAt || null, depth: depth ?? null };
}

function classifyGap(clientRank, topCompetitorRank, evidence = {}) {
    const client = toObservation(clientRank, evidence.clientStatus, evidence.clientCheckedAt, evidence.depth);
    const competitor = toObservation(topCompetitorRank, evidence.competitorStatus, evidence.competitorCheckedAt, evidence.depth);
    const depth = evidence.clientContext?.depth ?? evidence.depth ?? client.depth ?? competitor.depth ?? null;

    // Compatibility: explicit legacy override wins; context-aware mode when
    // either context key is present (even null = explicitly unknown);
    // otherwise legacy caller-asserted compatibility for bare-number calls.
    let compatibility;
    const contextMode = ('clientContext' in evidence) || ('competitorContext' in evidence);
    if (evidence.compatible === false) {
        compatibility = { status: 'incompatible', reason: evidence.incompatibility || 'Observations come from incompatible search contexts', limitations: [] };
    } else if (contextMode) {
        compatibility = compareSearchContext(evidence.clientContext ?? null, evidence.competitorContext ?? null);
        if (evidence.compatible === true && compatibility.status === 'unknown') {
            compatibility = { status: 'compatible', reason: null, limitations: ['Caller-asserted compatibility without recorded contexts'] };
        }
    } else {
        compatibility = { status: 'compatible', reason: null, limitations: [] };
    }
    const compatible = compatibility.status === 'compatible';

    const base = {
        clientRank: client.rank,
        clientStatus: client.status,
        clientCheckedAt: client.checkedAt,
        clientContext: evidence.clientContext ?? null,
        competitorRank: competitor.rank,
        competitorStatus: competitor.status,
        competitorCheckedAt: competitor.checkedAt,
        competitorContext: evidence.competitorContext ?? null,
        depth,
        compatible,
        compatibility: compatibility.status,
    };

    const unavailable = (reason, action = 'Collect or refresh rank observations before classifying this keyword') => ({
        gapType: 'neutral',
        substatus: 'unavailable',
        action,
        evidence: base,
        limitations: [reason],
    });

    // Unknown context never yields a verified gap: preserve the observations
    // with their dates, but report insufficient evidence.
    if (compatibility.status === 'unknown') {
        return {
            gapType: 'neutral',
            substatus: 'unknown-context',
            action: 'Re-collect both sides with search-context tracking before classifying',
            evidence: base,
            limitations: [compatibility.reason, ...compatibility.limitations],
        };
    }

    // Incompatible contexts (project, location, language, device, engine,
    // depth, dates) can never support a gap claim.
    if (!compatible) {
        return {
            gapType: 'neutral',
            substatus: 'incomparable',
            action: 'Re-collect both sides in the same search context before classifying',
            evidence: base,
            limitations: [evidence.incompatibility || 'Observations come from incompatible search contexts'],
        };
    }

    // Collection failure is never a missing-keyword opportunity.
    if (client.status === 'failed' || competitor.status === 'failed') {
        const failedSide = client.status === 'failed' ? 'client' : 'competitor';
        return {
            gapType: 'neutral',
            substatus: 'unavailable',
            action: `Re-run rank collection for the ${failedSide} side; prior valid observations are preserved`,
            evidence: base,
            limitations: [`${failedSide} rank collection failed — absence of data is not evidence of absence`],
        };
    }

    // Stale observations need a refresh, not a gap verdict. Both sides must be
    // fresh AND close together in time (single documented comparison window).
    // Dateless bare-number calls are caller-asserted observations (legacy math
    // helper path); in context-aware mode a missing date is unverifiable.
    const clientTime = client.checkedAt ? new Date(client.checkedAt).getTime() : NaN;
    const competitorTime = competitor.checkedAt ? new Date(competitor.checkedAt).getTime() : NaN;
    const dateOk = (rank, time) => {
        if (rank === null) return true;
        if (!Number.isFinite(time)) return !contextMode;
        return (Date.now() - time) <= GAP_COMPARISON_WINDOW_MS;
    };
    if (client.status === 'stale' || competitor.status === 'stale'
        || !dateOk(client.rank, clientTime) || !dateOk(competitor.rank, competitorTime)) {
        return {
            gapType: 'neutral',
            substatus: 'stale',
            action: 'Refresh rank observations (older than 14 days) before acting',
            evidence: base,
            limitations: ['One or both observations are stale; positions may have moved'],
        };
    }
    if (Number.isFinite(clientTime) && Number.isFinite(competitorTime)
        && Math.abs(clientTime - competitorTime) > GAP_COMPARISON_WINDOW_MS) {
        return {
            gapType: 'neutral',
            substatus: 'stale',
            action: 'Re-collect both sides close together in time before comparing',
            evidence: base,
            limitations: ['Observations are further apart in time than the 14-day comparison window'],
        };
    }

    // No client observation at all: unavailable, not missing.
    if (client.rank === null && client.status !== 'no_match') {
        return unavailable(
            client.status === 'never_collected'
                ? 'Client was never checked for this keyword in this project — run a rank check first'
                : 'No usable client observation for this keyword',
        );
    }

    // Valid no-match within a KNOWN checked depth + competitor observed top 10:
    // the only case that supports a "missing" gap. Unknown depth cannot
    // validate absence (a no-match without a recorded depth is insufficient
    // evidence). The recommendation is investigative — a competitor ranking
    // higher alone never justifies creating a page or adding FAQ schema.
    const clientDepth = Number(evidence.clientContext?.depth ?? depth);
    // The pure legacy helper accepts one caller-asserted depth for both sides;
    // the project gap service always supplies explicit per-side contexts.
    const competitorDepth = Number(evidence.competitorContext?.depth ?? evidence.depth);
    if (client.status === 'no_match' && competitor.rank !== null && competitor.rank <= 10) {
        if (!Number.isFinite(clientDepth) || clientDepth <= 0) {
            return {
                gapType: 'neutral',
                substatus: 'unknown-context',
                action: 'Re-check to a recorded depth before treating absence as a gap',
                evidence: base,
                limitations: ['Valid no-match with no recorded checked depth — absence cannot be validated'],
            };
        }
        if (!Number.isFinite(competitorDepth) || competitorDepth <= 0 || competitor.rank > clientDepth || competitor.rank > competitorDepth) {
            return {
                gapType: 'neutral',
                substatus: 'unknown-context',
                action: 'Re-check both sites to a depth that covers the competitor position before treating absence as a gap',
                evidence: base,
                limitations: [`Client checked to depth ${clientDepth}; competitor observed at #${competitor.rank} with checked depth ${Number.isFinite(competitorDepth) ? competitorDepth : 'unknown'}. Shared coverage does not establish client absence at that position`],
            };
        }
        return {
            gapType: 'missing',
            action: 'Investigate whether this keyword merits new or consolidated coverage',
            evidence: { ...base, basis: `client checked to depth ${clientDepth} with no match; competitor observed at #${competitor.rank}` },
            limitations: [
                'Absence is valid only within the checked depth and the observed search context',
                'Verify search intent fit, collected search volume, and SERP features before creating content',
                'Do not add FAQ schema unless People-Also-Ask or FAQ rich results were observed for this query',
                ...compatibility.limitations,
            ],
        };
    }

    // Both sides observed: outranked by 5+ positions.
    if (client.rank !== null && competitor.rank !== null && (client.rank - competitor.rank) >= 5) {
        return {
            gapType: 'weak',
            action: 'Review on-page signals and internal linking for the ranking URL',
            evidence: { ...base, basis: `client #${client.rank} vs competitor #${competitor.rank} in the same project keyword set` },
            limitations: [
                'Gap describes positions only; confirm content, intent and SERP-feature context before changing the page',
                'Do not add FAQ schema unless People-Also-Ask or FAQ rich results were observed for this query',
                ...compatibility.limitations,
            ],
        };
    }

    // Client top 3 and ahead (or competitor unobserved in the sampled set).
    if (client.rank !== null && client.rank <= 3 && (competitor.rank === null || client.rank < competitor.rank)) {
        return {
            gapType: 'winning',
            action: 'Defend position and optimise click-through',
            evidence: {
                ...base,
                basis: competitor.rank === null
                    ? `client #${client.rank}; competitor not observed in the sampled keyword set`
                    : `client #${client.rank} ahead of competitor #${competitor.rank}`,
            },
            limitations: competitor.rank === null
                ? ['Competitor absence is scoped to our sampled keywords, not their full portfolio', ...compatibility.limitations]
                : [...compatibility.limitations],
        };
    }

    // Client on page 2 with an observed position.
    if (client.rank !== null && client.rank >= 11 && client.rank <= 30) {
        return {
            gapType: 'opportunity',
            action: 'Strengthen internal links and topical coverage to push toward page 1',
            evidence: { ...base, basis: `client observed at #${client.rank}` },
            limitations: ['Confirm the ranking URL matches the query intent before investing', ...compatibility.limitations],
        };
    }

    return {
        gapType: 'neutral',
        substatus: 'monitor',
        action: 'Monitor performance',
        evidence: base,
        limitations: [],
    };
}

module.exports = { classifyGap, classifyGapWithEvidence: classifyGap, compareSearchContext, STALE_AFTER_MS, GAP_COMPARISON_WINDOW_MS, DEVICE_LIMITATION };
