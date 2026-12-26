// ---------------------------------------------------------------------------
// #52 — SSE Horizon Listener for Real-Time Payment Detection
// ---------------------------------------------------------------------------
// This background service connects to the Stellar Horizon network using
// Server-Sent Events (SSE) to monitor incoming payments for all public keys
// registered in the local federation database.
//
// Usage:
//   npm run listener                  (testnet, default)
//   HORIZON_NETWORK=public npm run listener  (mainnet)
// ---------------------------------------------------------------------------

const { createClient } = require('redis');
const { prisma } = require('./prismaClient');
const { logger } = require('./src/logger');
const { setMetricsSources, startMetricsServer } = require('./src/metrics');
const { poolGet, poolRun } = require('./src/db');
const {
  dispatchPaymentWebhooks,
  dispatchOutboxEvent,
  startWebhookWorker,
  closeWebhookQueue,
} = require('./src/webhookWorker');
const { relayOutboxEvents } = require('./src/services/outboxService');
const {
  horizon,
  createBreaker,
} = require('./src/services/stellarService');
const { storePaymentEvents } = require('./src/services/paymentEventService');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const NETWORK = process.env.HORIZON_NETWORK || 'testnet';

const HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

const HORIZON_URL = HORIZON_URLS[NETWORK] || HORIZON_URLS.testnet;
const parsePositiveInt = (raw, fallback) => {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseJitter = (raw, fallback) => {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number.parseFloat(String(raw));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(1, Math.max(0, parsed));
};

const POLL_INTERVAL_MS = parsePositiveInt(process.env.POLL_INTERVAL_MS, 60000);
const OUTBOX_RELAY_INTERVAL_MS = parsePositiveInt(process.env.OUTBOX_RELAY_INTERVAL_MS, 5000);

// Reconnect backoff: base 1s, doubling per attempt, capped at MAX_MS,
// with bounded downward jitter so reconnects never exceed MAX_MS and
// avoid thundering herds when many streams disconnect simultaneously.
const RECONNECT_BASE_MS = parsePositiveInt(
  process.env.HORIZON_RECONNECT_BASE_MS,
  1000,
);
const HORIZON_RECONNECT_MAX_MS = Math.max(
  RECONNECT_BASE_MS,
  parsePositiveInt(process.env.HORIZON_RECONNECT_MAX_MS, 60000),
);
const HORIZON_RECONNECT_JITTER = parseJitter(
  process.env.HORIZON_RECONNECT_JITTER,
  0.2,
);

// Event deduplication: prevents duplicate webhook/payment processing when
// multiple watched accounts observe the same ledger transaction (e.g. sender
// and recipient both registered) or when streams replay events after reconnect.
const HORIZON_DEDUP_TTL_SEC = parsePositiveInt(
  process.env.HORIZON_DEDUP_TTL_SEC,
  86400,
);
const HORIZON_DEDUP_MAX_ENTRIES = parsePositiveInt(
  process.env.HORIZON_DEDUP_MAX_ENTRIES,
  10000,
);
const EVENT_DEDUP_PREFIX = 'horizon:event';

/**
 * Compute a bounded exponential reconnect delay for a given (zero-based)
 * attempt number:
 *   capped = min(baseMs * 2^attempt, maxMs)
 *   delay  in [floor(capped * (1 - jitter)), capped]
 *
 * The returned value is strictly bounded within [0, maxMs].
 *
 * @param {number} attempt
 * @param {object} [options]
 * @param {number} [options.baseMs]
 * @param {number} [options.maxMs]
 * @param {number} [options.jitter]
 * @param {() => number} [options.random]
 * @returns {number} delay in milliseconds
 */
const reconnectDelay = (attempt, options = {}) => {
  const baseMs =
    Number.isFinite(options.baseMs) && options.baseMs > 0
      ? options.baseMs
      : RECONNECT_BASE_MS;
  const maxMs =
    Number.isFinite(options.maxMs) && options.maxMs > 0
      ? Math.max(baseMs, options.maxMs)
      : Math.max(baseMs, HORIZON_RECONNECT_MAX_MS);
  const jitter =
    Number.isFinite(options.jitter)
      ? Math.min(1, Math.max(0, options.jitter))
      : HORIZON_RECONNECT_JITTER;
  const randomFn = typeof options.random === 'function' ? options.random : Math.random;

  const safeAttempt =
    Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exp = baseMs * Math.pow(2, safeAttempt);
  const capped = Math.min(exp, maxMs);

  if (jitter <= 0) {
    return Math.round(capped);
  }

  const r = Math.min(1, Math.max(0, Number(randomFn()) || 0));
  const minBounded = capped * (1 - jitter);
  const jittered = minBounded + r * (capped - minBounded);
  return Math.min(maxMs, Math.max(0, Math.round(jittered)));
};

// ---------------------------------------------------------------------------
// Redis — cursor persistence
// ---------------------------------------------------------------------------
// The last processed Horizon paging_token is stored under this key so the
// listener can resume exactly where it left off after a restart instead of
// re-starting from "now" and missing events that arrived while it was down.
const CURSOR_KEY = 'horizon:cursor';

const redisClient = process.env.REDIS_URL
  ? createClient({ url: process.env.REDIS_URL })
  : null;

if (redisClient) {
  redisClient.on('error', (err) =>
    logger.error(err, 'Horizon listener — Redis client error'),
  );
}

/**
 * Returns the stored Horizon paging_token, or `'now'` when Redis is
 * unavailable or no cursor has been saved yet.
 *
 * @returns {Promise<string>}
 */
const loadCursor = async () => {
  if (!redisClient) return 'now';
  try {
    const stored = await redisClient.get(CURSOR_KEY);
    if (stored) {
      logger.info(`[horizonListener] Resuming from stored cursor: ${stored}`);
      return stored;
    }
  } catch (err) {
    logger.warn(
      { err },
      '[horizonListener] Could not read cursor from Redis; starting from now',
    );
  }
  return 'now';
};

/**
 * Persists the latest processed Horizon paging_token to Redis.
 * Errors are logged but never surface to the caller — a missed write
 * means the worst case is re-processing a single event after restart.
 *
 * @param {string} pagingToken
 */
const saveCursor = async (pagingToken) => {
  if (!redisClient || !pagingToken) return;
  try {
    await redisClient.set(CURSOR_KEY, pagingToken);
  } catch (err) {
    logger.warn(
      { err, pagingToken },
      '[horizonListener] Could not save cursor to Redis',
    );
  }
};

// ---------------------------------------------------------------------------
// Event de-duplication
// ---------------------------------------------------------------------------
// One payment can be delivered more than once: a payment between two
// registered accounts appears in both accounts' streams, and a reconnect can
// replay events. Each payment is claimed once per network, keyed by its
// transaction hash (or ledger sequence + operation id as a fallback). Claims
// live in Redis when available (survives restarts) and fall back to a
// bounded in-process set otherwise. See claimHorizonEvent below.

// ---------------------------------------------------------------------------
// Horizon Health-Check Circuit Breaker
// ---------------------------------------------------------------------------
// Wraps a lightweight Horizon query so we can detect outages fast and avoid
// opening new streams (or polling the DB) while Horizon is unreachable.
const healthCheckBreaker = createBreaker(
  () => horizon.ledgers().latest().call(),
  { timeout: 5000, volumeThreshold: 3 },
);

// ---------------------------------------------------------------------------
// Stream Management
// ---------------------------------------------------------------------------
const activeStreams = new Map();
// Tracks pending reconnect timers so shutdown can cancel them.
const reconnectTimers = new Map();
// Tracks the current reconnect attempt count per account.
const reconnectAttempts = new Map();
// Bounded in-memory deduplication map: dedupKey -> expiresAtMs.
const seenEvents = new Map();
// Set once shutdown begins so no new reconnects are scheduled.
let shuttingDown = false;
// Serves /metrics for this process when METRICS_PORT is set.
let metricsServer = null;
// Handle for the periodic account-sync interval so shutdown can clear it.
let pollInterval = null;

// ---------------------------------------------------------------------------
// Event Deduplication (by network + ledger transaction)
// ---------------------------------------------------------------------------

/**
 * Build a canonical deduplication key scoped by Stellar network and ledger
 * transaction hash so the same transaction is never processed twice across
 * multiple watched account streams or reconnect replays, while keeping
 * different networks isolated.
 *
 * @param {object} payment
 * @param {string} [network=NETWORK]
 * @returns {string | null}
 */
const buildEventDedupKey = (payment, network = NETWORK) => {
  if (!payment || typeof payment !== 'object') return null;

  const normalizedNetwork =
    (typeof network === 'string' && network.trim().toLowerCase()) || 'testnet';

  const txHash =
    typeof payment.transaction_hash === 'string'
      ? payment.transaction_hash.trim().toLowerCase()
      : '';

  if (txHash) {
    return `${EVENT_DEDUP_PREFIX}:${normalizedNetwork}:${txHash}`;
  }

  const opId = String(payment.id || payment.paging_token || '').trim();
  const ledger = payment.ledger ?? payment.ledger_sequence ?? payment.ledger_attr;
  if (ledger !== undefined && ledger !== null && String(ledger).trim() && opId) {
    return `${EVENT_DEDUP_PREFIX}:${normalizedNetwork}:ledger:${String(ledger).trim()}:${opId}`;
  }
  if (opId) {
    return `${EVENT_DEDUP_PREFIX}:${normalizedNetwork}:op:${opId}`;
  }

  return null;
};

const pruneSeenEvents = (now, maxEntries = HORIZON_DEDUP_MAX_ENTRIES) => {
  for (const [key, expiresAt] of seenEvents) {
    if (expiresAt <= now) {
      seenEvents.delete(key);
    }
  }
  while (seenEvents.size >= maxEntries) {
    const oldestKey = seenEvents.keys().next().value;
    if (oldestKey === undefined) break;
    seenEvents.delete(oldestKey);
  }
};

const isRedisUsable = (client) =>
  Boolean(
    client &&
      typeof client.set === 'function' &&
      client.isOpen !== false &&
      client.isReady !== false,
  );

/**
 * Atomically claim a Horizon payment event for processing.
 * Checks and marks the bounded in-memory map synchronously before any await
 * (preventing same-tick races between sender/recipient streams), then enforces
 * cross-instance deduplication via Redis SET NX EX when Redis is available.
 *
 * @param {object} payment
 * @param {object} [options]
 * @returns {Promise<{ duplicate: boolean, key: string | null, source: string } >}
 */
const claimHorizonEvent = async (
  payment,
  {
    network = NETWORK,
    redis = redisClient,
    ttlSec = HORIZON_DEDUP_TTL_SEC,
    maxEntries = HORIZON_DEDUP_MAX_ENTRIES,
    now = Date.now(),
  } = {},
) => {
  const key = buildEventDedupKey(payment, network);
  if (!key) {
    return { duplicate: false, key: null, source: 'none' };
  }

  const existingExpiry = seenEvents.get(key);
  if (existingExpiry !== undefined && existingExpiry > now) {
    return { duplicate: true, key, source: 'memory' };
  }

  pruneSeenEvents(now, maxEntries);
  seenEvents.set(key, now + ttlSec * 1000);

  if (isRedisUsable(redis)) {
    try {
      const setResult = await redis.set(key, '1', { NX: true, EX: ttlSec });
      if (setResult === null) {
        return { duplicate: true, key, source: 'redis' };
      }
      return { duplicate: false, key, source: 'redis' };
    } catch (err) {
      logger.warn(
        { err, dedupKey: key },
        '[horizonListener] Redis dedup check failed; falling back to in-memory dedup',
      );
    }
  }

  return { duplicate: false, key, source: 'memory' };
};

/**
 * Release a previously claimed deduplication key (used when downstream
 * dispatch fails so a reconnect replay can retry safely).
 *
 * @param {string | null} key
 * @param {object} [options]
 */
const releaseHorizonEvent = async (key, { redis = redisClient } = {}) => {
  if (!key) return;
  seenEvents.delete(key);
  if (isRedisUsable(redis) && typeof redis.del === 'function') {
    try {
      await redis.del(key);
    } catch (err) {
      logger.warn(
        { err, dedupKey: key },
        '[horizonListener] Could not release dedup key in Redis',
      );
    }
  }
};

const resetDedupState = () => {
  seenEvents.clear();
};

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------
const timestamp = () => new Date().toISOString();

const formatPayment = (payment, trackedAccount) => {
  const direction = payment.to === trackedAccount ? 'INCOMING' : 'OUTGOING';
  const asset =
    payment.asset_type === 'native'
      ? 'XLM'
      : `${payment.asset_code}:${payment.asset_issuer}`;

  return [
    `[${timestamp()}] 💸 ${direction} PAYMENT DETECTED`,
    `  Account:     ${trackedAccount}`,
    `  From:        ${payment.from}`,
    `  To:          ${payment.to}`,
    `  Amount:      ${payment.amount} ${asset}`,
    `  Tx Hash:     ${payment.transaction_hash}`,
    `  Created:     ${payment.created_at}`,
    '  ─────────────────────────────────────────',
  ].join('\n');
};

// ---------------------------------------------------------------------------
// Stream Management
// ---------------------------------------------------------------------------

/**
 * Cancel any pending reconnect timer and clear backoff state for an account.
 *
 * @param {string} accountId
 * @returns {boolean} true when a pending timer was cancelled
 */
const cancelReconnect = (accountId) => {
  const timer = reconnectTimers.get(accountId);
  reconnectAttempts.delete(accountId);
  if (!timer) return false;
  clearTimeout(timer);
  reconnectTimers.delete(accountId);
  logger.info({ accountId }, `[${timestamp()}] Cancelled pending reconnect for ${accountId}`);
  return true;
};

/**
 * Schedule a reconnect for an account using exponential backoff.
 * The cursor is re-loaded from Redis at reconnect time so the stream
 * resumes from the last processed event rather than replaying or missing.
 *
 * @param {string} accountId
 */
const scheduleReconnect = (accountId) => {
  if (shuttingDown) return;
  if (reconnectTimers.has(accountId)) return; // already scheduled

  const attempt = reconnectAttempts.get(accountId) || 0;
  const delay = reconnectDelay(attempt);

  logger.warn(
    { accountId, attempt: attempt + 1, delayMs: delay, maxDelayMs: HORIZON_RECONNECT_MAX_MS },
    `[${timestamp()}] 🔄 Reconnect attempt ${attempt + 1} for ${accountId} in ${delay}ms`,
  );

  const timer = setTimeout(async () => {
    reconnectTimers.delete(accountId);
    if (shuttingDown) return;

    // Advance attempt counter before async work so repeated failures always
    // back off exponentially even if cursor loading throws.
    reconnectAttempts.set(accountId, attempt + 1);

    try {
      const cursor = await loadCursor();
      if (shuttingDown) return;
      watchAccount(accountId, cursor);
    } catch (err) {
      // Never let a reconnect failure crash the process.
      logger.error(
        { err, accountId, attempt: attempt + 1 },
        `[${timestamp()}] ❌ Reconnect failed for ${accountId}; retrying`,
      );
      scheduleReconnect(accountId);
    }
  }, delay);

  // Don't keep the event loop alive solely for a pending reconnect.
  if (typeof timer.unref === 'function') timer.unref();

  reconnectTimers.set(accountId, timer);
};

// Serializes payment handling across all streams so events are processed in
// arrival order and the cursor never moves past an unprocessed event.
let paymentQueue = Promise.resolve();

/**
 * Queues a payment event for ordered, de-duplicated handling.
 *
 * @param {object} payment
 * @param {string} accountId
 */
const enqueuePaymentEvent = (payment, accountId) => {
  paymentQueue = paymentQueue
    .then(() => handlePaymentEvent(payment, accountId))
    .catch((err) =>
      logger.error(
        `[${timestamp()}] ❌ Failed to handle payment event ${payment.id}:`,
        err?.message || err,
      ),
    );
};

/**
 * Process a single payment event from a Horizon SSE stream with deduplication
 * scoped by network and ledger transaction.
 *
 * @param {object} payment
 * @param {string} accountId
 * @param {object} [options]
 */
const handlePaymentEvent = async (payment, accountId, options = {}) => {
  if (!payment || (payment.type !== 'payment' && payment.type_i !== 1)) {
    return { processed: false, duplicate: false, reason: 'non_payment' };
  }

  if (payment.transaction_successful === false) {
    logger.debug(
      { accountId, transactionHash: payment.transaction_hash },
      '[horizonListener] Ignoring unsuccessful Horizon ledger transaction',
    );
    return { processed: false, duplicate: false, reason: 'failed_transaction' };
  }

  const network = options.network || NETWORK;
  const redis = options.redis !== undefined ? options.redis : redisClient;
  const dispatchFn = options.dispatchFn || dispatchPaymentWebhooks;

  const claim = await claimHorizonEvent(payment, {
    network,
    redis,
    ttlSec: options.ttlSec,
    maxEntries: options.maxEntries,
    now: options.now,
  });

  // Persist cursor and reset reconnect backoff even on duplicates so the stream
  // advances cleanly past already-handled ledger transactions.
  if (payment.paging_token) {
    saveCursor(payment.paging_token);
  }
  reconnectAttempts.set(accountId, 0);

  if (claim.duplicate) {
    logger.debug(
      {
        network,
        accountId,
        transactionHash: payment.transaction_hash,
        dedupKey: claim.key,
        source: claim.source,
      },
      '[horizonListener] Skipping duplicate Horizon payment event',
    );
    return {
      processed: false,
      duplicate: true,
      key: claim.key,
      source: claim.source,
    };
  }

  logger.info(formatPayment(payment, accountId));

  try {
    await dispatchFn({
      prisma,
      poolGetFn: poolGet,
      poolRunFn: poolRun,
      payment,
    });
    return {
      processed: true,
      duplicate: false,
      key: claim.key,
      source: claim.source,
    };
  } catch (err) {
    logger.error(
      `[${timestamp()}] ⚠️  Webhook dispatch failed for tx ${payment.transaction_hash}:`,
      err?.message || err,
    );
    await releaseHorizonEvent(claim.key, { redis });
    return {
      processed: false,
      duplicate: false,
      key: claim.key,
      error: err,
    };
  }
};

/**
 * Open a payment SSE stream for a single Stellar account.
 * On error/close the stream is removed from the active map and a reconnect
 * is scheduled with exponential backoff, resuming from the Redis cursor.
 *
 * @param {string} accountId  Stellar public key to watch.
 * @param {string} [startCursor='now']  Horizon paging_token to resume from.
 */
const watchAccount = (accountId, startCursor = 'now') => {
  if (activeStreams.has(accountId)) {
    return; // Already watching
  }
  if (shuttingDown) return;

  logger.info(`[${timestamp()}] 👁️  Watching payments for ${accountId} (cursor: ${startCursor})`);

  let closed = false;
  let closeStream;

  const handleDisconnect = (error) => {
    if (closed) return;
    closed = true;

    if (error) {
      logger.error(
        `[${timestamp()}] ⚠️  Stream error for ${accountId}:`,
        error?.message || error,
      );
    } else {
      logger.warn(
        `[${timestamp()}] ⚠️  Stream closed for ${accountId}`,
      );
    }

    // The SDK's EventSource auto-reconnects on its own. Close it here so the
    // backoff reconnect is the only live stream; otherwise the same payment
    // could be dispatched twice.
    if (typeof closeStream === 'function') closeStream();

    activeStreams.delete(accountId);
    scheduleReconnect(accountId);
  };

  try {
    closeStream = horizon
      .payments()
      .forAccount(accountId)
      .cursor(startCursor)
      .stream({
        onmessage: (payment) => {
          // Ignore events from a stream we've already torn down.
          if (closed) return;
          if (payment.type === 'payment' || payment.type_i === 1) {
            enqueuePaymentEvent(payment, accountId);
          } else if (payment.type === 'invoke_host_function' || payment.type_i === 24) {
            // Payments routed through the payment_router contract arrive as
            // contract calls; their memo is only in the emitted event.
            if (payment.paging_token) {
              saveCursor(payment.paging_token);
            }

            // A successful event means the connection is healthy again.
            const previousAttempts = reconnectAttempts.get(accountId) || 0;
            if (previousAttempts > 0) {
              logger.info(
                { accountId, previousAttempts },
                `[${timestamp()}] Horizon stream recovered for ${accountId} after ${previousAttempts} reconnect attempt(s)`,
              );
            }
            reconnectAttempts.set(accountId, 0);

            storePaymentEvents({ prisma, operation: payment }).catch((err) =>
              logger.error(
                { err },
                `[${timestamp()}] ⚠️  Failed to store payment events for tx ${payment.transaction_hash}`,
              ),
            );
          }
        },
        onerror: (error) => handleDisconnect(error),
      });
  } catch (err) {
    // Synchronous failure opening the stream — treat as a disconnect.
    handleDisconnect(err);
    return;
  }

  activeStreams.set(accountId, () => {
    closed = true;
    if (typeof closeStream === 'function') closeStream();
  });
};

/**
 * Query the local database for all registered public keys and open
 * streams for any that aren't already being watched.
 */
const syncWatchedAccounts = async () => {
  // Fast-fail when Horizon is known to be down — don't waste resources
  // opening streams that will immediately error.
  try {
    await healthCheckBreaker.fire();
  } catch {
    logger.warn(
      `[${timestamp()}] ⏸️  Horizon health check failed; skipping stream sync`,
    );
    return;
  }

  try {
    const rows = await prisma.user.findMany({
      distinct: ['address'],
      select: { address: true },
    });

    const currentAddresses = new Set(rows.map((r) => r.address));

    // Load the stored cursor once per sync cycle so newly opened streams
    // resume from the same position as the last processed event.
    const cursor = await loadCursor();

    // Start watching new accounts (do not bypass an active backoff timer)
    for (const { address } of rows) {
      if (!activeStreams.has(address) && !reconnectTimers.has(address)) {
        watchAccount(address, cursor);
      }
    }

    // Stop watching removed accounts
    for (const [address, closeFn] of activeStreams) {
      if (!currentAddresses.has(address)) {
        logger.info(`[${timestamp()}] 🛑 Stopped watching removed account ${address}`);
        if (typeof closeFn === 'function') closeFn();
        activeStreams.delete(address);
        cancelReconnect(address);
      }
    }

    // Cancel any pending reconnect timers for accounts removed while disconnected
    for (const address of [...reconnectTimers.keys()]) {
      if (!currentAddresses.has(address)) {
        cancelReconnect(address);
      }
    }

    logger.info(
      `[${timestamp()}] 📡 Actively monitoring ${activeStreams.size} account(s)`,
    );
  } catch (err) {
    logger.error(`[${timestamp()}] ❌ Failed to sync watched accounts:`, err.message);
  }
};

// ---------------------------------------------------------------------------
// Bounded ledger-range backfill
// ---------------------------------------------------------------------------
// Replays incoming payments for a set of accounts over an inclusive ledger
// range (e.g. to cover an outage longer than the stored cursor). It never
// reads or writes the live cursor, so it cannot move the stream position.
// Only payments whose recipient (`to`) is the account being scanned are
// dispatched, so each payment is dispatched once per run. Webhook deliveries
// carry a deterministic event_id and BullMQ jobId, so re-running an
// overlapping range does not enqueue a duplicate while the earlier job is
// still retained.
const MAX_BACKFILL_LEDGERS =
  parseInt(process.env.MAX_BACKFILL_LEDGERS, 10) || 5000;
const BACKFILL_PAGE_SIZE = 200;

/**
 * Derive the ledger sequence from a Horizon operation paging_token (TOID:
 * ledger << 32 | tx_order << 12 | op_index).
 *
 * @param {string} pagingToken
 * @returns {number}
 */
const ledgerFromPagingToken = (pagingToken) => {
  if (!pagingToken || !/^\d+$/.test(String(pagingToken))) {
    throw new Error(`Invalid paging_token in backfill: ${pagingToken}`);
  }
  return Number(BigInt(pagingToken) >> 32n);
};

/**
 * Replay payments to `accounts` for the inclusive ledger range
 * [fromLedger, toLedger], ascending, and dispatch them as webhooks.
 *
 * @param {object} options
 * @param {string[]} options.accounts        Stellar public keys to scan.
 * @param {number} options.fromLedger        First ledger (>= 1), inclusive.
 * @param {number} options.toLedger          Last ledger, inclusive.
 * @param {number} [options.maxLedgers]      Max span allowed (rejects larger).
 * @param {object} [options.server]          Horizon server (defaults to shared).
 * @param {Function} [options.dispatch]      Per-payment dispatcher.
 * @returns {Promise<{scanned: number, dispatched: number}>}
 * @throws {RangeError} on invalid or over-cap ledger ranges.
 */
const backfillLedgerRange = async ({
  accounts,
  fromLedger,
  toLedger,
  maxLedgers = MAX_BACKFILL_LEDGERS,
  server = horizon,
  dispatch = (payment) =>
    dispatchPaymentWebhooks({ prisma, poolGetFn: poolGet, payment }),
}) => {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new RangeError('Backfill requires a non-empty accounts array');
  }
  if (
    !Number.isSafeInteger(fromLedger) ||
    !Number.isSafeInteger(toLedger) ||
    fromLedger < 1 ||
    toLedger < fromLedger
  ) {
    throw new RangeError(
      `Invalid backfill ledger range: ${fromLedger}..${toLedger}`,
    );
  }
  const span = toLedger - fromLedger + 1;
  if (span > maxLedgers) {
    throw new RangeError(
      `Backfill range of ${span} ledgers exceeds the cap of ${maxLedgers}`,
    );
  }

  // Horizon TOIDs for ledger N start at N << 32; the cursor is exclusive, so
  // step back one to include the first operation of fromLedger.
  const startCursor = String((BigInt(fromLedger) << 32n) - 1n);

  let scanned = 0;
  let dispatched = 0;

  for (const account of accounts) {
    let page = await server
      .payments()
      .forAccount(account)
      .order('asc')
      .limit(BACKFILL_PAGE_SIZE)
      .cursor(startCursor)
      .call();

    let pastRange = false;
    while (!pastRange) {
      const records = (page && page.records) || [];
      if (records.length === 0) break;

      for (const payment of records) {
        const ledger = ledgerFromPagingToken(payment.paging_token);
        if (ledger > toLedger) {
          pastRange = true;
          break;
        }
        if (ledger < fromLedger) continue;

        scanned += 1;
        if (payment.type !== 'payment' && payment.type_i !== 1) continue;
        if (payment.to !== account) continue;

        await dispatch(payment);
        dispatched += 1;
      }

      if (pastRange) break;
      page = await page.next();
    }
  }

  logger.info(
    `[${timestamp()}] Backfill ledgers ${fromLedger}..${toLedger} for ${accounts.length} account(s): scanned=${scanned} dispatched=${dispatched}`,
  );
  return { scanned, dispatched };
};

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------
const shutdown = async ({ exit = true } = {}) => {
  logger.info(`\n[${timestamp()}] Shutting down Horizon listener...`);
  shuttingDown = true;
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  for (const [address, timer] of reconnectTimers) {
    clearTimeout(timer);
    logger.info(`  Cancelled pending reconnect for ${address}`);
  }
  reconnectTimers.clear();
  reconnectAttempts.clear();
  for (const [address, closeFn] of activeStreams) {
    if (typeof closeFn === 'function') closeFn();
    logger.info(`  Closed stream for ${address}`);
  }
  activeStreams.clear();
  if (metricsServer) metricsServer.close();
  await closeWebhookQueue();
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      // best-effort disconnect
    }
  }
  await prisma.$disconnect();
  if (exit) {
    process.exit(0);
  }
};

