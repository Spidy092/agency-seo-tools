/**
 * Stage 1 SQL scoping proofs (explicit disposable test database).
 *
 * TEST CONFIGURATION POLICY (refuse unsafe setups):
 * - These tests run ONLY against an explicitly configured TEST_DATABASE_URL.
 * - If TEST_DATABASE_URL is unset, every test reports SKIPPED (never faked).
 * - If TEST_DATABASE_URL equals the ambient DATABASE_URL, the run is REFUSED
 *   (skipped with an explicit reason): the ambient URL might point at
 *   production, and no test may gamble on that.
 * - The target database name must contain "test" (disposable convention).
 * - All fixtures live in a unique dropped-afterwards schema; no production
 *   table is ever touched (table names are unqualified on purpose and the
 *   search_path is pinned to the scratch schema).
 *
 * Provision a disposable database, then run:
 *   TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/stage1_test \
 *     npx vitest run tests/integration/stage1SqlScoping.test.js
 */
const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const { getProjectGapMatrix, ProjectNotFoundError } = require('../../src/services/competitorGapService');
const keywordService = require('../../src/services/keywordService');
const { gatherReportData, readReportTaskProgress } = require('../../src/services/reportService');

const TEST_URL = process.env.TEST_DATABASE_URL || null;
const AMBIENT_URL = process.env.DATABASE_URL || null;

