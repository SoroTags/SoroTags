'use strict';

/**
 * Transactional outbox (issue #264).
 *
 * State changes append an outbox row with `appendOutboxEvent(tx, …)` using the
 * SAME transaction client as the state change, so the change and its
 * notification commit or roll back together. `relayOutboxEvents` later drains
 * pending rows through a caller-supplied `publish` function (the webhook queue).
 *
 * Delivery guarantees:
 *  - At-least-once: a row is marked `published` only after `publish` resolves,
 *    so a crash between publish and mark causes a re-publish on the next tick.
 *  - Consumers see one delivery per webhook: publishers must use a stable id
 *    per row (the outbox row id), and the webhook queue dedupes on it.
 */

const { logger } = require('../logger');

const OUTBOX_STATUS = Object.freeze({
  PENDING: 'pending',
  PUBLISHED: 'published',
});

const OUTBOX_RELAY_BATCH_SIZE = Number(process.env.OUTBOX_RELAY_BATCH_SIZE) || 50;
// Rows that keep failing stop being retried after this many attempts. They stay
// `pending` with `last_error` set so operators can find and fix them.
const OUTBOX_MAX_ATTEMPTS = Number(process.env.OUTBOX_MAX_ATTEMPTS) || 10;
const MAX_LAST_ERROR_LENGTH = 1000;

/**
 * Validates an outbox event description and returns the Prisma `data` shape.
 *
 * @param {object} event
 * @param {string} event.aggregateType - e.g. 'payment_intent'
 * @param {string} event.aggregateId - id of the entity that changed
 * @param {string} event.eventType - e.g. 'payment_intent.status_changed'
 * @param {object} event.payload - JSON-serialisable event body
 * @returns {object}
 */
function buildOutboxEventData({ aggregateType, aggregateId, eventType, payload }) {
  if (!aggregateType || !aggregateId || !eventType) {
    throw new Error('aggregateType, aggregateId and eventType are required for an outbox event');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Outbox event payload must be a plain object');
  }
  return {
    aggregateType,
    aggregateId: String(aggregateId),
    eventType,
    payload,
    status: OUTBOX_STATUS.PENDING,
  };
}

/**
 * Appends an outbox row. `tx` MUST be the transaction client of the state
 * change; calling this with the root client would break the atomicity guarantee.
 *
 * @param {object} tx - Prisma transaction client
 * @param {object} event - see buildOutboxEventData
 * @returns {Promise<object>} the created outbox row
 */
async function appendOutboxEvent(tx, event) {
  return tx.outboxEvent.create({ data: buildOutboxEventData(event) });
}

/**
 * Publishes pending outbox rows (oldest first) and marks each one published.
 * A failing row is recorded (attempt count + last error) and skipped so one
 * poison row cannot block the rest of the batch.
 *
 * @param {object} prisma - Prisma client
 * @param {object} params
 * @param {(row: object) => Promise<unknown>} params.publish - delivers one row; must throw on failure
 * @param {number} [params.limit]
 * @returns {Promise<{published: number, failed: number}>}
 */
async function relayOutboxEvents(prisma, { publish, limit = OUTBOX_RELAY_BATCH_SIZE } = {}) {
  if (typeof publish !== 'function') {
    throw new Error('relayOutboxEvents requires a publish function');
  }

  const pending = await prisma.outboxEvent.findMany({
    where: {
      status: OUTBOX_STATUS.PENDING,
      attemptCount: { lt: OUTBOX_MAX_ATTEMPTS },
    },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });

  let published = 0;
  let failed = 0;

  for (const row of pending) {
    try {
      await publish(row);
    } catch (error) {
      failed += 1;
      const message = String(error?.message || error).slice(0, MAX_LAST_ERROR_LENGTH);
      logger.error(`[outbox] Failed to publish event=${row.id} type=${row.eventType}: ${message}`);
      try {
        await prisma.outboxEvent.update({
          where: { id: row.id },
          data: { attemptCount: { increment: 1 }, lastError: message },
        });
      } catch (recordError) {
        logger.error(`[outbox] Failed to record failure for event=${row.id}: ${recordError.message}`);
      }
      continue;
    }

    // The status guard makes marking idempotent if two relays raced on the same row.
    const result = await prisma.outboxEvent.updateMany({
      where: { id: row.id, status: OUTBOX_STATUS.PENDING },
      data: { status: OUTBOX_STATUS.PUBLISHED, publishedAt: new Date(), lastError: null },
    });
    published += result?.count || 0;
  }

  return { published, failed };
}

module.exports = {
  OUTBOX_STATUS,
  OUTBOX_MAX_ATTEMPTS,
  buildOutboxEventData,
  appendOutboxEvent,
  relayOutboxEvents,
};
