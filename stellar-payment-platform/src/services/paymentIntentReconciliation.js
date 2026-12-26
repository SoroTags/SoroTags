'use strict';

const { rpc, xdr, scValToNative, StrKey } = require('@stellar/stellar-sdk');
const { ApiError } = require('../errors');
const { logger } = require('../logger');
const {
  normalizeStatus,
  assertValidTransition,
  buildGuardedWhere,
} = require('./paymentIntentStateMachine');

// Soroban events are the trusted source of truth for "this payment happened".
// Only events fetched directly from the configured RPC for the configured
// payment_router contract are ever reconciled; callers cannot inject events.
const ROUTED_EVENT_TOPIC = 'routed';
const STROOP_DECIMALS = 7;
const AMOUNT_PATTERN = /^\d+(\.\d{1,7})?$/;
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;

// Stored statuses are written in uppercase by the state machine, but the
// Prisma schema default is lowercase, so both casings are candidates.
const RECONCILABLE_RAW_STATUSES = ['PENDING', 'PROCESSING', 'pending', 'processing'];

/**
 * Converts a decimal amount string (e.g. "10.5") to integer base units with
 * 7 decimals, matching the i128 amounts emitted by payment_router.
 *
 * @param {string} amount
 * @returns {bigint|null} null when the amount is not a valid decimal string
 */
function amountToBaseUnits(amount) {
  if (typeof amount !== 'string') return null;
  const trimmed = amount.trim();
  if (!AMOUNT_PATTERN.test(trimmed)) return null;
  const [whole, fraction = ''] = trimmed.split('.');
  return BigInt(whole + fraction.padEnd(STROOP_DECIMALS, '0'));
}

const decodeScVal = (value) =>
  typeof value === 'string' ? xdr.ScVal.fromXDR(value, 'base64') : value;

/**
 * Decodes a raw Soroban event into a `routed` payment record, or returns null
 * for any event that is not a successful `routed(sender, recipient) -> amount`.
 *
 * @param {object} raw - Event from rpc.Server.getEvents
 * @returns {{id: string, txHash: string, ledger: number, sender: string, recipient: string, amount: bigint}|null}
 */
function decodeRoutedEvent(raw) {
  if (!raw || raw.inSuccessfulContractCall === false) return null;

  const topics = (raw.topic || []).map(decodeScVal);
  if (topics.length !== 3) return null;

  const [topicName, sender, recipient] = topics.map((t) => scValToNative(t));
  if (topicName !== ROUTED_EVENT_TOPIC) return null;

  const amount = scValToNative(decodeScVal(raw.value));
  if (typeof amount !== 'bigint' || amount <= 0n) return null;

  return {
    id: String(raw.id),
    txHash: raw.txHash || null,
    ledger: raw.ledger,
    sender,
    recipient,
    amount,
  };
}

/**
 * Pages through `getEvents` for `routed` events emitted by the contract.
 * Throws instead of returning a partial list so a truncated scan never leads
 * to a partial reconciliation.
 *
 * @param {object} params
 * @param {rpc.Server} params.server
 * @param {string} params.contractId
 * @param {number} params.startLedger
 * @returns {Promise<Array<object>>}
 */
async function fetchRoutedContractEvents({ server, contractId, startLedger }) {
  const filters = [
    {
      type: 'contract',
      contractIds: [contractId],
      topics: [[xdr.ScVal.scvSymbol(ROUTED_EVENT_TOPIC).toXDR('base64')]],
    },
  ];

  const events = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = cursor
      ? { filters, cursor, limit: PAGE_LIMIT }
      : { filters, startLedger, limit: PAGE_LIMIT };
    const response = await server.getEvents(params);
    const batch = (response && response.events) || [];

    for (const raw of batch) {
      const decoded = decodeRoutedEvent(raw);
      if (decoded) events.push(decoded);
    }

    if (batch.length < PAGE_LIMIT) return events;
    cursor = batch[batch.length - 1].pagingToken;
  }

  throw new Error(
    `Contract event scan exceeded ${MAX_PAGES} pages; use a more recent start_ledger`,
  );
}

/**
 * Applies one observed `routed` event to at most one persisted payment intent.
 *
 * Matching is by sender, recipient and exact amount. If zero or several
 * intents match, nothing is changed: guessing would risk completing the wrong
 * payment. The transition runs in a single transaction and uses guarded
 * updates, so a replayed or concurrent run cannot complete the same intent twice.
 *
 * @param {object} prisma
 * @param {object} event - Decoded routed event
 * @returns {Promise<{outcome: string, intentId?: string, candidates?: number}>}
 */