function configRefusalReason() {
    if (!TEST_URL) return 'TEST_DATABASE_URL is not set — refusing to fall back to ambient DATABASE_URL (see file header)';
    if (AMBIENT_URL && TEST_URL === AMBIENT_URL) return 'TEST_DATABASE_URL equals ambient DATABASE_URL — refusing to run against a possibly-production database';
    try {
        const name = new URL(TEST_URL).pathname.replace(/^\//, '');
        if (!/test/i.test(name)) return `target database "${name}" does not look disposable (name must contain "test")`;
    } catch {
        return 'TEST_DATABASE_URL is not a parseable Postgres URL';
    }
    return null;
}

const REFUSAL = configRefusalReason();

let pool = null;
let client = null;
let schema = null;
let legacySchema = null;
let dbReady = false;
const F = {};

const maybeSkip = (ctx) => { if (!dbReady) ctx.skip(); };
const isoDaysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

async function q(text, params = []) {
    return client.query(text, params);
}

const CTX = (overrides = {}) => ({
    location: 'India', language: 'en', device: 'desktop', engine: 'google', depth: 50, provider: 'serper', ...overrides,
});

beforeAll(async () => {
    if (REFUSAL) {
        console.warn(`[stage1-integration] SKIPPING all database tests: ${REFUSAL}`);
        return;
    }
    pool = new Pool({ connectionString: TEST_URL, connectionTimeoutMillis: 5000 });
    try {
        client = await pool.connect();
        await client.query('SELECT 1');
    } catch (err) {
        try { await pool.end(); } catch {}
        pool = null;
        throw err;
    }
    const suffix = `${process.pid}_${Date.now() % 1000000}`;
    schema = `stage1_verify_${suffix}`;
    legacySchema = `stage1_legacy_${suffix}`;
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`CREATE SCHEMA "${legacySchema}"`);
    await client.query(`SET search_path TO "${schema}"`);

    const ddl = (s) => [
        `CREATE TABLE ${s}.agencies (id UUID PRIMARY KEY, name TEXT)`,
        `CREATE TABLE ${s}.seo_clients (id UUID PRIMARY KEY, agency_id UUID, name TEXT, website_url TEXT, competitors TEXT)`,
        `CREATE TABLE ${s}.seo_projects (id UUID PRIMARY KEY, client_id UUID, name TEXT, project_type TEXT, target_location TEXT, goals TEXT, status TEXT, updated_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.markup_validations (id SERIAL PRIMARY KEY, project_id UUID, kind TEXT, findings JSONB, checked_at TIMESTAMPTZ DEFAULT NOW())`,
        `CREATE TABLE ${s}.seo_tasks (id SERIAL PRIMARY KEY, markup_validation_id INTEGER, project_id UUID, agency_id UUID)`,
        `CREATE TABLE ${s}.alerts (id SERIAL PRIMARY KEY, domain TEXT, keyword_id INTEGER, project_id UUID, created_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.technical_audits (id SERIAL PRIMARY KEY, site_url TEXT, agency_id UUID, pages JSONB, overall_score INTEGER, created_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.page_optimizations (id SERIAL PRIMARY KEY, url TEXT, agency_id UUID, keyword TEXT, location TEXT, my_score INTEGER, avg_competitor_score INTEGER, gaps JSONB, summary TEXT, created_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.seo_project_keywords (project_id UUID, keyword_id INTEGER, intent TEXT, priority_score INTEGER, created_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.domain_rankings (id SERIAL PRIMARY KEY, domain VARCHAR(255), keyword_id INTEGER, rank_position INTEGER DEFAULT 0, url TEXT, checked_at TIMESTAMP DEFAULT NOW(), agency_id UUID, client_id UUID, project_id UUID)`,
        `CREATE TABLE ${s}.rank_history (id SERIAL PRIMARY KEY, domain VARCHAR(255), keyword_id INTEGER, rank_position INTEGER DEFAULT 0, previous_rank INTEGER DEFAULT 0, change_direction VARCHAR(10), checked_at TIMESTAMP DEFAULT NOW(), agency_id UUID, client_id UUID, project_id UUID)`,
    ];
    const migratedDdl = (s) => [
        ...ddl(s),
        `CREATE TABLE ${s}.keywords (id SERIAL PRIMARY KEY, keyword VARCHAR(500), location VARCHAR(255), search_volume INTEGER, competition VARCHAR(20), cpc DECIMAL(10,2), difficulty INTEGER, data_source TEXT, is_real BOOLEAN, collected_at TIMESTAMPTZ, updated_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.competitors (id SERIAL PRIMARY KEY, domain VARCHAR(255), keyword_id INTEGER, rank_position INTEGER DEFAULT 0, url TEXT, title TEXT, description TEXT, discovered_at TIMESTAMP DEFAULT NOW(), agency_id UUID, project_id UUID, location TEXT, language TEXT, device TEXT, engine TEXT, depth INTEGER, provider TEXT)`,
        `CREATE TABLE ${s}.rank_check_observations (id SERIAL PRIMARY KEY, agency_id UUID, client_id UUID, project_id UUID, keyword_id INTEGER, domain VARCHAR(255), location TEXT, language TEXT, device TEXT, engine TEXT, depth INTEGER, provider TEXT, outcome VARCHAR(20) DEFAULT 'observed', rank_position INTEGER DEFAULT 0, url TEXT, error_message TEXT, checked_at TIMESTAMPTZ DEFAULT NOW())`,
    ];
    const legacyDdl = (s) => [
        ...ddl(s),
        // Pre-migration shape: no provenance, context, or observation columns.
        `CREATE TABLE ${s}.keywords (id SERIAL PRIMARY KEY, keyword VARCHAR(500), location VARCHAR(255), search_volume INTEGER, competition VARCHAR(20), cpc DECIMAL(10,2), difficulty INTEGER, updated_at TIMESTAMP DEFAULT NOW())`,
        `CREATE TABLE ${s}.competitors (id SERIAL PRIMARY KEY, domain VARCHAR(255), keyword_id INTEGER, rank_position INTEGER DEFAULT 0, url TEXT, title TEXT, description TEXT, discovered_at TIMESTAMP DEFAULT NOW())`,
    ];
    for (const stmt of migratedDdl(`"${schema}"`)) await client.query(stmt);
    for (const stmt of legacyDdl(`"${legacySchema}"`)) await client.query(stmt);

    F.agencyA = randomUUID();
    F.agencyB = randomUUID();
    F.clientA = randomUUID();
    F.clientB = randomUUID();
    F.projectPA = randomUUID();
    F.projectPB = randomUUID();
    F.clientA2 = randomUUID();
    F.projectPA2 = randomUUID();
    await q(`INSERT INTO agencies (id, name) VALUES ($1, 'A'), ($2, 'B')`, [F.agencyA, F.agencyB]);
    await q(`INSERT INTO seo_clients (id, agency_id, name, website_url) VALUES ($1, $2, 'Client A', 'https://example.com'), ($3, $4, 'Client B', 'https://other-agency.test')`, [F.clientA, F.agencyA, F.clientB, F.agencyB]);
    await q(`INSERT INTO seo_projects (id, client_id, name) VALUES ($1, $2, 'Project PA'), ($3, $4, 'Project PB')`, [F.projectPA, F.clientA, F.projectPB, F.clientB]);
    await q(`INSERT INTO seo_clients (id, agency_id, name, website_url) VALUES ($1, $2, 'Client A2', 'https://second-client.test')`, [F.clientA2, F.agencyA]);
    await q(`INSERT INTO seo_projects (id, client_id, name) VALUES ($1, $2, 'Project PA2')`, [F.projectPA2, F.clientA2]);

    const now = new Date().toISOString();
    const addKeyword = async (kw, loc, vol, comp, cpc, diff, src, real, collected) => {
        const { rows } = await q(
            `INSERT INTO keywords (keyword, location, search_volume, competition, cpc, difficulty, data_source, is_real, collected_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [kw, loc, vol, comp, cpc, diff, src, real, collected]
        );
        return rows[0].id;
    };
    // Legacy synthetic row: big plausible numbers, unknown provenance.
    F.kAlpha = await addKeyword('stage1 alpha kw', 'India', 5000, 'high', '2.50', 65, null, null, null);
    F.kBeta = await addKeyword('stage1 beta kw', 'India', 1200, 'low', '0.42', null, 'google_ads_keyword_planner', true, now);
    F.kZero = await addKeyword('stage1 zero kw', 'India', 0, 'low', '0.00', null, 'google_ads_keyword_planner', true, now);
    F.kStale = await addKeyword('stage1 stale kw', 'India', 700, 'medium', '1.00', null, 'google_ads_keyword_planner', true, isoDaysAgo(40));
    // Trusted source but no collected_at (pre-collected_at migration write):
    // freshness unknown, never fresh.
    F.kNoCollected = await addKeyword('stage1 nocollected kw', 'India', 800, 'low', '0.30', null, 'google_ads_keyword_planner', true, null);
    for (const name of ['weak', 'missing', 'failed', 'never', 'legacyrank', 'stalerank', 'window', 'incompat', 'multi', 'decoy', 'match']) {
        F['k' + name[0].toUpperCase() + name.slice(1)] = await addKeyword(`stage1 ${name} kw`, 'India', null, null, null, null, null, null, now);
    }

    for (const kid of [F.kAlpha, F.kBeta, F.kZero, F.kStale, F.kNoCollected, F.kWeak, F.kMissing, F.kFailed, F.kNever, F.kLegacyrank, F.kStalerank, F.kWindow, F.kIncompat, F.kMulti, F.kDecoy, F.kMatch]) {
        await q(`INSERT INTO seo_project_keywords (project_id, keyword_id, intent) VALUES ($1, $2, 'commercial')`, [F.projectPA, kid]);
    }
    await q(`INSERT INTO seo_project_keywords (project_id, keyword_id, intent) VALUES ($1, $2, 'commercial')`, [F.projectPB, F.kAlpha]);
    await q(`INSERT INTO seo_project_keywords (project_id, keyword_id, intent) VALUES ($1, $2, 'commercial')`, [F.projectPA2, F.kAlpha]);

    const addObs = async (project, agency, kid, domain, outcome, rank, checked, ctx, error = null) => {
        await q(`INSERT INTO rank_check_observations
                 (agency_id, client_id, project_id, keyword_id, domain, location, language, device, engine, depth, provider, outcome, rank_position, url, error_message, checked_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
            [agency, project === F.projectPA ? F.clientA : F.clientB, project, kid, domain,
             ctx.location, ctx.language, ctx.device, ctx.engine, ctx.depth, ctx.provider,
             outcome, rank, rank > 0 ? `https://${domain}/p` : null, error, checked]);
    };
    const addRank = async (project, kid, domain, pos, checked) => {
        await q(`INSERT INTO domain_rankings (domain, keyword_id, rank_position, url, checked_at, agency_id, project_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`, [domain, kid, pos, `https://${domain}/p`, checked, project === F.projectPA ? F.agencyA : F.agencyB, project]);
    };
    const addComp = async (kid, domain, rank, ctx, agency, project, discovered) => {
        await q(`INSERT INTO competitors (domain, keyword_id, rank_position, url, description, discovered_at, location, language, device, engine, depth, provider, agency_id, project_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
            [domain, kid, rank, `https://${domain}/x`, `${domain} snippet`, discovered,
             ctx?.location ?? null, ctx?.language ?? null, ctx?.device ?? null, ctx?.engine ?? null, ctx?.depth ?? null, ctx?.provider ?? null,
             agency, project]);
    };

    // Verified weak: full compatible contexts on both sides.
    await addObs(F.projectPA, F.agencyA, F.kWeak, 'example.com', 'observed', 12, now, CTX());
    await addComp(F.kWeak, 'rival.test', 4, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    await addComp(F.kWeak, 'example.com', 2, CTX(), F.agencyA, F.projectPA, now); // self-match, excluded
    // Verified missing: valid no-match within known depth + compatible top-10.
    await addObs(F.projectPA, F.agencyA, F.kMissing, 'example.com', 'no_match', 0, now, CTX());
    await addComp(F.kMissing, 'rival.test', 3, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    // Failed collection stays distinct from no-match.
    await addObs(F.projectPA, F.agencyA, F.kFailed, 'example.com', 'failed', 0, now, { ...CTX(), provider: null }, 'SERP provider timeout');
    await addComp(F.kFailed, 'rival.test', 2, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    // kNever: no client rows at all; compatible competitor present.
    await addComp(F.kNever, 'rival.test', 2, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    // Legacy rank only: position preserved, context unknown → unavailable.
    await addRank(F.projectPA, F.kLegacyrank, 'example.com', 5, now);
    await addComp(F.kLegacyrank, 'rival.test', 2, null, F.agencyA, F.projectPA, now);
    // Stale observation (30 days) → stale, not classified.
    await addObs(F.projectPA, F.agencyA, F.kStalerank, 'example.com', 'observed', 3, isoDaysAgo(30), CTX());
    await addComp(F.kStalerank, 'rival.test', 2, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    // Outside the comparison window: client now, competitor 20 days ago.
    await addObs(F.projectPA, F.agencyA, F.kWindow, 'example.com', 'observed', 12, now, CTX());
    await addComp(F.kWindow, 'rival.test', 4, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, isoDaysAgo(20));
    // Incompatible market contexts.
    await addObs(F.projectPA, F.agencyA, F.kIncompat, 'example.com', 'observed', 12, now, CTX());
    await addComp(F.kIncompat, 'rival.test', 2, { ...CTX({ location: 'USA' }), depth: 20 }, F.agencyA, F.projectPA, now);
    // Multiple competitors: incompatible #1, unknown #2, compatible #5 → top is #5.
    await addObs(F.projectPA, F.agencyA, F.kMulti, 'example.com', 'observed', 12, now, CTX());
    await addComp(F.kMulti, 'us-rival.test', 1, { ...CTX({ location: 'USA' }), depth: 20 }, F.agencyA, F.projectPA, now);
    await addComp(F.kMulti, 'legacy.test', 2, null, null, null, now);
    await addComp(F.kMulti, 'in-rival.test', 5, { ...CTX(), depth: 20 }, F.agencyA, F.projectPA, now);
    // Hostname matching: decoys must never match; subdomain included.
    await addRank(F.projectPA, F.kMatch, 'notexample.com', 1, isoDaysAgo(10));
    await addRank(F.projectPA, F.kMatch, 'example.com.evil.test', 1, isoDaysAgo(9));
    await addRank(F.projectPA, F.kMatch, 'WWW.EXAMPLE.COM', 5, isoDaysAgo(8));
    await addRank(F.projectPA, F.kMatch, 'sub.example.com', 7, now);
    await addRank(F.projectPA, F.kDecoy, 'notexample.com', 2, now);
    // Agency B's own rows for the shared keyword — must not leak into PA.
    await addObs(F.projectPB, F.agencyB, F.kAlpha, 'other-agency.test', 'observed', 1, now, CTX());
    await addComp(F.kAlpha, 'sneaky.test', 4, { ...CTX(), depth: 20 }, F.agencyB, F.projectPB, now);
    await addComp(F.kAlpha, 'legacy-shared.test', 5, null, null, null, now);
    await addComp(F.kAlpha, 'second-client-rival.test', 1, CTX(), F.agencyA, F.projectPA2, now);
    await addRank(F.projectPA, F.kAlpha, 'example.com', 15, now);
    await addRank(F.projectPA2, F.kAlpha, 'example.com', 1, now);
    await q(`INSERT INTO rank_history (domain, keyword_id, rank_position, previous_rank, project_id) VALUES ('example.com', $1, 15, 20, $2), ('example.com', $1, 1, 90, $3)`, [F.kAlpha, F.projectPA, F.projectPA2]);
    await q(`INSERT INTO alerts (domain, keyword_id, project_id) VALUES ('example.com', $1, $2), ('example.com', $1, $3)`, [F.kAlpha, F.projectPA, F.projectPA2]);
    for (const url of ['https://example.com/page', 'https://notexample.com/page', 'https://example.com.evil.test/page']) {
        await q(`INSERT INTO technical_audits (site_url, agency_id) VALUES ($1, $2)`, [url, F.agencyA]);
        await q(`INSERT INTO page_optimizations (url, agency_id) VALUES ($1, $2)`, [url, F.agencyA]);
    }

    // Legacy-schema fixtures (pre-migration shape): one project + keyword + rank.
    F.legacyAgency = randomUUID();
    F.legacyClient = randomUUID();
    F.legacyProject = randomUUID();
    await client.query(`SET search_path TO "${legacySchema}"`);
    await client.query(`INSERT INTO agencies (id, name) VALUES ($1, 'L')`, [F.legacyAgency]);
    await client.query(`INSERT INTO seo_clients (id, agency_id, name, website_url) VALUES ($1, $2, 'Legacy', 'https://legacy.test')`, [F.legacyClient, F.legacyAgency]);
    await client.query(`INSERT INTO seo_projects (id, client_id, name) VALUES ($1, $2, 'Legacy P')`, [F.legacyProject, F.legacyClient]);
    const lkw = await client.query(
        `INSERT INTO keywords (keyword, location, search_volume, competition, cpc, difficulty, updated_at)
         VALUES ('legacy kw','India',5000,'high','2.50',65, NOW()) RETURNING id`);
    F.kLegacy = lkw.rows[0].id;
    await client.query(`INSERT INTO seo_project_keywords (project_id, keyword_id, intent) VALUES ($1, $2, 'commercial')`, [F.legacyProject, F.kLegacy]);
    await client.query(`INSERT INTO domain_rankings (domain, keyword_id, rank_position, checked_at, project_id) VALUES ('legacy.test',$1,4,NOW(),$2)`, [F.kLegacy, F.legacyProject]);
    await client.query(`INSERT INTO competitors (domain, keyword_id, rank_position, discovered_at) VALUES ('legacy-rival.test',$1,2,NOW())`, [F.kLegacy]);
    await client.query(`SET search_path TO "${schema}"`);

    dbReady = true;
}, 60000);

afterAll(async () => {
    if (client && schema) {
        try { await client.query(`DROP SCHEMA "${schema}" CASCADE`); } catch {}
        try { await client.query(`DROP SCHEMA "${legacySchema}" CASCADE`); } catch {}
    }
    try { client?.release(); } catch {}
    try { await pool?.end(); } catch {}
});

const dbLike = () => ({ query: (text, params) => client.query(text, params) });
const itemByKeyword = (matrix, kw) => matrix.gapKeywords.find((g) => g.keyword === kw);

describe('test-database configuration policy', () => {
    it('refuses unsafe configuration instead of touching ambient databases', () => {
        if (REFUSAL) {
            // Misconfigured: nothing may run. Every data test below skips via
            // maybeSkip, and no query is ever issued (pool was never created).
            expect(dbReady).toBe(false);
            expect(pool).toBeNull();
        } else {
            // Explicit disposable TEST_DATABASE_URL: the suite below runs for real.
            expect(dbReady).toBe(true);
        }
    });
});

describe('gap evidence from real scoped queries', () => {
    it('verifies weak only from comparable observations with contexts', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 weak kw');
        expect(item.gapType).toBe('weak');
        expect(item.compatibility).toBe('compatible');
        expect(item.evidence).toMatchObject({ clientRank: 12, competitorRank: 4 });
        expect(item.clientContext).toMatchObject({ location: 'India', language: 'en', engine: 'google' });
    });

    it('verifies missing only from a valid no-match within a known depth', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 missing kw');
        expect(item.clientStatus).toBe('no_match');
        expect(item.gapType).toBe('missing');
        expect(item.topCompetitorRank).toBe(3);
        expect(item.action).toMatch(/investigate/i);
        expect(item.limitations.join(' ')).toMatch(/FAQ/i);
    });

    it('keeps failed collection distinct from valid no-match', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 failed kw');
        expect(item.clientStatus).toBe('failed');
        expect(item.gapType).toBe('neutral');
        expect(item.gapType).not.toBe('missing');
    });

    it('never labels never-collected as missing, even with a top-10 competitor', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 never kw');
        expect(item.clientRank).toBeNull();
        expect(item.clientStatus).toBe('never_collected');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('unknown-context');
    });

    it('preserves legacy observations without presenting them as verifiable', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 legacyrank kw');
        expect(item.clientRank).toBe(5);
        expect(item.clientStatus).toBe('observed');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('unknown-context');
    });

    it('matches subdomains but rejects lookalike and suffix-trick domains', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 match kw');
        expect(item.clientRank).toBe(7);
        expect(item.substatus).toBe('unknown-context');
    });

    it('treats decoy-only rows as never collected, not as rank 2', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 decoy kw');
        expect(item.clientRank).toBeNull();
        expect(item.clientStatus).toBe('never_collected');
        expect(item.gapType).toBe('neutral');
    });

    it('reports stale observations instead of classifying them', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 stalerank kw');
        expect(item.clientStatus).toBe('stale');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('stale');
    });

    it('rejects observations outside the comparison window', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 window kw');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('stale');
    });

    it('reports incompatible market contexts as incomparable', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 incompat kw');
        expect(item.compatibility).toBe('incompatible');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('incomparable');
    });

    it('selects comparable competitors before higher-ranked incomparable ones', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 multi kw');
        expect(item.topCompetitorDomain).toBe('in-rival.test');
        expect(item.topCompetitorRank).toBe(5);
        expect(item.gapType).toBe('weak');
    });

    it('excludes other agencies discoveries but labels legacy shared rows', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const item = itemByKeyword(matrix, 'stage1 alpha kw');
        const domains = item.competitors.map((c) => c.domain);
        expect(domains).not.toContain('sneaky.test');
        expect(domains).toContain('legacy-shared.test');
        expect(item.competitors.find((c) => c.domain === 'legacy-shared.test').provenance).toBe('legacy-shared');
        expect(item.clientRank).toBe(15);
        expect(item.clientStatus).toBe('observed');
    });

    it('withholds untrusted synthetic volumes but preserves genuine zero', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        expect(itemByKeyword(matrix, 'stage1 alpha kw').searchVolume).toBeNull();
        expect(itemByKeyword(matrix, 'stage1 alpha kw').volumeProvenance).toBe('unknown-provenance');
        expect(itemByKeyword(matrix, 'stage1 beta kw').searchVolume).toBe(1200);
        expect(itemByKeyword(matrix, 'stage1 zero kw').searchVolume).toBe(0);
        const stale = itemByKeyword(matrix, 'stage1 stale kw');
        expect(stale.searchVolume).toBeNull();
        expect(stale.volumeProvenance).toBe('stale-withheld');
        const missingTime = itemByKeyword(matrix, 'stage1 nocollected kw');
        expect(missingTime.searchVolume).toBeNull();
        expect(missingTime.volumeProvenance).toBe('stale-withheld');
    });

    it('rejects cross-agency project access', async (ctx) => {
        maybeSkip(ctx);
        await expect(getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyB }))
            .rejects.toThrow(ProjectNotFoundError);
    });

    it('keeps project-specific discoveries separate for two clients in the same agency', async (ctx) => {
        maybeSkip(ctx);
        const first = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
        const second = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA2, agencyId: F.agencyA });
        const firstItem = itemByKeyword(first, 'stage1 alpha kw');
        const secondItem = itemByKeyword(second, 'stage1 alpha kw');
        expect(firstItem.competitors.map((c) => c.domain)).not.toContain('second-client-rival.test');
        expect(secondItem.competitors.map((c) => c.domain)).toContain('second-client-rival.test');
        expect(secondItem.clientRank).toBeNull();
        expect(second.project.clientDomain).toBe('second-client.test');
    });

    it('serves agency B only its own observations', async (ctx) => {
        maybeSkip(ctx);
        const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPB, agencyId: F.agencyB });
        const item = itemByKeyword(matrix, 'stage1 alpha kw');
        expect(item.clientRank).toBe(1);
        expect(item.gapType).toBe('winning');
        expect(item.competitors.map((c) => c.domain)).toContain('sneaky.test');
        expect(item.competitors.find((c) => c.domain === 'legacy-shared.test')?.provenance).toBe('legacy-shared');
    });

    it('runs against legacy-shape tables via migration fallbacks', async (ctx) => {
        maybeSkip(ctx);
        const legacyDb = { query: (text, params) => client.query(text, params) };
        // Point the service at the legacy schema for this call only.
        await client.query(`SET search_path TO "${legacySchema}"`);
        let matrix;
        try {
            matrix = await getProjectGapMatrix(legacyDb, { projectId: F.legacyProject, agencyId: F.legacyAgency });
        } finally {
            await client.query(`SET search_path TO "${schema}"`);
        }
        const item = matrix.gapKeywords.find((g) => g.keyword === 'legacy kw');
        // Legacy rows work end-to-end but never verify: unknown provenance +
        // unknown context surface as insufficient evidence, honestly labelled.
        expect(item.searchVolume).toBeNull();
        expect(item.volumeProvenance).toBe('unknown-provenance');
        expect(item.gapType).toBe('neutral');
        expect(item.substatus).toBe('unknown-context');
        expect(matrix.summary.unknownContextCount).toBeGreaterThan(0);
    });
});

