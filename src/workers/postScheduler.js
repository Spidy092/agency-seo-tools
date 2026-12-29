const cron = require('node-cron');
const db = require('../db');
const { runSocialPublishing } = require('../services/socialPublishing');
const { createLogger } = require('../utils/logger');

const log = createLogger('social-publishing');

function startScheduler() {
    return cron.schedule('* * * * *', async () => {
        try {
            await runSocialPublishing(db);
        } catch (error) {
            log.error({ code: error.code }, 'Social publishing poll failed');
        }
    }, { noOverlap: true });
}

module.exports = { startScheduler };
