const fs = require('node:fs');
const path = require('node:path');
const axios = require('axios');
const dns = require('node:dns').promises;
const { analyzeOnPage } = require('../../src/services/onpageService');

const fixture = fs.readFileSync(path.join(__dirname, '../fixtures/onpage-reference.html'), 'utf8');

it('reads schema and navigation from the intact document and treats explicit empty alt as decorative', async () => {
    const audit = await analyzeOnPage(fixture, '', true);
    expect(audit.schema).toMatchObject({ count: 1, valid: true, types: ['BreadcrumbList'] });
    expect(audit.breadcrumb).toEqual({ hasNav: true, hasSchema: true });
    expect(audit.images).toMatchObject({ total: 2, noAlt: 1 });
    expect(audit.links.internalList.map(link => link.href)).toEqual(['/', 'related']);
    expect(audit.technical.isHttps).toBeNull();
    expect(audit.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Page is set to noindex', severity: 'critical' }),
        expect.objectContaining({ name: expect.stringContaining('Long title preview'), severity: 'good' }),
        expect.objectContaining({ name: '1 image(s) missing alt text' }),
    ]));
});

it('uses real URL origins and refuses redirect or non-HTML bodies as page audits', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const fetch = vi.spyOn(axios, 'get')
        .mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, data: fixture })
        .mockResolvedValueOnce({ status: 302, headers: { location: '/other' }, data: fixture })
        .mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'application/json' }, data: '{}' });
    try {
        const audit = await analyzeOnPage('https://example.com/reference');
        expect(audit.links).toMatchObject({ internal: 3, external: 1 });
        await expect(analyzeOnPage('https://example.com/reference')).rejects.toThrow('Expected an HTTP 200 HTML page');
        await expect(analyzeOnPage('https://example.com/reference')).rejects.toThrow('Expected an HTTP 200 HTML page');
    } finally {
        lookup.mockRestore();
        fetch.mockRestore();
    }
});
