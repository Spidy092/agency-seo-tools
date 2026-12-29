const Fastify = require('fastify');
const bcrypt = require('bcryptjs');
const config = require('../../src/config');
const { registerPasswordRecovery } = require('../../src/services/passwordRecovery');
const { registerAuthHook } = require('../../src/config/plugins');

it('issues a private link, consumes it once and invalidates the previous session', async () => {
    const originalUrl = process.env.APP_URL;
    const originalEmailEnabled = config.email.enabled;
    process.env.APP_URL = 'https://evidence.example';
    config.email.enabled = true;
    const app = Fastify();
    const user = { digest: null, version: 0, passwordHash: null };
    const db = {
        query: vi.fn(async (sql, args) => {
            if (sql.startsWith('SELECT session_version')) {
                return { rows: [{ session_version: user.version }] };
            }
            if (sql.includes('RETURNING email')) {
                if (args[1] !== 'owner@example.com') return { rows: [] };
                user.digest = args[0];
                return { rows: [{ email: args[1] }] };
            }
            if (sql.includes('password_reset_expires_at > NOW()') && user.digest === args[1]) {
                user.digest = null;
                user.passwordHash = args[0];
                user.version++;
                return { rowCount: 1 };
            }
            return { rowCount: 0 };
        }),
    };
    const deliver = vi.fn(async () => {});
    app.addHook('onRequest', async request => {
        const data = new Map(request.headers['x-old-session'] ? [['userId', 'owner-id']] : []);
        request.session = { get: key => data.get(key), delete: () => data.clear() };
    });
    app.decorateReply('view', function (_view, data) { return this.send(data); });
    registerAuthHook(app, db);
    registerPasswordRecovery(app, db, deliver);
    app.get('/api/private', async () => ({ ok: true }));

    try {
        const post = (url, payload) => app.inject({ method: 'POST', url, payload });
        const found = await post('/forgot-password', { email: 'owner@example.com' });
        const unknown = await post('/forgot-password', { email: 'missing@example.com' });
        expect(unknown.json()).toEqual(found.json());
        expect(deliver).toHaveBeenCalledTimes(1);
        const link = new URL(deliver.mock.calls[0][0].text.split(' ').at(-1));
        expect(link.origin).toBe('https://evidence.example');
        expect(link.search).toBe('');
        const token = link.hash.slice(1);
        expect(token).not.toBe(user.digest);
        const password = 'a-new-test-password';
        expect((await post('/reset-password', { token, password: 'short' })).statusCode).toBe(400);
        expect((await app.inject({ url: '/api/private', headers: { 'x-old-session': '1' } })).statusCode).toBe(200);
        const responses = await Promise.all([
            post('/reset-password', { token, password }),
            post('/reset-password', { token, password }),
        ]);
        expect(responses.map(response => response.statusCode).sort()).toEqual([302, 400]);
        expect(await bcrypt.compare(password, user.passwordHash)).toBe(true);
        expect((await app.inject({ url: '/api/private', headers: { 'x-old-session': '1' } })).statusCode).toBe(401);
    } finally {
        await app.close();
        config.email.enabled = originalEmailEnabled;
        if (originalUrl === undefined) delete process.env.APP_URL;
        else process.env.APP_URL = originalUrl;
    }
});
