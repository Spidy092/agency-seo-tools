const { getAgencyContext } = require('../../src/utils/authHelper');

describe('Security & Multi-Tenant Scoping', () => {
    describe('Agency Context Session Cache Revocation', () => {
        it('does not trust stale session cookies and verifies against the database', async () => {
            const mockDb = {
                query: vi.fn().mockResolvedValueOnce({ rows: [{ agency_id: 'agency-456', role: 'member' }] }),
            };

            const sessionStore = new Map();
            sessionStore.set('userId', 'user-123');
            sessionStore.set('agencyContext', { userId: 'user-123', agencyId: 'stale-agency', role: 'owner' });

            const mockRequest = {
                session: {
                    get: (key) => sessionStore.get(key),
                    set: (key, val) => {
                        if (val === null || val === undefined) sessionStore.delete(key);
                        else sessionStore.set(key, val);
                    },
                },
            };

            const ctx = await getAgencyContext(mockRequest, mockDb);

            expect(mockDb.query).toHaveBeenCalledTimes(1);
            expect(ctx).toEqual({
                userId: 'user-123',
                agencyId: 'agency-456',
                role: 'member',
            });
            // Legacy cookie session was evicted
            expect(sessionStore.get('agencyContext')).toBeFalsy();
            // In-memory request object was cached for request lifetime
            expect(mockRequest._agencyContext).toEqual(ctx);

            // Second call in same request cycle uses memoized context without additional DB query
            const secondCtx = await getAgencyContext(mockRequest, mockDb);
            expect(mockDb.query).toHaveBeenCalledTimes(1);
            expect(secondCtx).toBe(ctx);
        });

        it('clears session cache if member is removed from the database', async () => {
            const mockDb = {
                query: vi.fn().mockResolvedValueOnce({ rows: [] }),
            };

            const sessionStore = new Map();
            sessionStore.set('userId', 'user-removed');
            sessionStore.set('agencyContext', { userId: 'user-removed', agencyId: 'agency-1', role: 'member' });

            const mockRequest = {
                session: {
                    get: (key) => sessionStore.get(key),
                    set: (key, val) => sessionStore.set(key, val),
                },
            };

            const ctx = await getAgencyContext(mockRequest, mockDb);

            expect(ctx).toBeNull();
            expect(sessionStore.get('agencyContext')).toBeFalsy();
            expect(sessionStore.get('userId')).toBe('user-removed');
        });
    });
});
