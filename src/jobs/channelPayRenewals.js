const scheduler = require('./scheduler');
const config = require('../config');
const channelPayments = require('../services/channelPayments');

// Every few minutes: finish half-recorded credits, credit months whose
// period is over (only for users still in the payment channel), mark the
// rest as ended and revoke payment links nobody used.
async function sweep(telegram) {
  const fixed = await channelPayments.reconcileCredits(telegram);
  const { credited, ended } = await channelPayments.processRenewals(telegram);
  const revoked = await channelPayments.sweepStaleLinks(telegram);
  if (fixed || credited || ended || revoked) {
    console.log(`[channelPay] reconciled ${fixed}, renewed ${credited}, ended ${ended}, revoked ${revoked} unused link(s).`);
  }
}

function start(bot) {
  const intervalMs = Math.max(1, config.CHANNEL_SUB_CHECK_INTERVAL_MINUTES) * 60 * 1000;
  scheduler.every('channelPay', intervalMs, () => sweep(bot.telegram), 45 * 1000);
  console.log('[channelPay] Payment-channel renewal check scheduled.');
}

module.exports = { start, sweep };
