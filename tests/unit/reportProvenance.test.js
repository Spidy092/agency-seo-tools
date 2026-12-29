const { buildReportProvenance, latestTimestamp, sourceEntry } = require('../../src/services/reportProvenance');

describe('report provenance', () => {
    it('returns the newest usable timestamp', () => {
        expect(
            latestTimestamp(
                [{ checked_at: '2026-01-02T10:00:00Z' }, { checked_at: '2026-01-04T10:00:00Z' }],
                ['checked_at'],
            ),
        ).toBe('2026-01-04T10:00:00.000Z');
    });

    it('marks missing sources as not collected instead of zero', () => {
        expect(sourceEntry('gsc', 'Search Console', [], ['created_at'])).toMatchObject({
            status: 'not_collected',
            recordCount: 0,
            lastCollectedAt: null,
        });
    });

    it('ignores null date fields rather than treating them as the Unix epoch', () => {
        expect(latestTimestamp([{ checked_at: null }, { checked_at: '2026-01-04T10:00:00Z' }], ['checked_at']))
            .toBe('2026-01-04T10:00:00.000Z');
    });

    it('labels crawl-derived PageSpeed data as a proxy', () => {
        const provenance = buildReportProvenance({
            pageSpeed: { source: 'technical-crawl', fetchedAt: '2026-01-05T10:00:00Z' },
        });
        expect(provenance.pageSpeed).toMatchObject({
            status: 'proxy',
            source: 'Technical crawl proxy',
            note: 'Load-time signal derived from the technical crawl',
        });
    });
});

describe('complete report source coverage', () => {
    it('includes every supporting source and exposes counts, dates, and competitor scope limits', () => {
        const provenance = buildReportProvenance({
            rankings: [{ checked_at: '2026-02-12T10:00:00Z' }],
            technicalAudits: [{ created_at: '2026-02-11T10:00:00Z' }],
            gscRows: [{ date_end: '2026-02-10T00:00:00Z' }],
            rankHistory: [{ checked_at: '2026-02-12T10:00:00Z' }],
            keywords: [{ collected_at: '2026-02-09T10:00:00Z' }, { collected_at: '2026-02-10T10:00:00Z' }],
            competitors: [{ domain: 'competitor.example' }],
            alerts: [],
            searchVisibility: [{ updated_at: '2026-02-08T10:00:00Z' }],
            seoPerformance: { overview: { clicks: 10 } },
            pageOptimizations: [],
            contentBriefs: [],
        });

        expect(provenance.keywords).toMatchObject({
            label: 'Client keywords', status: 'collected', recordCount: 2,
            lastCollectedAt: '2026-02-10T10:00:00.000Z',
        });
        expect(provenance.competitors).toMatchObject({
            status: 'collected', recordCount: 1,
            note: expect.stringContaining('not a complete competitor keyword or backlink profile'),
        });
        expect(provenance.alerts).toMatchObject({ status: 'not_collected', recordCount: 0 });
        expect(provenance.seoPerformance).toMatchObject({ status: 'collected', recordCount: 1 });
        expect(provenance).toHaveProperty('rankHistory');
        expect(provenance).toHaveProperty('searchVisibility');
    });
});
