const { unavailableMessage } = require('../../services/analyticsSync');
const { requireAgencyContext } = require('../../utils/authHelper');

module.exports = async function (fastify, options) {
    const { db } = options;

    fastify.get('/social/analytics', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        try {
            const { rows: platformStats } = await db.query(
                `SELECT pr.platform, COUNT(DISTINCT NULLIF(TRIM(pr.platform_post_id), '')) FILTER (WHERE pr.status = 'success') AS total_posts,
                        COUNT(*) FILTER (WHERE pr.status = 'unconfirmed' OR
                            (pr.status = 'success' AND NULLIF(TRIM(pr.platform_post_id), '') IS NULL)) AS unconfirmed_posts
                 FROM post_results pr
                 JOIN posts p ON pr.post_id = p.id
                 WHERE p.user_id = $1 AND p.agency_id = $2 AND pr.status IN ('success', 'unconfirmed')
                 GROUP BY pr.platform
                 ORDER BY pr.platform`,
                [ctx.userId, ctx.agencyId]
            );

            return reply.view('social/analytics.ejs', {
                activePage: 'analytics',
                unavailableMessage,
                platformStats,
                success: request.session.get('success'),
                error: request.session.get('error'),
                layout: 'social/layout.ejs'
            });
        } catch (err) {
            request.log.error(err, 'Failed to load analytics');
            request.session.set('error', 'Failed to load analytics');
            return reply.redirect('/');
        } finally {
            request.session.set('success', null);
            request.session.set('error', null);
        }
    });

    fastify.post('/social/analytics/sync', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        request.session.set('error', unavailableMessage);
        return reply.redirect('/social/analytics');
    });
};
