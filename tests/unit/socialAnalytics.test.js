const Fastify = require('fastify');
const registerAnalytics = require('../../src/routes/social/analytics');
const analyticsJob = require('../../src/workers/jobs/analyticsSyncJob');

it('social analytics reads scoped publishing counts without using legacy engagement snapshots', async () => {
    const app = Fastify();
    const query = vi.fn()
        .mockResolvedValueOnce({ rows: [{ agency_id: 'agency-1', role: 'owner' }] })
        .mockResolvedValueOnce({ rows: [{ platform: 'linkedin', total_posts: '2' }] })
        .mockResolvedValueOnce({ rows: [{ agency_id: 'agency-1', role: 'owner' }] });
    app.addHook('onRequest', async request => {
        request.session = new Map([['userId', 'user-1']]);
    });
    app.decorateReply('view', function (_template, data) {
        return this.send(data);
    });
    await app.register(registerAnalytics, { db: { query } });
    try {
        const page = await app.inject('/social/analytics');
        expect(page.statusCode).toBe(200);
        expect(page.json()).toMatchObject({
            unavailableMessage: expect.stringContaining('unavailable'),
            platformStats: [{ platform: 'linkedin', total_posts: '2' }],
        });
        expect(query.mock.calls[1][0]).toContain('p.agency_id = $2');
        expect(query.mock.calls[1][1]).toEqual(['user-1', 'agency-1']);

        const sync = await app.inject({ method: 'POST', url: '/social/analytics/sync' });
        expect(sync.statusCode).toBe(302);
        expect(sync.headers.location).toBe('/social/analytics');
        expect(query).toHaveBeenCalledTimes(3);
        expect(query.mock.calls.every(([sql]) => !sql.includes('analytics_snapshots'))).toBe(true);
    } finally {
        await app.close();
    }
});

it('the legacy analytics job has no schedule and reports unavailable', async () => {
    expect(analyticsJob.schedule).toBeUndefined();
    expect(analyticsJob.runOnce).toBeUndefined();
    const query = vi.fn();
    await expect(analyticsJob.run({ query })).resolves.toMatchObject({ available: false });
    expect(query).not.toHaveBeenCalled();
});
