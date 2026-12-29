const { unavailableMessage } = require('../../services/analyticsSync');

module.exports = {
    name: 'analytics-sync',
    run: async () => ({ available: false, reason: unavailableMessage }),
};
