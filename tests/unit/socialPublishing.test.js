const { publishClaimedPost } = require('../../src/services/socialPublishing');

it('records platform IDs and keeps missing confirmations out of published totals', async () => {
    const query = vi.fn(async sql => ({ rows: sql.includes('SELECT') ? [{ id: 'connection' }] : [] }));
    const publish = vi.fn().mockResolvedValueOnce({ platformPostId: 'confirmed-id' }).mockResolvedValueOnce({});
    const status = await publishClaimedPost({ query }, {
        id: 'post', user_id: 'owner', agency_id: 'agency', platforms: { facebook: {}, linkedin: {} },
    }, publish);
    expect(status).toBe('needs_review');
    expect(query.mock.calls[0][1]).toEqual(['owner', 'facebook', 'agency']);
    expect(query.mock.calls[1][1]).toEqual(['post', 'facebook', 'success', 'confirmed-id', null]);
    expect(query.mock.calls[3][1]).toMatchObject(['post', 'linkedin', 'unconfirmed', null, expect.any(String)]);
});

it('treats no configured destinations as failed', async () => {
    const query = vi.fn();
    expect(await publishClaimedPost({ query }, { id: 'post', platforms: {} })).toBe('failed');
    expect(query).toHaveBeenCalledTimes(1);
});
