/**
 * 🏆 Competitor Analysis Routes
 */

const keywordService = require('../services/keywordService');
const { extractDomain } = require('../utils/domainUtils');
const { createLogger } = require('../utils/logger');
const { requireAgencyContext, assertProjectAccess } = require('../utils/authHelper');
const gapService = require('../services/competitorGapService');

const log = createLogger('routes:competitors');

async function competitorRoutes(fastify, options) {
    const { db } = options;

    // ─── Analyze Competitor Page ───
    fastify.post('/api/competitors/analyze', {
        schema: {
            body: {
                type: 'object',
                required: ['url', 'keyword'],
                properties: {
                    url: { type: 'string' },
                    keyword: { type: 'string' },
                    keywordId: { type: 'number' },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { url, keyword, keywordId } = request.body;

            try {
                if (keywordId) {
                    const access = await db.query(
                        `SELECT 1
                         FROM seo_project_keywords spk
                         JOIN seo_projects p ON p.id = spk.project_id
                         JOIN seo_clients c ON c.id = p.client_id
                         WHERE spk.keyword_id = $1 AND c.agency_id = $2
                         LIMIT 1`,
                        [keywordId, ctx.agencyId]
                    );
                    if (!access.rows.length) return reply.code(403).send({ error: 'Keyword not found or access denied' });
                }
                log.info({ url, keyword }, 'analyzing competitor page');

                // Analyze page content
                const pageAnalysis = await keywordService.analyzePageContent(url, keyword);

                // OpenPageRank on its native 0–10 scale; null when unavailable.
                // Legacy domain_authority INTEGER holds 0–100 transforms and is
                // left untouched here (never overwritten with manufactured values).
                const domain = extractDomain(url);
                const opr = await keywordService.getOpenPageRank(domain);

                // Store in database if keywordId provided
                if (keywordId) {
                    await db.query(
                        `INSERT INTO ranking_pages
                          (keyword_id, domain, url, word_count, keyword_count, keyword_density,
                           has_h1, has_meta_description, openpagerank_decimal, authority_scale,
                           authority_provider, authority_checked_at)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
                         ON CONFLICT (keyword_id, domain) DO UPDATE SET
                              url = $3,
                              word_count = $4,
                              keyword_count = $5,
                              keyword_density = $6,
                              has_h1 = $7,
                              has_meta_description = $8,
                              openpagerank_decimal = $9,
                              authority_scale = $10,
                              authority_provider = $11,
                              authority_checked_at = $12,
                              analyzed_at = NOW()`,
                        [
                            keywordId,
                            domain,
                            url,
                            pageAnalysis.wordCount,
                            pageAnalysis.keywordAnalysis.exactMatches,
                            pageAnalysis.keywordAnalysis.density,
                            pageAnalysis.seoElements.hasH1,
                            pageAnalysis.seoElements.hasMetaDescription,
                            opr.value,
                            opr.value === null ? null : opr.scale,
                            opr.value === null ? null : opr.provider,
                            opr.collectedAt,
                        ]
                    ).catch((storeErr) => log.warn({ err: storeErr.message }, 'ranking page authority store failed; analysis still returned'));
                }

                return {
                    success: true,
                    analysis: {
                        domain,
                        url,
                        domainAuthority: opr.value,
                        openPageRank: opr.value,
                        authorityScale: opr.scale,
                        authorityProvider: opr.provider,
                        authorityStatus: opr.status,
                        authorityCheckedAt: opr.collectedAt,
                        backlinks: null,
                        backlinkStatus: 'unavailable',
                        content: {
                            wordCount: pageAnalysis.wordCount,
                            keywordAnalysis: pageAnalysis.keywordAnalysis,
                        },
                        seo: pageAnalysis.seoElements,
                    },
                };
            } catch (err) {
                log.error({ err: err.message }, 'competitor analysis failed');
                return reply.code(502).send({ error: 'Competitor page analysis failed but prior observations are preserved', detail: err.message });
            }
        },
    });

    // ─── Get Competitors for Keyword ───
    fastify.get('/api/competitors/keyword/:keywordId', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { keywordId } = request.params;

        try {
            let result;
            try {
                result = await db.query(
                    `SELECT c.*, rp.word_count, rp.keyword_density, rp.keyword_count,
                            rp.has_h1, rp.has_meta_description, rp.domain_authority,
                            rp.openpagerank_decimal, rp.authority_scale,
                            rp.authority_provider, rp.authority_checked_at
                     FROM competitors c
                     LEFT JOIN ranking_pages rp ON c.domain = rp.domain AND c.keyword_id = rp.keyword_id
                     WHERE c.keyword_id = $1
                       AND EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $2)
                       AND (c.agency_id = $2 OR (c.agency_id IS NULL AND c.project_id IS NULL))
                     ORDER BY c.rank_position`,
                    [keywordId, ctx.agencyId]
                );
            } catch (err) {
                // Legacy databases without the provenance migration.
                result = await db.query(
                    `SELECT c.*, rp.word_count, rp.keyword_density, rp.keyword_count,
                            rp.has_h1, rp.has_meta_description, rp.domain_authority
                     FROM competitors c
                     LEFT JOIN ranking_pages rp ON c.domain = rp.domain AND c.keyword_id = rp.keyword_id
                     WHERE c.keyword_id = $1
                       AND EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $2)
                     ORDER BY c.rank_position`,
                    [keywordId, ctx.agencyId]
                );
            }

            // Authority scale labelling via the shared resolver: native 0–10
            // OpenPageRank preferred; legacy 0–100 transforms flagged
            // legacy-unconverted; legacy 0 (column default) is unavailable.
            const rows = result.rows.map((r) => {
                const resolved = keywordService.resolveStoredAuthority(r);
                return { ...r, ...resolved };
            });

            return {
                keywordId,
                competitors: rows,
                total: rows.length,
                scope: 'This agency’s discoveries plus labelled legacy shared rows; sampled observations only.',
            };
        } catch (err) {
            log.error({ err: err.message }, 'failed to get competitors');
            return reply.code(500).send({ error: err.message });
        }
    });

    // ─── Get Competitor Details ───
    // Scope: sampled researched/tracked keywords only — NOT the competitor's full portfolio.
    fastify.get('/api/competitors/:domain', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { domain } = request.params;

        const projectId = request.query?.projectId || null;
        try {
            if (projectId && !await assertProjectAccess(db, projectId, ctx.agencyId)) {
                return reply.code(404).send({ error: 'Project not found' });
            }
            // Observed rankings for this domain within our sampled keyword set.
            const rankings = await db.query(
                `SELECT c.*, k.keyword, k.search_volume, k.competition
                 FROM competitors c
                 JOIN keywords k ON c.keyword_id = k.id
                 WHERE c.domain = $1
                   AND EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $2 AND ($3::uuid IS NULL OR p.id = $3))
                   AND ((c.agency_id = $2 AND ($3::uuid IS NULL OR c.project_id = $3)) OR (c.agency_id IS NULL AND c.project_id IS NULL))
                 ORDER BY k.search_volume DESC NULLS LAST`,
                [domain, ctx.agencyId, projectId]
            );

            // OpenPageRank on its native 0–10 scale — null when unavailable, never invented.
            const opr = await keywordService.getOpenPageRank(domain);

            return {
                domain,
                domainAuthority: opr.value,
                openPageRank: opr.value,
                authorityScale: opr.scale,
                authorityProvider: opr.provider,
                authorityStatus: opr.status,
                authorityCheckedAt: opr.collectedAt,
                backlinks: null,
                backlinkStatus: 'unavailable',
                rankings: rankings.rows,
                observedKeywordCount: rankings.rows.length,
                totalKeywords: rankings.rows.length,
                scope: 'Sampled researched/tracked keywords only — not the competitor’s complete keyword portfolio.',
            };
        } catch (err) {
            log.error({ err: err.message }, 'failed to get competitor details');
            return reply.code(502).send({ error: 'Competitor lookup failed but prior observations are preserved', detail: err.message });
        }
    });

    // ─── Compare Competitors ───
    fastify.post('/api/competitors/compare', {
        schema: {
            body: {
                type: 'object',
                required: ['domains'],
                properties: {
                    domains: { 
                        type: 'array', 
                        items: { type: 'string' },
                        minItems: 2,
                        maxItems: 5,
                    },
                    keyword: { type: 'string' },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { domains, keyword } = request.body;

            try {
                const results = [];

                for (const domain of domains) {
                    const opr = await keywordService.getOpenPageRank(domain);

                    // Observed ranking count within our sampled keyword set (not a full portfolio).
                    const rankingCount = await db.query(
                        `SELECT COUNT(*) as count FROM competitors c
                         WHERE c.domain = $1
                           AND EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $2)
                           AND (c.agency_id = $2 OR (c.agency_id IS NULL AND c.project_id IS NULL))`,
                        [domain, ctx.agencyId]
                    );

                    results.push({
                        domain,
                        domainAuthority: opr.value,
                        openPageRank: opr.value,
                        authorityScale: opr.scale,
                        authorityProvider: opr.provider,
                        authorityStatus: opr.status,
                        authorityCheckedAt: opr.collectedAt,
                        backlinks: null,
                        backlinkStatus: 'unavailable',
                        observedRankings: parseInt(rankingCount.rows[0].count, 10),
                        totalRankings: parseInt(rankingCount.rows[0].count),
                    });

                    await new Promise(r => setTimeout(r, 1000));
                }

                // No overall "winner" is declared: OpenPageRank may be unavailable and
                // sampled ranking counts are not a complete portfolio. Consumers get
                // the individual observations plus explicit per-signal leaders.
                const withAuthority = results.filter((r) => r.domainAuthority !== null);
                const sortedByAuthority = [...withAuthority].sort((a, b) => b.domainAuthority - a.domainAuthority);

                return {
                    comparison: results,
                    scope: 'Sampled researched/tracked keywords only — not each domain’s complete portfolio. Authority is OpenPageRank where collected.',
                    insights: {
                        highestOpenPageRank: sortedByAuthority[0] || null,
                        mostObservedRankings: results.reduce((a, b) => a.observedRankings > b.observedRankings ? a : b),
                    },
                    basis: 'Leaders are reported per observed signal only; no overall winner is declared.',
                };
            } catch (err) {
                log.error({ err: err.message }, 'comparison failed');
                return reply.code(502).send({ error: 'Competitor comparison failed but prior observations are preserved', detail: err.message });
            }
        },
    });

    // ─── Get Top Competitors ───
    fastify.get('/api/competitors/top', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { limit = 15, offset = 0 } = request.query;

        try {
            // Get total count for pagination (agency discoveries + legacy shared rows only)
            const countResult = await db.query(
                `SELECT COUNT(DISTINCT c.domain) as total
                 FROM competitors c
                 WHERE EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $1)
                   AND (c.agency_id = $1 OR (c.agency_id IS NULL AND c.project_id IS NULL))`,
                [ctx.agencyId]
            );
            const total = parseInt(countResult.rows[0].total);

            const result = await db.query(
                `SELECT domain,
                        COUNT(*) as keyword_count,
                        ROUND(AVG(rank_position)::numeric, 1) as avg_position,
                        MIN(rank_position) as best_position
                 FROM competitors c
                 WHERE EXISTS (SELECT 1 FROM seo_project_keywords spk JOIN seo_projects p ON p.id = spk.project_id JOIN seo_clients sc ON sc.id = p.client_id WHERE spk.keyword_id = c.keyword_id AND sc.agency_id = $1)
                   AND (c.agency_id = $1 OR (c.agency_id IS NULL AND c.project_id IS NULL))
                 GROUP BY domain
                 ORDER BY keyword_count DESC
                 LIMIT $2 OFFSET $3`,
                [ctx.agencyId, limit, offset]
            );

            return {
                competitors: result.rows,
                scope: 'Sampled researched/tracked keywords only — counts are observed overlap, not complete portfolios.',
                total,
                limit: parseInt(limit),
                offset: parseInt(offset),
            };
        } catch (err) {
            log.error({ err: err.message }, 'failed to get top competitors');
            return reply.code(500).send({ error: err.message });
        }
    });

    // ─── Get Competitor Keyword & Content Gap Matrix ───
    // Assembly lives in competitorGapService.getProjectGapMatrix (disposable-
    // database integration tested); this handler only maps errors to HTTP.
    fastify.get('/api/competitors/gap/:projectId', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { projectId } = request.params;

        try {
            const matrix = await gapService.getProjectGapMatrix(db, { projectId, agencyId: ctx.agencyId });
            return { ok: true, ...matrix };
        } catch (err) {
            if (err && err.code === 'PROJECT_NOT_FOUND') {
                return reply.code(404).send({ error: 'Project not found or access denied' });
            }
            log.error({ err: err.message, projectId }, 'failed to get competitor gap matrix');
            return reply.code(502).send({ error: 'Competitor gap lookup failed but prior observations are preserved', detail: err.message });
        }
    });
}

module.exports = competitorRoutes;
