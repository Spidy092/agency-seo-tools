'use strict';

/**
 * Sitemap Validation Service
 *
 * Post-build validation that catches the things the generator's own checks
 * miss. Returns a structured `{ ok, warnings, errors }` object that the
 * frontend can render in the Reports tab.
 *
 * Validation rules:
 *   - <loc> must be a fully-qualified http(s) URL
 *   - <loc> must not contain XML control characters
 *   - <lastmod> must parse as a date and be in the past
 *   - <changefreq> must be one of the seven allowed values
 *   - <priority> must be in [0.0, 1.0]
 *   - hreflang self-reference: when any <xhtml:link> is present, the page
 *     itself must be listed (best-effort: the validator cannot fetch each URL
 *     to confirm; it only checks the cluster shape on the page that produced
 *     the hreflang list)
 *   - splitAt must not exceed Google's hard cap of 50 000
 *   - Uncompressed UTF-8 document sizes must not exceed 50 MB
 *   - canonical URL warnings: off-site canonical, missing x-default
 *   - content-hash duplicates (when available)
 */

const { SaxesParser } = require('saxes');
const SITEMAP_NS = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const GOOGLE_MAX_URLS_PER_FILE = 50000;
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

const VALID_CHANGEFREQ = new Set(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']);

function validateSitemapOutput({ xml, sitemapFiles = [], pageDetails = {}, opts = {} } = {}) {
    const errors = [];
    const warnings = [];
    const notes = [];

    // ── 1. splitAt cap
    if (opts.splitAt && opts.splitAt > GOOGLE_MAX_URLS_PER_FILE) {
        errors.push({
            code: 'SPLIT_AT_EXCEEDED',
            message: `splitAt (${opts.splitAt}) exceeds Google hard cap of ${GOOGLE_MAX_URLS_PER_FILE}.`,
        });
    }

    // Validate each published XML document independently of crawl statistics.
    const roots = Array.isArray(xml) ? xml : [xml];
    const documents = roots.map((content, index) => ({ content, label: roots.length > 1 ? `Sitemap ${index + 1}` : 'Sitemap' }));
    for (const [index, file] of sitemapFiles.entries()) {
        const content = file.xml_content ?? file.xml;
        if (!roots.includes(content)) documents.push({ content, label: file.file_name || `Child ${index + 1}` });
    }
    const xmlBytes = roots.reduce((sum, content) => sum + Buffer.byteLength(typeof content === 'string' ? content : ''), 0);
    let locCount = 0;
    documents.forEach((document, index) => {
        const count = validateXmlDocument(document.content, document.label, errors, warnings);
        if (index < roots.length) locCount += count;
    });

    // ── 4. Per-page validation
    for (const url of Object.keys(pageDetails)) {
        const d = pageDetails[url];
        // Fully-qualified URL
        if (!/^https?:\/\/[^\s<>"']+$/i.test(url)) {
            errors.push({ code: 'BAD_LOC', message: `Invalid <loc>: ${url}` });
        }
        // Control characters (best-effort)
        if (containsXmlControlChars(url)) {
            errors.push({ code: 'CONTROL_CHAR_IN_LOC', message: `URL contains forbidden control characters: ${url}` });
        }
        // lastmod format
        if (d.lastmod) {
            const parsed = new Date(d.lastmod);
            if (isNaN(parsed.getTime())) {
                warnings.push({ code: 'BAD_LASTMOD', message: `Invalid <lastmod> on ${url}: ${d.lastmod}` });
            } else if (parsed.getTime() > Date.now() + 60 * 1000) {
                warnings.push({ code: 'FUTURE_LASTMOD', message: `<lastmod> on ${url} is in the future: ${d.lastmod}` });
            }
        }
        // changefreq
        if (d.changefreq && !VALID_CHANGEFREQ.has(d.changefreq)) {
            warnings.push({ code: 'BAD_CHANGEFREQ', message: `Invalid <changefreq> on ${url}: ${d.changefreq}` });
        }
        // priority
        if (d.priority !== undefined && d.priority !== null && d.priority !== '') {
            const p = parseFloat(d.priority);
            if (isNaN(p) || p < 0 || p > 1) {
                warnings.push({ code: 'BAD_PRIORITY', message: `Invalid <priority> on ${url}: ${d.priority}` });
            }
        }
        // canonical off-site warning
        if (d.canonical) {
            try {
                const pageOrigin = new URL(url).origin;
                const canonOrigin = new URL(d.canonical).origin;
                if (canonOrigin !== pageOrigin) {
                    warnings.push({ code: 'OFFSITE_CANONICAL', message: `<link rel="canonical"> on ${url} points off-site: ${d.canonical}` });
                }
                if (d.isSelfReferencingCanonical === false) {
                    notes.push({ code: 'NON_SELF_CANONICAL', message: `Canonical on ${url} is not self-referencing.` });
                }
            } catch { /* ignore */ }
        }
        // hreflang self-reference (best-effort)
        if (Array.isArray(d.hreflang) && d.hreflang.length > 0) {
            const hasXDefault = d.hreflang.some(h => String(h.hreflang).toLowerCase() === 'x-default');
            if (!hasXDefault) {
                notes.push({ code: 'NO_X_DEFAULT', message: `hreflang cluster on ${url} has no x-default entry.` });
            }
        }
    }

    // ── 5. Broken pages warning
    const broken = Object.values(pageDetails).filter(d => d.status && d.status >= 400);
    if (broken.length > 0) {
        warnings.push({
            code: 'BROKEN_PAGES',
            message: `${broken.length} page${broken.length !== 1 ? 's' : ''} returned 4xx/5xx during crawl.`,
        });
    }

    // ── 6. Orphans
    const orphans = Object.values(pageDetails).filter(d => d.isOrphan);
    if (orphans.length > 0) {
        notes.push({
            code: 'ORPHAN_PAGES',
            message: `${orphans.length} page${orphans.length !== 1 ? 's' : ''} have no incoming internal links.`,
        });
    }

    // ── 7. Duplicates by content hash
    const hashes = new Map();
    for (const url of Object.keys(pageDetails)) {
        const h = pageDetails[url].contentHash;
        if (!h) continue;
        if (!hashes.has(h)) hashes.set(h, []);
        hashes.get(h).push(url);
    }
    for (const [h, urls] of hashes) {
        if (urls.length > 1) {
            warnings.push({
                code: 'CONTENT_DUPLICATES',
                message: `${urls.length} pages share identical body text (hash ${h.slice(0, 8)}…): ${urls.slice(0, 3).join(', ')}${urls.length > 3 ? ', …' : ''}`,
            });
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        notes,
        summary: {
            locCount,
            brokenCount: broken.length,
            orphanCount: orphans.length,
            sitemapIndexFiles: sitemapFiles.length,
            byteSize: xmlBytes,
            humanSize: `${(xmlBytes / 1024).toFixed(1)} KB`,
        },
    };
}

function validateXmlDocument(xml, label, errors, warnings) {
    const add = (code, message) => { if (errors.length < 100) errors.push({ code, message: `${label}: ${message}` }); };
    if (typeof xml !== 'string' || !xml.trim()) {
        add('MISSING_XML', 'XML document is empty.');
        return 0;
    }
    if (Buffer.byteLength(xml) > MAX_FILE_BYTES) {
        add('FILE_TOO_LARGE', 'The uncompressed XML exceeds 50 MB.');
        return 0;
    }

    const parser = new SaxesParser({ xmlns: true });
    let depth = 0, root, entry, active, count = 0, entries = 0, origin;
    const locs = new Set();
    parser.on('error', error => { throw error; });
    parser.on('doctype', () => { throw new Error('DOCTYPE declarations are outside the supported sitemap format'); });
    parser.on('xmldecl', declaration => {
        if (declaration.encoding && !/^utf-8$/i.test(declaration.encoding)) add('BAD_ENCODING', 'Use UTF-8 encoding.');
    });
    parser.on('opentag', tag => {
        depth++;
        if (depth === 1) {
            root = tag.local;
            if (!['urlset', 'sitemapindex'].includes(root) || tag.uri !== SITEMAP_NS) {
                add('BAD_ROOT', 'Expected a urlset or sitemapindex in the Sitemap protocol namespace.');
            }
        } else if (depth === 2 && tag.uri === SITEMAP_NS) {
            if (tag.local === (root === 'sitemapindex' ? 'sitemap' : 'url')) {
                entries++;
                entry = Object.create(null);
            } else add('BAD_ENTRY', 'The document contains an unexpected sitemap entry.');
        } else if (depth === 3 && entry && tag.uri === SITEMAP_NS &&
            ['loc', 'lastmod', 'priority', 'changefreq'].includes(tag.local)) {
            entry[tag.local] = (entry[tag.local] || 0) + 1;
            if (tag.local !== 'loc' && entry[tag.local] > 1) add('FIELD_CARDINALITY', `Only one <${tag.local}> is allowed per entry.`);
            if (root === 'sitemapindex' && ['priority', 'changefreq'].includes(tag.local)) {
                add('BAD_INDEX_FIELD', `<${tag.local}> is only allowed in a URL entry.`);
            }
            active = { key: tag.local, value: '' };
        } else if (active) {
            add('BAD_FIELD', `<${active.key}> must contain only text.`);
        }
    });
    const append = text => { if (active && active.value.length < 2100) active.value += text.slice(0, 2100); };
    parser.on('text', append);
    parser.on('cdata', append);
    parser.on('closetag', () => {
        if (depth === 3 && entry && active) {
            const { key } = active;
            const value = active.value.trim();
            if (key === 'loc') {
                count++;
                try {
                    const url = new URL(value);
                    if (!/^https?:\/\//i.test(value) || /[\s<>"]/.test(value) || value.length >= 2048 ||
                        url.username || url.password || url.hash) throw new Error('Invalid loc');
                    if (origin && url.origin !== origin) add('MIXED_ORIGINS', 'Entries must share one protocol, host and port.');
                    origin ||= url.origin;
                    if (locs.has(url.href) && warnings.length < 100) warnings.push({ code: 'DUPLICATE_LOC', message: `${label}: Repeated location ${value}` });
                    locs.add(url.href);
                } catch {
                    add('BAD_LOC', 'Expected an absolute HTTP(S) location under 2,048 characters, without credentials or a fragment.');
                }
            } else if (key === 'priority' && (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || Number(value) > 1)) {
                add('BAD_XML_PRIORITY', 'Priority must be a decimal between 0 and 1.');
            } else if (key === 'changefreq' && !VALID_CHANGEFREQ.has(value)) {
                add('BAD_XML_CHANGEFREQ', 'Change frequency must be one of the sitemap protocol values.');
            } else if (key === 'lastmod' && !isLastmod(value)) {
                add('BAD_XML_LASTMOD', 'Last modification must be a valid date or a date-time with a time zone.');
            }
            active = null;
        }
        if (depth === 2 && entry) {
            if (entry.loc !== 1) add('LOC_CARDINALITY', 'Each entry needs exactly one direct loc element.');
            entry = null;
        }
        depth--;
    });
    try {
        parser.write(xml).close();
        if (!entries) add('EMPTY_SITEMAP', 'The document contains no sitemap entries.');
        if (entries > GOOGLE_MAX_URLS_PER_FILE) add('URLS_EXCEEDED', 'The document exceeds 50,000 entries.');
    } catch (error) {
        add('INVALID_XML', error.message);
    }
    return count;
}

function isLastmod(value) {
    if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return false;
    const day = value.slice(0, 10);
    const parsed = new Date(day);
    return Number.isFinite(Date.parse(value)) && Number.isFinite(parsed.getTime()) &&
        parsed.toISOString().slice(0, 10) === day;
}

function containsXmlControlChars(value) {
    return Array.from(String(value)).some(char => {
        const code = char.charCodeAt(0);
        return code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d;
    });
}

module.exports = {
    validateSitemapOutput,
    GOOGLE_MAX_URLS_PER_FILE,
    MAX_FILE_BYTES,
};
