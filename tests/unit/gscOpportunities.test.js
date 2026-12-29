const { getOpportunities } = require('../../src/services/gscService');

describe('GSC Quick-Win Opportunities', () => {
    it('queries GSC opportunities with scoring, traffic gain projections, and recommended actions', async () => {
        const mockRows = [
            {
                query: 'local seo agency coimbatore',
                ranking_url: 'https://example.com/services/local-seo',
                clicks: 14,
                impressions: 850,
                ctr_pct: 1.65,
                avg_position: 7.8,
                potential_clicks_gain: 33,
                opportunity_score: 87,
                recommended_action: 'Optimize Title & Meta description for search click-through',
            },
            {
                query: 'best rank tracker tool',
                ranking_url: 'https://example.com/blog/rank-tracker',
                clicks: 4,
                impressions: 420,
                ctr_pct: 0.95,
                avg_position: 12.4,
                potential_clicks_gain: 19,
                opportunity_score: 72,
                recommended_action: 'Boost internal links & expand topic coverage to enter Top 5',
            },
        ];

        const mockDb = {
            query: vi.fn().mockResolvedValue({ rows: mockRows }),
        };

        const result = await getOpportunities(mockDb, 'client-uuid-123', 4, 25, 20);

        expect(mockDb.query).toHaveBeenCalledTimes(1);
        expect(result).toHaveLength(2);
        expect(result[0]).toMatchObject({
            query: 'local seo agency coimbatore',
            ranking_url: 'https://example.com/services/local-seo',
            potential_clicks_gain: 33,
            opportunity_score: 87,
            recommended_action: 'Optimize Title & Meta description for search click-through',
        });
        expect(result[1].opportunity_score).toBe(72);
    });
});
