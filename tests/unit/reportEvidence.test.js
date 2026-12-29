const { buildEvidenceBasedActions, buildTechnicalProgress } = require('../../src/services/reportService');

describe('evidence-based client report sections', () => {
    it('builds progress from a stored technical audit comparison', () => {
        const progress = buildTechnicalProgress([
            {
                id: 22,
                created_at: '2026-02-12T10:00:00.000Z',
                recheck_of_audit_id: 21,
                comparison: {
                    baselineAuditId: 21,
                    summary: { notDetectedCount: 1, stillDetectedCount: 1, newlyDetectedCount: 0 },
                    notDetected: [{ name: 'Missing title', category: 'content' }],
                    stillDetected: [{ name: 'Broken link', category: 'crawlability' }],
                    newlyDetected: [],
                },
            },
            { id: 21, created_at: '2026-02-01T10:00:00.000Z' },
        ]);

        expect(progress).toMatchObject({
            baselineAuditId: 21,
            currentAuditId: 22,
            baselineAt: '2026-02-01T10:00:00.000Z',
            summary: { notDetectedCount: 1, stillDetectedCount: 1, newlyDetectedCount: 0 },
        });
    });

    it('does not describe a snapshot without a saved comparison as progress', () => {
        expect(buildTechnicalProgress([{ id: 5, issues: [{ name: 'Issue' }] }])).toBeNull();
    });

    it('ties recommended actions to technical, Search Console, or rank-tracker evidence', () => {
        const actions = buildEvidenceBasedActions({
            technicalAudits: [{ id: 8, created_at: '2026-02-12T10:00:00.000Z', issues: [{ name: 'Missing title', severity: 'important', fix: 'Add a descriptive title', affectedUrls: ['/services'] }] }],
            gsc: { lowCtrPages: [{ page: 'https://example.com/page', impressions: 1200, ctr: 0.008 }] },
            rankHistory: [{ change_direction: 'down', keyword: 'local seo', old_rank: 4, new_rank: 9 }],
        });

        expect(actions).toHaveLength(3);
        expect(actions[0]).toMatchObject({ title: 'Add a descriptive title', source: expect.stringContaining('Technical audit #8'), evidence: expect.stringContaining('/services') });
        expect(actions[1]).toMatchObject({ source: 'Google Search Console', evidence: '1,200 impressions · 0.8% CTR' });
        expect(actions[2]).toMatchObject({ source: 'Rank tracker', evidence: 'Recorded movement from #4 to #9' });
    });

    it('returns no generic recommendations when the report has no supporting evidence', () => {
        expect(buildEvidenceBasedActions({ technicalAudits: [], rankHistory: [], gsc: null })).toEqual([]);
    });
});
