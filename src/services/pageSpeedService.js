const axios = require('axios');
const { createLogger } = require('../utils/logger');
const { assertSafeHttpUrl } = require('../utils/urlSecurity');

const log = createLogger('services:page-speed');
const PAGESPEED_ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
const CRUX_ENDPOINT = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';
const DEFAULT_CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'];
const METRIC_AUDITS = {
    fcp: 'first-contentful-paint',
    lcp: 'largest-contentful-paint',
    cls: 'cumulative-layout-shift',
    speedIndex: 'speed-index',
    tbt: 'total-blocking-time',
};

function normalizeUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    return raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
}

function scoreCategory(categories, key) {
    const value = categories?.[key]?.score;
    return typeof value === 'number' ? Math.round(value * 100) : null;
}

function normalizeAudit(audits, key) {
    const audit = audits?.[key] || {};
    return {
        id: key,
        title: audit.title || key,
        description: audit.description || '',
        displayValue: audit.displayValue || '',
        numericValue: audit.numericValue ?? null,
        numericUnit: audit.numericUnit || '',
        score: typeof audit.score === 'number' ? Math.round(audit.score * 100) : null,
    };
}

function buildSuggestions(result) {
    const suggestions = [];
    const scores = result.scores || {};
    const metrics = result.metrics || {};

    if (scores.performance !== null && scores.performance < 70) {
        suggestions.push('Prioritize performance work before cosmetic SEO changes: reduce JavaScript, optimize images, and remove render-blocking resources.');
    }
    if (Number(metrics.lcp?.numericValue || 0) > 2500) {
        suggestions.push('Improve LCP by optimizing the hero image, using preload for critical assets, and reducing server response time.');
    }
    if (Number(metrics.cls?.numericValue || 0) > 0.1) {
        suggestions.push('Fix CLS by reserving image/ad/embed dimensions and avoiding late-loading banners above existing content.');
    }
    if (scores.accessibility !== null && scores.accessibility < 90) {
        suggestions.push('Review accessibility issues because they often overlap with better UX and stronger conversion performance.');
    }
    if (scores.seo !== null && scores.seo < 90) {
        suggestions.push('Fix Lighthouse SEO basics such as crawlable links, meta tags, canonical signals, and mobile-friendly viewport rules.');
    }

    // CrUX field-data suggestions
    const crux = result.crux?.metrics || {};
    if (crux.lcp?.rating === 'poor') {
        suggestions.push(`Real-user LCP is ${crux.lcp.p75}ms (field data). Optimize server response, preload hero images, and reduce render-blocking resources.`);
    }
    if (crux.cls?.rating === 'poor') {
        suggestions.push(`Real-user CLS is ${crux.cls.p75} (field data). Reserve dimensions for images/ads and avoid injecting content above the fold.`);
    }
    if (crux.inp?.rating === 'poor') {
        suggestions.push(`Real-user INP is ${crux.inp.p75}ms (field data). Break up long JavaScript tasks and defer non-critical event handlers.`);
    }

    return suggestions.slice(0, 8);
}

function paramsSerializer(values) {
    const searchParams = new URLSearchParams();
    Object.entries(values).forEach(([key, value]) => {
        if (Array.isArray(value)) {
            value.forEach(item => searchParams.append(key, item));
        } else if (value !== undefined && value !== null) {
            searchParams.append(key, value);
        }
    });
    return searchParams.toString();
}

// ── CrUX Field Data ──────────────────────────────────────────────────────────
function parseCruxMetric(metricData) {
    const raw = metricData?.percentiles?.p75;
    if (raw == null || raw === '' || !Number.isFinite(Number(raw))) return null;
    return {
        p75: Number(raw),
        fractions: (metricData.histogram || []).map(bucket => ({
            start: bucket.start, end: bucket.end, density: Number((bucket.density * 100).toFixed(1)),
        })),
    };
}

function formatCruxDate(date) {
    if (!date?.year || !date.month || !date.day) return null;
    return [date.year, String(date.month).padStart(2, '0'), String(date.day).padStart(2, '0')].join('-');
}

const CRUX_METRICS = {
    largest_contentful_paint: ['lcp', 'ms', 2500, 4000],
    cumulative_layout_shift: ['cls', 'unitless', 0.1, 0.25],
    interaction_to_next_paint: ['inp', 'ms', 200, 500],
    first_contentful_paint: ['fcp', 'ms', 1800, 3000],
    time_to_first_byte: ['ttfb', 'ms', 800, 1800],
};

