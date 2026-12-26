const path = require('path');
const { Worker } = require('worker_threads');
const cron = require('node-cron');
const { logger } = require('./logger');
const { expireStalePaymentIntents } = require('./services/paymentIntentExpiry');

const WORKER_PATH = path.join(__dirname, 'cleanup-worker.js');
const SHUTDOWN_GRACE_MS = 5000;

/** The cleanup worker currently running a sweep, if any. */
let activeWorker = null;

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
 * Runs one sweep in a worker thread (see ./cleanup-worker.js) and resolves
 * with the purge statistics the worker reports back.
 *
 * @returns {Promise<{pruned: number, flagged: number, dlqPruned: number, total: number}>}
 */
function runCleanupInWorker() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH);
    activeWorker = worker;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    worker.on('message', (msg) => {
      if (msg.type === 'stats') settle(resolve, msg);
      else if (msg.type === 'error') settle(reject, new Error(msg.message));
    });
    worker.on('error', (err) => settle(reject, err));
    worker.on('exit', (code) => {
      if (activeWorker === worker) activeWorker = null;
      settle(reject, new Error(`cleanup worker exited with code ${code}`));
    });
  });
}

/**
 * Waits up to `graceMs` for an in-flight sweep to finish, then terminates the
 * worker thread. Call this from the process shutdown path (SIGTERM/SIGINT).
 *
 * @param {number} [graceMs] - How long to let the sweep finish before terminating.
 * @returns {Promise<void>}
 */
function stopCleanupWorker(graceMs = SHUTDOWN_GRACE_MS) {
  const worker = activeWorker;
  if (!worker) return Promise.resolve();

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      logger.warn('[cleanup-cron] Sweep still running at shutdown, terminating worker');
      worker.terminate().finally(resolve);
    }, graceMs);
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Registers a weekly cron job (every Sunday at midnight) that runs the
 * cleanup sweep in a worker thread and logs the results.
 */
function scheduleCleanupJob() {
  // Cron expression: "0 0 * * 0" → runs at 00:00 every Sunday.
  const task = cron.schedule('0 0 * * 0', async () => {
    logger.info('[cleanup-cron] Starting stale-account sweep…');
    try {
      const { pruned, flagged, dlqPruned, total } = await runCleanupInWorker();
      logger.info('cleanup:complete', { count: total });
      logger.info('[cleanup-cron] Sweep complete', { pruned, flagged, dlqPruned, total });
    } catch (err) {
      logger.error('[cleanup-cron] Sweep failed:', err.message);
    }
  });

  logger.info('[cleanup-cron] Weekly cleanup job scheduled (Sundays at midnight).');

  const stop = () => {
    if (task && typeof task.stop === 'function') {
      task.stop();
    }
  };

  const drain = async () => {
    stop();
    await stopCleanupWorker();
  };

  return { task, stop, drain };
}

module.exports = { scheduleCleanupJob, stopCleanupWorker, runCleanup, STALE_THRESHOLD_DAYS };
