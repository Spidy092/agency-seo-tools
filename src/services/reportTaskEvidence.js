async function readCompletedTaskEvidence(db, { clientId, agencyId, projectId, periodDays }) {
    const { rows } = await db.query(
        `SELECT t.id, t.title, p.id AS project_id, p.name AS project_name, t.completed_at,
                t.technical_audit_id, t.technical_issue_key, t.finding_checked_audit_id, t.finding_status,
                t.research_keyword_id, t.rank_alert_id, t.pagespeed_check_id, t.onpage_audit_id,
                t.markup_validation_id, t.content_brief_id, t.automation_schedule_id,
                t.performance_evidence IS NOT NULL AS has_performance_evidence
         FROM seo_tasks t JOIN seo_projects p ON p.id = t.project_id
         JOIN seo_clients c ON c.id = p.client_id
         WHERE c.id = $1 AND c.agency_id = $2 AND t.client_id = c.id
           AND (t.agency_id = $2 OR t.agency_id IS NULL)
           AND ($3::uuid IS NULL OR p.id = $3)
           AND t.status = 'completed' AND t.completed_at > NOW() - make_interval(days => $4)
         ORDER BY t.completed_at DESC, t.id LIMIT 20`,
        [clientId, agencyId, projectId || null, periodDays]
    );
    const sources = [
        ['technical_audit_id', 'Technical audit'], ['research_keyword_id', 'Keyword'],
        ['rank_alert_id', 'Rank alert'], ['pagespeed_check_id', 'PageSpeed check'],
        ['onpage_audit_id', 'On-page audit'], ['markup_validation_id', 'Markup validation'],
        ['content_brief_id', 'Content brief'], ['automation_schedule_id', 'Report schedule'],
    ];
    return rows.map(row => ({
        taskId: row.id,
        title: row.title,
        projectId: row.project_id,
        projectName: row.project_name,
        completedAt: row.completed_at,
        sources: [
            ...sources.filter(([key]) => row[key] !== null && row[key] !== undefined).map(([key, label]) => ({ label, id: row[key] })),
            ...(row.has_performance_evidence ? [{ label: 'Saved search performance evidence' }] : []),
        ],
        technicalRecheck: row.technical_issue_key && row.finding_checked_audit_id
            ? { id: row.finding_checked_audit_id, outcome: row.finding_status } : null,
    }));
}

module.exports = { readCompletedTaskEvidence };
