window.renderAiUsage = (id, usage) => {
    const element = document.getElementById(id);
    if (!element) return;
    if (!usage?.attempts.length) {
        element.textContent = usage ? 'No provider requests were made.' : '';
        return;
    }

    const attempts = usage.attempts.map(attempt =>
        `${attempt.provider} ${attempt.model} · ${attempt.stage.replaceAll('-', ' ')} · ${attempt.outcome.replaceAll('_', ' ')}`
    );
    const money = value => '$' + value.toLocaleString('en-US', { maximumFractionDigits: 9 });
    const costs = [];
    if (usage.reportedUsd != null) costs.push('Provider-reported cost ' + money(usage.reportedUsd));
    if (usage.estimatedUsd != null) costs.push('Estimated cost ' + money(usage.estimatedUsd));
    if (usage.unknownCostAttempts) costs.push(`Cost unavailable for ${usage.unknownCostAttempts} of ${usage.attempts.length} attempts`);
    if (usage.inputTokens != null && usage.outputTokens != null) {
        costs.push(`Reported tokens ${usage.inputTokens} input / ${usage.outputTokens} output`);
    }

    const summary = document.createElement('summary');
    summary.textContent = 'AI providers and usage';
    const details = document.createElement('details');
    details.append(summary);
    const cost = document.createElement('p');
    cost.textContent = costs.join(' · ');
    details.append(cost);

    const list = document.createElement('ul');
    for (const attempt of attempts) {
        const item = document.createElement('li');
        item.textContent = attempt;
        list.append(item);
    }
    details.append(list);
    element.replaceChildren(details);
};
