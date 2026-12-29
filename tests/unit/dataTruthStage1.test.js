const keywordService = require('../../src/services/keywordService');
const { computeSummary, generateAiNarrative } = require('../../src/services/reportService');

describe('Stage 1 — data truth and competitor verification', () => {
    it('does not invent OpenPageRank authority when the provider key is missing', async () => {
        const value = await keywordService.getDomainAuthority('some-random-startup-xyz.in');
        // Null = unavailable. Old code invented 30/40/50/80/90 from TLD/name heuristics.
        expect(value).toBeNull();
    });

    it('reports SERP features as unavailable when no provider payload was observed', async () => {
        const result = await keywordService.detectSERPFeatures('best seo tools', 'India', []);
        expect(result.provenance).toMatch(/unavailable/i);
        expect(result.features.featuredSnippet).toBeNull();
        expect(result.features.peopleAlsoAsk).toBeNull();
        expect(result.features.localPack).toBeNull();
        expect(result.richOpportunity).toBeNull();
        expect(result.details.peopleAlsoAskCount).toBeUndefined();
        expect(result.details.localPackCount).toBeUndefined();
    });

    it(' surfaces only observed SERP feature counts from the provider payload', async () => {
        const serpResults = Object.assign([], {
            serpFeatures: {
                hasAnswerBox: true,
                hasPeopleAlsoAsk: true,
                hasLocalPack: false,
                hasVideos: true,
                hasKnowledgeGraph: false,
                peopleAlsoAsk: [{ question: 'q1' }, { question: 'q2' }],
                localPack: [],
            },
        });
        const result = await keywordService.detectSERPFeatures('query', 'India', serpResults);
        expect(result.features.featuredSnippet).toBe(true);
        expect(result.features.peopleAlsoAsk).toBe(true);
        expect(result.details.peopleAlsoAskCount).toBe(2);
        // Non-observed surfaces stay null instead of invented true/false counts.
        expect(result.features.imagePack).toBeNull();
        expect(result.features.shoppingResults).toBeNull();
    });

    it('does not invent a CPC range from competition labels', () => {
        expect(keywordService.estimateCPCRange('high', { primary: 'transactional' })).toBeNull();
        expect(keywordService.estimateCPCRange('low', { primary: 'informational' })).toBeNull();
    });

    it('returns no opportunity score without a real volume signal', () => {
        expect(
            keywordService.calculateOpportunityScore(
                { volume: null, difficulty: null, competition: null, cpc: null },
                [],
                { primary: 'transactional' },
                { richOpportunity: 'high' },
            ),
        ).toBeNull();
    });

    it('scores opportunity from real volume without inventing difficulty', () => {
        const score = keywordService.calculateOpportunityScore(
            { volume: 5000, difficulty: null, competition: 'low', cpc: null, cpcBidMidpoint: null },
            [],
            { primary: 'commercial' },
            { richOpportunity: null },
        );
        expect(typeof score).toBe('number');
        expect(score).toBeGreaterThan(0);
    });

    it('excludes missing search volume from the traffic proxy instead of treating it as zero', () => {
        const fresh = new Date().toISOString();
        const trusted = { data_source: 'google_ads_keyword_planner', is_real: true, collected_at: fresh };
        const data = {
            keywords: [{ id: 1 }, { id: 2 }, { id: 3 }],
            rankings: [
                { rank_position: 1, search_volume: 1000, ...trusted },
                { rank_position: 2, search_volume: null },
                // Legacy synthetic volume without provenance is withheld, not counted.
                { rank_position: 5, search_volume: 5000 },
            ],
            rankHistory: [],
            alerts: [],
            projects: [],
            technicalAudits: [],
            pageOptimizations: [],
            contentBriefs: [],
            pageSpeed: null,
            gsc: null,
            seoPerformance: null,
            searchVisibility: [],
        };
        const summary = computeSummary(data, 30);
        // Position 1 CTR 0.28 * 1000 = 280. Missing/untrusted volumes contribute nothing.
        expect(summary.estimatedMonthlyTraffic).toBe(280);
        expect(summary.trafficVolumeCoverage).toBe(1);
        expect(summary.trafficVolumeMissing).toBe(2);
        expect(summary.trafficNote).toMatch(/freshly collected/i);
    });

    it('withholds stale trusted volumes from the proxy while retaining their dates', () => {
        const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
        const data = {
            keywords: [{ id: 1 }],
            rankings: [
                { rank_position: 2, search_volume: 1000, data_source: 'google_ads_keyword_planner', is_real: true, collected_at: old },
            ],
            rankHistory: [],
            alerts: [],
            projects: [],
            technicalAudits: [],
            pageOptimizations: [],
            contentBriefs: [],
            pageSpeed: null,
            gsc: null,
            seoPerformance: null,
            searchVisibility: [],
        };
        const summary = computeSummary(data, 30);
        expect(summary.estimatedMonthlyTraffic).toBeNull();
        expect(summary.trafficVolumeWithheld).toBe(1);
        expect(summary.trafficNote).toMatch(/unavailable/i);
    });

    it('reports traffic as unavailable when no tracked keyword has collected volume', () => {
        const data = {
            keywords: [],
            rankings: [{ rank_position: 3, search_volume: null }],
            rankHistory: [],
            alerts: [],
            projects: [],
            technicalAudits: [],
            pageOptimizations: [],
            contentBriefs: [],
            pageSpeed: null,
            gsc: null,
            seoPerformance: null,
            searchVisibility: [],
        };
        const summary = computeSummary(data, 30);
        expect(summary.estimatedMonthlyTraffic).toBeNull();
        expect(summary.trafficNote).toMatch(/unavailable/i);
    });

    it('preserves a genuine zero volume distinctly from missing volume', () => {
        const fresh = new Date().toISOString();
        const trusted = { data_source: 'google_ads_keyword_planner', is_real: true, collected_at: fresh };
        const data = {
            keywords: [{ id: 1 }, { id: 2 }],
            rankings: [
                { rank_position: 1, search_volume: 0, ...trusted },
                { rank_position: 1, search_volume: null },
            ],
            rankHistory: [],
            alerts: [],
            projects: [],
            technicalAudits: [],
            pageOptimizations: [],
            contentBriefs: [],
            pageSpeed: null,
            gsc: null,
            seoPerformance: null,
            searchVisibility: [],
        };
        const summary = computeSummary(data, 30);
        // Genuine zero contributes 0 but counts as coverage; missing is excluded.
        expect(summary.estimatedMonthlyTraffic).toBe(0);
        expect(summary.trafficVolumeCoverage).toBe(1);
        expect(summary.trafficVolumeMissing).toBe(1);
    });

    it('never returns an arbitrary AI health percentage in the fallback narrative', async () => {
        const summary = computeSummary(
            {
                keywords: [],
                rankings: [],
                rankHistory: [],
                alerts: [],
                projects: [],
                technicalAudits: [],
                pageOptimizations: [],
                contentBriefs: [],
                pageSpeed: null,
                gsc: null,
                seoPerformance: null,
                searchVisibility: [],
            },
            30,
        );
        const narrative = await generateAiNarrative(summary, { client: { name: 'Test' }, competitors: [] });
        expect(narrative.overallHealthScore).toBeUndefined();
        expect(narrative.keyWins).toBeUndefined();
        expect(narrative.nextMonthPlan).toBeUndefined();
    });
});
