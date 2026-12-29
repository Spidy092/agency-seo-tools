const { compareEditorialDrafts, editorialInstructions } = require('../../src/services/editorialReview');

describe('editorial factual difference fixtures', () => {
    it('keeps wording changes separate from unchanged checked values', () => {
        const source = 'In 2025, the team measured 25 kg. The report said “early results”. https://example.test/report';
        const draft = 'The report said “early results”. The team measured 25 kg in 2025. https://example.test/report';
        expect(compareEditorialDrafts(source, draft)).toEqual([]);
    });

    it('catches changed units, duplicate numbers, attribution links and quotation text', () => {
        const source = '<a href="https://example.test/report">Report</a>: 25 kg and 25 kg. “May improve”.';
        const draft = '<a href="https://example.test/other">Report</a>: 25 mg. “Will improve”.';
        expect(compareEditorialDrafts(source, draft)).toEqual([
            { type: 'links', removed: ['https://example.test/report'], added: ['https://example.test/other'] },
            { type: 'numbers', removed: ['25 kg', '25 kg'], added: ['25 mg'] },
            { type: 'quotations', removed: ['“May improve”'], added: ['“Will improve”'] },
            { type: 'qualifiers', removed: ['may'], added: ['will'] },
        ]);
    });

    it('checks currency and ISO dates and loads the project editorial skill', () => {
        expect(compareEditorialDrafts('Paid $200 on 2026-03-01.', 'Paid €200 on 2026-03-02.')).toEqual([
            { type: 'numbers', removed: ['$200', '2026-03-01'], added: ['€200', '2026-03-02'] },
        ]);
        expect(editorialInstructions).toContain('Preserve names, dates, numbers');
    });
});

it.each([
    ['Delivery takes 3 days.', 'Delivery takes 3 weeks.', 'numbers'],
    ['Sales increased by 12%.', 'Sales decreased by 12%.', 'directions'],
    ['A costs $20. B costs $50.', 'A costs $50. B costs $20.', 'number order'],
])('flags a possible claim change in %s', (before, after, type) => {
    expect(compareEditorialDrafts(before, after).some(item => item.type === type)).toBe(true);
});