async function fetchCruxData(url, strategy) {
    const key = process.env.CRUX_API_KEY || process.env.PAGESPEED_API_KEY || process.env.GOOGLE_CSE_API_KEY;
    if (!key) return { crux: null, cruxStatus: 'not_configured' };
    const formFactor = strategy === 'desktop' ? 'DESKTOP' : 'PHONE';
    for (const scope of [{ url }, { origin: new URL(url).origin }]) {
        try {
            const { data } = await axios.post(CRUX_ENDPOINT, { ...scope, formFactor }, { params: { key }, timeout: 10000 });
            const record = data?.record;
            const metrics = {};
            for (const [name, [metric, unit, good, poorBoundary]] of Object.entries(CRUX_METRICS)) {
                const parsed = parseCruxMetric(record?.metrics?.[name]);
                if (!parsed) continue;
                metrics[metric] = {
                    ...parsed, unit,
                    rating: parsed.p75 <= good ? 'good' : parsed.p75 <= poorBoundary ? 'needs_improvement' : 'poor',
                };
            }
            if (!Object.keys(metrics).length) continue;
            const firstDate = formatCruxDate(record.collectionPeriod?.firstDate);
            const lastDate = formatCruxDate(record.collectionPeriod?.lastDate);
            return { cruxStatus: 'available', crux: {
                source: 'chrome-ux-report',
                scope: scope.url ? 'page' : 'origin',
                url: record.key?.url || record.key?.origin || scope.url || scope.origin,
                formFactor,
                firstDate, lastDate,
                recordPeriod: firstDate && lastDate ? `${firstDate} to ${lastDate}` : null,
                metrics,
            } };
        } catch (err) {
            const status = err.response?.status;
            if (status === 404) continue;
            log.warn({ status, url }, 'CrUX data fetch failed');
            return { crux: null, cruxStatus: 'failed' };
        }
    }
    return { crux: null, cruxStatus: 'no_data' };
}

function buildFindings(result) {
    const findings = [];
    for (const key of ['lcp', 'inp', 'cls']) {
        const metric = result.crux?.metrics?.[key];
        if (!metric || !['needs_improvement', 'poor'].includes(metric.rating)) continue;
        const { scope, url, formFactor, recordPeriod } = result.crux;
        findings.push({
            key: `crux:${key}`, title: `Investigate ${key.toUpperCase()} field performance`,
            source: 'CrUX field data', scope, url, formFactor, recordPeriod,
            value: metric.p75, unit: metric.unit, rating: metric.rating,
        });
    }
    for (const opportunity of result.opportunities) {
        findings.push({
            key: `lab:${opportunity.id}`, title: opportunity.title,
            source: 'Lighthouse lab estimate', scope: 'page', url: result.finalUrl,
            strategy: result.strategy, fetchedAt: result.fetchedAt,
            savingsMs: opportunity.savingsMs,
        });
    }
    return findings;
}

async function runPageSpeed(url, options = {}) {
    const targetUrl = normalizeUrl(url);
    if (!targetUrl) {
        throw new Error('A valid URL is required');
    }
    await assertSafeHttpUrl(targetUrl);

    const strategy = options.strategy === 'desktop' ? 'desktop' : 'mobile';
    const categories = Array.isArray(options.categories) && options.categories.length
        ? options.categories
        : DEFAULT_CATEGORIES;
    const params = { url: targetUrl, strategy, category: categories };
    if (process.env.PAGESPEED_API_KEY) {
        params.key = process.env.PAGESPEED_API_KEY;
    }

    const { data } = await axios.get(PAGESPEED_ENDPOINT, {
        params, paramsSerializer, timeout: options.timeoutMs || 25000,
    });
    const lighthouse = data?.lighthouseResult;
    if (!lighthouse || lighthouse.runtimeError) throw new Error('PageSpeed did not return a usable Lighthouse run');
    const finalUrl = lighthouse.finalDisplayedUrl || lighthouse.finalUrl || targetUrl;
    await assertSafeHttpUrl(finalUrl);
    const field = await fetchCruxData(finalUrl, strategy);
    const categoriesData = lighthouse.categories || {};
    const audits = lighthouse.audits || {};
    const metrics = Object.fromEntries(
        Object.entries(METRIC_AUDITS).map(([name, auditId]) => [name, normalizeAudit(audits, auditId)])
    );

    const result = {
        source: 'google-pagespeed-insights',
        url: targetUrl,
        finalUrl,
        strategy,
        fetchedAt: lighthouse.fetchTime || new Date().toISOString(),
        lighthouseVersion: lighthouse.lighthouseVersion || null,
        ...field,
        scores: {
            performance: scoreCategory(categoriesData, 'performance'),
            accessibility: scoreCategory(categoriesData, 'accessibility'),
            bestPractices: scoreCategory(categoriesData, 'best-practices'),
            seo: scoreCategory(categoriesData, 'seo'),
        },
        metrics,
        opportunities: Object.values(audits)
            .filter(audit => audit?.details?.type === 'opportunity' && Number(audit.details.overallSavingsMs) > 0 && audit.id)
            .sort((a, b) => Number(b.details.overallSavingsMs) - Number(a.details.overallSavingsMs))
            .slice(0, 8)
            .map(audit => ({
                id: audit.id,
                title: audit.title,
                description: audit.description || '',
                displayValue: audit.displayValue || '',
                savingsMs: Math.round(Number(audit.details.overallSavingsMs)),
                score: typeof audit.score === 'number' ? Math.round(audit.score * 100) : null,
            })),
        diagnostics: Object.values(audits)
            .filter(audit => audit?.score !== null && audit?.score !== undefined && audit.score < 0.9 && audit.details?.type !== 'opportunity')
            .slice(0, 8)
            .map(audit => ({
                id: audit.id,
                title: audit.title,
                displayValue: audit.displayValue || '',
                score: Math.round(Number(audit.score) * 100),
            })),
    };
    result.suggestions = buildSuggestions(result);
    result.findings = buildFindings(result);
    return result;
}

async function safeRunPageSpeed(url, options = {}) {
    try {
        return await runPageSpeed(url, options);
    } catch (err) {
        log.warn({ err: err.message, url }, 'PageSpeed check failed');
        return null;
    }
}

module.exports = {
    normalizeUrl,
    runPageSpeed,
    safeRunPageSpeed,
};
