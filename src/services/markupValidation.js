async function attachMarkupValidation(db, context, reply, { kind, result, projectId, clientId = null }) {
    const findings = ['error', 'warning'].flatMap(severity =>
        (result[severity + 's'] || []).map(finding => ({
            severity,
            code: finding.code || 'SCHEMA_CHECK',
            message: String(finding.message || finding).slice(0, 500),
        }))
    ).slice(0, 100);
    if (!projectId) return { findings };
    const { rows: [saved] } = await db.query(
        `INSERT INTO markup_validations (project_id, kind, findings)
         SELECT p.id, $1, $2::jsonb FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
         WHERE p.id = $3 AND c.agency_id = $4 AND ($5 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $6)
           AND ($7::uuid IS NULL OR c.id = $7)
         RETURNING id`,
        [kind, JSON.stringify(findings), projectId, context.agencyId, context.role, context.userId, clientId]
    );
    if (!saved) {
        reply.code(404).send({ error: 'Project not found' });
        return null;
    }
    return { validationId: saved.id, findings };
}

module.exports = { attachMarkupValidation };
