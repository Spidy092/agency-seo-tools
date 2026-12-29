/**
 * On-Page SEO Routes
 */

const { analyzeOnPage } = require('../services/onpageService');
const { resilientLlmRequest, extractJson } = require('../utils/aiHelper');
const { createLogger }  = require('../utils/logger');
const { requireAgencyContext } = require('../utils/authHelper');

const log = createLogger('routes:onpage');

async function onpageRoutes(fastify, options) {
    const { db } = options;

    // POST /api/onpage/analyze
    fastify.post('/api/onpage/analyze', {
        schema: {
            body: {
                type: 'object',
                properties: {
                    url:       { type: 'string', maxLength: 2048 },
                    html:      { type: 'string', maxLength: 2_000_000 },
                    keyword:   { type: 'string', maxLength: 250, default: '' },
                    projectId: { type: 'string', maxLength: 128, default: '' },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { url, html, keyword = '', projectId = '' } = request.body;

            if (!url && !html) {
                return reply.code(400).send({ error: 'Provide a URL or paste HTML.' });
            }

            try {
                if (projectId) {
                    const { rows } = await db.query(
                        `SELECT p.id FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
                         WHERE p.id = $1 AND c.agency_id = $2
                           AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`,
                        [projectId, ctx.agencyId, ctx.role, ctx.userId]
                    );
                    if (!rows.length) return reply.code(404).send({ error: 'Project not found' });
                }
                log.info({ url: url || 'html-paste', keyword }, 'on-page analysis started');
                const result = await analyzeOnPage(
                    url || html,
                    keyword,
                    !url
                );

                let auditId = null;
                if (projectId) {
                    const { rows } = await db.query(
                        `INSERT INTO onpage_audits (user_id, project_id, url, keyword, overall_score, summary, issues)
                         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
                        [ctx.userId, projectId, result.url || 'html-paste', keyword, result.overall,
                            JSON.stringify({ version: 1, result }), JSON.stringify(result.issues)]
                    );
                    auditId = rows[0].id;
                }
                return { success: true, auditId, projectId: projectId || null, result };
            } catch (err) {
                log.error({ err: err.message }, 'on-page analysis failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    // GET /api/projects/:projectId/onpage-audits
    fastify.get('/api/projects/:projectId/onpage-audits', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { projectId } = request.params;
        
        try {
            const audits = await db.query(
                `SELECT oa.id, oa.url, oa.keyword, oa.overall_score, oa.summary, oa.created_at
                 FROM onpage_audits oa
                 JOIN seo_projects p ON p.id = oa.project_id
                 JOIN seo_clients c ON c.id = p.client_id
                 WHERE oa.project_id = $1 AND c.agency_id = $2
                 ORDER BY oa.created_at DESC LIMIT 15`,
                [projectId, ctx.agencyId]
            );
            return { success: true, audits: audits.rows };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to fetch onpage audits');
            return reply.code(500).send({ error: 'Failed to fetch onpage audits' });
        }
    });

    fastify.post('/api/onpage/audits/:id/tasks', {
        schema: {
            params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
            body: { type: 'object', required: ['issueIndex'], properties: { issueIndex: { type: 'integer', minimum: 0, maximum: 999 } } },
        },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [task] } = await db.query(
            `INSERT INTO seo_tasks (user_id, agency_id, client_id, project_id, title, description, category, onpage_audit_id, onpage_issue_index)
             SELECT $3, c.agency_id, c.id, p.id, LEFT(finding.issue->>'name', 240),
                    CONCAT_WS(E'\n', 'On-page audit #' || a.id || ' · ' || a.url,
                        finding.issue->>'desc', finding.issue->>'fix'), 'on-page', a.id, $2
             FROM onpage_audits a JOIN seo_projects p ON p.id = a.project_id
             JOIN seo_clients c ON c.id = p.client_id
             CROSS JOIN LATERAL (SELECT a.issues -> $2::int AS issue) finding
             WHERE a.id = $1 AND c.agency_id = $4 AND a.summary->>'version' = '1'
               AND finding.issue->>'severity' IN ('critical', 'important', 'good')
               AND ($5 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $3)
             ON CONFLICT (onpage_audit_id, onpage_issue_index) WHERE onpage_audit_id IS NOT NULL
             DO UPDATE SET onpage_issue_index = EXCLUDED.onpage_issue_index RETURNING id, title, project_id`,
            [request.params.id, request.body.issueIndex, ctx.userId, ctx.agencyId, ctx.role]
        );
        if (!task) return reply.code(404).send({ error: 'Saved project finding not found' });
        return { success: true, task };
    });

    // GET /api/projects/:projectId/suggested-urls
    fastify.get('/api/projects/:projectId/suggested-urls', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { projectId } = request.params;

        try {
            // First, get client_id and domain for this project (scoped to agency)
            const projectResult = await db.query(
                `SELECT p.client_id, c.website_url 
                 FROM seo_projects p 
                 JOIN seo_clients c ON p.client_id = c.id
                 WHERE p.id = $1 AND c.agency_id = $2`,
                [projectId, ctx.agencyId]
            );

            if (!projectResult.rows.length) {
                return { success: true, urls: [] };
            }

            const { client_id, website_url } = projectResult.rows[0];
            const urls = new Set();
            if (website_url) urls.add(website_url);

            // Fetch from GSC
            const gscResult = await db.query(
                `SELECT DISTINCT page FROM gsc_search_analytics 
                 WHERE client_id = $1 AND page IS NOT NULL AND page != ''
                 ORDER BY page LIMIT 50`,
                [client_id]
            );
            gscResult.rows.forEach(r => urls.add(r.page));

            // Fetch from ranking_pages using indexed equality checks
            try {
                let domain = '';
                if (website_url) {
                    domain = new URL(website_url.startsWith('http') ? website_url : `https://${website_url}`).hostname.replace('www.', '');
                }
                if (domain) {
                    const rpResult = await db.query(
                        `SELECT DISTINCT url FROM ranking_pages WHERE domain = $1 OR domain = $2 LIMIT 50`,
                        [domain, `www.${domain}`]
                    );
                    rpResult.rows.forEach(r => urls.add(r.url));
                }
            } catch {
                // ignore URL parsing error
            }

            return { success: true, urls: Array.from(urls).slice(0, 50) };

        } catch (err) {
            log.error({ err: err.message }, 'Failed to fetch suggested URLs');
            return reply.code(500).send({ error: 'Failed to fetch suggested URLs' });
        }
    });

    // POST /api/onpage/ai-fix
    fastify.post('/api/onpage/ai-fix', {
        schema: {
            body: {
                type: 'object',
                required: ['issue'],
                properties: {
                    issue:   { type: 'object' },
                    context: { type: 'object' },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { issue, context = {} } = request.body;

            try {
                const text = await resilientLlmRequest({
                    prompt: buildFixPrompt(issue, context),
                    expectJson: true,
                    timeoutMs: 12000,
                    maxRetries: 1,
                    maxTokens: 450,
                });

                return { success: true, fix: normalizeFixResponse(extractJson(text), issue) };
            } catch (err) {
                log.error({ err: err.message }, 'AI fix generation failed');
                return reply.code(502).send({
                    success: false,
                    error: 'AI fix generation failed: ' + err.message,
                    fix: normalizeFixResponse({}, issue),
                });
            }
        },
    });
}

function normalizeFixResponse(response, issue) {
    return {
        explanation: String(response?.explanation || issue.desc || '').trim(),
        before: String(response?.before || issue.current || '').trim(),
        after: String(response?.after || issue.expected || '').trim(),
        fixCode: String(response?.fixCode || issue.fix || issue.expected || '').trim(),
    };
}

function buildFixPrompt(issue, context) {
    return `You are an expert SEO developer. Return ONLY valid JSON.

Create a concise, ready-to-use fix for this on-page SEO issue.

Issue: ${issue.name || 'SEO issue'}
Category: ${issue.category || 'unknown'}
Severity: ${issue.severity || 'unknown'}
Problem: ${issue.desc || 'not specified'}
Current: ${issue.current || 'not specified'}
Expected: ${issue.expected || 'not specified'}
Target keyword: ${context.keyword || 'not specified'}
Page URL: ${context.url || 'not specified'}
Page title: ${context.title || 'not specified'}

JSON shape:
{
  "explanation": "one short sentence",
  "before": "current problematic value",
  "after": "fixed value",
  "fixCode": "ready-to-paste HTML/code"
}`;
}

module.exports = onpageRoutes;
