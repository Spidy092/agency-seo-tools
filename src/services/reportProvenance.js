/**
 * Small, deterministic provenance contract for report output.
 * A report consumer can distinguish measured, proxy, and missing data without
 * guessing from the metric value itself.
 */

function latestTimestamp(rows, fields) {
    const timestamps = (Array.isArray(rows) ? rows : [])
        .flatMap((row) => fields.map((field) => row?.[field]))
        .filter((value) => value !== null && value !== undefined && value !== '')
        .map((value) => new Date(value))
        .filter((date) => !Number.isNaN(date.getTime()))
        .sort((a, b) => b - a);
    return timestamps[0]?.toISOString() || null;
}

function sourceEntry(key, label, rows, fields, options = {}) {
    const count = options.recordCount ?? (Array.isArray(rows) ? rows.length : 0);
    const lastCollectedAt = options.lastCollectedAt || latestTimestamp(rows, fields);
    const hasData = options.hasData ?? (count > 0 || !!lastCollectedAt);
    return {
        key,
        label,
        status: !hasData ? 'not_collected' : options.proxy ? 'proxy' : 'collected',
        source: options.source || label,
        recordCount: count,
        lastCollectedAt,
        note: !hasData ? 'No records available for this period' : options.note || null,
    };
}

function buildReportProvenance(data = {}) {
    return {
        rankings: sourceEntry('rankings', 'Rank tracker', data.rankings, ['checked_at'], {
            source: 'Stored rank tracker',
        }),
        technical: sourceEntry('technical', 'Technical crawl', data.technicalAudits, ['audit_date', 'created_at'], {
            source: 'Stored technical crawl',
        }),
        pageSpeed: data.pageSpeed
            ? sourceEntry('pageSpeed', 'PageSpeed', [data.pageSpeed], ['savedAt', 'fetchedAt'], {
                  source:
                      data.pageSpeed.source === 'google-pagespeed-insights'
                          ? 'Google PageSpeed Insights'
                          : 'Technical crawl proxy',
                  proxy: data.pageSpeed.source !== 'google-pagespeed-insights',
                  note:
                      data.pageSpeed.source === 'google-pagespeed-insights'
                          ? null
                          : 'Load-time signal derived from the technical crawl',
              })
            : sourceEntry('pageSpeed', 'PageSpeed', [], [], { source: 'Google PageSpeed Insights' }),
        gsc: sourceEntry('gsc', 'Search Console', data.gscSourceRows || data.gscRows, ['created_at'], {
            source: 'Stored Google Search Console data',
        }),
        rankHistory: sourceEntry('rankHistory', 'Rank history', data.rankHistory, ['checked_at'], {
            source: 'Stored rank tracker history',
        }),
        projects: sourceEntry('projects', 'Client projects', data.projects, ['updated_at', 'created_at'], {
            source: 'Agency project workspace',
        }),
        keywords: sourceEntry('keywords', 'Client keywords', data.keywords, ['collected_at', 'updated_at'], {
            source: 'Agency keyword workspace',
        }),
        competitors: sourceEntry('competitors', 'Competitor overlap', data.competitors, ['checked_at', 'created_at'], {
            source: 'Tracked keyword overlap',
            note: data.competitors?.length ? 'Sampled overlap in tracked keywords; not a complete competitor keyword or backlink profile' : null,
        }),
        alerts: sourceEntry('alerts', 'Ranking alerts', data.alerts, ['created_at'], {
            source: 'Stored rank tracker alerts',
        }),
        searchVisibility: sourceEntry('searchVisibility', 'Search visibility actions', data.searchVisibility, ['created_at', 'updated_at'], {
            source: 'Stored search visibility analysis',
        }),
        seoPerformance: sourceEntry('seoPerformance', 'SEO performance', data.seoPerformance ? [data.seoPerformance] : [], ['updatedAt', 'fetchedAt', 'created_at'], {
            source: data.seoPerformance?.source || 'Combined Search Console and Analytics data',
            hasData: !!data.seoPerformance,
            recordCount: data.seoPerformance ? 1 : 0,
            note: data.seoPerformance ? 'Combined summary; inspect the source details before attributing changes' : null,
        }),
        pageOptimizations: sourceEntry(
            'pageOptimizations',
            'Page optimization',
            data.pageOptimizations,
            ['created_at'],
            { source: 'Stored on-page analysis' },
        ),
        contentBriefs: sourceEntry('contentBriefs', 'Content briefs', data.contentBriefs, ['created_at'], {
            source: 'Stored content brief data',
        }),
    };
}

module.exports = { buildReportProvenance, latestTimestamp, sourceEntry };
