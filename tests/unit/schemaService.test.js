const { generateSchema, validateSchema, generateMetaSuggestions } = require('../../src/services/schemaService');

describe('Schema & Meta Generator Service', () => {
    const mockClient = {
        name: 'Coimbatore Digital Solutions',
        website_url: 'https://coimbatoredigital.com',
        industry: 'SEO & Web Development',
        target_locations: ['Coimbatore', 'Chennai', 'Bangalore'],
        services: ['Local SEO', 'Custom Web Apps', 'Google Ads Management'],
    };

    describe('generateSchema', () => {
        it('generates valid LocalBusiness schema with areaServed and openingHours', () => {
            const result = generateSchema('LocalBusiness', mockClient);
            expect(result.type).toBe('LocalBusiness');
            expect(result.schemaObj).toMatchObject({
                '@context': 'https://schema.org',
                '@type': 'LocalBusiness',
                name: 'Coimbatore Digital Solutions',
                url: 'https://coimbatoredigital.com',
            });
            expect(result.schemaObj.address).toHaveProperty('addressLocality', 'Coimbatore');
            expect(result.scriptCode).toContain('<script type="application/ld+json">');
        });

        it('generates valid FAQPage schema with Q&A entities', () => {
            const result = generateSchema('FAQPage', mockClient, {
                faqs: [
                    { q: 'What is the average turnaround time?', a: 'Our turnaround time is 2-4 weeks.' },
                ],
            });
            expect(result.schemaObj['@type']).toBe('FAQPage');
            expect(result.schemaObj.mainEntity).toHaveLength(1);
            expect(result.schemaObj.mainEntity[0]).toMatchObject({
                '@type': 'Question',
                name: 'What is the average turnaround time?',
                acceptedAnswer: {
                    '@type': 'Answer',
                    text: 'Our turnaround time is 2-4 weeks.',
                },
            });
        });

        it('generates valid BreadcrumbList schema with URL segments', () => {
            const result = generateSchema('BreadcrumbList', mockClient, {
                url: 'https://coimbatoredigital.com',
                path: 'services/local-seo',
            });
            expect(result.schemaObj['@type']).toBe('BreadcrumbList');
            expect(result.schemaObj.itemListElement).toHaveLength(3);
            expect(result.schemaObj.itemListElement[0].name).toBe('Home');
            expect(result.schemaObj.itemListElement[1].name).toBe('Services');
            expect(result.schemaObj.itemListElement[2].name).toBe('Local Seo');
        });
    });

    describe('validateSchema', () => {
        it('returns valid: true for correctly formed schema JSON', () => {
            const validJson = {
                '@context': 'https://schema.org',
                '@type': 'LocalBusiness',
                name: 'Test Business',
                url: 'https://test.com',
                address: { '@type': 'PostalAddress' },
            };
            const check = validateSchema(validJson);
            expect(check.valid).toBe(true);
            expect(check.errors).toHaveLength(0);
        });

        it('flags missing required fields for Google Rich Results', () => {
            const incompleteJson = {
                '@context': 'https://schema.org',
                '@type': 'LocalBusiness',
                name: 'Incomplete Biz',
                // missing address and url
            };
            const check = validateSchema(incompleteJson);
            expect(check.valid).toBe(false);
            expect(check.errors.some(e => e.includes('address'))).toBe(true);
        });
    });

    describe('generateMetaSuggestions', () => {
        it('generates CTR-optimized title variations and descriptions', async () => {
            const meta = await generateMetaSuggestions({
                keyword: 'best seo agency coimbatore',
                clientName: 'Coimbatore Digital',
                location: 'Coimbatore',
                industry: 'SEO',
            });

            expect(meta.titles).toHaveLength(3);
            expect(meta.descriptions).toHaveLength(2);
            meta.titles.forEach(t => {
                expect(t).toHaveProperty('title');
                expect(t).toHaveProperty('rationale');
                expect(t.charCount).toBeGreaterThan(20);
            });
        });

        it('generates AI-optimized meta suggestions when LLM returns structured JSON', async () => {
            const aiHelper = require('../../src/utils/aiHelper');
            const mockLlmResponse = JSON.stringify({
                titles: [
                    { style: 'High-Intent', title: 'Best SEO Agency Coimbatore | Proven ROI & Organic Growth', rationale: 'Targeted high-intent buyers.' },
                    { style: 'Freshness', title: 'Top Coimbatore SEO Services (2026) - Free Audit Today', rationale: 'Freshness badge.' },
                    { style: 'Action', title: 'Rank #1 on Google with Coimbatore Digital Solutions', rationale: 'Action oriented.' },
                ],
                descriptions: [
                    { style: 'Benefit & CTA', description: 'Grow your traffic with Coimbatore Digital Solutions. We deliver data-driven SEO, transparent reporting, and proven ranking increases. Call now for a free audit!', rationale: 'Comprehensive value proposition.' },
                    { style: 'Direct', description: 'Looking for the best SEO agency in Coimbatore? Our experts boost your rankings, conversions, and organic search visibility. Contact us today!', rationale: 'Direct pain-point address.' },
                ],
            });

            const spy = vi.spyOn(aiHelper, 'resilientLlmRequest').mockResolvedValueOnce(mockLlmResponse);

            const meta = await generateMetaSuggestions({
                keyword: 'seo agency coimbatore',
                clientName: 'Coimbatore Digital',
                location: 'Coimbatore',
                industry: 'Digital Marketing',
            });

            expect(spy).toHaveBeenCalledWith(expect.objectContaining({
                prompt: expect.stringContaining('seo agency coimbatore'),
                expectJson: true,
            }));
            expect(meta.source).toBe('ai_optimized');
            expect(meta.titles).toHaveLength(3);
            expect(meta.descriptions).toHaveLength(2);
            expect(meta.titles[0].title).toBe('Best SEO Agency Coimbatore | Proven ROI & Organic Growth');
            expect(meta.titles[0].isOptimalLength).toBe(true);
            expect(meta.descriptions[0].isOptimalLength).toBe(true);

            spy.mockRestore();
        });
    });
});
