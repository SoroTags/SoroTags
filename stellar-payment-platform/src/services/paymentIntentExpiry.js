'use strict';

const { logger } = require('../logger');

/**
 * Default lifetime (in seconds) for a payment intent before it is considered
 * stale and eligible for automatic expiry.
 */
const DEFAULT_PAYMENT_INTENT_TTL_SECONDS = 3600;

/**
 * Reads the configured payment intent lifetime from the environment.
 *
 * `PAYMENT_INTENT_TTL_SECONDS` must be a positive integer; anything else
 * (missing, non-numeric, zero, negative) falls back to the default so a bad
 * configuration can never disable expiry or expire intents immediately.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number} lifetime in seconds
 */
function getPaymentIntentTtlSeconds(env = process.env) {
  const raw = env.PAYMENT_INTENT_TTL_SECONDS;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_PAYMENT_INTENT_TTL_SECONDS;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_PAYMENT_INTENT_TTL_SECONDS;
  }
  return parsed;
}

/**
 * Computes the expiry timestamp for an intent created at `createdAt`.
 *
 * @param {Date} [createdAt]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Date}
 */
function computeExpiresAt(createdAt = new Date(), env = process.env) {
  const ttlMs = getPaymentIntentTtlSeconds(env) * 1000;
  return new Date(createdAt.getTime() + ttlMs);
}

/**
 * Expires stale payment intents.
 *
 * Only intents that are still `PENDING` and whose `createdAt` is older than the
 * configured lifetime are touched. The update is a single conditional
 * `updateMany`, so it is atomic and idempotent: a concurrent writer that has
 * already moved an intent to `PROCESSING`/`COMPLETED`/`FAILED`/`CANCELLED` is
 * never overwritten, and re-running the sweep matches zero rows. No financial
 * action is performed here — expiry only marks the intent `EXPIRED`.
 *
 * @param {object} prisma - Prisma client
 * @param {object} [options]
 * @param {Date} [options.now] - Override "now" (for tests)
 * @param {NodeJS.ProcessEnv} [options.env] - Override env (for tests)
 * @returns {Promise<{expired: number, cutoff: Date}>}
 */
async function expireStalePaymentIntents(prisma, { now = new Date(), env = process.env } = {}) {
  const ttlSeconds = getPaymentIntentTtlSeconds(env);
  const cutoff = new Date(now.getTime() - ttlSeconds * 1000);

  const result = await prisma.paymentIntent.updateMany({
    where: {
      status: 'PENDING',
      createdAt: { lt: cutoff },
    },
    data: { status: 'EXPIRED' },
  });

  const expired = result && typeof result.count === 'number' ? result.count : 0;
  if (expired > 0) {
    logger.info('[payment-intent-expiry] Expired stale payment intents', {
      count: expired,
      ttlSeconds,
      cutoff: cutoff.toISOString(),
    });
  }

  return { expired, cutoff };
}

module.exports = {
  DEFAULT_PAYMENT_INTENT_TTL_SECONDS,
  getPaymentIntentTtlSeconds,
  computeExpiresAt,
  expireStalePaymentIntents,
};