async function reconcileRoutedEvent(prisma, event) {
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.paymentIntent.findMany({
      where: {
        from: event.sender,
        to: event.recipient,
        status: { in: RECONCILABLE_RAW_STATUSES },
      },
      select: { id: true, status: true, amount: true, metadata: true },
      orderBy: { createdAt: 'asc' },
    });

    const matches = candidates.filter(
      (candidate) => amountToBaseUnits(candidate.amount) === event.amount,
    );

    if (matches.length === 0) return { outcome: 'unmatched' };
    if (matches.length > 1) return { outcome: 'ambiguous', candidates: matches.length };

    const intent = matches[0];
    const path = normalizeStatus(intent.status) === 'PENDING'
      ? ['PROCESSING', 'COMPLETED']
      : ['COMPLETED'];

    const existingMetadata =
      intent.metadata && typeof intent.metadata === 'object' && !Array.isArray(intent.metadata)
        ? intent.metadata
        : {};

    let currentStatus = intent.status;
    for (const to of path) {
      assertValidTransition(normalizeStatus(currentStatus), to, intent.id);

      const data = to === 'COMPLETED'
        ? {
            metadata: {
              ...existingMetadata,
              reconciliation: {
                source: 'contract_event',
                eventId: event.id,
                txHash: event.txHash,
                ledger: event.ledger,
                reconciledAt: new Date().toISOString(),
              },
            },
          }
        : {};

      const result = await tx.paymentIntent.updateMany({
        where: buildGuardedWhere(intent.id, currentStatus),
        data: { ...data, status: to },
      });

      if (!result || result.count === 0) {
        throw new ApiError(
          'CONFLICT',
          `Payment intent ${intent.id} was modified concurrently; reconciliation rejected`,
        );
      }
      currentStatus = to;
    }

    return { outcome: 'completed', intentId: intent.id };
  });
}

/**
 * Reconciles persisted payment intents against `routed` contract events
 * emitted since `startLedger`.
 *
 * Each event is processed independently, so a conflict on one event does not
 * block the rest, and re-running the job is safe: intents already COMPLETED
 * are no longer candidates.
 *
 * @param {object} prisma
 * @param {object} params
 * @param {number} params.startLedger
 * @param {rpc.Server} [params.server] - Injected for tests; defaults to the configured RPC
 * @param {string} [params.contractId] - Defaults to PAYMENT_ROUTER_CONTRACT_ID / CONTRACT_ID
 * @returns {Promise<{events_scanned: number, completed: number, unmatched: number, ambiguous: number, conflicts: number}>}
 */
async function reconcilePaymentIntentsFromChain(prisma, { startLedger, server, contractId } = {}) {
  const resolvedContractId = contractId || process.env.PAYMENT_ROUTER_CONTRACT_ID || process.env.CONTRACT_ID;
  if (!resolvedContractId || !StrKey.isValidContract(resolvedContractId)) {
    const err = new Error('payment_router contract ID is not configured');
    err.statusCode = 503;
    throw err;
  }

  const rpcServer = server || new rpc.Server(process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org');

  let events;
  try {
    events = await fetchRoutedContractEvents({
      server: rpcServer,
      contractId: resolvedContractId,
      startLedger,
    });
  } catch (error) {
    logger.error({ err: error }, '[paymentIntentReconciliation] Failed to fetch contract events');
    const err = new Error('Failed to fetch contract events from Soroban RPC');
    err.statusCode = 502;
    throw err;
  }

  const summary = { events_scanned: events.length, completed: 0, unmatched: 0, ambiguous: 0, conflicts: 0 };

  for (const event of events) {
    try {
      const result = await reconcileRoutedEvent(prisma, event);
      if (result.outcome === 'completed') {
        summary.completed += 1;
        logger.info(
          { intentId: result.intentId, eventId: event.id, txHash: event.txHash },
          '[paymentIntentReconciliation] Payment intent completed from contract event',
        );
      } else if (result.outcome === 'ambiguous') {
        summary.ambiguous += 1;
        logger.warn(
          { eventId: event.id, candidates: result.candidates },
          '[paymentIntentReconciliation] Ambiguous match; skipped',
        );
      } else {
        summary.unmatched += 1;
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'CONFLICT') {
        summary.conflicts += 1;
        continue;
      }
      throw error;
    }
  }

  return summary;
}

module.exports = {
  amountToBaseUnits,
  decodeRoutedEvent,
  fetchRoutedContractEvents,
  reconcileRoutedEvent,
  reconcilePaymentIntentsFromChain,
};
