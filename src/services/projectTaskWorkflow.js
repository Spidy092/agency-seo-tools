const { createTask, updateTask } = require('./taskService');

async function findTaskProject(db, projectId, ctx, lock = false) {
    const { rows: [project] } = await db.query(
        `SELECT p.id, c.id AS client_id, c.assigned_to
         FROM seo_projects p JOIN seo_clients c ON c.id = p.client_id
         WHERE p.id = $1 AND c.agency_id = $2
           AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)
         ${lock ? 'FOR UPDATE OF p' : ''}`,
        [projectId, ctx.agencyId, ctx.role, ctx.userId]
    );
    return project;
}

async function listTaskAssignees(db, project, ctx) {
    const { rows } = await db.query(
        `SELECT u.id, u.email FROM agency_members m JOIN users u ON u.id = m.user_id
         WHERE m.agency_id = $1
           AND (m.role <> 'agent' OR $2::uuid IS NULL OR m.user_id = $2)
           AND ($3 <> 'agent' OR m.user_id = $4)
         ORDER BY lower(u.email), u.id`,
        [ctx.agencyId, project.assigned_to, ctx.role, ctx.userId]
    );
    return rows;
}

async function findDuplicate(runner, projectId, agencyId, title, excludedId = null) {
    const { rows: [existing] } = await runner.query(
        `SELECT * FROM seo_tasks WHERE project_id = $1 AND (agency_id = $2 OR agency_id IS NULL)
         AND lower(trim(regexp_replace(title, '[[:space:]]+', ' ', 'g'))) =
             lower(trim(regexp_replace($3, '[[:space:]]+', ' ', 'g')))
         AND ($4::uuid IS NULL OR id <> $4)
         ORDER BY created_at, id LIMIT 1`,
        [projectId, agencyId, title, excludedId]
    );
    return existing;
}

async function saveUniqueProjectTask(db, taskData, ctx) {
    const runner = await db.getClient();
    try {
        await runner.query('BEGIN');
        const project = await findTaskProject(runner, taskData.projectId, ctx, true);
        if (!project) return { status: 404, error: 'Project not found' };
        if (taskData.clientId && project.client_id !== taskData.clientId) {
            return { status: 400, error: 'Client does not belong to project' };
        }
        if (taskData.assignedTo && !(await listTaskAssignees(runner, project, ctx)).some(row => row.id === taskData.assignedTo)) {
            return { status: 422, error: 'Assignee is not eligible for this project' };
        }
        const existing = await findDuplicate(runner, project.id, ctx.agencyId, taskData.title);
        if (existing) return { task: existing, duplicate: true };
        const task = await createTask({ ...taskData, clientId: project.client_id }, ctx.userId, runner);
        await runner.query('COMMIT');
        return { task, duplicate: false };
    } finally {
        try { await runner.query('ROLLBACK'); } finally { runner.release(); }
    }
}

async function editProjectTask(db, id, projectId, edits, ctx) {
    if (edits.title === undefined) return { task: await updateTask(id, edits, ctx, db) };
    const runner = await db.getClient();
    try {
        await runner.query('BEGIN');
        if (!await findTaskProject(runner, projectId, ctx, true)) return {};
        const { rows: [current] } = await runner.query(
            'SELECT title FROM seo_tasks WHERE id = $1 AND project_id = $2', [id, projectId]
        );
        if (!current) return {};
        if (edits.title !== current.title && await findDuplicate(runner, projectId, ctx.agencyId, edits.title, id)) {
            return { duplicate: true };
        }
        const task = await updateTask(id, edits, ctx, runner);
        await runner.query('COMMIT');
        return { task };
    } finally {
        try { await runner.query('ROLLBACK'); } finally { runner.release(); }
    }
}

module.exports = { findTaskProject, listTaskAssignees, saveUniqueProjectTask, editProjectTask };
