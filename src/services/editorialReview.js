const { load } = require('cheerio');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const editorialInstructions = readFileSync(
    join(__dirname, '../../skills/evidence-desk-editorial/SKILL.md'), 'utf8'
).split('---')[2].trim();

function extractReviewTokens(text) {
    const links = [];
    const html = load(text);
    html('a[href]').each((_index, link) => links.push(html(link).attr('href')));
    const plain = html.text().replace(/\s+/gu, ' ');
    const plainWithoutLinks = plain.replace(/https?:\/\/[^\s<>"”]+/giu, value => {
        links.push(value.replace(/[.,;!?]+$/u, ''));
        return ' ';
    });
    return {
        links,
        numbers: plainWithoutLinks.match(/(?:[$€£₹]\s*)?[+−-]?\d+(?:[.,:/-]\d+)*(?:\s?(?:%|kg\b|km\b|mg\b|ms\b|USD\b|EUR\b|INR\b|(?:day|week|month|year|hour|minute|second)s?\b))?/gu) || [],
        directions: plainWithoutLinks.toLowerCase().match(/\b(?:increas(?:e|es|ed|ing)|decreas(?:e|es|ed|ing)|rose|fell|grew|declined|doubled|halved)\b/gu) || [],
        quotations: plainWithoutLinks.match(/“[^”]+”|"[^"]+"/gu) || [],
        qualifiers: plainWithoutLinks.toLowerCase().match(/\b(?:may|might|could|must|will|cannot|not|never|always|approximately|about|at least|at most|up to)\b/gu) || [],
    };
}

function difference(values, baseline) {
    const remaining = new Map();
    for (const value of baseline) remaining.set(value, (remaining.get(value) || 0) + 1);
    return values.filter(value => {
        const count = remaining.get(value) || 0;
        if (count) remaining.set(value, count - 1);
        return !count;
    }).slice(0, 12);
}

function compareEditorialDrafts(source, draft) {
    const before = extractReviewTokens(source);
    const after = extractReviewTokens(draft);
    const findings = Object.keys(before).map(type => ({
        type,
        removed: difference(before[type], after[type]),
        added: difference(after[type], before[type]),
    })).filter(item => item.removed.length || item.added.length);

    // A number can move to a different claim even when every value survives.
    if (!findings.some(item => item.type === 'numbers') &&
        before.numbers.some((value, index) => value !== after.numbers[index])) {
        const order = values => values.filter(value => !/^(?:19|20)\d{2}$/.test(value));
        const left = order(before.numbers);
        const right = order(after.numbers);
        if (left.some((value, index) => value !== right[index])) {
            findings.push({ type: 'number order', removed: [left.join(' → ')], added: [right.join(' → ')] });
        }
    }
    return findings;
}

module.exports = { compareEditorialDrafts, editorialInstructions };
