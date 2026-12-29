const crypto = require('node:crypto');
function technicalIssueKey(issue = {}) {
    const identity = JSON.stringify({ category: String(issue.category || '').trim().toLowerCase(), name: String(issue.name || '').trim().toLowerCase(), affectedUrls: Array.isArray(issue.affectedUrls) ? issue.affectedUrls.map(String).sort() : [] });
    return crypto.createHash('sha256').update(identity).digest('hex');
}
function ruleKey(issue) {
    return JSON.stringify([
        String(issue.category || '').trim().toLowerCase(),
        String(issue.name || '').trim().toLowerCase().replace(/^\d+\s+/, ''),
    ]);
}

function verifiedPage(rule, page) {
    if (page?.status !== 200 || !Array.isArray(page.issues)) return false;
    switch (rule) {
        case '["indexability","page(s) missing canonical tags"]':
            return Boolean(page.canonical);
        case '["content","page(s) missing title tags"]':
            return Boolean(page.title?.trim());
        case '["content","page(s) missing h1 heading"]':
            return page.h1Count > 0;
        default:
            return false;
    }
}

function describeFinding(issue) {
    return {
        key: technicalIssueKey(issue),
        name: String(issue.name || 'Technical finding'),
        category: String(issue.category || 'other'),
    };
}

function compareTechnicalAudits(previousIssues = [], currentIssues = [], currentPages = []) {
    const toMap = issues => new Map((Array.isArray(issues) ? issues : []).map(issue => [ruleKey(issue), issue]));
    const previous = toMap(previousIssues);
    const current = toMap(currentIssues);
    const pages = new Map(currentPages.map(page => [page.url, page]));
    const notDetected = [];
    const stillDetected = [];
    const unverified = [];
    const newlyDetected = [];

    for (const [rule, issue] of previous) {
        const match = current.get(rule);
        const reported = new Set(match?.affectedUrls || []);
        const finding = { ...describeFinding(issue), persistentUrls: [], verifiedUrls: [], unverifiedUrls: [] };
        for (const url of new Set(issue.affectedUrls || [])) {
            if (reported.has(url)) finding.persistentUrls.push(url);
            else if (verifiedPage(rule, pages.get(url))) finding.verifiedUrls.push(url);
            else finding.unverifiedUrls.push(url);
        }
        const reportedCount = Number(String(issue.name || '').match(/^(\d+) page\(s\)/i)?.[1] || 0);
        const fullCoverage = reportedCount <= finding.verifiedUrls.length;
        if (match) stillDetected.push(finding);
        else if (fullCoverage && finding.verifiedUrls.length && !finding.unverifiedUrls.length) notDetected.push(finding);
        else unverified.push(finding);
    }

    for (const [rule, issue] of current) {
        if (!previous.has(rule)) newlyDetected.push(describeFinding(issue));
    }

    return {
        summary: {
            previousCount: previous.size, currentCount: current.size,
            notDetectedCount: notDetected.length, stillDetectedCount: stillDetected.length,
            newlyDetectedCount: newlyDetected.length, unverifiedCount: unverified.length,
        },
        notDetected, stillDetected, newlyDetected, unverified,
    };
}

module.exports = { technicalIssueKey, compareTechnicalAudits };
