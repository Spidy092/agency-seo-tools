/**
 * 🏷️ Schema & Meta Generator Routes
 */

const { generateSchema, validateSchema, generateMetaSuggestions } = require('../services/schemaService');
const { attachMarkupValidation } = require('../services/markupValidation');
const { validateSitemapOutput } = require('../services/sitemapValidationService');
const { requireAgencyContext } = require('../utils/authHelper');
const { createLogger } = require('../utils/logger');

const log = createLogger('routes:schema');

async function schemaRoutes(fastify, options) {
    const { db } = options;

    // ─── Generate JSON-LD Schema ───
    fastify.post('/api/schema/generate', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;

        const { clientId, projectId, type = 'LocalBusiness', options: genOptions = {} } = request.body || {};

        let client = {};
        if (clientId) {
            const clientRes = await db.query(
                `SELECT * FROM seo_clients WHERE id = $1 AND agency_id = $2`,
                [clientId, ctx.agencyId]
            );
            if (clientRes.rows.length) {
                client = clientRes.rows[0];
            }
        } else if (projectId) {
            const projRes = await db.query(
                `SELECT c.* FROM seo_projects p
                 JOIN seo_clients c ON c.id = p.client_id
                 WHERE p.id = $1 AND c.agency_id = $2`,
                [projectId, ctx.agencyId]
            );
            if (projRes.rows.length) {
                client = projRes.rows[0];
            }
        }

        try {
            const result = generateSchema(type, client, genOptions);
            return {
                ok: true,
                ...result,
            };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to generate schema');
            return reply.code(500).send({ error: err.message });
        }
    });

    // ─── Validate Schema ───
    const projectIdField = { type: 'string', format: 'uuid' };
    fastify.post('/api/schema/validate', {
        schema: { body: { type: 'object', properties: { projectId: projectIdField } } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;

        const { schemaJson, projectId } = request.body || {};
        if (!schemaJson) {
            return reply.code(400).send({ error: 'schemaJson is required' });
        }

        try {
            const result = validateSchema(schemaJson);
            const attachment = await attachMarkupValidation(db, ctx, reply, { kind: 'schema', result, projectId });
            if (attachment) return { ok: true, ...result, ...attachment };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to validate schema');
            return reply.code(500).send({ error: err.message });
        }
    });

    fastify.post('/api/sitemap/validate-xml', {
        schema: { body: {
            type: 'object', required: ['xml'],
            properties: { xml: { type: 'string', minLength: 1 }, projectId: projectIdField },
        } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { xml, projectId } = request.body;
        const result = validateSitemapOutput({ xml });
        const attachment = await attachMarkupValidation(db, ctx, reply, { kind: 'sitemap', result, projectId });
        if (attachment) return { ...result, ...attachment };
    });

    fastify.post('/api/project-validations/:id/tasks', {
        schema: {
            params: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1, maximum: 2147483647 } } },
            body: { type: 'object', required: ['findingIndex'], properties: { findingIndex: { type: 'integer', minimum: 0, maximum: 99 } } },
        },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [task] } = await db.query(
            `INSERT INTO seo_tasks (user_id, agency_id, client_id, project_id, title, description, category,
                                    markup_validation_id, markup_finding_index)
             SELECT $3, c.agency_id, c.id, p.id,
                    LEFT(INITCAP(v.kind) || ': ' || (finding.item->>'message'), 240),
                    finding.item->>'message', 'technical', v.id, $2
             FROM markup_validations v JOIN seo_projects p ON p.id = v.project_id
             JOIN seo_clients c ON c.id = p.client_id
             CROSS JOIN LATERAL (SELECT v.findings -> $2::int AS item) finding
             WHERE v.id = $1 AND c.agency_id = $4 AND finding.item IS NOT NULL
               AND ($5 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $3)
             ON CONFLICT (markup_validation_id, markup_finding_index) WHERE markup_validation_id IS NOT NULL
             DO UPDATE SET markup_finding_index = EXCLUDED.markup_finding_index
             RETURNING id, title, project_id`,
            [request.params.id, request.body.findingIndex, ctx.userId, ctx.agencyId, ctx.role]
        );
        if (!task) return reply.code(404).send({ error: 'Saved project finding not found' });
        return { task };
    });

    // ─── Generate High-CTR Meta Tags ───
    fastify.post('/api/schema/meta-rewrite', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;

        const { keyword, clientId, projectId, location, currentTitle, currentDesc } = request.body || {};
        if (!keyword) {
            return reply.code(400).send({ error: 'keyword is required' });
        }

        let client = {};
        if (clientId) {
            const clientRes = await db.query(
                `SELECT * FROM seo_clients WHERE id = $1 AND agency_id = $2`,
                [clientId, ctx.agencyId]
            );
            if (clientRes.rows.length) {
                client = clientRes.rows[0];
            }
        } else if (projectId) {
            const projRes = await db.query(
                `SELECT c.* FROM seo_projects p
                 JOIN seo_clients c ON c.id = p.client_id
                 WHERE p.id = $1 AND c.agency_id = $2`,
                [projectId, ctx.agencyId]
            );
            if (projRes.rows.length) {
                client = projRes.rows[0];
            }
        }

        const primaryLocation = location || (Array.isArray(client.target_locations) ? client.target_locations[0] : '') || '';

        try {
            const result = await generateMetaSuggestions({
                keyword,
                clientName: client.name || '',
                location: primaryLocation,
                industry: client.industry || '',
                currentTitle: currentTitle || '',
                currentDesc: currentDesc || '',
            });

            return {
                ok: true,
                ...result,
            };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to generate meta suggestions');
            return reply.code(500).send({ error: err.message });
        }
    });
}

module.exports = schemaRoutes;
