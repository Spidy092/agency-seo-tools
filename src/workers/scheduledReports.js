const cron = require('node-cron');
const { randomUUID } = require('node:crypto');
const { buildReport } = require('../services/reportService');
const { createLogger } = require('../utils/logger');

const log = createLogger('scheduled-reports');
const MAX_ATTEMPTS = 3;

function computeNextRunAt(schedule, now = new Date()) {
    const hour = schedule.hour ?? 8;
    const local = schedule.schedule_utc === false;
    const setHours = local ? 'setHours' : 'setUTCHours';
    const getDay = local ? 'getDay' : 'getUTCDay';
    const getDate = local ? 'getDate' : 'getUTCDate';
    const setDate = local ? 'setDate' : 'setUTCDate';
    const getMonth = local ? 'getMonth' : 'getUTCMonth';
    const setMonth = local ? 'setMonth' : 'setUTCMonth';
    const next = new Date(now);
    next[setHours](hour, 0, 0, 0);
    if (schedule.frequency === 'monthly') {
        next[setDate](Math.min(schedule.day_of_month ?? 1, 28));
        if (next <= now) next[setMonth](next[getMonth]() + 1);
        return next;
    }

    const weekday = schedule.day_of_week ?? 1;
    const scheduled = schedule.next_run_at && new Date(schedule.next_run_at);
    if (schedule.frequency === 'biweekly' && scheduled && scheduled <= now && scheduled[getDay]() === weekday) {
        scheduled[setHours](hour, 0, 0, 0);
        const elapsed = Math.max(0, Math.floor((now - scheduled) / (14 * 86400000)));
        scheduled[setDate](scheduled[getDate]() + elapsed * 14);
        if (scheduled <= now) scheduled[setDate](scheduled[getDate]() + 14);
        return scheduled;
    }
    const offset = (weekday - next[getDay]() + 7) % 7;
    next[setDate](next[getDate]() + offset + (offset === 0 && next <= now ? 7 : 0));
    return next;
}

async function claimSchedule(db) {
    const token = randomUUID();
    const { rows: [schedule] } = await db.query(
        `WITH due AS (
            SELECT id FROM scheduled_reports
            WHERE is_active AND run_state <> 'failed'
              AND COALESCE(next_run_at, '-infinity') <= NOW()
              AND (retry_at IS NULL OR retry_at <= NOW())
              AND (lease_until IS NULL OR lease_until <= NOW())
            ORDER BY COALESCE(retry_at, next_run_at) NULLS FIRST, id
            LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE scheduled_reports s
         SET next_run_at = COALESCE(s.next_run_at, NOW()),
             run_state = 'running', lease_token = $1, lease_until = NOW() + INTERVAL '10 minutes',
             run_attempts = s.run_attempts + 1
         FROM due WHERE s.id = due.id RETURNING s.*`,
        [token]
    );
    return schedule;
}

async function finishSchedule(db, schedule, report, failure) {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        const { rows: [current] } = await client.query(
            `SELECT * FROM scheduled_reports
             WHERE id = $1 AND lease_token = $2 AND is_active FOR UPDATE`,
            [schedule.id, schedule.lease_token]
        );
        if (!current) return;
        if (report) {
            const { rows: [draft] } = await client.query(
                `INSERT INTO seo_reports
                 (title, client_name, domain, period_days, report_data, agency_id, delivery_recipients, delivery_schedule_id,
                  source_client_id, source_project_id, server_snapshot)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE) RETURNING id`,
                [current.title, report.meta.clientName || '', current.domain, report.meta.periodDays,
                    JSON.stringify(report), current.agency_id, JSON.stringify(current.recipients), current.id, current.client_id, current.project_id]
            );
            await client.query(
                `UPDATE scheduled_reports SET run_state = 'ready', run_attempts = 0, retry_at = NULL,
                    lease_token = NULL, lease_until = NULL, last_error = NULL, last_report_id = $2,
                    last_run_at = NOW(), next_run_at = $3 WHERE id = $1`,
                [current.id, draft.id, computeNextRunAt(current)]
            );
        } else {
            const terminal = failure.permanent || current.run_attempts >= MAX_ATTEMPTS;
            const delayMinutes = 5 * 2 ** (current.run_attempts - 1);
            await client.query(
                `UPDATE scheduled_reports SET run_state = $2, last_error = $3, last_run_at = NOW(),
                    retry_at = CASE WHEN $2 = 'retrying' THEN NOW() + make_interval(mins => $4) ELSE NULL END,
                    lease_token = NULL, lease_until = NULL WHERE id = $1`,
                [current.id, terminal ? 'failed' : 'retrying', failure.message, delayMinutes]
            );
            if (terminal && current.project_id) {
                await client.query(
                    `INSERT INTO seo_tasks
                        (agency_id, client_id, project_id, title, description, category, automation_schedule_id, automation_due_at)
                     SELECT $1, c.id, p.id, $4, $5, 'general', $6, $7
                     FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
                     WHERE p.id = $2 AND c.id = $3 AND c.agency_id = $1
                     ON CONFLICT (automation_schedule_id, automation_due_at)
                        WHERE automation_schedule_id IS NOT NULL DO NOTHING`,
                    [current.agency_id, current.project_id, current.client_id, 'Recover scheduled report: ' + current.title,
                        'Open Reports, review the failed occurrence, and retry the draft after correcting the cause.',
                        current.id, current.next_run_at]
                );
            }
        }
        await client.query('COMMIT');
    } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
    }
}

async function checkAndSendDueReports(db, makeReport = buildReport) {
    for (let count = 0; count < 20; count++) {
        const schedule = await claimSchedule(db);
        if (!schedule) break;

        let report;
        let failure;
        try {
            if (schedule.run_attempts > MAX_ATTEMPTS) {
                failure = { permanent: true, message: 'The previous worker stopped before completing this draft.' };
            } else if (!Array.isArray(schedule.recipients) || !schedule.recipients.length) {
                failure = { permanent: true, message: 'Add a recipient before retrying this schedule.' };
            } else {
                const options = schedule.report_options || {};
                report = await makeReport(db, {
                    clientId: schedule.client_id,
                    projectId: schedule.project_id,
                    domain: schedule.domain,
                    agencyId: schedule.agency_id,
                    periodDays: Math.max(1, Math.min(365, parseInt(options.periodDays, 10) || 30)),
                    reportTitle: schedule.title,
                    includePageSpeed: options.includePageSpeed === true,
                    includeAi: false,
                });
            }
        } catch (error) {
            log.warn({ scheduleId: schedule.id, attempt: schedule.run_attempts, code: error.code }, 'report generation failed');
            failure = { permanent: error.statusCode === 404, message: error.statusCode === 404
                ? 'The linked client or project is unavailable.' : 'Draft generation failed.' };
        }
        await finishSchedule(db, schedule, report, failure);
    }
}

function startScheduledReports(db) {
    const check = () => checkAndSendDueReports(db).catch(error => {
        log.error({ code: error.code }, 'scheduled report worker check failed');
    });
    cron.schedule('* * * * *', check);
    setTimeout(check, 1000).unref();
}

module.exports = { startScheduledReports, checkAndSendDueReports, computeNextRunAt };
