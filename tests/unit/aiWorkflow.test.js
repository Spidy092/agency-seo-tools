const config = require('../../src/config');
const { resilientLlmRequest } = require('../../src/utils/aiHelper');
const { runAiWorkflow, accounting } = require('../../src/utils/aiWorkflow');

const reply = (model, content, usage, finish_reason = 'stop') => globalThis.Response.json({
    model, choices: [{ message: { content }, finish_reason }], usage,
});
const request = () => runAiWorkflow('fixture', async () => ({
    value: await resilientLlmRequest({ prompt: 'SYNTHETIC PRIVATE DRAFT', validateOutput: data => data.refinedText === 'Valid answer' }),
}));

describe('editorial AI routing and accounting', () => {
    const saved = [config.apis.openRouter, config.apis.groq];
    beforeEach(() => {
        config.apis.openRouter = { key: 'test-primary', model: 'primary', url: 'https://primary.test' };
        config.apis.groq = { key: 'test-secondary', model: 'secondary', url: 'https://secondary.test', rates: { input: 2, output: 4 } };
    });
    afterEach(() => {
        [config.apis.openRouter, config.apis.groq] = saved;
        vi.unstubAllGlobals();
    });

    it('fails over on structurally invalid output and accounts for both responses', async () => {
        const transport = vi.fn()
            .mockResolvedValueOnce(reply('actual-primary', '{"refinedText":42}', { prompt_tokens: 200, completion_tokens: 40, cost: 0.003 }))
            .mockResolvedValueOnce(reply('secondary', '{"refinedText":"Valid answer"}', { prompt_tokens: 100, completion_tokens: 25 }));
        vi.stubGlobal('fetch', transport);
        const result = await request();
        expect(result.aiUsage).toMatchObject({
            inputTokens: 300, outputTokens: 65, reportedUsd: 0.003, estimatedUsd: 0.0003, unknownCostAttempts: 0,
            attempts: [{ model: 'actual-primary', outcome: 'invalid_output' }, { model: 'secondary', outcome: 'accepted' }],
        });
        expect(JSON.stringify(result.aiUsage)).not.toMatch(/SYNTHETIC PRIVATE DRAFT|test-primary|Valid answer/);
        expect(JSON.parse(transport.mock.calls[0][1].body).max_tokens).toBe(4096);
    });

    it('fails over immediately on rate limits and refuses truncated completions', async () => {
        const transport = vi.fn()
            .mockResolvedValueOnce(new globalThis.Response('quota', { status: 429, headers: { 'retry-after': '120' } }))
            .mockResolvedValueOnce(reply('secondary', '{"refinedText":"Valid answer"}', {}, 'length'));
        vi.stubGlobal('fetch', transport);
        await expect(request()).rejects.toThrow('invalid_output');
        expect(transport).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['<p>Fixture with <a href="https://example.test/">one citation</a> and 25 kg.</p>', true],
        ['The report said “We utilize 25 kg.”\nDelivery takes 3 days.', false],
    ])('sends the editorial skill and preserves the source on outage for %s', async (text, preserveHtml) => {
        const transport = vi.fn(async () => new globalThis.Response('unavailable', { status: 503 }));
        vi.stubGlobal('fetch', transport);
        const { humanizeContent } = require('../../src/services/humanizerService');
        const result = await humanizeContent({ text, preserveHtml });
        for (const [, options] of transport.mock.calls) {
            const system = JSON.parse(options.body).messages.find(message => message.role === 'system');
            expect(system.content).toContain('Copy direct quotations exactly');
            expect(system.content).toContain('Match each amount to its subject');
            expect(system.content).not.toMatch(/burstiness|Cut ALL em dashes|NEVER use these/);
        }
        expect(result.summary).toContain('unavailable');
        expect(result.changes || []).toEqual([]);
        expect(result.refinedText).toBe(text);
        expect(result.localFallback).toBe(true);
        expect(result.aiUsage.unknownCostAttempts).toBe(2);
        expect(result.aiUsage.reportedUsd).toBeNull();
        expect(transport).toHaveBeenCalledTimes(2);
    });

    it('records genuine zero and leaves missing rates or token counts unknown', () => {
        expect(accounting({ cost: 0 })).toMatchObject({ reportedUsd: 0, estimatedUsd: null });
        expect(accounting({ prompt_tokens: 12, completion_tokens: 6 }, { input: 1 })).toMatchObject({ reportedUsd: null, estimatedUsd: null });
    });

    it('shares the attempt budget across stages and keeps concurrent traces isolated', async () => {
        const transport = vi.fn(async () => reply('primary', '{"ok":true}', { cost: 0 }));
        vi.stubGlobal('fetch', transport);
        const [many, single] = await Promise.all([
            runAiWorkflow('many', async () => {
                for (let index = 0; index < 8; index++) await resilientLlmRequest({ prompt: 'test' });
                await expect(resilientLlmRequest({ prompt: 'test' })).rejects.toThrow('budget exhausted');
            }),
            runAiWorkflow('single', async () => ({ value: await resilientLlmRequest({ prompt: 'separate' }) })),
        ]);
        expect(many.aiUsage.attempts).toHaveLength(8);
        expect(single.aiUsage.attempts).toHaveLength(1);
        expect(transport).toHaveBeenCalledTimes(9);
    });
});
