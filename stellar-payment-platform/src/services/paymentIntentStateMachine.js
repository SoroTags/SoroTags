'use strict';

const { ApiError } = require('../errors');

/**
 * Valid state transitions for a payment intent.
 *
 * Terminal states (COMPLETED, FAILED, CANCELLED) have no outgoing transitions.
 */
const VALID_TRANSITIONS = Object.freeze({
  PENDING: Object.freeze(['PROCESSING', 'CANCELLED', 'EXPIRED']),
  PROCESSING: Object.freeze(['COMPLETED', 'FAILED']),
  COMPLETED: Object.freeze([]),
  FAILED: Object.freeze([]),
  CANCELLED: Object.freeze([]),
  EXPIRED: Object.freeze([]),
});

const DEFAULT_PAYMENT_INTENT_TTL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Resolves the configured payment intent lifetime in milliseconds from
 * PAYMENT_INTENT_TTL_MS or PAYMENT_INTENT_TTL_SECONDS (falling back to 15m).
 *
 * @param {object} [env]
 * @returns {number}
 */
function resolvePaymentIntentTtlMs(env = process.env) {
  if (env && env.PAYMENT_INTENT_TTL_MS !== undefined && env.PAYMENT_INTENT_TTL_MS !== '') {
    const parsedMs = Number(env.PAYMENT_INTENT_TTL_MS);
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.floor(parsedMs);
    }
  }
  if (env && env.PAYMENT_INTENT_TTL_SECONDS !== undefined && env.PAYMENT_INTENT_TTL_SECONDS !== '') {
    const parsedSec = Number(env.PAYMENT_INTENT_TTL_SECONDS);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      return Math.floor(parsedSec * 1000);
    }
  }
  return DEFAULT_PAYMENT_INTENT_TTL_MS;
}

/**
 * Returns true when a pending payment intent has exceeded the configured lifetime.
 *
 * @param {object} intent
 * @param {object} [options]
 * @param {number} [options.ttlMs]
 * @param {Date} [options.now]
 * @returns {boolean}
 */
function isPaymentIntentStale(intent, { ttlMs = resolvePaymentIntentTtlMs(), now = new Date() } = {}) {
  if (!intent || typeof intent.status !== 'string') return false;
  if (intent.status.trim().toUpperCase() !== 'PENDING') return false;
  const createdMs = intent.createdAt instanceof Date ? intent.createdAt.getTime() : Date.parse(intent.createdAt);
  if (Number.isNaN(createdMs)) return false;
  return now.getTime() - createdMs >= ttlMs;
}

/**
 * Atomically expires all pending payment intents older than `ttlMs`.
 *
 * Uses a single guarded `updateMany` restricted to pending statuses so active
 * (`PROCESSING`) or terminal (`COMPLETED`, `FAILED`, `CANCELLED`, `EXPIRED`)
 * records are never modified.
 *
 * @param {object} prisma
 * @param {object} [options]
 * @param {number} [options.ttlMs]
 * @param {Date} [options.now]
 * @returns {Promise<{ expiredCount: number, ttlMs: number, cutoff: string }>}
 */
async function expireStalePaymentIntents(prisma, { ttlMs, now = new Date() } = {}) {
  const effectiveTtlMs =
    ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0
      ? Math.floor(ttlMs)
      : resolvePaymentIntentTtlMs();
  const cutoffDate = new Date(now.getTime() - effectiveTtlMs);

  const result = await prisma.paymentIntent.updateMany({
    where: {
      status: { in: ['PENDING', 'pending'] },
      createdAt: { lte: cutoffDate },
    },
    data: {
      status: 'EXPIRED',
    },
  });

  return {
    expiredCount: result && typeof result.count === 'number' ? result.count : 0,
    ttlMs: effectiveTtlMs,
    cutoff: cutoffDate.toISOString(),
  };
}

const ALL_STATUSES = Object.freeze(Object.keys(VALID_TRANSITIONS));
const CANCELLABLE_STATUSES = Object.freeze(['PENDING']);

/**
 * Normalizes a payment intent status string to uppercase for transition checks.
 *
 * @param {string} status
 * @returns {string}
 */
function normalizeStatus(status) {
  return typeof status === 'string' ? status.trim().toUpperCase() : '';
}

/**
 * Returns true if a payment intent in `status` is eligible to be cancelled.
 *
 * @param {string} status
 * @returns {boolean}
 */
function isCancellableStatus(status) {
  return CANCELLABLE_STATUSES.includes(normalizeStatus(status));
}

/**
 * Returns true if transitioning from `from` to `to` is allowed.
 *
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
function isValidTransition(from, to) {
  const allowed = VALID_TRANSITIONS[from];
  if (!allowed) {
    return false;
  }
  return allowed.includes(to);
}

/**
 * Throws an ApiError('CONFLICT') if the transition is not allowed.
 *
 * @param {string} from
 * @param {string} to
 * @param {string} [paymentIntentId]
 */
function assertValidTransition(from, to, paymentIntentId) {
  if (!isValidTransition(from, to)) {
    const idSuffix = paymentIntentId ? ` for payment intent ${paymentIntentId}` : '';
    throw new ApiError(
      'CONFLICT',
      `Invalid payment intent status transition from ${from} to ${to}${idSuffix}`
    );
  }
}

