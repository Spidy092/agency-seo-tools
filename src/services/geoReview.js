const engines = ['ChatGPT Search', 'Google AI Mode', 'Google AI Overviews', 'Bing Copilot', 'Perplexity', 'Gemini'];

function hostOf(value, website = false) {
    if (!value || /[\s\\]/.test(value)) throw new Error('Invalid URL');
    const url = new URL(website && !value.includes('://') ? 'https://' + value : value);
    const host = url.hostname.replace(/\.$/, '').replace(/^www\./, '');
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || !host.includes('.')) throw new Error('Invalid URL');
    return host;
}

function reviewAnswer({ engine, prompt, citations, mentioned }, website) {
    if (!engines.includes(engine) || !prompt.trim() || typeof mentioned !== 'boolean') throw new Error('Incomplete observation');
    const domain = hostOf(website, true);
    const sources = [...new Set(citations.map(url => hostOf(url.trim())))];
    return {
        engine, prompt: prompt.trim(), domain, sources, mentioned,
        cited: sources.some(host => host === domain || host.endsWith('.' + domain)),
        recordedAt: new Date().toISOString(),
    };
}

function questionPlan(keyword, location, questions = []) {
    const candidates = questions.filter(q => typeof q === 'string' && q.trim().endsWith('?') && q.length <= 500);
    return [...new Set([...candidates, 'What should I know about ' + keyword + '?',
        'How do I compare options for ' + keyword + (location ? ' in ' + location : '') + '?',
        'What evidence supports the main claims about ' + keyword + '?'])].slice(0, 5);
}

module.exports = { reviewAnswer, questionPlan, engines };
