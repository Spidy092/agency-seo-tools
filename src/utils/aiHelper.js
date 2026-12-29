const config = require('../config');
const { workflow, accounting, availableTime } = require('./aiWorkflow');
const { createLogger } = require('./logger');

const log = createLogger('ai-helper');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Clean and parse JSON from LLM response content.
 */
function extractJson(content) {
    const trimmed = String(content || '').trim();

    try {
        return JSON.parse(trimmed);
    } catch {
        // Continue with fenced/embedded JSON extraction below.
    }

    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenced?.[1]) {
        return JSON.parse(fenced[1].trim());
    }

    const firstObject = trimmed.indexOf('{');
    const firstArray = trimmed.indexOf('[');
    const starts = [firstObject, firstArray].filter(index => index >= 0);
    if (!starts.length) {
        throw new Error('No JSON object or array found in AI response');
    }

    const start = Math.min(...starts);
    const open = trimmed[start];
    const close = open === '[' ? ']' : '}';
    const end = trimmed.lastIndexOf(close);
    if (end <= start) {
        throw new Error('Incomplete JSON found in AI response');
    }

    return JSON.parse(trimmed.slice(start, end + 1));
}

/**
 * Perform a resilient LLM chat completions request with retries, backoffs,
 * timeout controls, and automatic provider fallbacks (OpenRouter -> Groq).
 * 
 * @param {Object} params
 * @param {string} params.prompt - The user prompt.
 * @param {string} [params.systemPrompt] - Optional system prompt.
 * @param {boolean} [params.expectJson=true] - Whether the response is expected to be JSON.
 * @param {number} [params.timeoutMs=30000] - Timeout per attempt in milliseconds.
 * @param {number} [params.maxRetries=3] - Legacy attempt limit per provider outside editorial workflows.
 * @param {string[]} [params.providerOrder] - Optional provider order, e.g. ['OpenRouter'].
 * @param {boolean} [params.allowFallback=true] - Whether to try additional providers after the first configured provider.
 * @param {number} [params.maxTokens] - Optional response token limit.
 * @param {'low'|'medium'|'high'} [params.reasoningEffort] - Optional reasoning budget for providers that support it.
 * @param {Function} [params.validateOutput] - Validates parsed JSON before accepting a provider response.
 * @param {string} [params.stage] - Workflow stage recorded with usage metadata.
 */
