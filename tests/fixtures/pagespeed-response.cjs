const lighthouse = {
    lighthouseResult: {
        finalDisplayedUrl: 'https://example.com/landing',
        fetchTime: '2026-12-21T08:00:00.000Z',
        lighthouseVersion: '13.0.0',
        categories: { performance: { score: 0.76 }, accessibility: { score: 0 } },
        audits: {
            'largest-contentful-paint': { title: 'Largest Contentful Paint', numericValue: 3100, displayValue: '3.1 s' },
            'total-blocking-time': { title: 'Total Blocking Time', numericValue: 150, displayValue: '150 ms' },
            'render-blocking': {
                id: 'render-blocking', title: 'Reduce render-blocking resources', numericValue: 900,
                details: { type: 'opportunity', overallSavingsMs: 200 },
            },
            'no-savings': {
                id: 'no-savings', title: 'No measured savings', numericValue: 300,
                details: { type: 'opportunity', overallSavingsMs: 0 },
            },
        },
    },
};

const crux = {
    record: {
        key: { url: 'https://example.com/landing', formFactor: 'PHONE' },
        collectionPeriod: { firstDate: { year: 2026, month: 11, day: 24 }, lastDate: { year: 2026, month: 12, day: 21 } },
        metrics: {
            largest_contentful_paint: { percentiles: { p75: 2500 } },
            interaction_to_next_paint: { percentiles: { p75: 501 } },
            cumulative_layout_shift: { percentiles: { p75: '0.00' } },
        },
    },
};

module.exports = { lighthouse, crux };