describe('client report isolation against real rows', () => {
    it('withholds gap claims when the recorded device is unknown', async (ctx) => {
        maybeSkip(ctx);
        await q('BEGIN');
        try {
            await q('UPDATE rank_check_observations SET device = NULL WHERE project_id = $1 AND keyword_id = $2', [F.projectPA, F.kMissing]);
            const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
            const item = itemByKeyword(matrix, 'stage1 missing kw');
            expect(item.gapType).toBe('neutral');
            expect(item.compatibility).toBe('unknown');
        } finally {
            await q('ROLLBACK');
        }
    });

    it('withholds absence claims when client coverage stops before the competitor position', async (ctx) => {
        maybeSkip(ctx);
        await q('BEGIN');
        try {
            await q('UPDATE rank_check_observations SET depth = 2 WHERE project_id = $1 AND keyword_id = $2', [F.projectPA, F.kMissing]);
            const matrix = await getProjectGapMatrix(dbLike(), { projectId: F.projectPA, agencyId: F.agencyA });
            expect(itemByKeyword(matrix, 'stage1 missing kw').gapType).toBe('neutral');
        } finally {
            await q('ROLLBACK');
        }
    });

    it('rejects a client from another agency before gathering report sections', async (ctx) => {
        maybeSkip(ctx);
        await expect(gatherReportData(dbLike(), { clientId: F.clientA, agencyId: F.agencyB, includePageSpeed: false }))
            .rejects.toMatchObject({ statusCode: 404 });
    });

    it('uses only the selected client projects for rankings, history, alerts and competitors', async (ctx) => {
        maybeSkip(ctx);
        const data = await gatherReportData(dbLike(), { clientId: F.clientA, agencyId: F.agencyA, domain: 'second-client.test', includePageSpeed: false });
        expect(data.client.id).toBe(F.clientA);
        expect(data.reportDomain).toBe('example.com');
        expect(data.projects.map((p) => p.id)).toEqual([F.projectPA]);
        expect(data.rankings.find((r) => r.keyword === 'stage1 alpha kw').rank_position).toBe(15);
        expect(data.rankHistory.map((r) => r.new_rank)).toEqual([15]);
        expect(data.alerts).toHaveLength(1);
        expect(data.alerts[0].project_id).toBe(F.projectPA);
        expect(data.competitors.map((c) => c.domain)).not.toContain('second-client-rival.test');
        expect(data.competitors.map((c) => c.domain)).not.toContain('sneaky.test');
        expect(data.technicalAudits.map((a) => a.site_url)).toEqual(['https://example.com/page']);
        expect(data.pageOptimizations.map((p) => p.url)).toEqual(['https://example.com/page']);
    });
});

