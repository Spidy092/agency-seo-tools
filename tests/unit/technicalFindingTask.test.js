vi.mock('../../src/utils/logger', () => ({
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const db = require('../../src/db');
const { createTask } = require('../../src/services/taskService');

const userId = 'user-1';
const agencyId = 'agency-1';
const clientId = 'client-1';
const projectId = 'project-1';
const auditId = 42;
const issueKey = 'issue-fingerprint';

function arrangeAuthorizedSource() {
    db.query
        .mockResolvedValueOnce({ rows: [{ agency_id: agencyId }] })
        .mockResolvedValueOnce({ rows: [{ client_id: clientId }] })
        .mockResolvedValueOnce({ rows: [{ id: auditId, client_id: clientId, project_id: null }] });
}

describe('task creation from technical findings', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(db, 'query').mockResolvedValue({ rows: [] });
    });

    it('stores the finding source alongside its task', async () => {
        arrangeAuthorizedSource();
        const task = { id: 'task-1', project_id: projectId, technical_audit_id: auditId };
        db.query.mockResolvedValueOnce({ rows: [task] });

        const result = await createTask({
            projectId,
            clientId,
            title: 'Add a descriptive page title',
            description: 'Source: Technical audit #42',
            category: 'technical',
            technicalAuditId: auditId,
            technicalIssueKey: issueKey,
            technicalIssueUrl: 'https://example.test/page',
        }, userId);

        expect(result).toBe(task);
        expect(db.query.mock.calls[3][0]).toContain('technical_audit_id, technical_issue_key, technical_issue_url');
        expect(db.query.mock.calls[3][1]).toEqual(expect.arrayContaining([auditId, issueKey, 'https://example.test/page']));
    });

    it('rejects attaching an audit already assigned to another project', async () => {
        db.query
            .mockResolvedValueOnce({ rows: [{ agency_id: agencyId }] })
            .mockResolvedValueOnce({ rows: [{ client_id: clientId }] })
            .mockResolvedValueOnce({ rows: [{ id: auditId, client_id: clientId, project_id: 'other-project' }] });

        await expect(createTask({
            projectId,
            title: 'Fix finding',
            technicalAuditId: auditId,
            technicalIssueKey: issueKey,
            technicalIssueUrl: 'https://example.test/page',
        }, userId)).rejects.toThrow('Technical audit is assigned to a different project');
        expect(db.query).toHaveBeenCalledTimes(3);
    });

    it('returns the existing task when the same finding is submitted again', async () => {
        arrangeAuthorizedSource();
        const existingTask = { id: 'task-previous', project_id: projectId, technical_audit_id: auditId };
        db.query
            .mockResolvedValueOnce({ rows: [] })
            .mockResolvedValueOnce({ rows: [existingTask] });

        const result = await createTask({
            projectId,
            clientId,
            title: 'Add a descriptive page title',
            technicalAuditId: auditId,
            technicalIssueKey: issueKey,
            technicalIssueUrl: 'https://example.test/page',
        }, userId);

        expect(result).toBe(existingTask);
        expect(db.query.mock.calls[3][0]).toContain('ON CONFLICT (project_id, technical_audit_id, technical_issue_key)');
        expect(db.query.mock.calls[4][0]).toContain('WHERE project_id = $1 AND technical_audit_id = $2 AND technical_issue_key = $3');
    });
});
