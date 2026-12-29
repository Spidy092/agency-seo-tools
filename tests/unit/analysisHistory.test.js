const Fastify = require('fastify');
const analysisRoutes = require('../../src/routes/analysis');

describe('Analysis History Route SQL Parameterization', () => {
    it('binds domain parameter with $ placeholder without prepared statement syntax errors', async () => {
        let capturedQuery = '';
        let capturedParams = [];

        const mockDb = {
            query: vi.fn(async (sql, params) => {
                if (sql.includes('agency_members')) {
                    return { rows: [{ agency_id: 'agency-123', role: 'owner' }] };
                }
                capturedQuery = sql;
                capturedParams = params;
                return { rows: [] };
            }),
        };

        const app = Fastify();
        app.addHook('onRequest', (req, reply, done) => {
            req.session = {
                get: (k) => (k === 'userId' ? 'user-1' : null),
                set: () => {},
            };
            req._agencyContext = { userId: 'user-1', agencyId: 'agency-123', role: 'owner' };
            done();
        });
        await app.register(analysisRoutes, { db: mockDb });

        const res = await app.inject({
            method: 'GET',
            url: '/api/analysis/history?domain=example.com&limit=10',
        });

        expect(res.statusCode).toBe(200);
        expect(capturedQuery).toContain('ar.my_domain = $2 OR ar.competitor_domain = $2');
        expect(capturedQuery).not.toContain('ar.my_domain = 2');
        expect(capturedQuery).toContain('LIMIT $3');
        expect(capturedParams).toEqual(['agency-123', 'example.com', '10']);
    });
});
