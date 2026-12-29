const axios = require('axios');
const dns = require('node:dns').promises;
const { runPageSpeed } = require('../../src/services/pageSpeedService');
const { lighthouse, crux } = require('../fixtures/pagespeed-response.cjs');

describe('PageSpeed evidence replay', () => {
    beforeEach(() => {
        vi.stubEnv('CRUX_API_KEY', 'synthetic-key');
        vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
        vi.spyOn(axios, 'get').mockResolvedValue({ data: lighthouse });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('parses page p75 and lab savings consistently across repeated runs', async () => {
        const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: crux });
        const first = await runPageSpeed('https://example.com/start', { strategy: 'mobile' });
        expect(await runPageSpeed('https://example.com/start', { strategy: 'mobile' })).toEqual(first);
        expect(post.mock.calls[0][1]).toEqual({ url: 'https://example.com/landing', formFactor: 'PHONE' });
        expect(first.scores).toMatchObject({ performance: 76, accessibility: 0, seo: null });
        expect(first.metrics).not.toHaveProperty('inp');
        expect(first.crux).toMatchObject({
            scope: 'page', formFactor: 'PHONE', recordPeriod: '2026-11-24 to 2026-12-21',
            metrics: { lcp: { p75: 2500, rating: 'good' }, inp: { p75: 501, rating: 'poor' }, cls: { p75: 0, rating: 'good' } },
        });
        expect(first.findings.map(finding => [finding.key, finding.value ?? finding.savingsMs]))
            .toEqual([['crux:inp', 501], ['lab:render-blocking', 200]]);
    });

    it('falls back only to a labelled origin on the same device and separates failures', async () => {
        const post = vi.spyOn(axios, 'post')
            .mockRejectedValueOnce({ response: { status: 404 } })
            .mockResolvedValueOnce({ data: { record: { ...crux.record, key: { origin: 'https://example.com' } } } })
            .mockRejectedValueOnce({ response: { status: 403 } });
        const result = await runPageSpeed('https://example.com/start', { strategy: 'desktop' });
        expect(post.mock.calls.map(call => call[1])).toEqual([
            { url: 'https://example.com/landing', formFactor: 'DESKTOP' },
            { origin: 'https://example.com', formFactor: 'DESKTOP' },
        ]);
        expect(result.crux).toMatchObject({ scope: 'origin', url: 'https://example.com', formFactor: 'DESKTOP' });
        expect(await runPageSpeed('https://example.com/start')).toMatchObject({
            crux: null, cruxStatus: 'failed', scores: { performance: 76 },
        });
        expect(post).toHaveBeenCalledTimes(3);
    });
});
