const { AsyncLocalStorage } = require('node:async_hooks');

const workflow = new AsyncLocalStorage();
const MAX_ATTEMPTS = 8;
const DEADLINE_MS = 60000;

function nonnegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function accounting(usage, rates) {
    const inputTokens = nonnegative(usage?.prompt_tokens);
    const outputTokens = nonnegative(usage?.completion_tokens);
    const reportedUsd = nonnegative(usage?.cost);
    const inputRate = nonnegative(rates?.input);
    const outputRate = nonnegative(rates?.output);
    const estimatedUsd = reportedUsd === null && inputTokens !== null && outputTokens !== null &&
        inputRate !== null && outputRate !== null
        ? (inputTokens * inputRate + outputTokens * outputRate) / 1000000 : null;
    return { inputTokens, outputTokens, reportedUsd, estimatedUsd };
}

async function runAiWorkflow(operation, run) {
    const scope = { operation, attempts: [], deadline: Date.now() + DEADLINE_MS };
    const result = await workflow.run(scope, run);
    const totals = key => {
        const values = scope.attempts.map(attempt => attempt[key]).filter(value => value !== null && value !== undefined);
        return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
    };
    return {
        ...result,
        aiUsage: {
            operation,
            attempts: scope.attempts,
            inputTokens: totals('inputTokens'),
            outputTokens: totals('outputTokens'),
            reportedUsd: totals('reportedUsd'),
            estimatedUsd: totals('estimatedUsd'),
            unknownCostAttempts: scope.attempts.filter(attempt => typeof attempt.reportedUsd !== 'number' && typeof attempt.estimatedUsd !== 'number').length,
        },
    };
}

function availableTime(scope) {
    return scope && scope.attempts.length >= MAX_ATTEMPTS ? 0 : scope ? scope.deadline - Date.now() : Infinity;
}

module.exports = { workflow, accounting, availableTime, runAiWorkflow };