/**
 * Builds a Prisma `where` clause that only matches the record if it is still
 * in the expected `from` status. This makes the update atomic: if another
 * writer changed the status in the meantime, the update matches zero rows.
 *
 * @param {string} id
 * @param {string} from
 * @returns {object}
 */
function buildGuardedWhere(id, from) {
  return { id, status: from };
}

/**
 * Performs a guarded status update on a payment intent.
 *
 * The update is concurrency-safe: the `where` clause includes the expected
 * current status, so two concurrent updates from the same source status cannot
 * both succeed. The loser observes `count === 0` and receives a CONFLICT.
 *
 * @param {object} prisma - Prisma client (or transaction client)
 * @param {object} params
 * @param {string} params.id - Payment intent id
 * @param {string} params.to - Target status
 * @param {object} [params.data] - Additional fields to update
 * @returns {Promise<object>} The updated payment intent
 */
async function updatePaymentIntentStatus(prisma, { id, to, data = {} }) {
  if (!ALL_STATUSES.includes(to)) {
    throw new ApiError('CONFLICT', `Unknown payment intent status: ${to}`);
  }

  const current = await prisma.paymentIntent.findUnique({
    where: { id },
    select: { id: true, status: true },
  });

  if (!current) {
    throw new ApiError('NOT_FOUND', `Payment intent ${id} not found`);
  }

  assertValidTransition(current.status, to, id);

  const result = await prisma.paymentIntent.updateMany({
    where: buildGuardedWhere(id, current.status),
    data: { ...data, status: to },
  });

  if (!result || result.count === 0) {
    // Another writer changed the status between our read and write.
    throw new ApiError(
      'CONFLICT',
      `Payment intent ${id} was modified concurrently; status transition to ${to} rejected`
    );
  }

  return prisma.paymentIntent.findUnique({ where: { id } });
}

/**
 * Concurrency-safe transition that performs the read, validation, and write
 * inside a single transaction using a conditional update. Prefer this when a
 * transaction client is available.
 *
 * @param {object} prisma - Prisma client
 * @param {object} params
 * @param {string} params.id
 * @param {string} params.to
 * @param {object} [params.data]
 * @returns {Promise<object>}
 */
async function updatePaymentIntentStatusTx(prisma, { id, to, data = {} }) {
  if (!ALL_STATUSES.includes(to)) {
    throw new ApiError('CONFLICT', `Unknown payment intent status: ${to}`);
  }

  return prisma.$transaction(async (tx) => {
    const current = await tx.paymentIntent.findUnique({
      where: { id },
      select: { id: true, status: true },
    });

    if (!current) {
      throw new ApiError('NOT_FOUND', `Payment intent ${id} not found`);
    }

    assertValidTransition(current.status, to, id);

    const result = await tx.paymentIntent.updateMany({
      where: buildGuardedWhere(id, current.status),
      data: { ...data, status: to },
    });

    if (!result || result.count === 0) {
      throw new ApiError(
        'CONFLICT',
        `Payment intent ${id} was modified concurrently; status transition to ${to} rejected`
      );
    }

    return tx.paymentIntent.findUnique({ where: { id } });
  });
}

/**
 * Atomically cancels an eligible (PENDING) payment intent.
 *
 * Uses a guarded conditional `updateMany` inside a transaction so concurrent
 * processing or duplicate cancellation attempts cannot produce partial or
 * duplicate financial transitions.
 *
 * @param {object} prisma - Prisma client
 * @param {object} params
 * @param {string} params.id - Payment intent id
 * @param {string} [params.reason] - Optional human-readable cancellation reason
 * @returns {Promise<object>} The cancelled payment intent record
 */
async function cancelPaymentIntent(prisma, { id, reason } = {}) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.paymentIntent.findUnique({
      where: { id },
      select: { id: true, status: true, metadata: true },
    });

    if (!current) {
      throw new ApiError('NOT_FOUND', `Payment intent ${id} not found`);
    }

    const normalizedCurrent = normalizeStatus(current.status);
    if (!isCancellableStatus(normalizedCurrent)) {
      throw new ApiError(
        'CONFLICT',
        `Payment intent ${id} in status ${current.status} cannot be cancelled`
      );
    }

    const nextMetadata =
      reason !== undefined
        ? {
            ...(current.metadata && typeof current.metadata === 'object' && !Array.isArray(current.metadata)
              ? current.metadata
              : {}),
            cancellationReason: reason,
            cancelledAt: new Date().toISOString(),
          }
        : current.metadata;

    const result = await tx.paymentIntent.updateMany({
      where: buildGuardedWhere(id, current.status),
      data: {
        status: 'CANCELLED',
        ...(reason !== undefined ? { metadata: nextMetadata } : {}),
      },
    });

    if (!result || result.count === 0) {
      throw new ApiError(
        'CONFLICT',
        `Payment intent ${id} was modified concurrently; cancellation rejected`
      );
    }

    return tx.paymentIntent.findUnique({ where: { id } });
  });
}

module.exports = {
  VALID_TRANSITIONS,
  ALL_STATUSES,
  CANCELLABLE_STATUSES,
  normalizeStatus,
  isCancellableStatus,
  DEFAULT_PAYMENT_INTENT_TTL_MS,
  resolvePaymentIntentTtlMs,
  isPaymentIntentStale,
  expireStalePaymentIntents,
  isValidTransition,
  assertValidTransition,
  buildGuardedWhere,
  updatePaymentIntentStatus,
  updatePaymentIntentStatusTx,
  cancelPaymentIntent,
};