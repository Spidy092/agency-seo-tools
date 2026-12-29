/**
 * Shared authentication and authorization helpers for agency-scoped routes.
 *
 * Usage in route files:
 *   const { getUserId, getAgencyContext, requireRole } = require('../utils/authHelper');
 *
 *   // In a route handler:
 *   const ctx = await getAgencyContext(request, db);
 *   if (!ctx) return reply.code(401).send({ error: 'Unauthorized' });
 *   // ctx = { userId, agencyId, role }
 */

const { createLogger } = require('./logger');
const log = createLogger('auth-helper');

/**
 * Extract the userId from the session.
 */
function getUserId(request) {
    return request.session?.get('userId') || null;
}

/**
 * Get the user's agency context (agencyId + role).
 * Returns null if user has no agency membership.
 * Returns the first agency if user belongs to multiple.
 */
async function getAgencyContext(request, db) {
    const userId = getUserId(request);
    if (!userId) return null;

    // Check request-level memoization (scoped to this single HTTP request)
    if (request._agencyContext && request._agencyContext.userId === userId) {
        return request._agencyContext;
    }

    try {
        const result = await db.query(
            `SELECT am.agency_id, am.role
             FROM agency_members am
             WHERE am.user_id = $1
             ORDER BY am.joined_at ASC
             LIMIT 1`,
            [userId]
        );

        if (!result.rows.length) {
            // Clean up any stale session data if present without invalidating entire session
            try {
                if (request.session?.get('agencyContext')) {
                    request.session.set('agencyContext', null);
                }
            } catch {}
            return null;
        }

        const ctx = {
            userId,
            agencyId: result.rows[0].agency_id,
            role: result.rows[0].role,
        };

        // Cache on request object for this request cycle only
        request._agencyContext = ctx;

        // Clean up legacy session cookie cache if present without destroying user session
        try {
            if (request.session?.get('agencyContext')) {
                request.session.set('agencyContext', null);
            }
        } catch {}

        return ctx;
    } catch (err) {
        log.error({ err: err.message, userId }, 'failed to get agency context');
        return null;
    }
}

/**
 * Middleware-style helper: checks if user has one of the required roles.
 * Returns the context if authorized, null otherwise.
 * The caller should send the appropriate error response.
 *
 * @param {object} request - Fastify request
 * @param {object} db - Database module
 * @param {string[]} allowedRoles - e.g. ['owner', 'manager']
 * @returns {object|null} { userId, agencyId, role } or null
 */
async function requireRole(request, arg2, arg3, arg4) {
    let reply = null;
    let db = arg2;
    let allowedRoles = arg3 || [];

    // Support both requireRole(request, db, roles) and requireRole(request, reply, db, roles)
    if (arg2 && (typeof arg2.status === 'function' || typeof arg2.code === 'function')) {
        reply = arg2;
        db = arg3;
        allowedRoles = arg4 || [];
    }

    const ctx = await getAgencyContext(request, db);
    if (!ctx) {
        if (reply) sendUnauthorized(reply);
        return null;
    }
    if (allowedRoles.length > 0 && !allowedRoles.includes(ctx.role)) {
        if (reply) reply.code(403).send({ error: 'Access denied' });
        return null;
    }
    return ctx;
}

function sendUnauthorized(reply) {
    return reply.code(401).send({ error: 'Unauthorized' });
}

async function requireAgencyContext(request, reply, db) {
    const ctx = await getAgencyContext(request, db);
    if (!ctx) {
        sendUnauthorized(reply);
        return null;
    }
    return ctx;
}

async function assertProjectAccess(db, projectId, agencyId) {
    if (!projectId || !agencyId) return null;
    const result = await db.query(
        `SELECT p.id, p.client_id, p.name AS project_name, c.website_url, c.agency_id
         FROM seo_projects p
         JOIN seo_clients c ON c.id = p.client_id
         WHERE p.id = $1 AND c.agency_id = $2
         LIMIT 1`,
        [projectId, agencyId || null]
    );
    return result.rows[0] || null;
}

async function assertClientAccess(db, clientId, agencyId) {
    if (!clientId || !agencyId) return null;
    const result = await db.query(
        `SELECT *
         FROM seo_clients
         WHERE id = $1 AND agency_id = $2
         LIMIT 1`,
        [clientId, agencyId || null]
    );
    return result.rows[0] || null;
}

/**
 * Build a WHERE clause that scopes queries to the user's agency.
 * Supports two modes:
 *   - 'agency': only rows belonging to the agency
 *   - 'agency_or_null': rows belonging to the agency OR unassigned (for backward compat)
 *
 * @param {string} alias - table alias for agency_id column (default 'agency_id')
 * @param {number} paramIdx - the $N index for the agencyId parameter
 * @param {string} mode - 'agency' | 'agency_or_null'
 * @returns {string} SQL WHERE fragment
 */
function agencyScopeClause(alias = 'agency_id', paramIdx, mode = 'agency') {
    if (mode === 'agency_or_null') {
        return `(${alias} = $${paramIdx} OR ${alias} IS NULL)`;
    }
    return `${alias} = $${paramIdx}`;
}

module.exports = {
    getUserId,
    getAgencyContext,
    requireAgencyContext,
    requireRole,
    assertProjectAccess,
    assertClientAccess,
    sendUnauthorized,
    agencyScopeClause,
};
