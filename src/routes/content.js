const { compareEditorialDrafts } = require('../services/editorialReview');
const humanizerService = require('../services/humanizerService');
const contentBriefRoutes = require('./_contentBriefs');
const { createLogger } = require('../utils/logger');
const { requireAgencyContext } = require('../utils/authHelper');

const log = createLogger('routes:content');

async function contentRoutes(fastify, options) {
    const { db } = options;

    async function briefAccess(id, ctx) {
        if (!id) return true;
        const result = await db.query(
            `SELECT b.id FROM content_briefs b LEFT JOIN seo_projects p ON p.id = b.project_id
             LEFT JOIN seo_clients c ON c.id = p.client_id
             WHERE b.id = $1 AND b.agency_id = $2 AND (
                (b.project_id IS NULL AND b.user_id = $3) OR
                (c.agency_id = $2 AND ($4 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $3))
             )`,
            [id, ctx.agencyId, ctx.userId, ctx.role]
        );
        return Boolean(result.rows.length);
    }

    async function saveRewriteHistory(userId, agencyId, payload, result) {
        if (!userId) return null;

        const historyResult = await db.query(
            `INSERT INTO content_rewrite_history (
                user_id, agency_id, input_text, output_text, mode, primary_keyword, related_keywords, tone, audience, brand_voice,
                preserve_keywords, preserve_html, max_change, summary, verification, sample, target_length, brief_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
             RETURNING id, created_at`,
            [
                userId,
                agencyId,
                payload.text,
                result.refinedText,
                payload.mode || 'standard',
                payload.mode === 'seo-blog' ? (payload.primaryKeyword || null) : null,
                JSON.stringify(payload.mode === 'seo-blog' ? (result.relatedKeywords || []) : []),
                payload.tone || 'natural',
                payload.audience || null,
                payload.brandVoice || null,
                JSON.stringify(result.preservedKeywords || []),
                Boolean(payload.preserveHtml),
                payload.maxChange || 'balanced',
                result.summary || null,
                JSON.stringify({ ...result.verification, aiUsage: result.aiUsage, localFallback: result.localFallback }),
                payload.sample || null,
                payload.targetLength || null,
                payload.briefId || null,
            ]
        );

        return historyResult.rows[0] || null;
    }

    fastify.post('/api/content/humanize', {
        schema: {
            body: {
                type: 'object',
                required: ['text'],
                properties: {
                    text: { type: 'string', minLength: 30, maxLength: 12000 },
                    briefId: { type: 'string', format: 'uuid' },
                    tone: { type: 'string', default: 'natural' },
                    mode: { type: 'string', enum: ['standard', 'seo-blog'], default: 'standard' },
                    primaryKeyword: { type: 'string', default: '' },
                    relatedKeywords: {
                        anyOf: [
                            { type: 'string' },
                            { type: 'array', items: { type: 'string' } },
                        ],
                    },
                    audience: { type: 'string', default: '' },
                    brandVoice: { type: 'string', default: '' },
                    preserveKeywords: {
                        anyOf: [
                            { type: 'string' },
                            { type: 'array', items: { type: 'string' } },
                        ],
                    },
                    preserveHtml: { type: 'boolean', default: false },
                    maxChange: { type: 'string', enum: ['light', 'balanced', 'strong'], default: 'balanced' },
                    sample: { type: 'string', default: '' },
                    targetLength: { type: 'integer', minimum: 0, maximum: 4000, default: 0 },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            try {
                if (!await briefAccess(request.body.briefId, ctx)) return reply.code(404).send({ error: 'Brief not found' });
                const result = await humanizerService.humanizeContent(request.body);
                result.editorialFindings = compareEditorialDrafts(request.body.text, result.refinedText);
                try {
                    const history = await saveRewriteHistory(ctx.userId, ctx.agencyId, request.body, result);
                    if (history) {
                        result.historyId = history.id;
                        result.savedAt = history.created_at;
                    }
                } catch (historyErr) {
                    log.warn({ err: historyErr.message }, 'failed to save content rewrite history');
                }

                return { success: true, result };
            } catch (err) {
                log.error({ err: err.message }, 'content humanizer failed');
                return reply.code(500).send({ error: 'Unable to refine this draft right now' });
            }
        },
    });

    fastify.post('/api/content/humanize/adjust', {
        schema: {
            body: {
                type: 'object',
                required: ['text', 'adjustment'],
                properties: {
                    text: { type: 'string', minLength: 10 },
                    adjustment: { type: 'string', minLength: 3 }
                }
            }
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            try {
                const result = await humanizerService.adjustContentTone(request.body);
                return { success: true, result };
            } catch (err) {
                log.error({ err: err.message }, 'content tone adjustment failed');
                return reply.code(500).send({ error: 'Unable to adjust this draft right now' });
            }
        }
    });

    fastify.post('/api/content/editorial-review', {
        schema: { body: {
            type: 'object', required: ['source', 'draft'],
            properties: {
                source: { type: 'string', minLength: 1, maxLength: 12000, pattern: '\\S' },
                draft: { type: 'string', minLength: 1, maxLength: 12000, pattern: '\\S' },
                briefId: { type: 'string', format: 'uuid' },
                reviewed: { type: 'boolean', default: false },
                notes: { type: 'string', maxLength: 2000 },
            },
        } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { source, draft, briefId, reviewed, notes } = request.body;
        if (!await briefAccess(briefId, ctx)) return reply.code(404).send({ error: 'Brief not found' });
        const findings = compareEditorialDrafts(source, draft);
        if (!reviewed) return { findings };
        if (findings.length && !notes?.trim()) {
            return reply.code(422).send({ error: 'Explain how you resolved the flagged differences.', findings });
        }
        const review = { findings, notes: notes?.trim() || '', reviewedBy: ctx.userId };
        const { rows: [saved] } = await db.query(
            `INSERT INTO content_rewrite_history (user_id, agency_id, input_text, output_text, brief_id, summary, editorial_review)
             VALUES ($1, $2, $3, $4, $5, 'Editorial review recorded', $6::jsonb) RETURNING id, created_at`,
            [ctx.userId, ctx.agencyId, source, draft, briefId || null, JSON.stringify(review)]
        );
        return { findings, reviewId: saved.id, reviewedAt: saved.created_at };
    });

    await contentBriefRoutes(fastify, options);

    fastify.get('/api/content/history', async (request, reply) => {
        try {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const limit = Math.max(1, Math.min(parseInt(request.query.limit, 10) || 10, 25));

            const { rows } = await db.query(
                `SELECT h.id, h.input_text, h.output_text, h.mode, h.primary_keyword, h.related_keywords, h.tone, h.audience, h.brand_voice,
                        h.preserve_keywords, h.preserve_html, h.max_change, h.summary, h.verification, h.target_length, h.created_at,
                        h.brief_id, h.editorial_review
                 FROM content_rewrite_history h LEFT JOIN content_briefs b ON b.id = h.brief_id
                 LEFT JOIN seo_projects p ON p.id = b.project_id LEFT JOIN seo_clients c ON c.id = p.client_id
                 WHERE h.agency_id = $1 AND (
                    (h.brief_id IS NULL AND h.user_id = $3) OR
                    (b.agency_id = $1 AND (
                        (b.project_id IS NULL AND b.user_id = $3) OR
                        (c.agency_id = $1 AND ($4 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $3))
                    ))
                 )
                 ORDER BY h.created_at DESC
                 LIMIT $2`,
                [ctx.agencyId, limit, ctx.userId, ctx.role]
            );

            return {
                success: true,
                history: rows,
            };
        } catch (err) {
            log.error({ err: err.message }, 'failed to load content history');
            return reply.code(500).send({ error: 'Unable to load rewrite history right now' });
        }
    });
}

module.exports = contentRoutes;
