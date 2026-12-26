'use strict';

/**
 * Webhook event names a merchant can subscribe to via the `events` list on
 * POST /webhooks. `'*'` (all events) is always accepted in addition to these.
 */
const PAYMENT_RECEIVED_EVENT = 'payment.received';

/** Payment-state events, keyed by the payment intent status they announce. */
const PAYMENT_INTENT_STATUS_EVENTS = Object.freeze({
  PROCESSING: 'payment_intent.processing',
  COMPLETED: 'payment_intent.completed',
  FAILED: 'payment_intent.failed',
  CANCELLED: 'payment_intent.cancelled',
});

const SUPPORTED_WEBHOOK_EVENTS = Object.freeze([
  PAYMENT_RECEIVED_EVENT,
  ...Object.values(PAYMENT_INTENT_STATUS_EVENTS),
]);

/**
 * Returns the payment-state event name for a payment intent status, or null
 * when the status does not announce an event (e.g. PENDING, the initial state).
 *
 * @param {string} status
 * @returns {string|null}
 */
const getPaymentIntentEventName = (status) =>
  (typeof status === 'string' && Object.prototype.hasOwnProperty.call(PAYMENT_INTENT_STATUS_EVENTS, status)
    ? PAYMENT_INTENT_STATUS_EVENTS[status]
    : null);

/**
 * Returns the subscription entries that are not supported event names.
 * `'*'` is always supported.
 *
 * @param {string[]} events
 * @returns {string[]}
 */
const findUnsupportedWebhookEvents = (events) =>
  events.filter((event) => event !== '*' && !SUPPORTED_WEBHOOK_EVENTS.includes(event));

module.exports = {
  PAYMENT_RECEIVED_EVENT,
  PAYMENT_INTENT_STATUS_EVENTS,
  SUPPORTED_WEBHOOK_EVENTS,
  getPaymentIntentEventName,
  findUnsupportedWebhookEvents,
};
