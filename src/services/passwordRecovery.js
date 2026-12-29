const { createHash, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { sendEmail } = require('./emailService');

function digestToken(token) {
    return createHash('sha256').update(token).digest('hex');
}

function recoveryUrl() {
    try {
        const url = new URL('/reset-password', process.env.APP_URL);
        const localHttp = url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
            process.env.NODE_ENV !== 'production';
        if (url.protocol === 'https:' || localHttp) return url;
    } catch {
        // The owner must configure an absolute public application URL.
    }
    return null;
}

function registerPasswordRecovery(fastify, db, deliverEmail = sendEmail) {
    const render = (reply, reset, message = '', status = 200, token = '') => reply.code(status)
        .header('Referrer-Policy', 'no-referrer')
        .header('Cache-Control', 'no-store')
        .view('password-recovery.ejs', { reset, message, token });

    fastify.get('/forgot-password', (_request, reply) => render(reply, false));
    fastify.get('/reset-password', (_request, reply) => render(reply, true));

    fastify.post('/forgot-password', async (request, reply) => {
        const email = String(request.body?.email || '').trim().toLowerCase();
        const url = recoveryUrl();
        const message = 'If an account matches that email, you may receive a password reset link.';
        if (config.email.enabled && url && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            // Send independently so SMTP latency does not disclose account existence.
            const token = randomBytes(32).toString('hex');
            url.hash = token;
            void db.query(
                `UPDATE users SET password_reset_digest = $1,
                    password_reset_expires_at = NOW() + INTERVAL '30 minutes'
                 WHERE email = $2 AND (password_reset_expires_at IS NULL OR
                    password_reset_expires_at < NOW() + INTERVAL '29 minutes')
                 RETURNING email`,
                [digestToken(token), email]
            ).then(async ({ rows }) => {
                if (!rows.length) return;
                await deliverEmail({
                    to: rows[0].email,
                    subject: 'Reset your Evidence Desk password',
                    text: `Open this link within 30 minutes to reset your password: ${url.href}`,
                });
            }).catch(() => request.log.warn('Could not issue password reset link'));
        }
        return render(reply, false, message);
    });

    fastify.post('/reset-password', async (request, reply) => {
        const { token, password } = request.body || {};
        if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
            return render(reply, true, 'This link is invalid or expired. Request a new link.', 400);
        }
        if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) {
            return render(reply, true, 'Use 12 or more characters and at most 72 UTF-8 bytes.', 400, token);
        }
        const hash = await bcrypt.hash(password, 10);
        const { rowCount } = await db.query(
            `UPDATE users SET password_hash = $1, password_reset_digest = NULL,
                password_reset_expires_at = NULL, session_version = session_version + 1
             WHERE password_reset_digest = $2 AND password_reset_expires_at > NOW()`,
            [hash, digestToken(token)]
        );
        if (!rowCount) return render(reply, true, 'This link is invalid or expired. Request a new link.', 400);
        request.session.delete();
        return reply.redirect('/login');
    });
}

module.exports = { registerPasswordRecovery };
