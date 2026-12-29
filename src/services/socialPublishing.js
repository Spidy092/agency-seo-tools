const { postToPlatform } = require('./platforms');

async function claimPost(db, scope) {
    const { rows: [post] } = scope
        ? await db.query(
            `UPDATE posts SET status = 'publishing', publishing_started_at = NOW()
             WHERE id = $1 AND user_id = $2 AND agency_id = $3 AND status IN ('draft', 'pending')
             RETURNING *`, [scope.id, scope.userId, scope.agencyId])
        : await db.query(
            `WITH due AS (
                SELECT id FROM posts WHERE status = 'pending' AND agency_id IS NOT NULL AND scheduled_at <= NOW()
                ORDER BY scheduled_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
             )
             UPDATE posts p SET status = 'publishing', publishing_started_at = NOW()
             FROM due WHERE p.id = due.id RETURNING p.*`);
    return post;
}

async function publishClaimedPost(db, post, publish = postToPlatform) {
    const statuses = [];
    for (const [platform, settings] of Object.entries(post.platforms || {})) {
        const { rows: [connection] } = await db.query(
            `SELECT * FROM platform_connections WHERE user_id = $1 AND platform = $2 AND agency_id = $3`,
            [post.user_id, platform, post.agency_id]
        );
        let status = 'failed';
        let error = 'No eligible platform connection.';
        let platformId = null;
        if (connection) {
            status = 'unconfirmed';
            error = 'Check the platform before trying again.';
            try {
                const result = await publish(platform, connection, {
                    mediaUrl: post.media_url, mediaType: post.media_type,
                    caption: settings?.caption || post.caption_original,
                });
                if (typeof result?.platformPostId === 'string' && result.platformPostId.trim()) {
                    platformId = result.platformPostId.trim();
                    status = 'success';
                    error = null;
                }
            } catch {
                // The remote write may have happened before the error reached us.
            }
        }
        await db.query(
            `INSERT INTO post_results (post_id, platform, status, platform_post_id, error_message)
             VALUES ($1, $2, $3, $4, $5)`, [post.id, platform, status, platformId, error]
        );
        statuses.push(status);
    }

    const status = statuses.includes('unconfirmed') ? 'needs_review'
        : statuses.length && statuses.every(value => value === 'success') ? 'published'
            : statuses.includes('success') ? 'partial' : 'failed';
    await db.query("UPDATE posts SET status = $2 WHERE id = $1 AND status = 'publishing'", [post.id, status]);
    return status;
}

async function runSocialPublishing(db, publish) {
    await db.query(
        `UPDATE posts SET status = 'needs_review'
         WHERE status = 'publishing' AND COALESCE(publishing_started_at, created_at) < NOW() - INTERVAL '15 minutes'`
    );
    for (let count = 0; count < 20; count++) {
        const post = await claimPost(db);
        if (!post) break;
        await publishClaimedPost(db, post, publish);
    }
}

module.exports = { claimPost, publishClaimedPost, runSocialPublishing };
