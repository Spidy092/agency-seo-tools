const axios = require('axios');
const dns = require('node:dns').promises;
const { auditSite } = require('../../src/services/technicalSeoService');
const { compareTechnicalAudits } = require('../../src/services/technicalAuditComparison');

it('crawls distinct slash URLs and sitemap-only pages while keeping sitemap documents out of page results', async () => {
    const site = 'https://fixture.example.com';
    const page = (title, body = '') => `<html><head>${title ? '<title>' + title + '</title>' : ''}</head><body><h1>Fixture</h1>${body}</body></html>`;
    let fixed = false;
    const dnsLookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const fetch = vi.spyOn(axios, 'get').mockImplementation(async url => {
        const path = new URL(url).pathname;
        const entries = {
            '/': [200, page('Home', '<a href="/docs">Docs</a><a href="/gone">Broken</a>')],
            '/docs': [308, '', 'text/html', '/docs/'],
            '/docs/': [200, page('Docs', '<a href="guide">Guide</a>')],
            '/docs/guide': [200, page('Guide')],
            '/robots.txt': [200, 'User-agent: *\nDisallow: /private\n', 'text/plain'],
            '/sitemap.xml': [200, `<sitemapindex><sitemap><loc>${site}/nested.xml</loc></sitemap><sitemap><loc>${site}/sitemap.xml</loc></sitemap><sitemap><loc>https://outside.example.com/external.xml</loc></sitemap></sitemapindex>`, 'application/xml'],
            '/nested.xml': [200, `<urlset><url><loc>\n${site}/only\n</loc></url></urlset>`, 'application/xml'],
            '/only': [200, page(fixed ? 'Repaired title' : '')],
        };
        const [status, data, contentType = 'text/html', location] = entries[path] || [404, ''];
        return { status, data, headers: { 'content-type': contentType, location } };
    });
    try {
        const first = await auditSite(site, { maxPages: 20 });
        expect(first.pages.map(p => [new URL(p.url).pathname, p.status])).toEqual([
            ['/', 200], ['/docs', 308], ['/gone', 404], ['/docs/', 200], ['/docs/guide', 200], ['/only', 200],
        ]);
        expect(first.robotsTxt.disallowAll).toBe(false);
        expect(first.summary).toMatchObject({ missingTitles: 1, sitemapPagesAttempted: 1, crawlBudgetExhausted: false });
        expect(fetch.mock.calls.filter(([url]) => url === site + '/sitemap.xml')).toHaveLength(1);
        expect(fetch.mock.calls.some(([url]) => url.includes('outside.example.com'))).toBe(false);
        fixed = true;
        const limited = await auditSite(site, { maxPages: 5 });
        expect(limited.summary.crawlBudgetExhausted).toBe(true);
        expect(compareTechnicalAudits(first.issues, limited.issues, limited.pages).unverified)
            .toContainEqual(expect.objectContaining({ name: '1 page(s) missing title tags' }));
        const second = await auditSite(site, { maxPages: 20 });
        expect(compareTechnicalAudits(first.issues, second.issues, second.pages).notDetected)
            .toContainEqual(expect.objectContaining({ verifiedUrls: [site + '/only'] }));
    } finally {
        fetch.mockRestore();
        dnsLookup.mockRestore();
    }
});
