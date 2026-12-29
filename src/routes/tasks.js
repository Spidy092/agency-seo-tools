const { findTaskProject, listTaskAssignees, saveUniqueProjectTask, editProjectTask } = require('../services/projectTaskWorkflow');
/**
 * 🛠️ SEO Task Routes — Agency-scoped
 */

const {
    autoGenerateTasks,
    generateTaskAssistant,
    getTasks,
    deleteTask,
} = require('../services/taskService');
const { createLogger } = require('../utils/logger');
const { getProjectGapMatrix, ProjectNotFoundError } = require('../services/competitorGapService');
const { getAgencyContext } = require('../utils/authHelper');

const log = createLogger('routes:tasks');

async function taskRoutes(fastify, options) {
    const { db } = options;

    const uuid = { type: 'string', format: 'uuid' };
    const status = { type: 'string', enum: ['todo', 'in_progress', 'completed'] };
    const assignee = { type: ['string', 'null'], format: 'uuid' };
    const projectParams = { type: 'object', properties: { projectId: uuid } };
    const taskParams = { type: 'object', properties: { id: uuid } };

    fastify.get('/api/projects/:projectId/task-assignees', {
        schema: { params: projectParams },
    }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });
        const project = await findTaskProject(db, request.params.projectId, ctx);
        if (!project) return reply.code(404).send({ error: 'Project not found' });
        return { assignees: await listTaskAssignees(db, project, ctx) };
    });

    async function canAccessTask(id, ctx) {
        const { rows: [task] } = await db.query(
            `SELECT t.project_id FROM seo_tasks t JOIN seo_projects p ON p.id = t.project_id
             JOIN seo_clients c ON c.id = p.client_id
             WHERE t.id = $1 AND c.agency_id = $2 AND (t.agency_id = $2 OR t.agency_id IS NULL)
               AND ($3 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`,
            [id, ctx.agencyId, ctx.role, ctx.userId]
        );
        return task;
    }

    // ─── List Tasks for a Project ───
    fastify.get('/api/projects/:projectId/tasks', { schema: { params: projectParams } }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { projectId } = request.params;

        try {
            if (!await findTaskProject(db, projectId, ctx)) return reply.code(404).send({ error: 'Project not found' });
            const tasks = await getTasks(projectId, ctx.userId);
            return { success: true, tasks, generatedCount: tasks.length };
        } catch (err) {
            log.error({ err: err.message, projectId }, 'Failed to fetch tasks');
            return reply.code(500).send({ error: err.message });
        }
    });

    // ─── Auto-generate Tasks using AI ───
    fastify.post('/api/projects/:projectId/tasks/auto-generate', {
        schema: {
            params: projectParams,
            body: {
                type: 'object',
                additionalProperties: true,
            },
        },
        handler: async (request, reply) => {
            const ctx = await getAgencyContext(request, db);
            if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

            const { projectId } = request.params;

            try {
                if (!await findTaskProject(db, projectId, ctx)) return reply.code(404).send({ error: 'Project not found' });
                const tasks = await autoGenerateTasks(projectId, ctx.userId, task => saveUniqueProjectTask(db, task, ctx));
                return { success: true, tasks, generatedCount: tasks.length };
            } catch (err) {
                log.error({ err: err.message, projectId }, 'Failed to auto-generate tasks');
                return reply.code(500).send({ error: err.message });
            }
        },
    });

    fastify.post('/api/projects/:projectId/keywords/:keywordId/task', {
        schema: {
            params: {
                type: 'object',
                properties: { projectId: { type: 'string', format: 'uuid' }, keywordId: { type: 'integer', minimum: 1 } },
            },
            body: {
                type: 'object', required: ['kind'],
                properties: { kind: { type: 'string', enum: ['research', 'gap'] } },
            },
        },
    }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });
        const { projectId, keywordId } = request.params;
        const { kind } = request.body;
        const params = [projectId, keywordId, ctx.agencyId, ctx.userId];
        const source = `FROM seo_project_keywords link
            JOIN seo_projects p ON p.id = link.project_id
            JOIN seo_clients c ON c.id = p.client_id
            JOIN keywords k ON k.id = link.keyword_id
            WHERE p.id = $1 AND k.id = $2 AND c.agency_id = $3
              AND ($5 <> 'agent' OR c.assigned_to IS NULL OR c.assigned_to = $4)`;
        try {
            const { rows: [keyword] } = await db.query(
                `SELECT k.keyword, k.location, link.intent ${source}`, [...params, ctx.role]
            );
            if (!keyword) return reply.code(404).send({ error: 'Keyword not found in this project' });

            let evidence = keyword;
            let action = 'Review search intent and choose a target page before drafting changes.';
            if (kind === 'gap') {
                const matrix = await getProjectGapMatrix(db, { projectId, agencyId: ctx.agencyId });
                const finding = matrix.gapKeywords.find(item => Number(item.keywordId) === keywordId);
                if (!finding || !['missing', 'weak', 'opportunity'].includes(finding.gapType)) {
                    return reply.code(409).send({ error: 'A current, comparable ranking opportunity is required' });
                }
                evidence = finding;
                action = finding.action;
            }

            const title = (kind === 'gap' ? 'Review competitor gap for ' : 'Plan target page for ') + keyword.keyword;
            const { rows: [task] } = await db.query(
                `INSERT INTO seo_tasks (user_id, agency_id, client_id, project_id,
                    title, description, category, research_keyword_id, research_task_kind, research_evidence)
                 SELECT $4, $3, c.id, p.id, $6, $7, 'content', k.id, $8, $9::jsonb
                 ${source}
                 ON CONFLICT (project_id, research_keyword_id, research_task_kind)
                     WHERE research_keyword_id IS NOT NULL
                 DO UPDATE SET research_keyword_id = EXCLUDED.research_keyword_id
                 RETURNING id, project_id, title`,
                [...params, ctx.role, title, action, kind, JSON.stringify(evidence)]
            );
            if (!task) return reply.code(404).send({ error: 'Keyword not found in this project' });
            return { success: true, task };
        } catch (err) {
            if (err instanceof ProjectNotFoundError) return reply.code(404).send({ error: 'Project not found' });
            log.error({ err: err.message, projectId, keywordId }, 'Could not create research task');
            return reply.code(500).send({ error: 'Could not create a task from this keyword' });
        }
    });

    // ─── Create a Manual Task ───
    fastify.post('/api/tasks', {
        schema: { body: { type: 'object', required: ['projectId', 'title'], properties: {
            projectId: uuid, clientId: uuid, assignedTo: assignee, status,
            title: { type: 'string', maxLength: 240, pattern: '\\S' },
        } } },
    }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const body = request.body || {};

        if (!body.title || !body.projectId) {
            return reply.code(400).send({ error: 'title and projectId are required' });
        }

        try {
            const manualTaskBody = { ...body };
            delete manualTaskBody.technicalAuditId;
            delete manualTaskBody.technicalIssueKey;
            delete manualTaskBody.technicalIssueUrl;
            const { task, duplicate, status, error } = await saveUniqueProjectTask(db, {
                ...manualTaskBody, title: body.title.trim(),
            }, ctx);
            if (error) return reply.code(status).send({ error });
            return { success: true, task, duplicate };
        } catch (err) {
            log.error({ err: err.message }, 'Failed to create task');
            return reply.code(500).send({ error: err.message });
        }
    });


    // ─── Task AI Assistant ───
    fastify.post('/api/tasks/:id/ai-assist', {
        schema: {
            params: taskParams,
            body: {
                type: 'object',
                properties: {
                    mode: { type: 'string', default: 'full' },
                },
            },
        },
        handler: async (request, reply) => {
            const ctx = await getAgencyContext(request, db);
            if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

            const { id } = request.params;
            const { mode = 'full' } = request.body || {};

            try {
                if (!await canAccessTask(id, ctx)) return reply.code(404).send({ error: 'Task not found' });
                const assistant = await generateTaskAssistant(id, ctx.userId, mode);
                return { success: true, assistant };
            } catch (err) {
                log.error({ err: err.message, taskId: id }, 'Failed to generate task AI assistant');
                return reply.code(err.message.includes('not found') ? 404 : 500).send({ error: err.message });
            }
        },
    });

    // ─── Update an Existing Task ───
    fastify.put('/api/tasks/:id', {
        schema: { params: taskParams, body: { type: 'object', properties: {
            assigned_to: assignee, status, title: { type: 'string', maxLength: 240, pattern: '\\S' },
        } } },
    }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = request.params;
        const body = request.body || {};

        try {
            const current = await canAccessTask(id, ctx);
            if (!current) return reply.code(404).send({ error: 'Task not found' });
            const { task, duplicate } = await editProjectTask(db, id, current.project_id, body, ctx);
            if (duplicate) return reply.code(409).send({ error: 'This project already has a task with that title' });
            if (!task && body.assigned_to !== undefined) {
                return reply.code(422).send({ error: 'Assignee is not eligible for this project' });
            }
            if (!task) {
                return reply.code(404).send({ error: 'Task not found or access denied' });
            }
            return { success: true, task };
        } catch (err) {
            log.error({ err: err.message, taskId: id }, 'Failed to update task');
            return reply.code(500).send({ error: err.message });
        }
    });

    // ─── Delete a Task ───
    fastify.delete('/api/tasks/:id', { schema: { params: taskParams } }, async (request, reply) => {
        const ctx = await getAgencyContext(request, db);
        if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });

        const { id } = request.params;

        try {
            if (!await canAccessTask(id, ctx)) return reply.code(404).send({ error: 'Task not found' });
            const task = await deleteTask(id, ctx.userId);
            if (!task) {
                return reply.code(404).send({ error: 'Task not found or access denied' });
            }
            return { success: true };
        } catch (err) {
            log.error({ err: err.message, taskId: id }, 'Failed to delete task');
            return reply.code(500).send({ error: err.message });
        }
    });
}

module.exports = taskRoutes;
