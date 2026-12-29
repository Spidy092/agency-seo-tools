const { PUBLIC_GET_ROUTES, PUBLIC_PREFIXES } = require('../../src/config/plugins');

describe('Search crawler public route accessibility', () => {
    it('allows search engines to access sitemap and robots routes without login', () => {
        expect(PUBLIC_GET_ROUTES.has('/sitemap.xml')).toBe(true);
        expect(PUBLIC_GET_ROUTES.has('/robots.txt')).toBe(true);
        expect(PUBLIC_GET_ROUTES.has('/sitemap.xsl')).toBe(true);
    });

    it('allows paginated/split sitemap files via public prefixes', () => {
        const sampleSplitSitemap = '/sitemap-123.xml';
        const isAllowedByPrefix = PUBLIC_PREFIXES.some(p => sampleSplitSitemap.startsWith(p));
        expect(isAllowedByPrefix).toBe(true);
    });
});