describe('keyword cache trust against real rows', () => {
    it('returns nulls for legacy synthetic rows via injected client', async (ctx) => {
        maybeSkip(ctx);
        const cached = await keywordService.getCachedKeyword('stage1 alpha kw', 'India', dbLike());
        expect(cached.trust).toBe('unknown-provenance');
        expect(cached.volume).toBeNull();
    });

    it('returns genuine zero with trusted provenance via injected client', async (ctx) => {
        maybeSkip(ctx);
        const cached = await keywordService.getCachedKeyword('stage1 zero kw', 'India', dbLike());
        expect(cached.trust).toBe('trusted');
        expect(cached.volume).toBe(0);
    });

    it('returns stale trusted rows with their collection date', async (ctx) => {
        maybeSkip(ctx);
        const cached = await keywordService.getCachedKeyword('stage1 stale kw', 'India', dbLike());
        expect(cached.trust).toBe('stale-trusted');
        expect(cached.volume).toBe(700);
        expect(new Date(cached.collectedAt).getTime()).toBeLessThan(Date.now() - 30 * 24 * 60 * 60 * 1000);
    });
});

it('scopes the project competitor endpoint by agency and client project', async (ctx) => {
    maybeSkip(ctx);
    const server = require('fastify')();
    server.addHook('onRequest', async request => {
        request.session = new Map([['userId', 'synthetic-owner']]);
        request._agencyContext = { userId: 'synthetic-owner', agencyId: F.agencyA, role: 'owner' };
    });
    await server.register(require('../../src/routes/projectDashboard'), { db: dbLike() });
    try {
        const list = id => server.inject('/api/projects/' + id + '/competitors');
        const project = await list(F.projectPA);
        expect(project.statusCode).toBe(200);
        const domains = project.json().competitors.map(row => row.domain);
        expect(domains).toContain('legacy-shared.test');
        expect(domains).not.toContain('sneaky.test');
        expect(domains).not.toContain('second-client-rival.test');
        const second = await list(F.projectPA2);
        expect(second.statusCode).toBe(200);
        expect(second.json().competitors.map(row => row.domain)).toContain('second-client-rival.test');
        expect((await list(F.projectPB)).statusCode).toBe(404);
    } finally {
        await server.close();
    }
});

