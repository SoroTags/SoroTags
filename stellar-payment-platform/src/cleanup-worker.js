'use strict';

/**
 * Worker thread entry point for the stale-account cleanup sweep.
 *
 * Spawned by `scheduleCleanupJob` in ./cleanup-cron.js so that large purge
 * operations do not compete for the main event loop with request handling.
 * Runs the sweep against its own Prisma client (Prisma clients cannot be
 * shared across threads) and reports the result back via the parent port.
 */

const { parentPort } = require('worker_threads');
const { runCleanup } = require('./cleanup-cron');
const { prisma } = require('../prismaClient');

async function main() {
  try {
    const { pruned, flagged, dlqPruned } = await runCleanup(prisma);
    parentPort.postMessage({
      type: 'stats',
      pruned,
      flagged,
      dlqPruned,
      total: pruned + flagged + dlqPruned,
    });
  } catch (err) {
    parentPort.postMessage({ type: 'error', message: err.message });
  } finally {
    if (typeof prisma.$disconnect === 'function') {
      await prisma.$disconnect().catch(() => {});
    }
  }
}

main();
