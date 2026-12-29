/**
 * Combined SEO Performance Service
 *
 * Joins GSC search performance with GA4 landing-page behavior by normalized URL.
 */

const db = require('../db');

function toNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function measurement(value) {
    return value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
}

function classifyInsight(row) {
    const clicks = toNumber(row.clicks);
    const impressions = toNumber(row.impressions);
    const ctr = toNumber(row.ctr);
    const avgPosition = toNumber(row.avg_position);
    const sessions = toNumber(row.sessions);
    const bounceRate = toNumber(row.bounce_rate);
    const conversions = toNumber(row.conversions);

    if (row.bounce_rate != null && clicks >= 100 && bounceRate >= 65) {
        return {
            type: 'high_clicks_high_bounce',
            priority: 'high',
            title: 'High clicks but weak landing page engagement',
            action: 'Improve above-the-fold content, search intent match, CTA clarity, trust signals, internal links, and page speed.',
        };
    }

    if (impressions >= 1000 && ctr < 0.02 && avgPosition > 0 && avgPosition <= 20) {
        return {
            type: 'high_impressions_low_ctr',
            priority: 'high',
            title: 'High impressions but low CTR',
            action: 'Rewrite the title tag and meta description with a stronger value proposition and test schema/rich result opportunities.',
        };
    }

    if (row.conversions != null && clicks >= 50 && sessions >= 50 && conversions === 0) {
        return {
            type: 'ranking_no_conversions',
            priority: 'high',
            title: 'SEO traffic is not converting',
            action: 'Add or improve conversion blocks, contact forms, sticky CTAs, proof, FAQs, offers, and lead magnets.',
        };
    }

    if (avgPosition >= 8 && avgPosition <= 20 && impressions >= 300) {
        return {
            type: 'page_two_opportunity',
            priority: 'medium',
            title: 'Page-one growth opportunity',
            action: 'Refresh content, improve topical depth, add internal links, and strengthen authority signals.',
        };
    }

    if (clicks >= 50 && bounceRate < 50 && conversions > 0) {
        return {
            type: 'good_seo_performer',
            priority: 'low',
            title: 'Strong SEO performer',
            action: 'Protect rankings and use this page as a model for weaker landing pages.',
        };
    }

    return {
        type: 'monitor',
        priority: 'low',
        title: 'Monitor performance',
        action: 'Keep monitoring search visibility, engagement, and conversions for meaningful changes.',
    };
}

function mapCombinedRow(row) {
    const insight = classifyInsight(row);
    return {
        page: row.page_url || row.gsc_page || row.normalized_url,
        normalizedUrl: row.normalized_url,
        clicks: measurement(row.clicks),
        impressions: measurement(row.impressions),
        ctr: measurement(row.ctr),
        ctrPct: row.ctr == null ? null : Math.round(Number(row.ctr) * 10000) / 100,
        avgPosition: measurement(row.avg_position),
        sessions: null,
        users: null,
        views: measurement(row.views),
        bounceRate: null,
        conversions: null,
        revenue: null,
        gscWindow: row.gsc_window,
        ga4Window: row.ga4_window,
        insightType: insight.type,
        priority: insight.priority,
        insightTitle: insight.title,
        recommendedAction: insight.action,
    };
}

const GSC_WINDOW = `
    SELECT s.site_url, s.date_start, s.date_end
    FROM gsc_search_analytics s JOIN seo_clients c ON c.id = s.client_id
    WHERE s.client_id = $1 AND s.site_url = COALESCE(NULLIF(c.gsc_site_url, ''), s.site_url)
      AND (s.agency_id = c.agency_id OR s.agency_id IS NULL)
    ORDER BY s.date_end DESC, s.date_start DESC, s.created_at DESC LIMIT 1
`;

const GA4_WINDOW = `
    SELECT s.property_id, s.date_start, s.date_end
    FROM ga4_page_analytics s JOIN seo_clients c ON c.id = s.client_id
    WHERE s.client_id = $1 AND s.property_id = regexp_replace(TRIM(c.ga4_property_id), '^properties/', '')
      AND (s.agency_id = c.agency_id OR s.agency_id IS NULL)
    ORDER BY s.date_end DESC, s.date_start DESC, s.created_at DESC LIMIT 1
`;

