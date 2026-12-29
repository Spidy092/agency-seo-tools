const { buildDeterministicBrief, generateContentBrief } = require('../../src/services/contentBriefService');

describe('content brief evidence', () => {
    it('records the executed search context and keeps page measurements descriptive', () => {
        const source = { position: 1, url: 'https://example.test/guide', title: 'A guide' };
        const brief = buildDeterministicBrief('example guide', {
            competitors: [source],
            searchContext: { provider: 'openserp', location: 'India', language: 'en', device: null },
            serpCollectedAt: '2026-12-22T10:00:00Z',
            topPagesAnalysis: { averageWordCount: 150, measuredPages: 1 },
        });
        expect(brief.evidence).toMatchObject({
            status: 'observed', provider: 'openserp', device: null,
            measuredPages: 1, averageWordCount: 150, sources: [source],
            collectedAt: '2026-12-22T10:00:00Z',
        });
        expect(brief.targetWordCount.ideal).toBeNull();
        expect(brief.sourceData.evidence).toEqual(brief.evidence);
    });

    it('returns an offline planning draft even when AI is requested', async () => {
        const brief = await generateContentBrief({ keyword: 'offline guide', offline: true, useAi: true });
        expect(brief.aiEnhanced).toBe(false);
        expect(brief.evidence).toMatchObject({ status: 'offline', provider: null, sources: [], measuredPages: 0 });
    });

    it('keeps unknown provenance separate from observed sources', () => {
        const brief = buildDeterministicBrief('unknown guide', { competitors: [{ url: 'https://example.test' }] });
        expect(brief.evidence).toMatchObject({ status: 'unavailable', sources: [] });
    });
});
