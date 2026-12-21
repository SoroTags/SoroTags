const cron = require('node-cron');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { logger } = require('./logger');

/**
 * Number of days after which a registration is considered stale.
 * Accounts older than this threshold and not matching any active network
 * address will be removed; those that do match will be flagged instead.
 */
const STALE_THRESHOLD_DAYS = 90;

function getWebhookDlqMaxAgeDays() {
  const configuredDays = Number(process.env.WEBHOOK_DLQ_MAX_AGE_DAYS);
  return Number.isInteger(configuredDays) && configuredDays > 0 ? configuredDays : 30;
}

/**
 * A set of "active" Stellar network addresses that should never be fully
 * removed.  In a real deployment this would be populated dynamically (e.g.
 * by querying Horizon), but a hard-coded set is sufficient for testnet
 * hygiene purposes.
 */
const ACTIVE_NETWORK_ADDRESSES = new Set([
  'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
]);

/**
 * Runs the stale-account cleanup logic against the provided Prisma client.
 * The function is exported separately so it can be unit-tested without needing
 * a live cron scheduler.
 *
 * Behaviour:
 *   - Registrations older than STALE_THRESHOLD_DAYS whose address is NOT in
 *     ACTIVE_NETWORK_ADDRESSES are permanently deleted.
 *   - Registrations older than STALE_THRESHOLD_DAYS whose address IS in
 *     ACTIVE_NETWORK_ADDRESSES are flagged by setting flaggedAt to the
 *     current timestamp (only if not already flagged).
 *
 * @param {import('@prisma/client').PrismaClient} prisma - A Prisma client.
 * @returns {Promise<{pruned: number, flagged: number}>}
 */
async function runCleanup(prisma) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - STALE_THRESHOLD_DAYS);

  const webhookDlqMaxAgeDays = getWebhookDlqMaxAgeDays();
  const dlqCutoff = new Date();
  dlqCutoff.setDate(dlqCutoff.getDate() - webhookDlqMaxAgeDays);

  const activeAddresses = [...ACTIVE_NETWORK_ADDRESSES];

  // 1. Delete stale rows that are NOT active network addresses.
  const pruneResult = await prisma.user.deleteMany({
    where: {
      createdAt: { lt: cutoff },
      address: { notIn: activeAddresses },
    },
  });

  // 2. Flag stale rows that ARE active network addresses.
  const flagResult = await prisma.user.updateMany({
    where: {
      createdAt: { lt: cutoff },
      address: { in: activeAddresses },
      flaggedAt: null,
    },
    data: { flaggedAt: new Date() },
  });

  const dlqPruneResult = await prisma.webhookDLQ.deleteMany({
    where: { movedAt: { lt: dlqCutoff } },
  });

  const pruned = pruneResult.count;
  const flagged = flagResult.count;
  const dlqPruned = dlqPruneResult.count;

  logger.info('Purge completed', { table: 'User', operation: 'deleteMany', count: pruned });
  logger.info('Purge completed', { table: 'User', operation: 'updateMany', count: flagged });
  logger.info('[cleanup-cron] Pruned old webhook DLQ entries', { count: dlqPruned });

  return { pruned, flagged, dlqPruned };
}

/**
 * Registers a weekly cron job (every Sunday at midnight) that calls
 * `runCleanup` and logs the results.
 *
 * @param {import('@prisma/client').PrismaClient} prisma - A Prisma client.
 */
function scheduleCleanupJob(prisma) {
  // Cron expression: "0 0 * * 0" → runs at 00:00 every Sunday.
  cron.schedule('0 0 * * 0', async () => {
    logger.info('[cleanup-cron] Starting stale-account sweep…');
    try {
      if (process.env.NODE_ENV !== 'test') {
        await startCleanupWorker();
        return;
      }
      const { pruned, flagged, dlqPruned } = await runCleanup(prisma);
      const total = pruned + flagged + dlqPruned;
      logger.info('[cleanup-cron] Sweep complete', { pruned, flagged, dlqPruned, total });
    } catch (err) {
      logger.error('[cleanup-cron] Sweep failed:', err.message);
    }
  });

  logger.info('[cleanup-cron] Weekly cleanup job scheduled (Sundays at midnight).');
}

function startCleanupWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'cleanup-worker.js'), {
      execArgv: [],
    });

    worker.once('message', (message) => {
      if (message?.type === 'cleanup:complete') {
        const total = (message.pruned || 0) + (message.flagged || 0) + (message.dlqPruned || 0);
        logger.info('[cleanup-cron] cleanup:complete', {
          purgeCount: total,
          pruned: message.pruned,
          flagged: message.flagged,
          dlqPruned: message.dlqPruned,
        });
        worker.terminate();
        resolve(message);
      } else if (message?.type === 'cleanup:error') {
        worker.terminate();
        reject(new Error(message.error));
      }
    });
    worker.once('error', reject);
  });
}

module.exports = {
  scheduleCleanupJob,
  runCleanup,
  startCleanupWorker,
  STALE_THRESHOLD_DAYS,
};
