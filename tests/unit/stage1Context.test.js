const { classifyGap, compareSearchContext, GAP_COMPARISON_WINDOW_MS } = require('../../src/utils/competitorGap');
const { selectTopCompetitor, observationContext } = require('../../src/services/competitorGapService');

const nowIso = () => new Date().toISOString();
const daysAgoIso = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();
const fullCtx = (overrides = {}) => ({
    location: 'India',
    language: 'en',
    device: 'desktop',
    engine: 'google',
    depth: 50,
    provider: 'serper',
    ...overrides,
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('search-context compatibility is three-state', () => {
    it('reports unknown when either side carries no recorded context', () => {
        expect(compareSearchContext(null, fullCtx()).status).toBe('unknown');
        expect(compareSearchContext(fullCtx(), null).status).toBe('unknown');
        expect(compareSearchContext(null, null).status).toBe('unknown');
    });

    it('reports unknown when device is unconstrained, even when other fields match', () => {
        const result = compareSearchContext(fullCtx({ device: null }), fullCtx({ device: null }));
        expect(result.status).toBe('unknown');
        expect(result.reason).toMatch(/device/i);
    });

    it('reports unknown when providers differ because their result sets can differ', () => {
        const result = compareSearchContext(fullCtx(), fullCtx({ provider: 'google_cse' }));
        expect(result.status).toBe('unknown');
        expect(result.reason).toMatch(/provider/i);
    });

    it('allows observed-position comparisons across different depths with a clear limitation', () => {
        const result = compareSearchContext(fullCtx({ depth: 50 }), fullCtx({ depth: 10 }));
        expect(result.status).toBe('compatible');
        expect(result.limitations.join(' ')).toMatch(/depths differ/i);
        expect(result.limitations.join(' ')).toMatch(/do not infer absence/i);
    });

    it('reports incompatible per field for location, language and engine', () => {
        expect(compareSearchContext(fullCtx(), fullCtx({ location: 'USA' })).status).toBe('incompatible');
        expect(compareSearchContext(fullCtx(), fullCtx({ language: 'de' })).status).toBe('incompatible');
        expect(compareSearchContext(fullCtx(), fullCtx({ engine: 'bing' })).status).toBe('incompatible');
        const reason = compareSearchContext(fullCtx(), fullCtx({ location: 'USA' })).reason;
        expect(reason).toMatch(/location/i);
    });

    it('treats unknown single fields as unverifiable, not mismatched', () => {
        // Competitor location recorded, keyword location missing: unknown.
        expect(compareSearchContext({ ...fullCtx(), location: null }, fullCtx()).status).toBe('unknown');
    });

    it('reports incompatible when device is known-different on both sides', () => {
        const result = compareSearchContext(fullCtx({ device: 'desktop' }), fullCtx({ device: 'mobile' }));
        expect(result.status).toBe('incompatible');
        expect(result.reason).toMatch(/device/i);
    });

    it('derives null for fully empty context rows (legacy)', () => {
        expect(observationContext({ location: null, language: null, device: null, engine: null, depth: null, provider: null })).toBeNull();
        expect(observationContext(null)).toBeNull();
        expect(observationContext({ location: 'India', language: null, device: null, engine: null, depth: null, provider: null }))
            .toMatchObject({ location: 'India' });
    });
});

describe('gap classification with contexts', () => {
    it('never verifies a gap from unknown context, even for no-match + top-10', () => {
        const result = classifyGap(null, 3, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            depth: 50,
            clientContext: null,
            competitorContext: null,
        });
        expect(result.gapType).toBe('neutral');
        expect(result.substatus).toBe('unknown-context');
    });

    it('verifies missing only with known compatible context and known depth', () => {
        const result = classifyGap(null, 3, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx(),
            competitorContext: fullCtx({ depth: 20 }),
        });
        expect(result.gapType).toBe('missing');
        expect(result.evidence.depth).toBe(50);
    });

    it('requires a known client depth for no-match claims', () => {
        const result = classifyGap(null, 3, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx({ depth: null }),
            competitorContext: fullCtx({ depth: 20 }),
        });
        expect(result.substatus).toBe('unknown-context');
    });

    it('does not call a keyword missing when the client check did not reach the competitor position', () => {
        const result = classifyGap(null, 8, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx({ depth: 5 }),
            competitorContext: fullCtx({ depth: 50 }),
        });
        expect(result.gapType).toBe('neutral');
        expect(result.substatus).toBe('unknown-context');
        expect(result.limitations.join(' ')).toMatch(/Shared coverage/i);
    });

    it('does not call a keyword missing when competitor depth cannot support its recorded position', () => {
        const result = classifyGap(null, 8, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx({ depth: 50 }),
            competitorContext: fullCtx({ depth: 5 }),
        });
        expect(result.gapType).toBe('neutral');
        expect(result.substatus).toBe('unknown-context');
    });

    it('rejects observations further apart than the comparison window', () => {
        const result = classifyGap(12, 4, {
            clientStatus: 'observed',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: daysAgoIso(20),
            clientContext: fullCtx(),
            competitorContext: fullCtx(),
        });
        expect(result.gapType).toBe('neutral');
        expect(result.substatus).toBe('stale');
    });

    it('accepts observations close together inside the window', () => {
        const result = classifyGap(12, 4, {
            clientStatus: 'observed',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: daysAgoIso(3),
            clientContext: fullCtx(),
            competitorContext: fullCtx(),
        });
        expect(result.gapType).toBe('weak');
    });

    it('keeps failed collection distinct from valid no-match', () => {
        const failed = classifyGap(null, 2, {
            clientStatus: 'failed',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx(),
            competitorContext: fullCtx(),
        });
        expect(failed.gapType).toBe('neutral');
        expect(failed.limitations.join(' ')).toMatch(/not evidence of absence/i);

        const noMatch = classifyGap(null, 2, {
            clientStatus: 'no_match',
            competitorStatus: 'observed',
            clientCheckedAt: nowIso(),
            competitorCheckedAt: nowIso(),
            clientContext: fullCtx(),
            competitorContext: fullCtx({ depth: 20 }),
        });
        expect(noMatch.gapType).toBe('missing');
    });

    it('exposes the comparison window constant (14 days)', () => {
        expect(GAP_COMPARISON_WINDOW_MS).toBe(14 * 24 * 60 * 60 * 1000);
    });
});

