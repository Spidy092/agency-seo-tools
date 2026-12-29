const { computeNextRunAt } = require('../../src/workers/scheduledReports');

describe('UTC report schedule fixtures', () => {
    it('honors Sunday and midnight, including the same weekday before the deadline', () => {
        const sunday = { frequency: 'weekly', day_of_week: 0, hour: 0 };
        expect(computeNextRunAt(sunday, new Date('2026-12-19T23:59:59Z')).toISOString()).toBe('2026-12-20T00:00:00.000Z');
        expect(computeNextRunAt(sunday, new Date('2026-12-20T00:00:00Z')).toISOString()).toBe('2026-12-27T00:00:00.000Z');
        expect(computeNextRunAt({ ...sunday, hour: 20 }, new Date('2026-12-20T10:00:00Z')).toISOString()).toBe('2026-12-20T20:00:00.000Z');
    });

    it('preserves the biweekly occurrence anchor during recovery and coalesces missed runs', () => {
        const schedule = { frequency: 'biweekly', day_of_week: 0, next_run_at: new Date('2026-12-06T08:00:00Z') };
        expect(computeNextRunAt(schedule, new Date('2026-12-22T10:00:00Z')).toISOString()).toBe('2027-01-03T08:00:00.000Z');
    });

    it('uses the selected hour before comparing a monthly due date', () => {
        const schedule = { frequency: 'monthly', day_of_month: 22, hour: 18 };
        expect(computeNextRunAt(schedule, new Date('2026-12-22T16:00:00Z')).toISOString()).toBe('2026-12-22T18:00:00.000Z');
        expect(computeNextRunAt(schedule, new Date('2026-12-22T19:00:00Z')).toISOString()).toBe('2027-01-22T18:00:00.000Z');
    });
});
