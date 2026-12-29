const config = require('../../src/config');
const { resilientLlmRequest } = require('../../src/utils/aiHelper');
const { runAiWorkflow } = require('../../src/utils/aiWorkflow');

describe('Experiential AI provider', () => {
    const original = config.apis.experiential;
    const endpoint = 'https://api.experientiallabs.ai/v1/chat/completions';

    beforeEach(() => {
        config.apis.experiential = { url: endpoint, key: 'fixture-experiential-key', model: 'gpt-6-luna:free' };
    });

    afterEach(() => {
        config.apis.experiential = original;
        vi.unstubAllGlobals();
    });

    it('uses its own credential, model and usage accounting without OpenRouter parameters', async () => {
        const transport = vi.fn(async () => globalThis.Response.json({
            model: 'gpt-6-luna:free',
            choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0 },
        }));
        vi.stubGlobal('fetch', transport);
        const result = await runAiWorkflow('fixture', async () => ({
            value: await resilientLlmRequest({
                prompt: 'Return JSON with ok true.', validateOutput: value => value?.ok === true,
            }),
        }));
        expect(transport).toHaveBeenCalledTimes(1);
        const [url, options] = transport.mock.calls[0];
        expect(url).toBe(endpoint);
        expect(options.redirect).toBe('error');
        expect(options.headers.Authorization).toBe('Bearer fixture-experiential-key');
        const payload = JSON.parse(options.body);
        expect(payload.model).toBe('gpt-6-luna:free');
        expect(payload.reasoning).toBeUndefined();
        expect(result.aiUsage).toMatchObject({
            inputTokens: 10, outputTokens: 4, reportedUsd: 0,
            attempts: [{ provider: 'Experiential', outcome: 'accepted' }],
        });
    });

    it('rejects an endpoint that could receive the wrong credential', async () => {
        config.apis.experiential.url = 'https://other.example.test/v1/chat/completions';
        const transport = vi.fn();
        vi.stubGlobal('fetch', transport);
        await expect(resilientLlmRequest({ prompt: 'Fixture' })).rejects.toThrow('EXPLABS_URL');
        expect(transport).not.toHaveBeenCalled();
    });
});
