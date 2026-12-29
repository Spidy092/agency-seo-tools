/**
 * Job wrapper for the scheduled email reports.
 * Auto-discovered by src/workers/registry.js.
 */
const { startScheduledReports } = require('../scheduledReports');

module.exports = {
    name: 'scheduled-reports',
    runOnce: true, // The worker starts its own one-minute poll.
    run: async (db) => {
        startScheduledReports(db);
    },
};