it('limits approval to reviewers in the report agency and sharing to approved snapshots', async (ctx) => {
    maybeSkip(ctx);
    await q('BEGIN');
    const server = require('fastify')();
    const manager = randomUUID();
    try {
        await q(`CREATE TEMP TABLE seo_reports (
            id SERIAL PRIMARY KEY, agency_id UUID, approved_at TIMESTAMPTZ, approved_by UUID,
            share_token_hash TEXT, share_expires_at TIMESTAMPTZ, report_data JSONB
        ) ON COMMIT DROP`);
        const { rows: [report] } = await q(
            "INSERT INTO seo_reports (agency_id, report_data) VALUES ($1, '{\"value\":0}') RETURNING id",
            [F.agencyA]
        );
        server.addHook('onRequest', async request => {
            request.session = new Map([['userId', manager]]);
            request._agencyContext = {
                userId: manager,
                agencyId: request.headers['x-agency'] === 'foreign' ? F.agencyB : F.agencyA,
                role: request.headers['x-role'] || 'manager',
            };
        });
        await server.register(require('../../src/routes/reports'), { db: dbLike() });
        await server.register(require('../../src/routes/reportShare'), { db: dbLike() });
        const post = (action, headers) => server.inject({
            method: 'POST', url: '/api/reports/' + report.id + '/' + action, headers,
        });
        expect((await post('share')).statusCode).toBe(409);
        expect((await post('approve', { 'x-role': 'agent' })).statusCode).toBe(403);
        expect((await post('approve', { 'x-agency': 'foreign' })).statusCode).toBe(404);
        const approved = await post('approve');
        expect(approved.statusCode).toBe(200);
        expect((await post('approve')).json()).toEqual(approved.json());
        expect((await post('share', { 'x-role': 'agent' })).statusCode).toBe(403);
        expect((await post('share')).statusCode).toBe(200);
        expect((await q('SELECT approved_by, report_data FROM seo_reports WHERE id = $1', [report.id])).rows[0])
            .toEqual({ approved_by: manager, report_data: { value: 0 } });
    } finally {
        await server.close();
        await q('ROLLBACK');
    }
});

