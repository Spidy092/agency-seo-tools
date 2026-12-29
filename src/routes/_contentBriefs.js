const { engines, reviewAnswer } = require('../services/geoReview');
const contentBriefService = require('../services/contentBriefService');
const { createLogger } = require('../utils/logger');
const { requireAgencyContext } = require('../utils/authHelper');

const log = createLogger('routes:content-briefs');

async function contentBriefRoutes(fastify, options) {
    const { db } = options;

    async function assertProjectAccess(projectId, ctx) {
        if (!projectId) return null;

        const projectAccess = await db.query(
            `SELECT p.id, p.client_id
             FROM seo_projects p
             JOIN seo_clients c ON c.id = p.client_id
             WHERE p.id = $1 AND c.agency_id = $2
               AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`,
            [projectId, ctx.agencyId, ctx.role, ctx.userId]
        );

        return projectAccess.rows[0] || null;
    }

    fastify.post('/api/content/brief', {
        schema: {
            body: {
                type: 'object',
                required: ['keyword'],
                properties: {
                    keyword: { type: 'string', minLength: 2, maxLength: 250 },
                    location: { type: 'string', default: 'India' },
                    audience: { type: 'string', default: '' },
                    brandVoice: { type: 'string', default: '' },
                    myDomain: { type: 'string', default: '' },
                    projectId: { type: ['string', 'null'], format: 'uuid' },
                    offline: { type: 'boolean', default: false },
                    numResults: { type: 'integer', minimum: 5, maximum: 20, default: 10 },
                    useAi: { type: 'boolean', default: true },
                },
            },
        },
        handler: async (request, reply) => {
            try {
                const ctx = await requireAgencyContext(request, reply, db);
                if (!ctx) return;
                const projectId = request.body.projectId || null;

                if (projectId) {
                    const projectAccess = await assertProjectAccess(projectId, ctx);
                    if (!projectAccess) {
                        return reply.code(404).send({ error: 'Project not found' });
                    }
                }

                const brief = await contentBriefService.generateContentBrief(request.body);

                let savedBrief = null;
                if (ctx.userId) {
                    const saved = await db.query(
                        `INSERT INTO content_briefs
                         (user_id, agency_id, project_id, keyword, location, brief, source_metrics)
                         VALUES ($1, $2, $3, $4, $5, $6, $7)
                         RETURNING id, created_at`,
                        [
                            ctx.userId,
                            ctx.agencyId,
                            projectId,
                            brief.keyword,
                            brief.location,
                            JSON.stringify(brief),
                            JSON.stringify(brief.sourceData || {}),
                        ]
                    );
                    savedBrief = saved.rows[0] || null;
                }

                return {
                    success: true,
                    briefId: savedBrief?.id || null,
                    savedAt: savedBrief?.created_at || null,
                    brief,
                };
            } catch (err) {
                log.error({ err: err.message }, 'content brief generation failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    fastify.get('/api/content/briefs', {
        schema: { querystring: { type: 'object', properties: { projectId: { type: 'string', format: 'uuid' } } } },
    }, async (request, reply) => {
        try {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const limit = Math.max(1, Math.min(parseInt(request.query.limit, 10) || 10, 25));

            const { rows } = await db.query(
                `SELECT b.id, b.project_id, b.keyword, b.location, b.brief, b.source_metrics->'geo' AS geo, b.created_at
                 FROM content_briefs b LEFT JOIN seo_projects p ON p.id = b.project_id
                 LEFT JOIN seo_clients c ON c.id = p.client_id
                 WHERE b.agency_id = $1 AND (
                    (b.project_id IS NULL AND b.user_id = $4) OR
                    (c.agency_id = $1 AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4))
                 )
                   AND ($5::uuid IS NULL OR b.project_id = $5)
                 ORDER BY b.created_at DESC
                 LIMIT $2`,
                [ctx.agencyId, limit, ctx.role, ctx.userId, request.query.projectId || null]
            );

            return {
                success: true,
                briefs: rows,
            };
        } catch (err) {
            log.error({ err: err.message }, 'failed to load content briefs');
            return reply.code(500).send({ error: err.message });
        }
    });
    fastify.post('/api/content/briefs/:id/geo', {
        schema: {
            params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
            body: {
                type: 'object', required: ['engine', 'prompt', 'mentioned', 'citations'],
                properties: {
                    engine: { type: 'string', enum: engines },
                    prompt: { type: 'string', minLength: 1, maxLength: 500 },
                    mentioned: { type: 'boolean' },
                    citations: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 2048 } },
                },
            },
        },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const scope = `b.id = $1 AND b.agency_id = $2 AND b.project_id = p.id AND p.client_id = c.id
            AND c.agency_id = $2 AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`;
        const args = [request.params.id, ctx.agencyId, ctx.role, ctx.userId];
        const { rows: [client] } = await db.query(
            `SELECT c.website_url FROM content_briefs b, seo_projects p, seo_clients c WHERE ${scope}`, args);
        if (!client) return reply.code(404).send({ error: 'Project brief not found' });
        let observation;
        try {
            observation = reviewAnswer(request.body, client.website_url);
        } catch {
            return reply.code(400).send({ error: 'Check the client website, prompt and full HTTP or HTTPS citation URLs.' });
        }
        const { rows: [saved] } = await db.query(
            `UPDATE content_briefs b SET source_metrics = jsonb_set(COALESCE(b.source_metrics, '{}'), '{geo}',
                COALESCE(b.source_metrics->'geo', '[]') || $5::jsonb)
             FROM seo_projects p, seo_clients c WHERE ${scope} AND c.website_url = $6
                AND jsonb_array_length(COALESCE(b.source_metrics->'geo', '[]')) < 100
             RETURNING b.source_metrics->'geo' AS geo`,
            [...args, JSON.stringify([observation]), client.website_url]);
        if (!saved) return reply.code(409).send({ error: 'Brief changed or reached 100 observations. Reload before continuing.' });
        return saved;
    });

    fastify.post('/api/content/briefs/:id/tasks', {
        schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [task] } = await db.query(
            `INSERT INTO seo_tasks (user_id, agency_id, client_id, project_id, title, description, category, content_brief_id)
             SELECT $2, c.agency_id, c.id, p.id, LEFT('Review content brief: ' || b.keyword, 240),
                    'Review sources and verify claims before drafting. Check GEO questions against primary sources and compare cited domains. Brief ID: ' || b.id, 'content', b.id
             FROM content_briefs b JOIN seo_projects p ON p.id = b.project_id JOIN seo_clients c ON c.id = p.client_id
             WHERE b.id = $1 AND b.agency_id = $3 AND c.agency_id = $3
               AND ($4 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $2)
             ON CONFLICT (content_brief_id) WHERE content_brief_id IS NOT NULL
             DO UPDATE SET content_brief_id = EXCLUDED.content_brief_id RETURNING id, project_id, title`,
            [request.params.id, ctx.userId, ctx.agencyId, ctx.role]
        );
        if (!task) return reply.code(404).send({ error: 'Project brief not found' });
        return { task };
    });

}

module.exports = contentBriefRoutes;
