const { latestTimestamp } = require('./reportProvenance');
const { SOURCE_DEFINITIONS, classifySourceStatus } = require('./sourceHealthService');
const thresholds = Object.fromEntries(SOURCE_DEFINITIONS.map(source => [source.key, source.thresholdHours]));

function finiteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function measurement({ label, source, value, collectedAt = null, coverage, sourceKey, now, ...details }) {
    const thresholdHours = thresholds[sourceKey];
    const freshness = classifySourceStatus({ lastCollectedAt: collectedAt, thresholdHours }, now);
    return {
        label, source, value, collectedAt, coverage,
        freshness: { ...freshness, thresholdHours },
        status: value === null ? 'unavailable' : 'available',
        ...details,
    };
}

function buildDataEvidence({ technicalAudits = [], rankings = [], gscRows = [], gscReadFailed = false, ga4 = null, pageSpeed = null } = {}, now = new Date()) {
    const crawl = technicalAudits[0];
    const observed = rankings.filter(row => finiteNumber(row.rank_position) > 0);
    const queryRows = gscRows.filter(row => row.dimension_type === 'query');
    const queryClicks = queryRows.map(row => finiteNumber(row.clicks));
    const hasClicks = queryClicks.length > 0 && queryClicks.every(value => value !== null);
    const window = queryRows[0];
    return {
        crawlScore: measurement({
            label: 'Technical score', sourceKey: 'technical', now,
            source: 'Technical crawl',
            value: finiteNumber(crawl?.overall_score),
            collectedAt: latestTimestamp(crawl ? [crawl] : [], ['created_at', 'audit_date']),
            method: 'derived',
            coverage: crawl ? `${crawl.pages_crawled ?? 'Unknown'} pages crawled` : 'No crawl in scope',
            sourceRecordId: crawl?.id ?? null,
        }),
        observedRankings: measurement({
            label: 'Observed rankings', sourceKey: 'rankings', now,
            source: 'Rank tracker',
            value: observed.length || null,
            collectedAt: latestTimestamp(observed, ['checked_at']),
            method: 'observed',
            coverage: 'Selected positive rank observations',
        }),
        searchClicks: measurement({
            label: 'Sampled search clicks', sourceKey: 'gsc', now,
            source: 'Google Search Console',
            value: hasClicks ? queryClicks.reduce((sum, clicks) => sum + clicks, 0) : null,
            collectedAt: latestTimestamp(queryRows, ['created_at']),
            method: 'derived',
            property: window?.site_url ?? null,
            periodStart: window?.evidence_period_start ?? window?.date_start ?? null,
            periodEnd: window?.evidence_period_end ?? window?.date_end ?? null,
            coverage: gscReadFailed ? 'Source query failed' : queryRows.length
                ? `${queryRows.length} stored query rows. Search Console may omit queries.`
                : 'No query rows in scope',
        }),
        analyticsViews: measurement({
            label: 'Sampled GA4 page views', sourceKey: 'ga4', now,
            source: 'Google Analytics 4',
            value: finiteNumber(ga4?.views),
            collectedAt: latestTimestamp(ga4 ? [ga4] : [], ['collected_at']),
            periodStart: ga4?.period_start ?? null,
            periodEnd: ga4?.period_end ?? null,
            property: ga4?.property_id ?? null,
            coverage: ga4 ? `${ga4.row_count} stored dimension rows. Collection is capped at 5,000 rows.` : 'No stored rows for the configured GA4 property',
            method: 'derived',
        }),
        pageSpeedScore: measurement({
            label: 'PageSpeed lab performance', sourceKey: 'pageSpeed', now,
            source: 'Google PageSpeed Insights',
            value: pageSpeed?.source === 'google-pagespeed-insights' ? finiteNumber(pageSpeed.scores?.performance) : null,
            collectedAt: pageSpeed?.source === 'google-pagespeed-insights'
                ? latestTimestamp([pageSpeed], ['fetchedAt', 'savedAt']) : null,
            coverage: pageSpeed?.source === 'google-pagespeed-insights'
                ? [pageSpeed.strategy, pageSpeed.url, 'Lighthouse lab run'].filter(Boolean).join(' · ')
                : 'No Google PageSpeed lab result in scope',
            method: 'derived',
        }),
    };
}

async function readGa4Evidence(db, clientId, agencyId) {
    const { rows } = await db.query(
        `SELECT property_id, date_start::text AS period_start, date_end::text AS period_end,
                CASE WHEN COUNT(*) = COUNT(views) THEN SUM(views) END AS views,
                MAX(created_at) AS collected_at, COUNT(*) AS row_count
         FROM ga4_page_analytics a
         WHERE client_id = $1 AND (agency_id = $2 OR agency_id IS NULL)
           AND (property_id, date_start, date_end) = (
               SELECT property_id, date_start, date_end FROM ga4_page_analytics g
               JOIN seo_clients c ON c.id = g.client_id AND c.agency_id = $2
               WHERE g.client_id = $1 AND (g.agency_id = $2 OR g.agency_id IS NULL)
                 AND g.property_id = regexp_replace(c.ga4_property_id, '^properties/', '')
               ORDER BY date_end DESC, date_start DESC, g.created_at DESC LIMIT 1
           )
         GROUP BY property_id, date_start, date_end`,
        [clientId, agencyId]
    ).catch(() => ({ rows: [] }));
    return rows[0] || null;
}

async function readSavedPageSpeed(db, clientId, agencyId, projectId = null) {
    const { rows } = await db.query(
        `SELECT p.result, p.created_at, p.id, proj.name AS project_name,
            (SELECT COUNT(*)::int FROM seo_tasks t WHERE t.pagespeed_check_id = p.id
               AND t.project_id = p.project_id AND t.agency_id = c.agency_id) AS linked_tasks
         FROM page_speed_checks p
         JOIN seo_clients c ON c.id = p.client_id AND c.agency_id = $2
         LEFT JOIN seo_projects proj ON proj.id = p.project_id AND proj.client_id = c.id
         WHERE p.client_id = $1 AND (p.agency_id = $2 OR p.agency_id IS NULL)
           AND ($3::uuid IS NULL OR proj.id = $3)
         ORDER BY p.created_at DESC, p.id DESC LIMIT 1`,
        [clientId, agencyId, projectId]
    ).catch(() => ({ rows: [] }));
    const saved = rows[0];
    return saved?.result ? { ...saved.result, savedAt: saved.created_at, checkId: saved.id,
        projectName: saved.project_name, linkedTasks: saved.linked_tasks } : null;
}

async function readSearchEvidenceRows(db, clientId) {
    try {
        return await db.query(
            `SELECT *, date_start::text AS evidence_period_start, date_end::text AS evidence_period_end
             FROM gsc_search_analytics
             WHERE client_id = $1
               AND (site_url, date_start, date_end) = (
                   SELECT site_url, date_start, date_end FROM gsc_search_analytics
                   WHERE client_id = $1
                     AND site_url = COALESCE(
                         (SELECT NULLIF(gsc_site_url, '') FROM seo_clients WHERE id = $1),
                         site_url
                     )
                   ORDER BY date_end DESC, date_start DESC, created_at DESC, id DESC LIMIT 1
               )
             ORDER BY impressions DESC, id DESC LIMIT 1200`,
            [clientId]
        );
    } catch {
        return { rows: [], readFailed: true };
    }
}

module.exports = { buildDataEvidence, readSearchEvidenceRows, readGa4Evidence, readSavedPageSpeed };
