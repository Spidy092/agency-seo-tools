const keywordService = require('../../src/services/keywordService');
const { checkProjectKeywordRanking } = require('../../src/workers/rankTracker');

const search = { language: 'en', engine: 'google', provider: 'serper', device: null, depth: 50 };
const project = { project_id: 'p1', client_id: 'c1', agency_id: 'a1', domain: 'example.com' };

it.each([
    ['shallow coverage', { depth: 10 }, search, false],
    ['different providers', {}, { ...search, provider: 'other' }, false],
    ['missing previous evidence', {}, null, false],
    ['comparable coverage', {}, search, true],
])('handles misses with %s', async (_name, override, prior, expectedAlert) => {
    const getResults = vi.spyOn(keywordService, 'getSERPResults').mockResolvedValue(
        Object.assign(Array.from({ length: 20 }, (_, index) => ({ domain: 'rival.test', position: index + 1 })), { searchContext: { ...search, ...override } })
    );
    const db = { query: vi.fn(async sql => {
        if (sql.includes('SELECT rank_position FROM')) return { rows: [{ rank_position: 15 }] };
        if (sql.includes('SELECT location, language')) return { rows: prior ? [{ ...prior, location: 'India' }] : [] };
        return { rows: [] };
    }) };
    try {
        const result = await checkProjectKeywordRanking(db, project, { id: 7, keyword: 'sample', location: 'India' });
        expect(result.changeDirection).toBe(expectedAlert ? 'lost' : 'unverified');
        const alert = db.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO alerts'));
        expect(Boolean(alert)).toBe(expectedAlert);
        expect(db.query.mock.calls.some(([sql]) => sql.includes('DELETE FROM domain_rankings'))).toBe(expectedAlert);
        if (alert) {
            expect(alert[1][7]).toContain('No match in checked results');
            expect(JSON.parse(alert[1][10]).searchContext).toMatchObject({ depth: 50, coveredDepth: 20, provider: 'serper' });
        }
        expect(db.query.mock.calls.some(([sql, values]) =>
            sql.includes('INSERT INTO rank_check_observations') && values.includes('no_match'))).toBe(true);
    } finally {
        getResults.mockRestore();
    }
});

it('leaves rankings untouched when the SERP service reports provider failure', async () => {
    const getResults = vi.spyOn(keywordService, 'getSERPResults').mockResolvedValue(
        Object.assign([], { searchContext: { ...search, provider: null } })
    );
    const db = { query: vi.fn() };
    try {
        await expect(checkProjectKeywordRanking(db, project, { id: 7, keyword: 'sample' }))
            .rejects.toThrow('No search provider returned results');
        expect(db.query).not.toHaveBeenCalled();
    } finally {
        getResults.mockRestore();
    }
});