const GSC_METRICS = `
    SUM(s.clicks) AS clicks,
    SUM(s.impressions) AS impressions,
    SUM(s.clicks)::numeric / NULLIF(SUM(s.impressions), 0) AS ctr,
    SUM(s.position * s.impressions)::numeric / NULLIF(SUM(s.impressions), 0) AS avg_position
`;

async function getPagePerformance(database = db, clientId, { limit = 50, normalizedUrl = null } = {}) {
    const res = await database.query(
        `WITH latest_gsc AS (${GSC_WINDOW}), latest_ga4 AS (${GA4_WINDOW}),
         gsc_pages AS (
            SELECT s.normalized_url, MAX(s.page) AS gsc_page, ${GSC_METRICS},
                   jsonb_build_object('property', w.site_url, 'start', w.date_start::text,
                     'end', w.date_end::text) AS gsc_window
            FROM gsc_search_analytics s JOIN latest_gsc w USING (site_url, date_start, date_end)
            JOIN seo_clients c ON c.id = s.client_id
            WHERE s.client_id = $1 AND s.dimension_type = 'page' AND s.normalized_url IS NOT NULL
              AND (s.agency_id = c.agency_id OR s.agency_id IS NULL)
              AND ($3::text IS NULL OR s.normalized_url = $3)
            GROUP BY s.normalized_url, w.site_url, w.date_start, w.date_end
         ), ga4_pages AS (
            SELECT s.normalized_url, MAX(s.page_url) AS page_url, SUM(s.views) AS views,
                   jsonb_build_object('property', w.property_id, 'start', w.date_start::text,
                     'end', w.date_end::text) AS ga4_window
            FROM ga4_page_analytics s JOIN latest_ga4 w USING (property_id, date_start, date_end)
            JOIN seo_clients c ON c.id = s.client_id
            WHERE s.client_id = $1 AND s.normalized_url IS NOT NULL
              AND (s.agency_id = c.agency_id OR s.agency_id IS NULL)
              AND ($3::text IS NULL OR s.normalized_url = $3)
            GROUP BY s.normalized_url, w.property_id, w.date_start, w.date_end
         )
         SELECT COALESCE(g.normalized_url, a.normalized_url) AS normalized_url, g.gsc_page, a.page_url,
                g.clicks, g.impressions, g.ctr, g.avg_position, g.gsc_window, a.views, a.ga4_window
         FROM gsc_pages g FULL OUTER JOIN ga4_pages a USING (normalized_url)
         ORDER BY g.clicks DESC NULLS LAST, a.views DESC NULLS LAST, normalized_url LIMIT $2`,
        [clientId, Math.max(1, Math.min(200, Number(limit) || 50)), normalizedUrl]
    );
    return res.rows.map(mapCombinedRow);
}

async function getKeywordPagePerformance(database = db, clientId, { limit = 100 } = {}) {
    const { rows } = await database.query(
        `WITH latest_gsc AS (${GSC_WINDOW})
         SELECT s.query, s.page, s.normalized_url, ${GSC_METRICS}
         FROM gsc_search_analytics s JOIN latest_gsc w USING (site_url, date_start, date_end)
         JOIN seo_clients c ON c.id = s.client_id
         WHERE s.client_id = $1 AND s.dimension_type = 'query_page' AND s.normalized_url IS NOT NULL
           AND (s.agency_id = c.agency_id OR s.agency_id IS NULL)
         GROUP BY s.query, s.page, s.normalized_url ORDER BY clicks DESC LIMIT $2`,
        [clientId, Math.max(1, Math.min(300, Number(limit) || 100))]
    );
    return rows.map(row => ({
        keyword: row.query, page: row.page,
        normalizedUrl: row.normalized_url, clicks: measurement(row.clicks), impressions: measurement(row.impressions),
        ctrPct: row.ctr == null ? null : Math.round(Number(row.ctr) * 10000) / 100,
        avgPosition: measurement(row.avg_position),
    }));
}