it('reports client task completion separately from coverage-aware verification', async (ctx) => {
    maybeSkip(ctx);
    await q('BEGIN');
    try {
        await q(`ALTER TABLE technical_audits
            ADD COLUMN client_id UUID, ADD COLUMN project_id UUID, ADD COLUMN comparison JSONB`);
        await q(`CREATE TEMP TABLE seo_tasks (
            client_id UUID, project_id UUID, agency_id UUID, status TEXT, finding_status TEXT, completed_at TIMESTAMPTZ,
            finding_checked_audit_id INTEGER, updated_at TIMESTAMPTZ DEFAULT NOW(),
            finding_checked_at TIMESTAMPTZ DEFAULT NOW()
        ) ON COMMIT DROP`);
        const { rows: [recheck] } = await q(
            `INSERT INTO technical_audits (site_url, agency_id, client_id, project_id, comparison)
             VALUES ('https://example.com/verified', $1, $2, $3, '{"summary":{"unverifiedCount":0}}') RETURNING id`,
            [F.agencyA, F.clientA, F.projectPA]
        );
        await q(
            `INSERT INTO seo_tasks (client_id, project_id, status, finding_status, finding_checked_audit_id)
             VALUES ($1, $2, 'completed', NULL, NULL),
                    ($1, $2, 'todo', 'not_detected', $4),
                    ($1, $3, 'completed', 'not_detected', $4),
                    ($1, $2, 'todo', 'not_detected', NULL)`,
            [F.clientA, F.projectPA, F.projectPB, recheck.id]
        );
        await q("UPDATE seo_tasks SET completed_at = NOW() WHERE status = 'completed'");
        await q(`INSERT INTO seo_tasks (client_id, project_id, status, completed_at)
            VALUES ($1, $2, 'completed', NULL), ($1, $2, 'completed', NOW() - INTERVAL '31 days')`,
            [F.clientA, F.projectPA]);
        const progress = await readReportTaskProgress(dbLike(), F.clientA, F.agencyA, 30);
        expect(progress).toEqual({ completed: 1, legacy_completed: 1, verified: 1 });
        expect(await readReportTaskProgress(dbLike(), F.clientA, F.agencyB, 30))
            .toEqual({ completed: 0, legacy_completed: 0, verified: 0 });
    } finally {
        await q('ROLLBACK');
    }
});

