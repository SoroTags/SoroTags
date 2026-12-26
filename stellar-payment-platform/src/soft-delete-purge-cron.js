'use strict';

const cron = require('node-cron');
const { logger } = require('./logger');

const DEFAULT_RETENTION_DAYS = 30;
// 100 years. Far larger values would overflow the cutoff into an invalid date.
const MAX_RETENTION_DAYS = 36500;

/**
 * Days after soft-delete before a user row is permanently removed.
 *
 * Configurable via the PURGE_RETENTION_DAYS environment variable so operators
 * on regulated platforms can extend retention for compliance (e.g. 90 or 365
 * days) without code changes.
 *
 * Defaults to 30 days. Anything other than a whole number from 1 to
 * {@link MAX_RETENTION_DAYS} is rejected at startup to prevent silent
 * misconfiguration.
 */
const _rawRetention = process.env.PURGE_RETENTION_DAYS;
const SOFT_DELETE_RETENTION_DAYS = (() => {
  if (_rawRetention === undefined || _rawRetention === '') return DEFAULT_RETENTION_DAYS;
  // Match the whole string: parseInt would accept "90abc" and "30.5".
  const parsed = /^\d+$/.test(_rawRetention.trim()) ? Number(_rawRetention) : NaN;
  if (!(parsed >= 1 && parsed <= MAX_RETENTION_DAYS)) {
    throw new Error(
      `PURGE_RETENTION_DAYS must be a positive integer from 1 to ${MAX_RETENTION_DAYS}, got: "${_rawRetention}"`,
    );
  }
  return parsed;
})();

logger.info(`[soft-delete-purge] Retention window: ${SOFT_DELETE_RETENTION_DAYS} day(s)`);

/**
 * Permanently deletes user rows whose soft-delete timestamp is older than
 * {@link SOFT_DELETE_RETENTION_DAYS} days.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @returns {Promise<number>} Number of purged records.
 */
async function runSoftDeletePurge(prisma) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - SOFT_DELETE_RETENTION_DAYS);

  // Collect the usernames of users eligible for purge so their activity logs
  // can be removed explicitly. This is defense-in-depth: if the schema lacks
  // `onDelete: Cascade` on ActivityLog → User, relying on cascades alone would
  // orphan activity rows or trigger foreign key constraint errors.
  const expiredUsers = await prisma.user.findMany({
    where: {
      deletedAt: { lt: cutoff },
    },
    select: { username: true },
  });

  const usernames = expiredUsers.map((u) => u.username);

  if (usernames.length === 0) {
    return 0;
  }

  const [, result] = await prisma.$transaction([
    prisma.activityLog.deleteMany({
      where: { username: { in: usernames } },
    }),
    prisma.user.deleteMany({
      where: {
        deletedAt: { lt: cutoff },
      },
    }),
  ]);

  return result.count;
}

/**
 * Schedules a daily midnight cron job that purges expired soft-deleted users.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 */
function scheduleSoftDeletePurgeJob(prisma) {
  let stopped = false;
  let activeRun = null;

  const task = cron.schedule('0 0 * * *', () => {
    if (stopped) return Promise.resolve();
    activeRun = (async () => {
      logger.info('[soft-delete-purge] Starting soft-delete purge…');
      try {
        const purged = await runSoftDeletePurge(prisma);
        logger.info('[soft-delete-purge] Soft-delete purge complete', { purged });
      } catch (err) {
        logger.error('[soft-delete-purge] Soft-delete purge failed', { err: err.message });
      } finally {
        activeRun = null;
      }
    })();
    return activeRun;
  });

  logger.info('[soft-delete-purge] Daily soft-delete purge job scheduled (midnight)');

  const stop = () => {
    stopped = true;
    if (task && typeof task.stop === 'function') {
      task.stop();
    }
  };

  const drain = async () => {
    stop();
    if (activeRun) {
      await activeRun;
    }
  };

  return { task, stop, drain };
}

module.exports = {
  scheduleSoftDeletePurgeJob,
  runSoftDeletePurge,
  SOFT_DELETE_RETENTION_DAYS,
};
