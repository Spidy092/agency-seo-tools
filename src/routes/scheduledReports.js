const { findTaskProject } = require('../services/projectTaskWorkflow');
const { requireAgencyContext } = require('../utils/authHelper');
const { verifyConnection } = require('../services/emailService');
const { computeNextRunAt } = require('../workers/scheduledReports');
const { createLogger } = require('../utils/logger');

const log = createLogger('routes:scheduled-reports');
const recipientPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function scheduledReportRoutes(fastify, options) {
    const { db } = options;

    // ─── List scheduled reports ───
    fastify.get('/api/scheduled-reports', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;

        // Owner/manager see all agency schedules; agents see schedules for their assigned clients or created by them
        const agentFilter = ctx.role === 'agent'
            ? `AND ((sr.client_id IS NULL AND sr.user_id = $2) OR (sc.agency_id = sr.agency_id AND (sc.assigned_to IS NULL OR sc.assigned_to = $2)))`
            : '';
        const params = ctx.role === 'agent' ? [ctx.agencyId, ctx.userId] : [ctx.agencyId];

        const { rows } = await db.query(
            `SELECT sr.*, sc.name AS client_name, p.name AS project_name
             FROM scheduled_reports sr
             LEFT JOIN seo_clients sc ON sc.id = sr.client_id
             LEFT JOIN seo_projects p ON p.id = sr.project_id
             WHERE sr.agency_id = $1
               ${agentFilter}
            ORDER BY sr.created_at DESC`,
            params
        );

        return { success: true, schedules: rows };
    });

    // ─── Create scheduled report ───
    fastify.post('/api/scheduled-reports', {
        schema: {
            body: {
                type: 'object',
                required: ['domain', 'recipients'],
                properties: {
                    clientId: { type: 'string', format: 'uuid' },
                    projectId: { type: 'string', format: 'uuid' },
                    domain: { type: 'string', maxLength: 2048 },
                    title: { type: 'string', maxLength: 200, default: 'Monthly SEO Report' },
                    recipients: { type: 'array', items: { type: 'string', maxLength: 320 }, minItems: 1, maxItems: 20 },
                    frequency: { type: 'string', enum: ['weekly', 'biweekly', 'monthly'], default: 'monthly' },
                    dayOfWeek: { type: 'integer', minimum: 0, maximum: 6, default: 1 },
                    dayOfMonth: { type: 'integer', minimum: 1, maximum: 28, default: 1 },
                    hour: { type: 'integer', minimum: 0, maximum: 23, default: 8 },
                    reportOptions: { type: 'object', maxProperties: 30 },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const {
                clientId = null, projectId, domain, title = 'Monthly SEO Report',
                recipients, frequency = 'monthly', dayOfWeek = 1,
                dayOfMonth = 1, hour = 8, reportOptions = {},
            } = request.body;

            // Basic email validation
            const invalidEmails = recipients.filter(r => !recipientPattern.test(r));
            if (invalidEmails.length) {
                return reply.code(400).send({ error: `Invalid email(s): ${invalidEmails.join(', ')}` });
            }

            const project = projectId ? await findTaskProject(db, projectId, ctx) : null;
            if (projectId && (!project || (clientId && project.client_id !== clientId))) {
                return reply.code(404).send({ error: 'Project not found' });
            }
            const scopedClientId = project?.client_id || clientId;
            if (scopedClientId) {
                const { rowCount } = await db.query(
                    `SELECT id FROM seo_clients WHERE id = $1 AND agency_id = $2
                     AND ($3 <> 'agent' OR assigned_to IS NULL OR assigned_to = $4)`,
                    [scopedClientId, ctx.agencyId, ctx.role, ctx.userId]
                );
                if (!rowCount) return reply.code(404).send({ error: 'Client not found' });
            }

            const schedule = {
                frequency, day_of_week: dayOfWeek, day_of_month: dayOfMonth, hour,
            };
            const nextRun = computeNextRunAt(schedule);

            const { rows } = await db.query(
                `INSERT INTO scheduled_reports
                 (user_id, agency_id, client_id, domain, title, recipients, frequency, day_of_week, day_of_month, hour, report_options, next_run_at, project_id, schedule_utc)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, TRUE)
                 RETURNING *`,
                [
                    ctx.userId, ctx.agencyId, scopedClientId, domain, title,
                    JSON.stringify(recipients), frequency, dayOfWeek, dayOfMonth, hour,
                    JSON.stringify(reportOptions), nextRun, projectId || null,
                ]
            );

            log.info({ scheduleId: rows[0].id, domain, frequency }, 'scheduled report created');
            return { success: true, schedule: rows[0] };
        },
    });

    // ─── Update scheduled report ───
    fastify.put('/api/scheduled-reports/:id', {
        schema: {
            body: {
                type: 'object',
                properties: {
                    title: { type: 'string', maxLength: 200 },
                    recipients: { type: 'array', items: { type: 'string', maxLength: 320 }, minItems: 1, maxItems: 20 },
                    frequency: { type: 'string', enum: ['weekly', 'biweekly', 'monthly'] },
                    dayOfWeek: { type: 'integer', minimum: 0, maximum: 6 },
                    dayOfMonth: { type: 'integer', minimum: 1, maximum: 28 },
                    hour: { type: 'integer', minimum: 0, maximum: 23 },
                    isActive: { type: 'boolean' },
                    reportOptions: { type: 'object', maxProperties: 30 },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { id } = request.params;
            const body = request.body;
            if (body.recipients?.some(email => !recipientPattern.test(email))) {
                return reply.code(400).send({ error: 'Enter valid recipient email addresses' });
            }

            // Verify ownership / access: owner/manager can manage any agency schedule, agents only their own
            const agentFilter = ctx.role === 'agent' ? `AND user_id = $3` : '';
            const checkParams = ctx.role === 'agent' ? [id, ctx.agencyId, ctx.userId] : [id, ctx.agencyId];
            const existing = await db.query(
                `SELECT * FROM scheduled_reports WHERE id = $1 AND agency_id = $2 ${agentFilter}`,
                checkParams
            );
            if (!existing.rows.length) {
                return reply.code(404).send({ error: 'Schedule not found' });
            }

            const current = existing.rows[0];
            if (ctx.role === 'agent' && current.client_id) {
                const { rowCount } = await db.query(
                    `SELECT id FROM seo_clients WHERE id = $1 AND agency_id = $2
                     AND (assigned_to IS NULL OR assigned_to = $3)`,
                    [current.client_id, ctx.agencyId, ctx.userId]
                );
                if (!rowCount) return reply.code(404).send({ error: 'Schedule not found' });
            }
            const frequency = body.frequency || current.frequency;
            const dayOfWeek = body.dayOfWeek ?? current.day_of_week;
            const dayOfMonth = body.dayOfMonth ?? current.day_of_month;
            const hour = body.hour ?? current.hour;

            const timingChanged = ['frequency', 'dayOfWeek', 'dayOfMonth', 'hour'].some(field => body[field] !== undefined);
            const nextRun = timingChanged ? computeNextRunAt({ frequency, day_of_week: dayOfWeek, day_of_month: dayOfMonth, hour, schedule_utc: current.schedule_utc }) : null;

            const { rows } = await db.query(
                `UPDATE scheduled_reports SET
                    title = COALESCE($1, title),
                    recipients = COALESCE($2, recipients),
                    frequency = $3,
                    day_of_week = $4,
                    day_of_month = $5,
                    hour = $6,
                    is_active = COALESCE($7, is_active),
                    report_options = COALESCE($8, report_options),
                    next_run_at = COALESCE($9, next_run_at),
                    run_state = CASE WHEN $9 IS NOT NULL OR (run_state = 'running' AND $7 = FALSE) THEN 'ready' ELSE run_state END,
                    run_attempts = CASE WHEN $9 IS NOT NULL THEN 0 ELSE run_attempts END,
                    retry_at = CASE WHEN $9 IS NOT NULL THEN NULL ELSE retry_at END,
                    last_error = CASE WHEN $9 IS NOT NULL THEN NULL ELSE last_error END,
                    lease_token = CASE WHEN $9 IS NOT NULL OR $7 = FALSE THEN NULL ELSE lease_token END,
                    lease_until = CASE WHEN $9 IS NOT NULL OR $7 = FALSE THEN NULL ELSE lease_until END
                 WHERE id = $10
                 RETURNING *`,
                [
                    body.title || null,
                    body.recipients ? JSON.stringify(body.recipients) : null,
                    frequency, dayOfWeek, dayOfMonth, hour,
                    body.isActive ?? null,
                    body.reportOptions ? JSON.stringify(body.reportOptions) : null,
                    nextRun, id,
                ]
            );

            return { success: true, schedule: rows[0] };
        },
    });

    fastify.post('/api/scheduled-reports/:id/retry', {
        schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1, maximum: 2147483647 } } } },
    }, async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { rows: [schedule] } = await db.query(
            `UPDATE scheduled_reports s
             SET run_state = 'ready', run_attempts = 0, retry_at = NULL, last_error = NULL
             WHERE s.id = $1 AND s.agency_id = $2 AND s.run_state = 'failed' AND s.is_active
               AND ($3 <> 'agent' OR (s.user_id = $4 AND (s.client_id IS NULL OR EXISTS (
                    SELECT 1 FROM seo_clients c WHERE c.id = s.client_id AND c.agency_id = $2
                    AND (c.assigned_to IS NULL OR c.assigned_to = $4)
               )))) RETURNING s.id`,
            [request.params.id, ctx.agencyId, ctx.role, ctx.userId]
        );
        if (!schedule) return reply.code(404).send({ error: 'No active failed schedule available to retry' });
        return { success: true };
    });

    // ─── Delete scheduled report ───
    fastify.delete('/api/scheduled-reports/:id', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const { id } = request.params;

        const agentFilter = ctx.role === 'agent' ? `AND user_id = $3` : '';
        const params = ctx.role === 'agent' ? [id, ctx.agencyId, ctx.userId] : [id, ctx.agencyId];

        const { rowCount } = await db.query(
            `DELETE FROM scheduled_reports WHERE id = $1 AND agency_id = $2 ${agentFilter}`,
            params
        );

        if (!rowCount) {
            return reply.code(404).send({ error: 'Schedule not found' });
        }

        return { success: true };
    });

    // ─── Send test email ───
    fastify.post('/api/scheduled-reports/test', {
        schema: {
            body: {
                type: 'object',
                required: ['email'],
                properties: {
                    email: { type: 'string', maxLength: 320 },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await requireAgencyContext(request, reply, db);
            if (!ctx) return;
            const { email } = request.body;
            const { sendEmail } = require('../services/emailService');

            try {
                await sendEmail({
                    to: email,
                    subject: 'Keyword Analyzer — Email Test',
                    html: '<h2>Email is working!</h2><p>Your SMTP configuration is correct. Scheduled reports will be delivered to this address.</p>',
                    text: 'Email is working! Your SMTP configuration is correct.',
                });
                return { success: true, message: `Test email sent to ${email}` };
            } catch (err) {
                log.error({ err: err.message, email }, 'test email failed');
                return reply.code(500).send({ error: 'Failed to send test email: ' + err.message });
            }
        },
    });

    // ─── Check SMTP status ───
    fastify.get('/api/scheduled-reports/smtp-status', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const status = await verifyConnection();
        return { success: true, ...status };
    });
}

module.exports = scheduledReportRoutes;