it('creates one evidence-backed task per selected project, keyword, and task type', async (ctx) => {
    maybeSkip(ctx);
    await q('BEGIN');
    const server = require('fastify')();
    try {
        await q('ALTER TABLE seo_clients ADD COLUMN assigned_to UUID');
        await q(`CREATE TEMP TABLE seo_tasks (
            id SERIAL PRIMARY KEY, user_id UUID, agency_id UUID, client_id UUID, project_id UUID,
            title TEXT, description TEXT, category TEXT, research_keyword_id INTEGER,
            research_task_kind TEXT, research_evidence JSONB
        ) ON COMMIT DROP`);
        await q(`CREATE UNIQUE INDEX ON seo_tasks(project_id, research_keyword_id, research_task_kind)
                 WHERE research_keyword_id IS NOT NULL`);
        const userId = randomUUID();
        server.addHook('onRequest', async request => {
            request.session = new Map([['userId', userId]]);
            request._agencyContext = { userId, agencyId: F.agencyA, role: 'owner' };
        });
        await server.register(require('../../src/routes/tasks'), { db: dbLike() });
        const post = (projectId, keyword, kind) => server.inject({
            method: 'POST',
            url: '/api/projects/' + projectId + '/keywords/' + keyword + '/task',
            payload: { kind },
        });
        expect((await post(F.projectPB, F.kAlpha, 'research')).statusCode).toBe(404);
        const { rows: [unlinked] } = await q("INSERT INTO keywords (keyword, location) VALUES ('unlinked task fixture', 'India') RETURNING id");
        expect((await post(F.projectPA, unlinked.id, 'research')).statusCode).toBe(404);
        expect((await post(F.projectPA, F.kFailed, 'gap')).statusCode).toBe(409);
        const first = await post(F.projectPA, F.kMissing, 'research');
        expect(first.statusCode).toBe(200);
        const repeated = await post(F.projectPA, F.kMissing, 'research');
        expect(repeated.json().task.id).toBe(first.json().task.id);
        const gap = await post(F.projectPA, F.kMissing, 'gap');
        expect(gap.statusCode).toBe(200);
        const { rows } = await q('SELECT research_task_kind, research_evidence FROM seo_tasks ORDER BY id');
        expect(rows).toHaveLength(2);
        expect(rows[1]).toMatchObject({
            research_task_kind: 'gap',
            research_evidence: { topCompetitorDomain: 'rival.test', gapType: 'missing' },
        });
    } finally {
        await server.close();
        await q('ROLLBACK');
    }
});

it('reconciles performance with source rows from the configured properties and exact windows', async (ctx) => {
    maybeSkip(ctx);
    await q('BEGIN');
    try {
        await q('ALTER TABLE seo_clients ADD COLUMN gsc_site_url TEXT, ADD COLUMN ga4_property_id TEXT');
        await q("UPDATE seo_clients SET gsc_site_url = 'sc-domain:example.com', ga4_property_id = 'properties/123' WHERE id = $1", [F.clientA]);
        await q(`CREATE TEMP TABLE gsc_search_analytics (
            client_id UUID, agency_id UUID, site_url TEXT, date_start DATE, date_end DATE,
            dimension_type TEXT, page TEXT, normalized_url TEXT, query TEXT, clicks INT, impressions INT,
            position NUMERIC, created_at TIMESTAMPTZ DEFAULT NOW()
        ) ON COMMIT DROP`);
        await q(`CREATE TEMP TABLE ga4_page_analytics (
            client_id UUID, agency_id UUID, property_id TEXT, date_start DATE, date_end DATE,
            page_url TEXT, normalized_url TEXT, views INT, created_at TIMESTAMPTZ DEFAULT NOW()
        ) ON COMMIT DROP`);
        await q(`INSERT INTO gsc_search_analytics VALUES
            ($1,$2,'sc-domain:example.com','2026-11-01','2026-11-30','page','https://example.com/a','example.com/a',NULL,10,1000,10,NOW()),
            ($1,$2,'sc-domain:example.com','2026-11-01','2026-11-30','page','https://example.com/a/','example.com/a',NULL,5,500,13,NOW()),
            ($1,$2,'sc-domain:example.com','2026-11-01','2026-11-23','page','https://example.com/a','example.com/a',NULL,700,900,1,NOW()),
            ($1,$2,'sc-domain:other.test','2026-11-01','2026-12-01','page','https://example.com/a','example.com/a',NULL,999,999,1,NOW()),
            ($1,$2,'sc-domain:example.com','2026-11-01','2026-11-30','query_page','https://example.com/a','example.com/a','term',3,120,10,NOW())`,
            [F.clientA, F.agencyA]);
        await q(`INSERT INTO ga4_page_analytics VALUES
            ($1,$2,'123','2026-11-02','2026-11-29','https://example.com/a','example.com/a',12,NOW()),
            ($1,$2,'123','2026-11-02','2026-11-29','https://example.com/a','example.com/a',8,NOW()),
            ($1,$2,'123','2026-11-02','2026-11-29','https://example.com/b','example.com/b',0,NOW()),
            ($1,$2,'999','2026-11-02','2026-11-30','https://example.com/a','example.com/a',900,NOW())`,
            [F.clientA, F.agencyA]);
        const service = require('../../src/services/seoPerformanceService');
        const overview = await service.getOverview(dbLike(), F.clientA);
        expect(overview).toMatchObject({
            clicks: 15, impressions: 1500, ctrPct: 1, views: 20, sessions: null, conversions: null,
            gscWindow: { property: 'sc-domain:example.com', end: '2026-11-30' },
            ga4Window: { property: '123', end: '2026-11-29' },
        });
        const pages = await service.getPagePerformance(dbLike(), F.clientA);
        expect(pages[0]).toMatchObject({ clicks: 15, avgPosition: 11, views: 20, insightType: 'high_impressions_low_ctr' });
        expect(pages[1]).toMatchObject({ clicks: null, views: 0 });
        expect(await service.getKeywordPagePerformance(dbLike(), F.clientA)).toEqual([
            expect.objectContaining({ keyword: 'term', clicks: 3, impressions: 120 }),
        ]);
    } finally {
        await q('ROLLBACK');
    }
});

