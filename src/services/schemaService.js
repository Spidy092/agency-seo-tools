/**
 * 🏷️ Schema & Meta Generator Service
 *
 * Provides agency-grade JSON-LD structured data generation, validation against
 * Schema.org / Google Rich Results requirements, and high-CTR meta tag generation.
 */

const { createLogger } = require('../utils/logger');
const aiHelper = require('../utils/aiHelper');

const log = createLogger('schema-service');

// Local supported-type field checklist
const SCHEMA_REQUIRED_FIELDS = {
    'LocalBusiness': ['name', 'address', 'url'],
    'Organization': ['name', 'url'],
    'FAQPage': ['mainEntity'],
    'Service': ['name', 'provider'],
    'Article': ['headline', 'author', 'publisher', 'datePublished'],
    'BlogPosting': ['headline', 'author', 'publisher', 'datePublished'],
    'BreadcrumbList': ['itemListElement'],
    'HowTo': ['name', 'step'],
    'Product': ['name', 'image', 'offers'],
};

/**
 * Generate standardized, valid JSON-LD schema markup grounded in client profile.
 */
function generateSchema(type, client = {}, options = {}) {
    const name = options.name || client.name || 'Business Name';
    const url = options.url || client.website_url || 'https://example.com';
    const industry = client.industry || 'Professional Services';
    const locations = Array.isArray(client.target_locations) && client.target_locations.length
        ? client.target_locations
        : ['Coimbatore', 'Tamil Nadu', 'India'];
    const primaryLoc = locations[0] || 'Local';
    const keyword = options.keyword || client.goals || `${industry} in ${primaryLoc}`;

    const schemaObj = {
        '@context': 'https://schema.org',
        '@type': type || 'LocalBusiness',
    };

    switch (type) {
        case 'LocalBusiness':
            Object.assign(schemaObj, {
                '@type': options.subType || 'LocalBusiness',
                'name': name,
                'image': options.image || `${url}/logo.png`,
                'url': url,
                'telephone': options.telephone || '+91-98765-43210',
                'priceRange': options.priceRange || '₹₹',
                'address': {
                    '@type': 'PostalAddress',
                    'addressLocality': primaryLoc,
                    'addressCountry': 'IN',
                },
                'areaServed': locations.map(loc => ({
                    '@type': 'City',
                    'name': loc,
                })),
                'openingHoursSpecification': [
                    {
                        '@type': 'OpeningHoursSpecification',
                        'dayOfWeek': ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
                        'opens': '09:00',
                        'closes': '19:00',
                    },
                ],
            });
            break;

        case 'FAQPage': {
            const rawFaqs = Array.isArray(options.faqs) && options.faqs.length
                ? options.faqs
                : [
                    {
                        q: `What services does ${name} provide?`,
                        a: `${name} specializes in professional ${industry} and client-focused solutions across ${locations.join(', ')}.`,
                    },
                    {
                        q: `How can I get started with ${name}?`,
                        a: `You can contact ${name} directly via our website (${url}) or phone to schedule an initial consultation.`,
                    },
                    {
                        q: `Where is ${name} located?`,
                        a: `We proudly serve clients in ${locations.join(', ')} and surrounding regions.`,
                    },
                ];

            Object.assign(schemaObj, {
                '@type': 'FAQPage',
                'mainEntity': rawFaqs.map(faq => ({
                    '@type': 'Question',
                    'name': faq.q || faq.question,
                    'acceptedAnswer': {
                        '@type': 'Answer',
                        'text': faq.a || faq.answer,
                    },
                })),
            });
            break;
        }

        case 'Service':
            Object.assign(schemaObj, {
                '@type': 'Service',
                'name': options.serviceName || keyword || `${industry} Service`,
                'serviceType': industry,
                'description': options.description || `Professional ${industry} provided by ${name}.`,
                'provider': {
                    '@type': 'LocalBusiness',
                    'name': name,
                    'url': url,
                },
                'areaServed': locations.map(loc => ({
                    '@type': 'City',
                    'name': loc,
                })),
                'hasOfferCatalog': {
                    '@type': 'OfferCatalog',
                    'name': `${name} Services`,
                    'itemListElement': (client.services || ['Consultation', 'Implementation']).map(s => ({
                        '@type': 'Offer',
                        'itemOffered': {
                            '@type': 'Service',
                            'name': typeof s === 'string' ? s : s.name || 'Service',
                        },
                    })),
                },
            });
            break;

        case 'Organization':
            Object.assign(schemaObj, {
                '@type': 'Organization',
                'name': name,
                'url': url,
                'logo': options.logo || `${url}/logo.png`,
                'sameAs': options.socialUrls || [],
                'contactPoint': [
                    {
                        '@type': 'ContactPoint',
                        'telephone': options.telephone || '+91-98765-43210',
                        'contactType': 'customer service',
                        'areaServed': 'IN',
                        'availableLanguage': ['English', 'Tamil', 'Hindi'],
                    },
                ],
            });
            break;

        case 'Article':
        case 'BlogPosting':
            Object.assign(schemaObj, {
                '@type': type,
                'headline': options.headline || keyword || `Top Insights on ${industry}`,
                'description': options.description || `Read expert advice and practical guides on ${industry} from ${name}.`,
                'image': options.image || `${url}/cover.jpg`,
                'author': {
                    '@type': 'Person',
                    'name': options.author || `${name} Editorial Team`,
                },
                'publisher': {
                    '@type': 'Organization',
                    'name': name,
                    'logo': {
                        '@type': 'ImageObject',
                        'url': options.logo || `${url}/logo.png`,
                    },
                },
                'datePublished': options.datePublished || new Date().toISOString().slice(0, 10),
                'dateModified': new Date().toISOString().slice(0, 10),
                'mainEntityOfPage': {
                    '@type': 'WebPage',
                    '@id': url,
                },
            });
            break;

        case 'BreadcrumbList': {
            const pathSegments = (options.path || '').split('/').filter(Boolean);
            const items = [
                { '@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': url },
            ];
            let currentPath = url.replace(/\/+$/, '');
            pathSegments.forEach((seg, idx) => {
                currentPath += `/${seg}`;
                const title = seg.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
                items.push({
                    '@type': 'ListItem',
                    'position': idx + 2,
                    'name': title,
                    'item': currentPath,
                });
            });

            Object.assign(schemaObj, {
                '@type': 'BreadcrumbList',
                'itemListElement': items,
            });
            break;
        }

        default:
            Object.assign(schemaObj, {
                'name': name,
                'url': url,
                'description': keyword,
            });
    }

    const serializedSchema = JSON.stringify(schemaObj, null, 2)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
    const scriptCode = `<script type="application/ld+json">\n${serializedSchema}\n</script>`;
    return {
        type,
        schemaObj,
        scriptCode,
    };
}

