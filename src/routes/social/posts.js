const fs = require('fs');
const util = require('util');
const path = require('path');
const pipeline = util.promisify(require('stream').pipeline);
const os = require('os');
const { uploadFile, deleteFile } = require('../../services/cloudinary');
const { claimPost, publishClaimedPost } = require('../../services/socialPublishing');
const { requireAgencyContext } = require('../../utils/authHelper');

module.exports = async function (fastify, options) {
    const { db } = options;

    // GET /social/posts/upload
    fastify.get('/social/posts/upload', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const error = request.session.get('error');
        const success = request.session.get('success');
        request.session.set('error', null);
        request.session.set('success', null);
        
        return reply.view('social/upload.ejs', {
            activePage: 'upload',
            error,
            success,
            layout: 'social/layout.ejs'
        });
    });

    // POST /social/posts (handle multipart form data)
    fastify.post('/social/posts', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        const parts = request.parts(); // use async iterator for parts
        let mediaFile = null;
        let tempFilePath = null;
        const body = {};

        try {
            for await (const part of parts) {
                if (part.type === 'file') {
                    if (part.filename) {
                        tempFilePath = path.join(os.tmpdir(), `upload-${Date.now()}-${part.filename}`);
                        await pipeline(part.file, fs.createWriteStream(tempFilePath));
                        mediaFile = { path: tempFilePath, fieldname: part.fieldname, filename: part.filename };
                    } else {
                        // Empty file case
                        part.file.resume();
                    }
                } else {
                    // String field (handle arrays for multiple checkboxes)
                    if (body[part.fieldname]) {
                        if (Array.isArray(body[part.fieldname])) {
                            body[part.fieldname].push(part.value);
                        } else {
                            body[part.fieldname] = [body[part.fieldname], part.value];
                        }
                    } else {
                        body[part.fieldname] = part.value;
                    }
                }
            }

            if (!mediaFile) {
                request.session.set('error', 'Please upload a media file.');
                return reply.redirect('/social/posts/upload');
            }

            // Platforms might be string (if 1 checkbox selected) or not present
            let platforms = body.platforms;
            if (platforms && typeof platforms === 'string') {
                platforms = [platforms];
            } else if (!platforms) {
                platforms = [];
            }

            if (platforms.length === 0) {
                request.session.set('error', 'Select at least one platform.');
                if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
                return reply.redirect('/social/posts/upload');
            }

            const caption = body.caption || '';
            const scheduled_at = body.scheduled_at;

            const platformsData = {};
            platforms.forEach(p => {
                platformsData[p] = { caption: body[`caption_${p}`] || caption };
            });

            // Upload to Cloudinary
            const cloudinaryResult = await uploadFile(mediaFile.path);
            
            // Delete temp file
            fs.unlinkSync(mediaFile.path);

            const status = scheduled_at ? 'pending' : 'draft';
            const dbScheduledAt = scheduled_at ? new Date(scheduled_at) : null;
            
            await db.query(`
              INSERT INTO posts (user_id, agency_id, media_url, media_type, caption_original, platforms, scheduled_at, status)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `, [ctx.userId, ctx.agencyId, cloudinaryResult.url, cloudinaryResult.resourceType, caption, JSON.stringify(platformsData), dbScheduledAt, status]);

            request.session.set('success', 'Post created successfully!');
            return reply.redirect('/social/posts/upload');
        } catch (err) {
            request.log.error(err, 'Post creation error');
            if (tempFilePath && fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
            request.session.set('error', 'Error creating post: ' + err.message);
            return reply.redirect('/social/posts/upload');
        }
    });

    // GET /social/posts/schedule
    fastify.get('/social/posts/schedule', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        try {
            const result = await db.query(`
              SELECT p.*, 
                (SELECT json_agg(pr) FROM post_results pr WHERE pr.post_id = p.id) as results
              FROM posts p
              WHERE p.user_id = $1 AND p.agency_id = $2
              ORDER BY p.created_at DESC
            `, [ctx.userId, ctx.agencyId]);

            return reply.view('social/schedule.ejs', { 
                activePage: 'schedule', 
                posts: result.rows,
                success: request.session.get('success'),
                error: request.session.get('error'),
                layout: 'social/layout.ejs'
            });
        } catch (err) {
            request.log.error(err, 'Schedule fetch error');
            return reply.view('social/schedule.ejs', { 
                activePage: 'schedule', 
                posts: [],
                error: 'Could not fetch posts.',
                layout: 'social/layout.ejs'
            });
        } finally {
            request.session.set('success', null);
            request.session.set('error', null);
        }
    });

    // POST /social/posts/:id/delete
    fastify.post('/social/posts/:id/delete', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        try {
            const result = await db.query("DELETE FROM posts WHERE id = $1 AND user_id = $2 AND agency_id = $3 AND status <> 'publishing' RETURNING *", [request.params.id, ctx.userId, ctx.agencyId]);
            const post = result.rows[0];

            if (!post) {
                request.session.set('error', 'Post not found.');
                return reply.redirect('/social/posts/schedule');
            }

            if (post.media_url) {
                try {
                    const urlParts = post.media_url.split('/');
                    const lastPart = urlParts[urlParts.length - 1];
                    const publicId = `social-poster/${lastPart.split('.')[0]}`;
                    await deleteFile(publicId, post.media_type);
                } catch (cloudErr) {
                    request.log.warn(cloudErr, 'Cloudinary file cleanup failed; proceeding with DB deletion');
                }
            }
            

            request.session.set('success', 'Post deleted.');
        } catch (err) {
            request.log.error(err, 'Delete post error');
            request.session.set('error', 'Error deleting post: ' + err.message);
        }
        return reply.redirect('/social/posts/schedule');
    });

    // POST /social/posts/:id/publish-now
    fastify.post('/social/posts/:id/publish-now', async (request, reply) => {
        const ctx = await requireAgencyContext(request, reply, db);
        if (!ctx) return;
        try {
            const post = await claimPost(db, { ...ctx, id: request.params.id });
            if (!post) {
                request.session.set('error', 'Only drafts and pending posts can be published.');
                return reply.redirect('/social/posts/schedule');
            }
            const status = await publishClaimedPost(db, post);
            if (status === 'published') request.session.set('success', 'All platforms returned publication IDs.');
            else request.session.set('error', 'Review the result for each platform before creating another post.');
        } catch (error) {
            request.log.error({ code: error.code }, 'Publish-now error');
            request.session.set('error', 'Publishing could not be confirmed. Check the platform before trying again.');
        }
        return reply.redirect('/social/posts/schedule');
    });
};
