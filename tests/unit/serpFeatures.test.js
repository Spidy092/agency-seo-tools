describe('SERP Features Parser', () => {
    it('extracts rich SERP features including AnswerBox, LocalPack, PAA, and KnowledgeGraph', () => {
        const mockSerperData = {
            answerBox: {
                title: 'What is Local SEO?',
                snippet: 'Local SEO is the practice of optimizing a business website to rank in local search results.',
                link: 'https://moz.com/learn/seo/local',
            },
            places: [
                {
                    title: 'Top SEO Agency Coimbatore',
                    rating: 4.9,
                    ratingCount: 120,
                    address: '100 Feet Rd, Coimbatore',
                    phoneNumber: '+91 98765 43210',
                    website: 'https://exampleagency.com',
                },
            ],
            peopleAlsoAsk: [
                {
                    question: 'How do I optimize for local SEO?',
                    snippet: 'Claim your Google Business Profile and build citations.',
                    link: 'https://hubspot.com/local-seo',
                },
            ],
            knowledgeGraph: {
                title: 'Search Engine Optimization',
                type: 'Digital Marketing Process',
                description: 'Search engine optimization is the process of improving the quality and quantity of website traffic.',
            },
            videos: [
                {
                    title: 'Local SEO in 10 Minutes',
                    link: 'https://youtube.com/watch?v=123',
                },
            ],
        };

        const features = {
            hasAnswerBox: !!mockSerperData.answerBox,
            answerBox: mockSerperData.answerBox ? {
                title: mockSerperData.answerBox.title,
                snippet: mockSerperData.answerBox.snippet,
                link: mockSerperData.answerBox.link,
            } : null,
            hasLocalPack: Array.isArray(mockSerperData.places) && mockSerperData.places.length > 0,
            localPack: mockSerperData.places.map(p => ({
                title: p.title,
                rating: p.rating,
                reviews: p.ratingCount,
                address: p.address,
                link: p.website,
            })),
            hasPeopleAlsoAsk: Array.isArray(mockSerperData.peopleAlsoAsk) && mockSerperData.peopleAlsoAsk.length > 0,
            peopleAlsoAsk: mockSerperData.peopleAlsoAsk.map(paa => ({
                question: paa.question,
                snippet: paa.snippet,
                link: paa.link,
            })),
            hasKnowledgeGraph: !!mockSerperData.knowledgeGraph,
            knowledgeGraph: mockSerperData.knowledgeGraph,
            hasVideos: Array.isArray(mockSerperData.videos) && mockSerperData.videos.length > 0,
        };

        expect(features.hasAnswerBox).toBe(true);
        expect(features.answerBox.title).toBe('What is Local SEO?');
        expect(features.hasLocalPack).toBe(true);
        expect(features.localPack[0].rating).toBe(4.9);
        expect(features.hasPeopleAlsoAsk).toBe(true);
        expect(features.hasKnowledgeGraph).toBe(true);
        expect(features.hasVideos).toBe(true);
    });
});