async function resilientLlmRequest({ prompt, systemPrompt, expectJson = true, timeoutMs = 30000, maxRetries = 3, providerOrder, allowFallback = true, maxTokens, reasoningEffort, validateOutput, stage = 'generation' }) {
    const scope = workflow.getStore();
    const providers = [];

    const experiential = config.apis.experiential;
    if (experiential?.key) {
        if (experiential.url !== 'https://api.experientiallabs.ai/v1/chat/completions') {
            throw new Error('EXPLABS_URL must use the Experiential Chat Completions endpoint.');
        }
        providers.push({
            name: 'Experiential',
            url: experiential.url,
            model: experiential.model,
            headers: {
                Authorization: `Bearer ${experiential.key}`,
                'Content-Type': 'application/json',
            },
        });
    }

    // Existing OpenRouter and Groq configurations retain their relative order.
    if (config.apis.openRouter && config.apis.openRouter.key) {
        providers.push({
            name: 'OpenRouter',
            url: config.apis.openRouter.url,
            model: config.apis.openRouter.model,
            headers: {
                'Authorization': `Bearer ${config.apis.openRouter.key}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': process.env.APP_URL || `http://localhost:${config.server.port || 4000}`,
                'X-Title': 'Keyword Analyzer'
            }
        });
    }

    if (config.apis.groq && config.apis.groq.key) {
        providers.push({
            name: 'Groq',
            url: config.apis.groq.url,
            rates: config.apis.groq.rates,
            model: config.apis.groq.model,
            headers: {
                'Authorization': `Bearer ${config.apis.groq.key}`,
                'Content-Type': 'application/json'
            }
        });
    }

    let activeProviders = providers;

    if (Array.isArray(providerOrder) && providerOrder.length > 0) {
        const preferred = providerOrder.map(name => String(name).toLowerCase());
        activeProviders = providers
            .filter(provider => preferred.includes(provider.name.toLowerCase()))
            .sort((a, b) => preferred.indexOf(a.name.toLowerCase()) - preferred.indexOf(b.name.toLowerCase()));
    }

    if (!allowFallback) {
        activeProviders = activeProviders.slice(0, 1);
    }

    if (activeProviders.length === 0) {
        throw new Error('No AI providers configured. Set EXPLABS_API_KEY, OPENROUTER_API_KEY, or GROQ_API_KEY in the runtime environment.');
    }

    let lastError = 'unavailable';
    const messages = systemPrompt ? [{ role: 'system', content: systemPrompt }] : [];
    messages.push({ role: 'user', content: prompt });

    for (const provider of activeProviders) {
        const payload = { model: provider.model, messages };
        if (expectJson) payload.response_format = { type: 'json_object' };
        if (maxTokens > 0 || scope) payload.max_tokens = scope ? Math.min(maxTokens || 4096, 4096) : maxTokens;
        const configuredReasoning = reasoningEffort || config.apis.openRouter?.reasoningEffort;
        if (provider.name === 'OpenRouter' && ['low', 'medium', 'high'].includes(configuredReasoning)) {
            payload.reasoning = { effort: configuredReasoning };
        }

        const attempts = scope ? 1 : maxRetries;
        let compatibilityRetry = true;
        for (let index = 0; index < attempts; index++) {
            const remaining = availableTime(scope);
            if (remaining <= 0) throw new Error('AI request budget exhausted');
            const started = Date.now();
            const entry = { stage, provider: provider.name, model: provider.model, outcome: 'network_error' };
            scope?.attempts.push(entry);
            let retryDelay = 500 * 2 ** index;
            try {
                const response = await fetch(provider.url, {
                    method: 'POST',
                    redirect: 'error',
                    headers: provider.headers,
                    body: JSON.stringify(payload),
                    signal: globalThis.AbortSignal.timeout(Math.min(timeoutMs, remaining)),
                });
                entry.httpStatus = response.status;
                if (response.ok) {
                    entry.outcome = 'invalid_output';
                    const data = await response.json();
                    entry.model = typeof data.model === 'string' ? data.model : provider.model;
                    Object.assign(entry, accounting(data.usage, entry.model === provider.model ? provider.rates : null));
                    const choice = data.choices?.[0];
                    const content = choice?.message?.content;
                    if (typeof content === 'string' && content.trim() &&
                        !['length', 'content_filter'].includes(choice.finish_reason) &&
                        (!validateOutput || validateOutput(extractJson(content)))) {
                        entry.outcome = 'accepted';
                        return content;
                    }
                    break;
                }

                await response.body?.cancel();
                entry.outcome = response.status === 429 ? 'rate_limited' : 'http_error';
                if (response.status === 400 && compatibilityRetry && (payload.response_format || payload.reasoning)) {
                    compatibilityRetry = false;
                    delete payload.response_format;
                    delete payload.reasoning;
                    index--;
                    continue;
                }
                if (response.status !== 429 && response.status < 500) break;
                const retryAfter = response.headers?.get('retry-after');
                if (retryAfter) {
                    const seconds = Number(retryAfter);
                    const requestedDelay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
                    if (requestedDelay > 5000) break;
                    if (requestedDelay > 0) retryDelay = requestedDelay;
                }
            } catch (error) {
                if (error.name === 'TimeoutError' || error.name === 'AbortError') entry.outcome = 'timeout';
                if (entry.outcome === 'invalid_output') break;
            } finally {
                entry.durationMs = Date.now() - started;
                lastError = entry.outcome;
                if (entry.outcome !== 'accepted') log.warn({ provider: entry.provider, outcome: entry.outcome, status: entry.httpStatus }, 'AI request attempt failed');
            }
            if (index + 1 < attempts) await delay(retryDelay);
        }
    }

    throw new Error(`All AI providers failed (${lastError})`);
}

module.exports = {
    resilientLlmRequest,
    extractJson
};
