const { classifyGap } = require('../../src/utils/competitorGap');

const now = () => new Date().toISOString();

describe('Competitor Gap Classification Logic (evidence-based)', () => {
    it('reports unavailable — never missing — when the client was never collected', () => {
        expect(classifyGap(null, 3)).toMatchObject({ gapType: 'neutral', substatus: 'unavailable' });
        expect(classifyGap(null, 3).action).toMatch(/rank observations/i);
    });

    it('reports unavailable when collection failed, even with a top-10 competitor', () => {
        const result = classifyGap(null, 3, { clientStatus: 'failed', competitorStatus: 'observed' });
        expect(result).toMatchObject({ gapType: 'neutral', substatus: 'unavailable' });
        expect(result.limitations.join(' ')).toMatch(/not evidence of absence/i);
    });

    it('reports stale instead of classifying from outdated observations', () => {
        const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        expect(classifyGap(12, 4, { clientCheckedAt: old, competitorCheckedAt: now() }))
            .toMatchObject({ gapType: 'neutral', substatus: 'stale' });
    });

    it('reports incomparable for mismatched search contexts', () => {
        const result = classifyGap(12, 4, { compatible: false, incompatibility: 'India vs USA' });
        expect(result).toMatchObject({ gapType: 'neutral', substatus: 'incomparable' });
    });

    it('identifies missing only from a valid no-match within checked depth', () => {
        const result = classifyGap(null, 4, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: now(),
            competitorCheckedAt: now(),
            depth: 50,
        });
        expect(result.gapType).toBe('missing');
        // Investigative — never a bare "create a page because competitor ranks higher".
        expect(result.action).toMatch(/investigate/i);
        expect(result.limitations.join(' ')).toMatch(/FAQ/i);
    });

    it('treats an observed deep rank as weak, not missing', () => {
        const result = classifyGap(65, 4, { depth: 50 });
        expect(result.gapType).toBe('weak');
    });

    it('identifies weak terms when competitor outranks client by 5 or more positions', () => {
        const result = classifyGap(12, 4);
        expect(result.gapType).toBe('weak');
        expect(result.evidence).toMatchObject({ clientRank: 12, competitorRank: 4 });
    });

    it('identifies winning terms when client is in top 3 and beats competitors', () => {
        expect(classifyGap(1, 5).gapType).toBe('winning');
        expect(classifyGap(2, null).gapType).toBe('winning');
    });

    it('identifies page-2 opportunities when client is ranking 11-30', () => {
        expect(classifyGap(15, 14).gapType).toBe('opportunity');
    });
});