const resetListenerState = () => {
  shuttingDown = false;
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
  for (const timer of reconnectTimers.values()) {
    clearTimeout(timer);
  }
  reconnectTimers.clear();
  reconnectAttempts.clear();
  for (const closeFn of activeStreams.values()) {
    if (typeof closeFn === 'function') closeFn();
  }
  activeStreams.clear();
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const main = async () => {
  logger.info('═══════════════════════════════════════════════════════');
  logger.info('  Stellar Horizon Payment Listener');
  logger.info(`  Network:  ${NETWORK.toUpperCase()}`);
  logger.info(`  Horizon:  ${HORIZON_URL}`);
  logger.info(`  Poll:     every ${POLL_INTERVAL_MS / 1000}s for new accounts`);
  logger.info('═══════════════════════════════════════════════════════');

  // Connect to Redis when configured so the cursor can be loaded and saved.
  if (redisClient) {
    try {
      await redisClient.connect();
      logger.info('[horizonListener] Connected to Redis for cursor persistence');
    } catch (err) {
      logger.warn(
        { err },
        '[horizonListener] Redis unavailable — cursor persistence disabled for this run',
      );
    }
  }

  // Initial sync
  await syncWatchedAccounts();

  // Webhooks are delivered in this process, so it has to expose its own metrics.
  if (process.env.METRICS_PORT) {
    setMetricsSources({ prisma, redisClient });
    metricsServer = startMetricsServer(process.env.METRICS_PORT);
  }

  // Start the durable Redis-backed webhook delivery worker.
  startWebhookWorker({ prisma, poolRunFn: poolRun });

  // Drain transactional-outbox rows (#264) into the webhook queue. Skips a tick
  // if the previous run is still going so slow publishes cannot pile up.
  let relayRunning = false;
  setInterval(async () => {
    if (relayRunning) return;
    relayRunning = true;
    try {
      await relayOutboxEvents(prisma, {
        publish: (outboxEvent) => dispatchOutboxEvent({
          prisma,
          poolGetFn: poolGet,
          outboxEvent,
        }),
      });
    } catch (err) {
      logger.error(`[outbox] Relay tick failed: ${err?.message || err}`);
    } finally {
      relayRunning = false;
    }
  }, OUTBOX_RELAY_INTERVAL_MS);

  // Periodically check for newly registered accounts
  pollInterval = setInterval(syncWatchedAccounts, POLL_INTERVAL_MS);
};

if (require.main === module) {
  process.on('SIGTERM', () => shutdown({ exit: true }));
  process.on('SIGINT', () => shutdown({ exit: true }));
  main().catch((err) => {
    logger.error('Fatal error starting Horizon listener:', err);
    process.exit(1);
  });
}

// Exported for unit tests only.
module.exports = {
  loadCursor,
  saveCursor,
  CURSOR_KEY,
  NETWORK,
  EVENT_DEDUP_PREFIX,
  HORIZON_DEDUP_TTL_SEC,
  HORIZON_DEDUP_MAX_ENTRIES,
  buildEventDedupKey,
  claimHorizonEvent,
  releaseHorizonEvent,
  resetDedupState,
  handlePaymentEvent,
  watchAccount,
  syncWatchedAccounts,
  reconnectDelay,
  scheduleReconnect,
  cancelReconnect,
  shutdown,
  resetListenerState,
  RECONNECT_BASE_MS,
  HORIZON_RECONNECT_MAX_MS,
  backfillLedgerRange,
  ledgerFromPagingToken,
  MAX_BACKFILL_LEDGERS,
  HORIZON_RECONNECT_JITTER,
  activeStreams,
  reconnectTimers,
  reconnectAttempts,
};
