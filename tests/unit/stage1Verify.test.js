const axios = require('axios');
const db = require('../../src/db');
const keywordService = require('../../src/services/keywordService');
const { isSameSite, normalizeHostname } = require('../../src/utils/domainMatch');

const freshAt = () => new Date().toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

// NOTE: db.query is stubbed per-test via vi.spyOn (the service reads the live
// module object, so spies apply). restoreAllMocks in afterEach cleans up.
afterEach(() => {
    vi.restoreAllMocks();
});

describe('Finding 1 — legacy keyword cache provenance and freshness', () => {
    it('treats legacy unknown-provenance rows as untrusted with null metrics', () => {
        const assessed = keywordService.assessKeywordCacheTrust({
            search_volume: 5000,
            competition: 'high',
            cpc: '2.50',
            difficulty: 65,
            data_source: null,
            is_real: null,
            collected_at: freshAt(),
            updated_at: freshAt(),
        });
        expect(assessed.trusted).toBe(false);
        expect(assessed.provenance).toBe('unknown-provenance');
    });

    it('trusts fresh provider-reported metrics, preserving a genuine zero', () => {
        const assessed = keywordService.assessKeywordCacheTrust({
            search_volume: 0,
            competition: 'low',
            cpc: '0.00',
            difficulty: null,
            data_source: 'google_ads_keyword_planner',
            is_real: true,
            collected_at: freshAt(),
            updated_at: freshAt(),
        });
        expect(assessed.trusted).toBe(true);
        expect(assessed.stale).toBe(false);
        expect(assessed.volume).toBe(0);
    });

    it('marks trusted-but-old collections as stale rather than fresh', () => {
        const assessed = keywordService.assessKeywordCacheTrust({
            search_volume: 1200,
            competition: 'medium',
            cpc: '1.10',
            difficulty: null,
            data_source: 'google_ads_keyword_planner',
            is_real: true,
            collected_at: daysAgo(40),
            updated_at: daysAgo(40),
        });
        expect(assessed.trusted).toBe(true);
        expect(assessed.stale).toBe(true);
        expect(assessed.freshnessReason).toBe('stale');
    });

    it('never treats a fresh updated_at as collection time when collected_at is missing', () => {
        // Regression: bulk saves refresh updated_at, which previously laundered
        // stale rows as fresh. Without collected_at, freshness is unknown.
        const assessed = keywordService.assessKeywordCacheTrust({
            search_volume: 1200,
            competition: 'medium',
            cpc: '1.10',
            difficulty: null,
            data_source: 'google_ads_keyword_planner',
            is_real: true,
            collected_at: null,
            updated_at: freshAt(),
        });
        expect(assessed.trusted).toBe(true);
        expect(assessed.stale).toBe(true);
        expect(assessed.freshnessReason).toBe('unknown-collection-time');
        expect(assessed.collectedAt).toBeNull();
    });

    it('rejects malformed collection timestamps as never fresh', () => {
        for (const bad of ['invalid-date', 'not a time', '2026-13-99']) {
            const assessed = keywordService.assessKeywordCacheTrust({
                search_volume: 100,
                competition: 'low',
                cpc: '0.50',
                difficulty: null,
                data_source: 'google_ads',
                is_real: true,
                collected_at: bad,
                updated_at: freshAt(),
            });
            expect(assessed.stale).toBe(true);
            expect(assessed.freshnessReason).toBe('unknown-collection-time');
        }
    });

    it('rejects implausibly future collection dates but tolerates clock skew', () => {
        const skewOk = new Date(Date.now() + 60 * 1000).toISOString();
        expect(keywordService.assessCollectionFreshness(
            keywordService.parseCollectionTime(skewOk))).toMatchObject({ fresh: true });
        const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        expect(keywordService.assessCollectionFreshness(
            keywordService.parseCollectionTime(future))).toMatchObject({ fresh: false, reason: 'implausible-future-date' });
        expect(keywordService.assessCollectionFreshness(null)).toMatchObject({ fresh: false, reason: 'unknown-collection-time' });
    });

    it('honours freshness boundaries around the TTL', () => {
        const ttl = keywordService.KEYWORD_CACHE_TTL_MS;
        const justInside = Date.now() - ttl + 60 * 1000;
        const justOutside = Date.now() - ttl - 60 * 1000;
        expect(keywordService.assessCollectionFreshness(justInside).fresh).toBe(true);
        expect(keywordService.assessCollectionFreshness(justOutside)).toMatchObject({ fresh: false, reason: 'stale' });
    });

    it('getCachedKeyword surfaces nulls (not stored numbers) for unknown provenance', async () => {
        vi.spyOn(db, 'query').mockResolvedValueOnce({
            rows: [{ search_volume: 5000, competition: 'high', cpc: '2.50', difficulty: 65, data_source: null, is_real: null, collected_at: null, updated_at: freshAt() }],
        });
        const cached = await keywordService.getCachedKeyword('legacy keyword', 'India', db);
        expect(cached.trust).toBe('unknown-provenance');
        expect(cached.volume).toBeNull();
        expect(cached.difficulty).toBeNull();
    });

    it('getCachedKeyword returns fresh trusted values with their collection date', async () => {
        const at = freshAt();
        vi.spyOn(db, 'query').mockResolvedValueOnce({
            rows: [{ search_volume: 1200, competition: 'low', cpc: '0.42', difficulty: null, data_source: 'google_ads_keyword_planner', is_real: true, collected_at: at, updated_at: at }],
        });
        const cached = await keywordService.getCachedKeyword('fresh keyword', 'India', db);
        expect(cached.trust).toBe('trusted');
        expect(cached.volume).toBe(1200);
        expect(cached.collectedAt).toBe(new Date(at).toISOString());
    });

    it('estimateSearchVolume serves fresh trusted cache without provider calls', async () => {
        vi.spyOn(db, 'query').mockResolvedValueOnce({
            rows: [{ search_volume: 900, competition: 'low', cpc: '0.30', difficulty: null, data_source: 'google_ads_keyword_planner', is_real: true, collected_at: freshAt(), updated_at: freshAt() }],
        });
        const spy = vi.spyOn(axios, 'get');
        const result = await keywordService.estimateSearchVolume('fresh cached term', 'India');
        expect(result.volume).toBe(900);
        expect(result.source).toBe('database_cache');
        expect(spy).not.toHaveBeenCalled();
    });

    it('estimateSearchVolume preserves stale trusted observations when providers fail', async () => {
        const at = daysAgo(40);
        vi.spyOn(db, 'query').mockImplementation(async (sql) => {
            if (/^\s*SELECT/i.test(sql)) {
                return { rows: [{ search_volume: 700, competition: 'medium', cpc: '1.00', difficulty: null, data_source: 'google_ads_keyword_planner', is_real: true, collected_at: at, updated_at: at }] };
            }
            return { rows: [] };
        });
        vi.spyOn(axios, 'get').mockRejectedValue(new Error('network down'));
        const result = await keywordService.estimateSearchVolume('stale term', 'India');
        expect(result.volume).toBe(700);
        expect(result.trust).toBe('stale-trusted');
        expect(result.collectedAt).toBe(new Date(at).toISOString());
    });

    it('estimateSearchVolume returns unavailable (not legacy numbers) when cache is unknown and providers fail', async () => {
        vi.spyOn(db, 'query').mockImplementation(async (sql) => {
            if (/^\s*SELECT/i.test(sql)) {
                return { rows: [{ search_volume: 5000, competition: 'high', cpc: '2.50', difficulty: 65, data_source: null, is_real: null, updated_at: freshAt() }] };
            }
            return { rows: [] };
        });
        vi.spyOn(axios, 'get').mockRejectedValue(new Error('network down'));
        const result = await keywordService.estimateSearchVolume('legacy synthetic term', 'India');
        // Legacy synthetic numbers (5000/high/2.50/65) must never surface;
        // result carries null metrics regardless of which observed/unavailable
        // source label the failed provider path produced.
        expect(result.volume).toBeNull();
        expect(result.competition).toBeNull();
        expect(result.cpc).toBeNull();
        expect(result.difficulty).toBeNull();
        expect(['google_observed', 'unavailable']).toContain(result.source);
    });
});