describe('comparable-first competitor selection', () => {
    const rows = (list) => list.map(([domain, rank, ctx]) => ({
        domain, rank_position: rank, url: `https://${domain}/x`, description: '',
        discovered_at: nowIso(), project_id: 'p1', agency_id: 'a1', ...ctx,
    }));
    const india = { location: 'India', language: 'en', device: 'desktop', engine: 'google', depth: 20, provider: 'serper' };

    it('prefers a lower-ranked compatible observation over incompatible and unknown ones', () => {
        const candidates = rows([
            ['us-rival.test', 1, { ...india, location: 'USA' }],
            ['legacy.test', 2, { location: null, language: null, device: null, engine: null, depth: null, provider: null }],
            ['in-rival.test', 5, india],
        ]);
        const { top, compatibility } = selectTopCompetitor(candidates, { ...india, depth: 50, provider: 'serper' });
        expect(top.domain).toBe('in-rival.test');
        expect(compatibility.status).toBe('compatible');
    });

    it('falls back to unknown-context rows, never silently to incompatible ones', () => {
        const candidates = rows([
            ['us-rival.test', 1, { ...india, location: 'USA' }],
            ['legacy.test', 2, { location: null, language: null, device: null, engine: null, depth: null, provider: null }],
        ]);
        const { top, compatibility } = selectTopCompetitor(candidates, { ...india, depth: 50, provider: 'serper' });
        expect(top.domain).toBe('legacy.test');
        expect(compatibility.status).toBe('unknown');
    });

    it('reports unknown when nothing was observed', () => {
        expect(selectTopCompetitor([], fullCtx()).compatibility.status).toBe('unknown');
    });
});

