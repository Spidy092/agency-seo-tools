const { reviewAnswer, questionPlan } = require('../../src/services/geoReview');
const sample = { engine: 'ChatGPT Search', prompt: 'What is a fixture?', mentioned: false, citations: [] };

describe('AI answer observations', () => {
    it('matches subdomains, drops paths, deduplicates and keeps mention independent', () => {
        expect(reviewAnswer({ ...sample, citations: ['https://docs.example.org/path?private=x', 'https://docs.example.org'] },
            'www.Example.org')).toMatchObject({ cited: true, mentioned: false, sources: ['docs.example.org'] });
    });
    it('rejects lookalikes and preserves an explicitly empty sample', () => {
        expect(reviewAnswer({ ...sample, mentioned: true, citations: ['https://example.org.test', 'https://badexample.org'] },
            'example.org').cited).toBe(false);
        expect(reviewAnswer(sample, 'example.org').sources).toEqual([]);
    });
    it.each(['javascript:alert(1)', 'https://a:b@example.org', 'invalid'])('rejects %s', value => {
        expect(() => reviewAnswer({ ...sample, citations: [value] }, 'example.org')).toThrow();
    });
    it('prefers suggested questions and fills offline gaps', () => {
        expect(questionPlan('coffee', 'Delhi', [null, 'Why coffee?', 'Why coffee?'])).toEqual([
            'Why coffee?', 'What should I know about coffee?', 'How do I compare options for coffee in Delhi?',
            'What evidence supports the main claims about coffee?',
        ]);
    });
});

it('uses AI questions but ignores fabricated model observations', async () => {
    const config = require('../../src/config');
    const keywords = require('../../src/services/keywordService');
    const { generateContentBrief } = require('../../src/services/contentBriefService');
    const saved = [config.apis.openRouter, config.apis.groq];
    const research = vi.spyOn(keywords, 'advancedKeywordResearch').mockResolvedValue({});
    try {
        config.apis.openRouter = { key: 'synthetic', model: 'fixture', url: 'https://fixture.test' };
        config.apis.groq = {};
        const content = JSON.stringify({
            suggestedTitle: 'Coffee', metaDescription: 'Brewing methods',
            outline: { h2: [{ heading: 'Methods', h3: [] }] },
            faqs: ['How do filters differ?'], geo: [{ cited: true }], sourceData: { geo: [{ cited: true }] },
        });
        vi.stubGlobal('fetch', vi.fn(async () => globalThis.Response.json({
            model: 'fixture', choices: [{ message: { content }, finish_reason: 'stop' }],
        })));
        const result = await generateContentBrief({ keyword: 'coffee' });
        expect(result.aiEnhanced).toBe(true);
        expect(result.geoQuestions[0]).toBe('How do filters differ?');
        expect(result.sourceData.geo).toBeUndefined();
        expect(result.geo).toBeUndefined();
    } finally {
        research.mockRestore();
        vi.unstubAllGlobals();
        [config.apis.openRouter, config.apis.groq] = saved;
    }
});
