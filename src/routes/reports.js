const { normalizeRecipients, reportDeliveryReceipt } = require('../services/reportDeliveryReceipt');
/**
 * 📊 Agency Report Routes — Agency-scoped
 * Generates PDF/HTML reports for client SEO work.
 */

const { sendEmail } = require('../services/emailService');
const { renderEmailReport } = require('../services/emailReportTemplate');
const { buildReport } = require('../services/reportService');
const { createLogger } = require('../utils/logger');
const { getAgencyContext } = require('../utils/authHelper');

const log = createLogger('routes:reports');

async function reportRoutes(fastify, options) {
    const { db } = options;

    // ─── Generate Report Data (JSON) ───
    fastify.post('/api/reports/generate', {
        schema: { body: { type: 'object', properties: {
            clientId: { type: ['string', 'null'], format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            saveDraft: { type: 'boolean' },
        } } },
    }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { clientId, projectId, domain, periodDays = 30, reportTitle, includePageSpeed = true, saveDraft = false } = request.body || {};

        if (!clientId) {
            return reply.code(400).send({ error: 'Choose a client before generating a report so every source stays agency-scoped' });
        }

        try {
            const client = await db.query(
                `SELECT id FROM seo_clients WHERE id = $1 AND agency_id = $2
                 AND ($3 <> 'agent' OR assigned_to IS NULL OR assigned_to = $4)`,
                [clientId, ctx.agencyId, ctx.role, ctx.userId]
            );
            if (!client.rows.length) return reply.code(404).send({ error: 'Client not found in this agency workspace' });

            log.info({ clientId, domain, periodDays, includePageSpeed }, 'Generating report');
            const report = await buildReport(db, { clientId, projectId, domain, agencyId: ctx.agencyId, periodDays, reportTitle, includePageSpeed });
            if (!saveDraft) return { success: true, report };
            const { rows: [draft] } = await db.query(
                `INSERT INTO seo_reports (title, client_name, domain, period_days, report_data,
                    agency_id, source_client_id, source_project_id, server_snapshot)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE) RETURNING id`,
                [report.meta.title, report.meta.clientName, report.meta.domain, report.meta.periodDays,
                    JSON.stringify(report), ctx.agencyId, clientId, projectId || null]
            );
            return { success: true, report, reportId: draft.id };
        } catch (err) {
            if (err.statusCode === 404) return reply.code(404).send({ error: 'Project not found for this client' });
            log.error({ err: err.message }, 'Failed to generate report');
            return reply.code(500).send({ error: 'Unable to generate this report right now' });
        }
    });

    // ─── Get Saved Reports List (agency-scoped) ───
    fastify.get('/api/reports', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        try {
            const result = await db.query(
                `SELECT id, title, client_name, domain, period_days, generated_at,
                        share_expires_at, approved_at, delivery_started_at, delivery_sent_at, delivery_failed_at, delivery_receipt,
                        server_snapshot, report_data #>> '{data,taskProject,name}' AS task_project,
                        (delivery_recipients IS NOT NULL) AS scheduled_delivery,
                        (share_token_hash IS NOT NULL AND share_expires_at > NOW()) AS has_share_link
                 FROM seo_reports
                 WHERE agency_id = $1
                   AND ($2 <> 'agent' OR source_client_id IS NULL OR EXISTS (
                       SELECT 1 FROM seo_clients c WHERE c.id = source_client_id AND c.agency_id = $1
                         AND (c.assigned_to IS NULL OR c.assigned_to = $3)
                   ))
                 ORDER BY generated_at DESC
                 LIMIT 50`,
                [ctx.agencyId, ctx.role, ctx.userId]
            );
            return { reports: result.rows, canApprove: ['owner', 'manager'].includes(ctx.role) };
        } catch (err) {
            // Table might not exist yet, return empty gracefully
            log.warn({ err: err.message }, 'seo_reports table not found, returning empty');
            return { reports: [] };
        }
    });

    // ─── Save a Report (agency-scoped) ───
    fastify.post('/api/reports/save', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { report } = request.body || {};
        if (!report || typeof report !== 'object' || Array.isArray(report)) {
            return reply.code(400).send({ error: 'No report data provided' });
        }
        // Evidence references are generated from stored records only.
        const imported = { ...report, data: { ...report.data } };
        delete imported.data.completedTaskEvidence;
        delete imported.data.taskProject;

        try {
            const result = await db.query(
                `INSERT INTO seo_reports (title, client_name, domain, period_days, report_data, agency_id, generated_at)
                 VALUES ($1, $2, $3, $4, $5::jsonb, $6, NOW())
                 RETURNING id`,
                [
                    report?.meta?.title || 'SEO Report',
                    report?.meta?.clientName || '',
                    report?.meta?.domain || '',
                    report?.meta?.periodDays || 30,
                    JSON.stringify(imported),
                    ctx.agencyId,
                ]
            );
            return { success: true, reportId: result.rows[0].id };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to save report');
            return reply.code(500).send({ error: 'Unable to save this report right now' });
        }
    });

    fastify.post('/api/reports/:id/approve', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });
        if (!['owner', 'manager'].includes(ctx.role)) return reply.code(403).send({ error: 'Reviewer role required' });
        const { rows } = await db.query(
            `UPDATE seo_reports SET approved_at = COALESCE(approved_at, NOW()),
                approved_by = CASE WHEN approved_at IS NULL THEN $3 ELSE approved_by END
             WHERE id = $1 AND agency_id = $2 RETURNING approved_at`,
            [request.params.id, ctx.agencyId, ctx.userId]
        );
        if (!rows.length) return reply.code(404).send({ error: 'Report not found' });
        return { approvedAt: rows[0].approved_at };
    });

    fastify.post('/api/reports/:id/deliver', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });
        if (!['owner', 'manager'].includes(ctx.role)) return reply.code(403).send({ error: 'Reviewer role required' });
        const supplied = request.body?.recipients;
        if (supplied !== undefined && (!Array.isArray(supplied) || supplied.length < 1 || supplied.length > 20 ||
            supplied.some(value => typeof value !== 'string' || value.length > 320 || !/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(value.trim())))) {
            return reply.code(400).send({ error: 'Enter one to twenty valid recipient addresses' });
        }
        const params = [request.params.id, ctx.agencyId];
        const { rows: [report] } = await db.query(
            `UPDATE seo_reports SET delivery_started_at = NOW(),
                delivery_recipients = COALESCE(delivery_recipients, $3::jsonb)
             WHERE id = $1 AND agency_id = $2 AND approved_at IS NOT NULL
               AND delivery_started_at IS NULL
               AND (delivery_recipients IS NOT NULL OR (server_snapshot AND $3::jsonb IS NOT NULL))
               AND (delivery_recipients IS NULL OR $3::jsonb IS NULL)
             RETURNING title, report_data, delivery_recipients`,
            [...params, supplied ? JSON.stringify(normalizeRecipients(supplied)) : null]
        );
        if (!report) return reply.code(409).send({ error: 'Report is unavailable for delivery or already attempted' });

        let receipt;
        try {
            const result = await sendEmail({
                to: report.delivery_recipients,
                subject: report.title,
                html: renderEmailReport(report.report_data),
                text: 'Your approved SEO report is ready.',
            });
            receipt = reportDeliveryReceipt(result, report.delivery_recipients);
        } catch (err) {
            log.warn({ reportId: request.params.id, code: err.code }, 'Report delivery outcome uncertain');
            receipt = { status: 'unconfirmed', recipientCount: report.delivery_recipients.length };
        }

        await db.query(
            `WITH saved AS (
                UPDATE seo_reports SET delivery_receipt = $3::jsonb,
                    delivery_sent_at = CASE WHEN $4 THEN NOW() END,
                    delivery_failed_at = CASE WHEN NOT $4 THEN NOW() END
                WHERE id = $1 AND agency_id = $2 RETURNING delivery_schedule_id
             )
             UPDATE scheduled_reports SET last_sent_at = NOW()
             WHERE $4 AND agency_id = $2 AND id IN (SELECT delivery_schedule_id FROM saved)`,
            [...params, JSON.stringify(receipt), receipt.status === 'accepted']
        );
        if (receipt.status === 'unconfirmed') return reply.code(502).send({ error: 'SMTP acceptance could not be confirmed', receipt });
        return { success: true, receipt };
    });

    // ─── Get a Saved Report ───
    fastify.get('/api/reports/:id', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = request.params;
        try {
            const result = await db.query(
                `SELECT report_data FROM seo_reports r WHERE id = $1 AND agency_id = $2
                 AND ($3 <> 'agent' OR source_client_id IS NULL OR EXISTS (
                    SELECT 1 FROM seo_clients c WHERE c.id = r.source_client_id AND c.agency_id = $2
                    AND (c.assigned_to IS NULL OR c.assigned_to = $4)
                 ))`,
                [id, ctx.agencyId, ctx.role, ctx.userId]
            );
            if (!result.rows.length) return reply.code(404).send({ error: 'Report not found' });
            return { report: result.rows[0].report_data };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to fetch report');
            return reply.code(500).send({ error: 'Unable to load this report right now' });
        }
    });

    // ─── Delete a Report (agency-scoped) ───
    fastify.delete('/api/reports/:id', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = request.params;
        try {
            const result = await db.query(
                `DELETE FROM seo_reports r WHERE id = $1 AND agency_id = $2
                 AND ($3 <> 'agent' OR source_client_id IS NULL OR EXISTS (
                    SELECT 1 FROM seo_clients c WHERE c.id = r.source_client_id AND c.agency_id = $2
                    AND (c.assigned_to IS NULL OR c.assigned_to = $4)
                 )) RETURNING id`,
                [id, ctx.agencyId, ctx.role, ctx.userId]
            );
            if (!result.rows.length) return reply.code(404).send({ error: 'Report not found' });
            return { success: true };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to delete report');
            return reply.code(500).send({ error: 'Unable to delete this report right now' });
        }
    });

    // ─── Render HTML Report (for printing / PDF export) ───
    fastify.get('/reports/:id/html', async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = request.params;
        try {
            const result = await db.query(
                `SELECT report_data FROM seo_reports r WHERE id = $1 AND agency_id = $2
                 AND ($3 <> 'agent' OR source_client_id IS NULL OR EXISTS (
                    SELECT 1 FROM seo_clients c WHERE c.id = r.source_client_id AND c.agency_id = $2
                    AND (c.assigned_to IS NULL OR c.assigned_to = $4)
                 ))`,
                [id, ctx.agencyId, ctx.role, ctx.userId]
            );
            if (!result.rows.length) return reply.code(404).send({ error: 'Report not found' });
            const report = result.rows[0].report_data;
            return reply.view('report.ejs', { report, shared: false });
        } catch (err) {
            log.error({ err: err.message }, 'Failed to render HTML report');
            return reply.code(500).send({ error: 'Unable to render this report right now' });
        }
    });
}

module.exports = reportRoutes;
