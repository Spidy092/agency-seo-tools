const { validateSchema } = require('../../src/services/schemaService');
const { validateSitemapOutput } = require('../../src/services/sitemapValidationService');

const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const urlset = body => `<urlset xmlns="${namespace}">${body}</urlset>`;
const entry = url => `<url><loc>${url}</loc></url>`;
const issueCodes = result => result.errors.map(issue => issue.code);

describe('local markup standards checks', () => {
    it('inherits the Schema.org context in a JSON-LD graph and handles top-level arrays', () => {
        const typed = { '@type': 'FAQPage', mainEntity: [{ '@type': 'Question' }] };
        const graph = { '@context': ['https://schema.org'], '@graph': [typed] };
        expect(validateSchema(JSON.stringify([graph])).checkedTypes).toBe(1);
        expect(validateSchema(graph).valid).toBe(true);
    });

    it('bounds the local checklist and rejects malformed shape and deceptive context hosts', () => {
        expect(validateSchema({ '@context': 'https://schema.org.example.test', '@type': 'FAQPage' }).valid).toBe(false);
        expect(validateSchema({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: [] }).errors).toEqual([
            expect.stringContaining('mainEntity'),
        ]);
        expect(validateSchema('{broken').valid).toBe(false);
        expect(validateSchema({ '@context': 'https://schema.org', '@type': 'Thing' }).checkedTypes).toBe(0);
    });

    it('accepts entity-escaped locations and counts UTF-8 bytes', () => {
        const xml = urlset(entry('https://example.test/café?a=1&amp;b=2'));
        expect(validateSitemapOutput({ xml })).toMatchObject({
            ok: true, summary: { locCount: 1, byteSize: Buffer.byteLength(xml) },
        });
    });

    it('rejects malformed XML, DTDs, and missing protocol namespaces', () => {
        expect(issueCodes(validateSitemapOutput({ xml: '<urlset>' }))).toContain('INVALID_XML');
        expect(issueCodes(validateSitemapOutput({ xml: '<!DOCTYPE urlset>' + urlset(entry('https://example.test/')) }))).toContain('INVALID_XML');
        expect(issueCodes(validateSitemapOutput({ xml: '<urlset><url/></urlset>' }))).toContain('BAD_ROOT');
    });

    it('rejects mixed origins, invalid dates, and duplicate loc fields', () => {
        const xml = urlset(entry('https://example.test/') +
            '<url><loc>https://other.test/</loc><loc>https://other.test/2</loc><lastmod>2025-02-30</lastmod></url>');
        expect(issueCodes(validateSitemapOutput({ xml }))).toEqual(expect.arrayContaining([
            'MIXED_ORIGINS', 'BAD_XML_LASTMOD', 'LOC_CARDINALITY',
        ]));
        expect(validateSitemapOutput({ xml }).errors.some(issue => issue.message.includes('exactly one'))).toBe(true);
    });

    it('checks stored child XML separately from crawl totals and index XML', () => {
        const xml = `<sitemapindex xmlns="${namespace}"><sitemap><loc>https://example.test/child.xml</loc></sitemap></sitemapindex>`;
        const result = validateSitemapOutput({
            xml, stats: { crawled: 90000 },
            sitemapFiles: [{ file_name: 'child.xml', xml_content: urlset(entry('https://example.test/page')) }],
        });
        expect(result.ok).toBe(true);
        expect(result.summary.sitemapIndexFiles).toBe(1);
    });
});