it('restricts assignment to eligible members and records completion transitions', async (ctx) => {
    maybeSkip(ctx);
    const { findTaskProject, listTaskAssignees } = require('../../src/services/projectTaskWorkflow');
    const { updateTask } = require('../../src/services/taskService');
    const owner = randomUUID();
    const eligible = randomUUID();
    const wrongClient = randomUUID();
    const outsider = randomUUID();
    const id = randomUUID();
    const context = { agencyId: F.agencyA, userId: owner, role: 'owner' };
    await q('BEGIN');
    try {
        await q('ALTER TABLE seo_clients ADD COLUMN assigned_to UUID');
        await q('UPDATE seo_clients SET assigned_to = $1 WHERE id = $2', [eligible, F.clientA]);
        await q('CREATE TEMP TABLE users (id UUID, email TEXT) ON COMMIT DROP');
        await q('CREATE TEMP TABLE agency_members (agency_id UUID, user_id UUID, role TEXT) ON COMMIT DROP');
        await q("INSERT INTO users VALUES ($1,'owner@fixture.test'), ($2,'eligible@fixture.test'), ($3,'other@fixture.test'), ($4,'outsider@fixture.test')", [owner, eligible, wrongClient, outsider]);
        await q("INSERT INTO agency_members VALUES ($1,$3,'owner'), ($1,$4,'agent'), ($1,$5,'agent'), ($2,$6,'agent')", [F.agencyA, F.agencyB, owner, eligible, wrongClient, outsider]);
        await q(`CREATE TEMP TABLE seo_tasks (id UUID, agency_id UUID, project_id UUID, assigned_to UUID,
            status TEXT, completed_at TIMESTAMPTZ, completed_by UUID, updated_at TIMESTAMPTZ) ON COMMIT DROP`);
        await q("INSERT INTO seo_tasks (id, agency_id, project_id, status) VALUES ($1,$2,$3,'todo')", [id, F.agencyA, F.projectPA]);
        const runner = dbLike();
        const project = await findTaskProject(runner, F.projectPA, context);
        expect((await listTaskAssignees(runner, project, context)).map(row => row.id)).toEqual([eligible, owner]);
        expect(await findTaskProject(runner, F.projectPA, { ...context, role: 'agent', userId: wrongClient })).toBeUndefined();
        expect(await updateTask(id, { assigned_to: outsider }, context, runner)).toBeNull();
        const done = await updateTask(id, { assigned_to: eligible, status: 'completed' }, context, runner);
        expect(done).toMatchObject({ assigned_to: eligible, completed_by: owner, completed_at: expect.any(Date) });
        const replay = await updateTask(id, { status: 'completed' }, context, runner);
        expect(replay.completed_at).toEqual(done.completed_at);
        expect(await updateTask(id, { status: 'todo' }, context, runner)).toMatchObject({ completed_at: null, completed_by: null });
    } finally {
        await q('ROLLBACK');
    }
});

it('recovers a scheduled draft after retry and expired lease, committing its report once', async (ctx) => {
    maybeSkip(ctx);
    const { checkAndSendDueReports } = require('../../src/workers/scheduledReports');
    const runner = { ...dbLike(), getClient: async () => ({ ...dbLike(), release() {} }) };
    const due = new Date(Date.now() - 60000);
    await q(`CREATE TEMP TABLE scheduled_reports (
        id INTEGER PRIMARY KEY, is_active BOOLEAN DEFAULT TRUE, run_state TEXT DEFAULT 'ready',
        next_run_at TIMESTAMPTZ, retry_at TIMESTAMPTZ, lease_until TIMESTAMPTZ, lease_token UUID,
        run_attempts INTEGER DEFAULT 0, last_error TEXT, last_run_at TIMESTAMPTZ, last_report_id INTEGER,
        frequency TEXT DEFAULT 'weekly', day_of_week INT DEFAULT 1, hour INT DEFAULT 8,
        agency_id UUID, client_id UUID, project_id UUID, title TEXT, domain TEXT, recipients JSONB, report_options JSONB
    )`);
    await q(`CREATE TEMP TABLE seo_reports (
        id SERIAL PRIMARY KEY, title TEXT, client_name TEXT, domain TEXT, period_days INTEGER,
        report_data JSONB, agency_id UUID, delivery_recipients JSONB, delivery_schedule_id INTEGER,
        source_client_id UUID, source_project_id UUID, server_snapshot BOOLEAN
    )`);
    try {
        await q(`INSERT INTO scheduled_reports (id, next_run_at, recipients, title)
            VALUES (1, $1, '["synthetic@example.test"]', 'Fixture report')`, [due]);
        const fail = vi.fn(async () => { throw new Error('synthetic outage'); });
        await checkAndSendDueReports(runner, fail);
        await checkAndSendDueReports(runner, fail);
        expect(fail).toHaveBeenCalledTimes(1);
        expect((await q('SELECT run_state, run_attempts, next_run_at FROM scheduled_reports')).rows[0]).toEqual({
            run_state: 'retrying', run_attempts: 1, next_run_at: due,
        });
        await q(`UPDATE scheduled_reports SET run_state='running', retry_at=NULL, lease_until=NOW()-INTERVAL '1 minute',
            lease_token=gen_random_uuid()`);
        const success = vi.fn(async () => ({ meta: { clientName: 'Fixture client', periodDays: 30 } }));
        await checkAndSendDueReports(runner, success);
        await checkAndSendDueReports(runner, success);
        expect(success).toHaveBeenCalledTimes(1);
        expect((await q('SELECT run_state, run_attempts, last_report_id FROM scheduled_reports')).rows[0]).toEqual({
            run_state: 'ready', run_attempts: 0, last_report_id: 1,
        });
        expect((await q('SELECT id FROM seo_reports')).rowCount).toBe(1);
    } finally {
        await q('DROP TABLE pg_temp.scheduled_reports, pg_temp.seo_reports');
    }
});
