const { buildDataEvidence } = require('../../src/services/dataEvidence');

it('preserves measured zeros and records the source, collection time and coverage', () => {
    const evidence = buildDataEvidence({
        technicalAudits: [{ id: 8, overall_score: 0, pages_crawled: 2, created_at: '2026-12-20T10:00:00Z' }],
        rankings: [{ rank_position: 4, checked_at: '2026-12-19' }, { rank_position: 0, checked_at: '2026-12-20' }],
        gscRows: [
            { dimension_type: 'query', clicks: 0, date_start: '2026-11-01', date_end: '2026-11-30', created_at: '2026-12-19' },
            { dimension_type: 'page', clicks: 50 },
        ],
    });
    expect(evidence.crawlScore).toMatchObject({ value: 0, sourceRecordId: 8, coverage: '2 pages crawled' });
    expect(evidence.observedRankings).toMatchObject({ value: 1, collectedAt: '2026-12-19T00:00:00.000Z' });
    expect(evidence.searchClicks).toMatchObject({
        value: 0, status: 'available', periodStart: '2026-11-01', periodEnd: '2026-11-30',
    });
});

it('withholds missing measurements and distinguishes failed reads from empty rows', () => {
    expect(buildDataEvidence().searchClicks).toMatchObject({ value: null, coverage: 'No query rows in scope' });
    expect(buildDataEvidence({ gscReadFailed: true }).searchClicks).toMatchObject({ value: null, coverage: 'Source query failed' });
    expect(buildDataEvidence({ gscRows: [{ dimension_type: 'query', clicks: null }] }).searchClicks.status).toBe('unavailable');
});

it('uses existing source-specific thresholds and excludes crawl proxies from lab scores', () => {
    const now = new Date('2026-12-21T00:00:00Z');
    const input = {
        ga4: { views: '0', row_count: 3, collected_at: '2026-12-13T00:00:00Z', property_id: '123' },
        pageSpeed: { source: 'google-pagespeed-insights', scores: { performance: 0 }, fetchedAt: '2026-12-13T00:00:00Z', strategy: 'mobile' },
    };
    const evidence = buildDataEvidence(input, now);
    expect(evidence.analyticsViews).toMatchObject({
        value: 0, freshness: { status: 'stale', thresholdHours: 168 },
    });
    expect(evidence.pageSpeedScore).toMatchObject({
        value: 0, freshness: { status: 'fresh', thresholdHours: 336 },
    });
    expect(buildDataEvidence({
        pageSpeed: { ...input.pageSpeed, source: 'technical-crawl' },
    }, now).pageSpeedScore).toMatchObject({ status: 'unavailable', value: null });
});