async function getOpportunities(database = db, clientId, options = {}) {
    const rows = await getPagePerformance(database, clientId, { ...options, limit: 200 });
    const priorityOrder = { high: 0, medium: 1, low: 2 };
    return rows
        .filter(row => row.insightType !== 'monitor')
        .sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || b.clicks - a.clicks)
        .slice(0, Math.max(1, Math.min(100, Number(options.limit) || 50)));
}

async function getOverview(database = db, clientId) {
    const rows = await getPagePerformance(database, clientId, { limit: 200 });
    const sum = key => rows.some(row => row[key] != null)
        ? rows.reduce((total, row) => total + (row[key] ?? 0), 0) : null;
    const clicks = sum('clicks');
    const impressions = sum('impressions');
    return {
        clicks, impressions, views: sum('views'), sessions: null, conversions: null,
        ctrPct: impressions > 0 && clicks != null ? Math.round(clicks / impressions * 10000) / 100 : null,
        pagesAnalyzed: rows.length,
        gscWindow: rows.find(row => row.gscWindow)?.gscWindow || null,
        ga4Window: rows.find(row => row.ga4Window)?.ga4Window || null,
        highPriorityIssues: rows.filter(row => row.priority === 'high').length,
        topOpportunities: rows.filter(row => row.priority === 'high').slice(0, 5),
    };
}

async function createTasksFromOpportunities(database = db, { clientId, projectId, userId, agencyId, limit = 10, normalizedUrl }) {
    const opportunities = await getOpportunities(database, clientId, { limit, normalizedUrl });
    const result = [];
    for (const item of opportunities) {
        const evidence = JSON.stringify(item);
        const key = JSON.stringify([item.normalizedUrl, item.insightType]);
        const { rows } = await database.query(
            `INSERT INTO seo_tasks
             (user_id, agency_id, client_id, project_id, title, description, category, impact, effort, priority, status, performance_key, performance_evidence)
             SELECT $1, c.agency_id, c.id, p.id, $5, $6, 'on-page', 'high', 'medium', $7, 'todo', $8, $9::jsonb
             FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
             WHERE p.id = $4 AND c.id = $3 AND c.agency_id = $2
             ON CONFLICT (project_id, performance_key) WHERE performance_key IS NOT NULL
             DO UPDATE SET performance_key = EXCLUDED.performance_key RETURNING id, title`,
            [userId, agencyId, clientId, projectId, `${item.insightTitle}: ${item.page}`, item.recommendedAction,
                item.priority, key, evidence]
        );
        result.push(...rows);
    }
    return result;
}

async function createAlertsFromOpportunities(database = db, { clientId, limit = 10 }) {
    const clientRes = await database.query('SELECT website_url FROM seo_clients WHERE id = $1', [clientId]);
    const domain = String(clientRes.rows[0]?.website_url || clientId || 'unknown-client')
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .split('/')[0];
    const opportunities = await getOpportunities(database, clientId, { limit });
    const inserted = [];

    for (const item of opportunities) {
        const message = item.insightTitle + ': ' + item.page + '. ' + item.recommendedAction;
        const existing = await database.query(
            "SELECT id FROM alerts WHERE domain = $1 AND alert_type = $2 AND message = $3 AND created_at > NOW() - INTERVAL '7 days' LIMIT 1",
            [domain, item.insightType, message]
        );
        if (existing.rows.length) continue;

        const res = await database.query(
            'INSERT INTO alerts (domain, keyword_id, alert_type, message, old_value, new_value) VALUES ($1, NULL, $2, $3, $4, $5) RETURNING *',
            [domain, item.insightType, message, String(item.clicks || 0), String(item.sessions || 0)]
        );
        inserted.push(res.rows[0]);
    }

    return inserted;
}

module.exports = {
    classifyInsight,
    getOverview,
    getPagePerformance,
    getKeywordPagePerformance,
    getOpportunities,
    createTasksFromOpportunities,
    createAlertsFromOpportunities,
};
