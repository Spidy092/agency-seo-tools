/**
 * Exact hostname matching for rank lookups (Stage 1 data truth).
 *
 * Substring matching (`ILIKE '%' || domain || '%'`) is wrong: `example.com`
 * must not match `notexample.com` or `example.com.evil.test`.
 *
 * Subdomain policy: subdomains of the target are INCLUDED. `sub.example.com`
 * matches target `example.com`; this mirrors the rank tracker's SERP matching
 * (`resultDomain === target || endsWith('.' + target)`) so gap lookups agree
 * with how ranks were collected. Bare `www.` is stripped during
 * normalisation, so `www.example.com` matches `example.com`.
 */

const { extractDomain } = require('./domainUtils');

function normalizeHostname(input) {
    return extractDomain(input || '');
}

/**
 * True when `candidate` is the target host or a subdomain of it.
 * Both sides are normalised (lowercased, no leading www., no port/path).
 */
function isSameSite(candidate, target) {
    const cand = normalizeHostname(candidate);
    const base = normalizeHostname(target);
    if (!cand || !base) return false;
    if (cand === base) return true;
    return cand.endsWith(`.${base}`);
}

module.exports = { normalizeHostname, isSameSite };
