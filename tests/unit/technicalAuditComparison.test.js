const { compareTechnicalAudits, technicalIssueKey } = require('../../src/services/technicalAuditComparison');

describe('technical audit comparisons', () => {
    it('matches the same finding when affected URL order and label casing change', () => {
        const previous = { category: 'Indexability', name: 'Noindex', affectedUrls: ['/a', '/b'] };
        const current = { category: 'indexability', name: 'NOINDEX', affectedUrls: ['/b', '/a'] };
        expect(technicalIssueKey(previous)).toBe(technicalIssueKey(current));
        expect(compareTechnicalAudits([previous], [current]).summary).toEqual({
            previousCount: 1, currentCount: 1, notDetectedCount: 0, stillDetectedCount: 1, newlyDetectedCount: 0, unverifiedCount: 0,
        });
    });

    it('separates findings no longer detected, persistent findings, and new findings', () => {
        const previous = [
            { category: 'crawlability', name: 'Broken link', affectedUrls: ['/old'] },
            { category: 'indexability', name: 'Missing canonical', affectedUrls: ['/page'] },
        ];
        const current = [
            previous[1],
            { category: 'content', name: 'Missing title', affectedUrls: ['/new'] },
        ];
        const comparison = compareTechnicalAudits(previous, current);
        expect(comparison.unverified.map((finding) => finding.name)).toEqual(['Broken link']);
        expect(comparison.stillDetected.map((finding) => finding.name)).toEqual(['Missing canonical']);
        expect(comparison.newlyDetected.map((finding) => finding.name)).toEqual(['Missing title']);
    });

    it('handles an empty baseline without treating current findings as resolved', () => {
        const comparison = compareTechnicalAudits([], [{ name: 'New issue' }]);
        expect(comparison.summary).toEqual({ previousCount: 0, currentCount: 1, notDetectedCount: 0, stillDetectedCount: 0, newlyDetectedCount: 1, unverifiedCount: 0 });
    });
});

it('keeps a partially fixed finding attached to its original task key', () => {
    const before = { category: 'indexability', name: '2 page(s) missing canonical tags', affectedUrls: ['/a', '/b'] };
    const after = { ...before, name: '1 page(s) missing canonical tags', affectedUrls: ['/b'] };
    const page = { url: '/a', status: 200, canonical: '/a', issues: [] };
    const result = compareTechnicalAudits([before], [after], [page]);
    expect(result.newlyDetected).toEqual([]);
    expect(result.stillDetected[0]).toMatchObject({
        key: technicalIssueKey(before), verifiedUrls: ['/a'], persistentUrls: ['/b'],
    });
    expect(compareTechnicalAudits([before], [], [page]).unverified[0].unverifiedUrls).toEqual(['/b']);
    expect(compareTechnicalAudits([before], [], [page, { ...page, url: '/b' }]).notDetected).toHaveLength(1);
});