/**
 * Validate a Schema JSON object against requirements.
 */
function validateSchema(schemaInput) {
    let schemaObj;
    try {
        if (typeof schemaInput === 'string') {
            const cleaned = schemaInput.replace(/<script[^>]*>/i, '').replace(/<\/script>/i, '').trim();
            schemaObj = JSON.parse(cleaned);
        } else {
            schemaObj = schemaInput;
        }
    } catch {
        return {
            valid: false,
            errors: ['Invalid JSON format. Check the document syntax.'],
            warnings: [],
        };
    }

    const errors = [];
    const warnings = [];
    const queue = [{ node: schemaObj, context: false, path: '$' }];
    let checkedTypes = 0;
    const isSchemaContext = context => [context].flat().some(value =>
        typeof value === 'string' && /^https?:\/\/schema\.org\/?$/i.test(value));
    for (let index = 0; index < queue.length; index++) {
        if (index >= 1000) {
            errors.push('The local checker supports up to 1,000 top-level and graph nodes.');
            break;
        }
        const { node, context, path } = queue[index];
        if (Array.isArray(node)) {
            node.slice(0, 1001).forEach((child, i) => queue.push({ node: child, context, path: `${path}[${i}]` }));
            continue;
        }
        if (!node || typeof node !== 'object') {
            errors.push(`${path}: Expected a JSON-LD object.`);
            continue;
        }
        const resolvedContext = Object.hasOwn(node, '@context') ? isSchemaContext(node['@context']) : context;
        if (node['@graph'] !== undefined) {
            if (Array.isArray(node['@graph']) || (node['@graph'] && typeof node['@graph'] === 'object')) {
                queue.push({ node: node['@graph'], context: resolvedContext, path: `${path}.@graph` });
            } else errors.push(`${path}.@graph: Expected an object or array.`);
        }
        const types = [node['@type']].flat().filter(value => value !== undefined);
        if (types.some(value => typeof value !== 'string' || !value.trim())) {
            errors.push(`${path}.@type: Expected a nonempty type string or array of type strings.`);
            continue;
        }
        if (types.length && !resolvedContext) {
            errors.push(`${path}: The local checklist requires an explicit Schema.org context. Custom contexts are outside its scope.`);
            continue;
        }
        for (const value of types) {
            const type = value.replace(/^https?:\/\/schema\.org\//i, '');
            const fields = Object.hasOwn(SCHEMA_REQUIRED_FIELDS, type) ? SCHEMA_REQUIRED_FIELDS[type] : null;
            if (!fields) {
                warnings.push(`${path}: No local field checklist for '${type}'.`);
                continue;
            }
            checkedTypes++;
            for (const field of fields) {
                const entry = node[field];
                if (entry == null || (typeof entry === 'string' && !entry.trim()) || (Array.isArray(entry) && !entry.length)) {
                    errors.push(`${path}: Missing checklist field '${field}' for type '${type}'.`);
                }
            }
        }
    }
    if (!checkedTypes && !errors.length) warnings.push('No supported typed node was checked.');
    return { valid: errors.length === 0, errors, warnings, schemaObj, checkedTypes };
}

/**
 * Generate 3 high-converting title tags & 2 meta descriptions for search CTR.
 */
async function generateMetaSuggestions({ keyword, clientName = '', location = '', industry = '', currentTitle = '', currentDesc = '' }) {
    const cleanKw = String(keyword || '').trim();
    const cleanLoc = String(location || '').trim();
    const cleanBrand = String(clientName || '').trim();
    const cleanTitle = String(currentTitle || '').trim();
    const cleanDesc = String(currentDesc || '').trim();
    const currentYear = new Date().getFullYear();

    // Deterministic fallback templates
    const titles = [
        {
            style: 'High-Intent & Commercial',
            title: `${cleanKw} in ${cleanLoc || 'Your City'} - Expert Solutions | ${cleanBrand || 'Top Rated'}`,
            rationale: 'Includes primary keyword, exact location, and brand trust badge.',
        },
        {
            style: 'Number & Value-Driven',
            title: `Best ${cleanKw} (${currentYear}) - Fast & Reliable | ${cleanBrand || 'Verified'}`,
            rationale: 'Features year freshness trigger and quality proof.',
        },
        {
            style: 'Action & Benefit-Oriented',
            title: `Looking for ${cleanKw}? Get Results Today | ${cleanBrand || 'Official'}`,
            rationale: 'Addresses direct buyer intent with a clear action hook.',
        },
    ].map(t => ({
        ...t,
        charCount: t.title.length,
        isOptimalLength: t.title.length >= 50 && t.title.length <= 60,
    }));

    const descriptions = [
        {
            style: 'Comprehensive & Call to Action',
            description: `Looking for top-quality ${cleanKw} in ${cleanLoc || 'your area'}? ${cleanBrand || 'Our team'} delivers proven results, transparent pricing, and fast support. Get a free quote today!`,
            rationale: 'Combines keyword, location benefit, trust signals, and direct CTA.',
        },
        {
            style: 'Problem-Solving & Direct',
            description: `Discover how ${cleanBrand || 'our experts'} can help with ${cleanKw}. High-performance ${industry || 'services'} tailored for your needs. Explore packages & contact us now!`,
            rationale: 'Focuses on customer pain points with clear guidance.',
        },
    ].map(d => ({
        ...d,
        charCount: d.description.length,
        isOptimalLength: d.description.length >= 140 && d.description.length <= 160,
    }));

    // If AI is configured, enhance with resilient LLM call
    try {
        const prompt = `You are a world-class SEO copywriter. Generate 3 click-worthy SEO title tags (strictly 50-60 chars) and 2 meta descriptions (strictly 140-160 chars) for:
Keyword: "${cleanKw}"
Location: "${cleanLoc}"
Brand: "${cleanBrand}"
Industry: "${industry}"
${cleanTitle ? `Current Title (rewrite to beat CTR): "${cleanTitle}"\n` : ''}${cleanDesc ? `Current Description (rewrite to beat CTR): "${cleanDesc}"\n` : ''}
Return JSON matching this schema:
{
  "titles": [
    {"style": "High-Intent", "title": "...", "rationale": "..."},
    {"style": "Freshness & Year", "title": "...", "rationale": "..."},
    {"style": "Action Hook", "title": "...", "rationale": "..."}
  ],
  "descriptions": [
    {"style": "Benefit & CTA", "description": "...", "rationale": "..."},
    {"style": "Direct Value", "description": "...", "rationale": "..."}
  ]
}`;

        const aiResponseText = await aiHelper.resilientLlmRequest({
            prompt,
            expectJson: true,
            timeoutMs: 15000,
            maxRetries: 1,
        });

        const aiResponse = aiHelper.extractJson(aiResponseText);
        if (aiResponse && Array.isArray(aiResponse.titles) && Array.isArray(aiResponse.descriptions)) {
            return {
                keyword: cleanKw,
                titles: aiResponse.titles.map(t => ({
                    ...t,
                    charCount: (t.title || '').length,
                    isOptimalLength: (t.title || '').length >= 45 && (t.title || '').length <= 65,
                })),
                descriptions: aiResponse.descriptions.map(d => ({
                    ...d,
                    charCount: (d.description || '').length,
                    isOptimalLength: (d.description || '').length >= 130 && (d.description || '').length <= 165,
                })),
                source: 'ai_optimized',
            };
        }
    } catch (err) {
        log.warn({ err: err.message }, 'AI meta generation failed, using rule-based templates');
    }

    return {
        keyword: cleanKw,
        titles,
        descriptions,
        source: 'template_optimized',
    };
}

module.exports = {
    generateSchema,
    validateSchema,
    generateMetaSuggestions,
    SCHEMA_REQUIRED_FIELDS,
};