describe('Finding 3 — exact hostname and permitted subdomain matching', () => {
    it('normalises www, case, paths and ports', () => {
        expect(normalizeHostname('https://WWW.Example.COM/some/page')).toBe('example.com');
        expect(normalizeHostname('example.com:443')).toBe('example.com');
    });

    it('matches the exact host and its subdomains', () => {
        expect(isSameSite('example.com', 'example.com')).toBe(true);
        expect(isSameSite('www.example.com', 'example.com')).toBe(true);
        expect(isSameSite('sub.example.com', 'example.com')).toBe(true);
        expect(isSameSite('deep.sub.example.com', 'example.com')).toBe(true);
    });

    it('rejects lookalike and suffix-trick domains', () => {
        expect(isSameSite('notexample.com', 'example.com')).toBe(false);
        expect(isSameSite('example.com.evil.test', 'example.com')).toBe(false);
        expect(isSameSite('examplexcom', 'example.com')).toBe(false);
        expect(isSameSite('', 'example.com')).toBe(false);
        expect(isSameSite('example.com', '')).toBe(false);
    });
});

describe('Finding 4 — OpenPageRank native scale and legacy values', () => {
    const config = require('../../src/config');
    const realKey = config.apis.openPageRank.key;

    beforeEach(() => { config.apis.openPageRank.key = 'test-key'; });
    afterEach(() => { config.apis.openPageRank.key = realKey; });

    it('returns unavailable without a provider key, never an invented score', async () => {
        config.apis.openPageRank.key = '';
        const opr = await keywordService.getOpenPageRank('any-domain.example');
        expect(opr.value).toBeNull();
        expect(opr.status).toBe('unavailable');
        expect(await keywordService.getDomainAuthority('any-domain.example')).toBeNull();
    });

    it('preserves the 0–10 decimal instead of manufacturing a 0–100 score', async () => {
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: { response: [{ status_code: 200, error: '', page_rank_integer: 8, page_rank_decimal: 7.63, rank: '40', domain: 'apple.com' }] },
        });
        const opr = await keywordService.getOpenPageRank('apple.com');
        expect(opr.value).toBe(7.63);
        expect(opr.scale).toBe('opr_0_10');
        expect(opr.status).toBe('collected');
    });

    it('treats provider 404 (zero with no rank) as unavailable, not zero authority', async () => {
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: { response: [{ status_code: 404, error: 'Domain not found', page_rank_integer: 0, page_rank_decimal: 0, rank: null, domain: 'unknown.example' }] },
        });
        const opr = await keywordService.getOpenPageRank('unknown.example');
        expect(opr.value).toBeNull();
        expect(opr.status).toBe('unavailable');
    });

    it('preserves a genuine zero decimal when the provider returns a rank', async () => {
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: { response: [{ status_code: 200, error: '', page_rank_integer: 0, page_rank_decimal: 0, rank: '5000000', domain: 'tiny.example' }] },
        });
        const opr = await keywordService.getOpenPageRank('tiny.example');
        expect(opr.value).toBe(0);
        expect(opr.status).toBe('collected');
    });

    it('flags legacy 0–100 transforms and never mixes them silently', () => {
        expect(keywordService.describeAuthorityScale(70, null)).toMatchObject({ scale: 'legacy_0_100', legacy: true });
        expect(keywordService.describeAuthorityScale(7.5, 'opr_0_10')).toMatchObject({ legacy: false });
        expect(keywordService.describeAuthorityScale(null, null).scale).toBeNull();
    });

    it('resolves stored rows: native preferred, legacy flagged, default zero unavailable', () => {
        expect(keywordService.resolveStoredAuthority({ openpagerank_decimal: '6.41', domain_authority: 0 }))
            .toMatchObject({ openPageRank: 6.41, authorityScale: 'opr_0_10', authorityStatus: 'collected' });
        expect(keywordService.resolveStoredAuthority({ openpagerank_decimal: null, domain_authority: 70 }))
            .toMatchObject({ openPageRank: null, authorityScale: 'legacy_0_100', authorityStatus: 'legacy-unconverted' });
        expect(keywordService.resolveStoredAuthority({ openpagerank_decimal: null, domain_authority: 0 }))
            .toMatchObject({ openPageRank: null, authorityStatus: 'unavailable' });
    });
});