describe('rank tracker records observation evidence', () => {
    vi.mock('../../src/config', () => ({
        rankTracking: { checkInterval: 86400, rateLimitDelay: 0, batchConcurrency: 2, rankDropThreshold: 5, rankImprovementThreshold: 10, alertWebhook: null, webhookTimeout: 5000 },
    }));
    vi.mock('../../src/utils/logger', () => ({
        createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
    }));

    const keywordService = require('../../src/services/keywordService');
    const { checkProjectRankings } = require('../../src/workers/rankTracker');

    const project = { project_id: 'p1', client_id: 'c1', agency_id: 'a1', domain: 'example.com', target_location: 'India' };
    const obsInserts = (db) => db.query.mock.calls
        .filter(([sql]) => String(sql).includes('rank_check_observations'))
        .map(([sql, params]) => ({ sql: String(sql), params }));

    it('logs observed outcomes with executed-request context', async () => {
        const db = { query: vi.fn() };
        vi.spyOn(keywordService, 'getSERPResults').mockResolvedValueOnce(
            Object.assign(
                [{ domain: 'example.com', position: 4, url: 'https://example.com/p' }],
                { searchContext: { location: 'India', language: 'en', device: null, engine: 'google', depth: 50, provider: 'serper' } },
            ),
        );
        db.query
            .mockResolvedValueOnce({ rows: [{ id: 7, keyword: 'ctx kw', location: 'India' }] })
            .mockResolvedValue({ rows: [] });
        await checkProjectRankings(db, 'p1', { project });
        const inserts = obsInserts(db);
        expect(inserts).toHaveLength(1);
        const params = inserts[0].params;
        // agency, client, project, keyword, domain, location, language, device,
        // engine, depth, provider, outcome, rank, url
        expect(params).toHaveLength(14);
        expect(params.slice(0, 12)).toEqual(['a1', 'c1', 'p1', 7, 'example.com', 'India', 'en', null, 'google', 50, 'serper', 'observed']);
        expect(params[12]).toBe(4);
    });

    it('logs valid no-match within the known depth instead of deleting silently', async () => {
        const db = { query: vi.fn() };
        vi.spyOn(keywordService, 'getSERPResults').mockResolvedValueOnce(
            Object.assign(
                [{ domain: 'other.test', position: 1, url: 'https://other.test/' }],
                { searchContext: { location: 'India', language: 'en', device: null, engine: 'google', depth: 50, provider: 'serper' } },
            ),
        );
        db.query
            .mockResolvedValueOnce({ rows: [{ id: 8, keyword: 'nomatch kw', location: 'India' }] })
            .mockResolvedValue({ rows: [] });
        await checkProjectRankings(db, 'p1', { project });
        const inserts = obsInserts(db);
        expect(inserts).toHaveLength(1);
        expect(inserts[0].params[11]).toBe('no_match');
        expect(inserts[0].params[12]).toBe(0);
        expect(inserts[0].params[9]).toBe(1);
    });

    it('logs failed collections distinctly from no-match', async () => {
        const db = { query: vi.fn() };
        vi.spyOn(keywordService, 'getSERPResults').mockRejectedValueOnce(new Error('SERP exploded'));
        db.query
            .mockResolvedValueOnce({ rows: [{ id: 9, keyword: 'fail kw', location: 'India' }] })
            .mockResolvedValue({ rows: [] });
        const result = await checkProjectRankings(db, 'p1', { project });
        expect(result.failed).toBe(1);
        const inserts = obsInserts(db);
        expect(inserts).toHaveLength(1);
        // agency, client, project, keyword, domain, location, error
        expect(inserts[0].params).toHaveLength(7);
        expect(inserts[0].sql).toMatch(/'failed'/);
        expect(inserts[0].params[5]).toBe('India');
        expect(String(inserts[0].params[6])).toMatch(/SERP exploded/);
    });
});
