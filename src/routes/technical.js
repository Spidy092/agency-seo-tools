const { auditSite } = require('../services/technicalSeoService');
const { runPageSpeed } = require('../services/pageSpeedService');
const { createTask } = require('../services/taskService');
const { technicalIssueKey, compareTechnicalAudits } = require('../services/technicalAuditComparison');
const { createLogger } = require('../utils/logger');
const { requireAgencyContext, assertClientAccess, assertProjectAccess } = require('../utils/authHelper');

const log = createLogger('routes:technical');

async function technicalRoutes(fastify, options) {
    const { db } = options;

    fastify.post('/api/technical/audit', {
        schema: {
            body: {
                type: 'object',
                required: ['url'],
                properties: {
                    url: { type: 'string', maxLength: 2048 },
                    maxPages: { type: 'integer', minimum: 5, maximum: 50, default: 20 },
                    checkSecurityHeaders: { type: 'boolean', default: false },
                    clientId: { type: 'string', format: 'uuid' },
                    projectId: { type: 'string', format: 'uuid' },
                    recheckOfAuditId: { type: 'integer', minimum: 1 },
                },
            },
        },
        handler: async (request, reply) => {
            const { url, maxPages = 20, checkSecurityHeaders = false } = request.body;
            let { clientId = null } = request.body;
            const { projectId = null, recheckOfAuditId = null } = request.body;
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;

            if (projectId) {
                const project = await assertProjectAccess(db, projectId, ctx.agencyId);
                if (!project) return reply.code(403).send({ error: 'Project not found or access denied' });
                if (clientId && clientId !== project.client_id) {
                    return reply.code(400).send({ error: 'Selected client does not own this project' });
                }
                clientId = project.client_id;
            } else if (clientId && !await assertClientAccess(db, clientId, ctx.agencyId)) {
                return reply.code(403).send({ error: 'Client not found or access denied' });
            }

            try {
                let baselineAudit = null;
                if (recheckOfAuditId) {
                    const baselineResult = await db.query(
                        `SELECT id, client_id, project_id, site_url, issues FROM technical_audits WHERE id = $1 AND agency_id = $2 LIMIT 1`,
                        [recheckOfAuditId, ctx.agencyId]
                    );
                    baselineAudit = baselineResult.rows[0] || null;
                    if (!baselineAudit) return reply.code(404).send({ error: 'Audit selected for recheck was not found' });
                    if ((baselineAudit.project_id && baselineAudit.project_id !== projectId) || (baselineAudit.client_id && baselineAudit.client_id !== clientId)) {
                        return reply.code(409).send({ error: 'Recheck must use the same client and project as the selected audit' });
                    }
                    if (siteHostname(baselineAudit.site_url) !== siteHostname(url)) return reply.code(409).send({ error: 'Recheck URL must use the same website as the selected audit' });
                } else if (projectId) {
                    const baselineResult = await db.query(`SELECT id, client_id, project_id, site_url, issues FROM technical_audits WHERE agency_id = $1 AND project_id = $2 ORDER BY created_at DESC LIMIT 20`, [ctx.agencyId, projectId]);
                    baselineAudit = baselineResult.rows.find((audit) => siteHostname(audit.site_url) === siteHostname(url)) || null;
                } else if (clientId) {
                    const baselineResult = await db.query(`SELECT id, client_id, project_id, site_url, issues FROM technical_audits WHERE agency_id = $1 AND client_id = $2 ORDER BY created_at DESC LIMIT 20`, [ctx.agencyId, clientId]);
                    baselineAudit = baselineResult.rows.find((audit) => siteHostname(audit.site_url) === siteHostname(url)) || null;
                }
                log.info({ url, maxPages, recheckOfAuditId: baselineAudit?.id || null }, 'technical seo audit started');
                const result = await auditSite(url, { maxPages, checkSecurityHeaders });
                const comparison = baselineAudit ? { baselineAuditId: baselineAudit.id, ...compareTechnicalAudits(baselineAudit.issues, result.issues, result.pages) } : null;
                const insert = await db.query(
                    `INSERT INTO technical_audits
                     (user_id, agency_id, client_id, project_id, site_url, status, pages_crawled, overall_score, summary, issues, pages, robots_txt, sitemaps, recheck_of_audit_id, comparison)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
                    [ctx?.userId || null, ctx?.agencyId || null, clientId, projectId, result.siteUrl, 'completed', result.summary.pagesCrawled, result.overall,
                        JSON.stringify(result.summary), JSON.stringify(result.issues), JSON.stringify(result.pages), JSON.stringify(result.robotsTxt), JSON.stringify(result.sitemaps),
                        baselineAudit?.id || null, comparison ? JSON.stringify(comparison) : null]
                );
                if (comparison && projectId) {
                    const { rows: origins } = await db.query(
                        `SELECT DISTINCT origin.id, origin.site_url, origin.issues
                         FROM seo_tasks task JOIN technical_audits origin ON origin.id = task.technical_audit_id
                         WHERE task.project_id = $1 AND task.agency_id = $2 AND task.client_id = $3
                           AND origin.project_id = $1 AND origin.agency_id = $2 AND origin.client_id = $3
                           AND task.technical_issue_key IS NOT NULL`,
                        [projectId, ctx.agencyId, clientId]
                    );
                    const checks = [];
                    for (const origin of origins) {
                        if (siteHostname(origin.site_url) !== siteHostname(url)) continue;
                        const findingComparison = origin.id === baselineAudit.id ? comparison
                            : compareTechnicalAudits(origin.issues, result.issues, result.pages);
                        for (const [findings, status] of [
                            [findingComparison.stillDetected, 'still_detected'],
                            [findingComparison.unverified, 'unverified'],
                            [findingComparison.notDetected, 'not_detected'],
                        ]) {
                            for (const finding of findings) checks.push({ auditId: origin.id, key: finding.key, status });
                        }
                    }
                    if (checks.length) await db.query(
                        `UPDATE seo_tasks AS task SET finding_status = checked.status, finding_checked_at = NOW(), finding_checked_audit_id = $3, updated_at = NOW()
                         FROM unnest($4::int[], $5::text[], $6::text[]) AS checked(audit_id, issue_key, status)
                         WHERE task.project_id = $1 AND task.agency_id = $2 AND task.technical_issue_key = checked.issue_key
                           AND task.technical_audit_id = checked.audit_id`,
                        [projectId, ctx.agencyId, insert.rows[0].id, checks.map(item => item.auditId),
                            checks.map(item => item.key), checks.map(item => item.status)]
                    );
                }
                return { success: true, auditId: insert.rows[0].id, clientId, projectId, comparison, result };
            } catch (err) {
                log.error({ err: err.message, url }, 'technical seo audit failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });


    fastify.post('/api/technical/pagespeed', {
        schema: {
            body: {
                type: 'object',
                required: ['url'],
                properties: {
                    url: { type: 'string', maxLength: 2048 },
                    strategy: { type: 'string', enum: ['mobile', 'desktop'], default: 'mobile' },
                    clientId: { type: ['string', 'null'], format: 'uuid' },
                    projectId: { type: 'string', format: 'uuid' },
                },
            },
        },
        handler: async (request, reply) => {
            const { url, strategy = 'mobile', projectId = null } = request.body;
            let { clientId = null } = request.body;
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            try {
                if (projectId) {
                    const { rows: [project] } = await db.query(
                        `SELECT p.client_id FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
                         WHERE p.id = $1 AND c.agency_id = $2
                           AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`,
                        [projectId, ctx.agencyId, ctx.role, ctx.userId]
                    );
                    if (!project || (clientId && clientId !== project.client_id)) {
                        return reply.code(404).send({ error: 'Project not found for this client' });
                    }
                    clientId = project.client_id;
                }
                if (clientId && !await assertClientAccess(db, clientId, ctx.agencyId)) {
                    return reply.code(403).send({ error: 'Client not found or access denied' });
                }
                log.info({ url, strategy, clientId }, 'PageSpeed check started');
                const result = await runPageSpeed(url, { strategy });
                const insert = await db.query(
                    `INSERT INTO page_speed_checks
                     (user_id, agency_id, client_id, url, final_url, strategy, performance_score, accessibility_score, best_practices_score, seo_score, result, project_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
                     RETURNING id, created_at`,
                    [
                        ctx?.userId || null,
                        ctx?.agencyId || null,
                        clientId || null,
                        result.url,
                        result.finalUrl || result.url,
                        result.strategy || strategy,
                        result.scores?.performance ?? null,
                        result.scores?.accessibility ?? null,
                        result.scores?.bestPractices ?? null,
                        result.scores?.seo ?? null,
                        JSON.stringify(result),
                        projectId,
                    ]
                );
                return { success: true, checkId: insert.rows[0].id, createdAt: insert.rows[0].created_at, result };
            } catch (err) {
                log.error({ err: err.message, url, strategy, clientId }, 'PageSpeed check failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });


    fastify.get('/api/technical/pagespeed/checks', {
        schema: { querystring: { type: 'object', properties: {
            clientId: { type: 'string', format: 'uuid' }, projectId: { type: 'string', format: 'uuid' },
        } } },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { clientId, projectId } = request.query || {};
            try {

                const result = await db.query(
                    `SELECT psc.id, psc.client_id, c.name AS client_name, psc.url, psc.final_url, psc.strategy,
                            psc.performance_score, psc.accessibility_score, psc.best_practices_score,
                            psc.seo_score, psc.created_at
                     FROM page_speed_checks psc
                     LEFT JOIN seo_clients c ON c.id = psc.client_id
                     WHERE psc.agency_id = $1 AND ($2::uuid IS NULL OR psc.client_id = $2)
                       AND ($3::uuid IS NULL OR psc.project_id = $3)
                       AND ($4 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $5)
                     ORDER BY psc.created_at DESC
                     LIMIT 20`,
                    [ctx.agencyId, clientId || null, projectId || null, ctx.role, ctx.userId]
                );
                return { success: true, checks: result.rows };
            } catch (err) {
                log.error({ err: err.message, clientId }, 'PageSpeed checks lookup failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    fastify.get('/api/technical/pagespeed/checks/:id', {
        schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [check] } = await db.query(
            `SELECT p.id, p.project_id, p.result FROM page_speed_checks p
             LEFT JOIN seo_clients c ON c.id = p.client_id AND c.agency_id = p.agency_id
             WHERE p.id = $1 AND p.agency_id = $2
               AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`,
            [request.params.id, ctx.agencyId, ctx.role, ctx.userId]
        );
        if (!check) return reply.code(404).send({ error: 'PageSpeed check not found' });
        return { success: true, checkId: check.id, projectId: check.project_id, result: check.result };
    });

    fastify.post('/api/technical/pagespeed/checks/:id/tasks', {
        schema: {
            params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
            body: { type: 'object', required: ['findingKey'], properties: { findingKey: { type: 'string', maxLength: 160 } } },
        },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [task] } = await db.query(
            `INSERT INTO seo_tasks (user_id, agency_id, client_id, project_id, title, description, category,
                pagespeed_check_id, pagespeed_finding_key, pagespeed_evidence)
             SELECT $3, c.agency_id, c.id, p.id, LEFT(finding->>'title', 240),
                CONCAT_WS(' · ', 'PageSpeed check #' || check_row.id, finding->>'source', finding->>'scope',
                    finding->>'url', finding->>'recordPeriod', finding->>'formFactor', finding->>'strategy'),
                'technical', check_row.id, $2, finding
             FROM page_speed_checks check_row JOIN seo_projects p ON p.id = check_row.project_id
             JOIN seo_clients c ON c.id = p.client_id AND c.id = check_row.client_id
             CROSS JOIN LATERAL jsonb_array_elements(check_row.result->'findings') finding
             WHERE check_row.id = $1 AND check_row.agency_id = $4 AND c.agency_id = $4
               AND finding->>'key' = $2 AND ($5 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $3)
             ON CONFLICT (pagespeed_check_id, pagespeed_finding_key) WHERE pagespeed_check_id IS NOT NULL
             DO UPDATE SET pagespeed_finding_key = EXCLUDED.pagespeed_finding_key RETURNING id, title, project_id`,
            [request.params.id, request.body.findingKey, ctx.userId, ctx.agencyId, ctx.role]
        );
        if (!task) return reply.code(404).send({ error: 'Saved project PageSpeed finding not found' });
        return { success: true, task };
    });

    fastify.get('/api/technical/audit/:id', {
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { id } = request.params;

            try {
                const result = await db.query(
                    `SELECT id, site_url, client_id, project_id, pages_crawled, overall_score, summary, issues, pages, robots_txt, sitemaps, recheck_of_audit_id, comparison, created_at
                     FROM technical_audits
                     WHERE id = $1 AND agency_id = $2
                     LIMIT 1`,
                    [id, ctx.agencyId]
                );

                if (!result.rows.length) {
                    return reply.code(404).send({ error: 'Audit not found' });
                }

                const row = result.rows[0];
                return {
                    success: true,
                    result: {
                        auditId: row.id,
                        siteUrl: row.site_url,
                        clientId: row.client_id,
                        projectId: row.project_id,
                        overall: row.overall_score,
                        summary: row.summary || {},
                        issues: row.issues || [],
                        pages: row.pages || [],
                        robotsTxt: row.robots_txt || {},
                        sitemaps: row.sitemaps || [],
                        analyzedAt: row.created_at,
                        recheckOfAuditId: row.recheck_of_audit_id,
                        comparison: row.comparison || null,
                    },
                };
            } catch (err) {
                log.error({ err: err.message, id }, 'technical seo audit lookup failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    fastify.get('/api/technical/audits', {
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;

            try {
                const result = await db.query(
                    `SELECT id, site_url, client_id, project_id, pages_crawled, overall_score, recheck_of_audit_id, created_at
                     FROM technical_audits
                     WHERE agency_id = $1
                     ORDER BY created_at DESC
                     LIMIT 20`,
                    [ctx.agencyId]
                );

                return {
                    success: true,
                    audits: result.rows,
                };
            } catch (err) {
                log.error({ err: err.message }, 'technical seo audits lookup failed');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    fastify.post('/api/technical/audit/:id/tasks', {
        schema: {
            body: {
                type: 'object',
                required: ['projectId', 'issueIndex'],
                properties: {
                    projectId: { type: 'string', format: 'uuid' },
                    issueIndex: { type: 'integer', minimum: 0, maximum: 999 },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { id } = request.params;
            const { projectId, issueIndex } = request.body;

            try {
                const auditResult = await db.query(
                    `SELECT id, agency_id, client_id, project_id, site_url, issues
                     FROM technical_audits
                     WHERE id = $1 AND agency_id = $2
                     LIMIT 1`,
                    [id, ctx.agencyId]
                );
                const audit = auditResult.rows[0];
                if (!audit) return reply.code(404).send({ error: 'Audit not found or access denied' });

                const project = await assertProjectAccess(db, projectId, ctx.agencyId);
                if (!project) return reply.code(403).send({ error: 'Project not found or access denied' });
                if (audit.project_id && audit.project_id !== projectId) {
                    return reply.code(409).send({ error: 'This audit is already assigned to a different project' });
                }
                if (audit.client_id && audit.client_id !== project.client_id) {
                    return reply.code(409).send({ error: 'This audit is already assigned to a different client' });
                }

                const issues = Array.isArray(audit.issues) ? audit.issues : [];
                const issue = issues[issueIndex];
                if (!issue) return reply.code(404).send({ error: 'Finding not found in this audit' });

                const issueKey = technicalIssueKey(issue);
                const sourceUrl = issue.affectedUrls?.[0] || audit.site_url;
                const assignment = await db.query(
                    `UPDATE technical_audits SET client_id = $1, project_id = $2
                     WHERE id = $3 AND agency_id = $4
                       AND (client_id IS NULL OR client_id = $1)
                       AND (project_id IS NULL OR project_id = $2)
                     RETURNING id`,
                    [project.client_id, projectId, audit.id, ctx.agencyId]
                );
                if (!assignment.rows.length) {
                    return reply.code(409).send({ error: 'This audit was assigned to a different client or project' });
                }

                const existingResult = await db.query(
                    `SELECT * FROM seo_tasks
                     WHERE project_id = $1 AND technical_audit_id = $2 AND technical_issue_key = $3
                     LIMIT 1`,
                    [projectId, audit.id, issueKey]
                );
                const existingTask = existingResult.rows[0] || null;

                const task = existingTask || await createTask({
                    projectId,
                    clientId: project.client_id,
                    title: String(issue.name || 'Review technical finding').slice(0, 240),
                    description: [
                        issue.desc || '',
                        issue.current ? `Current: ${issue.current}` : '',
                        issue.expected ? `Expected: ${issue.expected}` : '',
                        issue.fix ? `Recommended fix: ${issue.fix}` : '',
                        `Source: Technical audit #${audit.id}`,
                        `Source page: ${sourceUrl}`,
                    ].filter(Boolean).join('\n\n'),
                    category: 'technical',
                    impact: issue.severity === 'critical' ? 'high' : issue.severity === 'good' ? 'low' : 'medium',
                    priority: issue.severity === 'critical' ? 'high' : issue.severity === 'good' ? 'low' : 'medium',
                    technicalAuditId: audit.id,
                    technicalIssueKey: issueKey,
                    technicalIssueUrl: sourceUrl,
                }, ctx.userId);
                if (!task) throw new Error('Could not create or find a task for this finding');

                return { success: true, created: !existingTask, task };
            } catch (err) {
                log.error({ err: err.message, auditId: id, projectId }, 'Failed to create task from technical finding');
                return reply.code(err.message.includes('not found or access denied') ? 403 : 500).send({ error: err.message });
            }
        },
    });
}

function siteHostname(value) {
    try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

module.exports = technicalRoutes;
