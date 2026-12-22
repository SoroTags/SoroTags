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
const { poolGet, poolRun } = require('./src/db');
const {
  dispatchPaymentWebhooks,
  startWebhookWorker,
  closeWebhookQueue,
} = require('./src/webhookWorker');
const {
  horizon,
  createBreaker,
} = require('./src/services/stellarService');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const NETWORK = process.env.HORIZON_NETWORK || 'testnet';

const HORIZON_URLS = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

const HORIZON_URL = HORIZON_URLS[NETWORK] || HORIZON_URLS.testnet;
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS, 10) || 60000;

// Reconnect backoff: base 1s, doubling per attempt, capped at this value.
const HORIZON_RECONNECT_MAX_MS =
  parseInt(process.env.HORIZON_RECONNECT_MAX_MS, 10) || 60000;
const RECONNECT_BASE_MS = 1000;

// Event deduplication: prevents duplicate webhook/payment processing when
// multiple watched accounts observe the same ledger transaction (e.g. sender
// and recipient both registered) or when streams replay events after reconnect.
const parsePositiveInt = (raw, fallback) => {
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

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
 * Compute the reconnect delay for a given (zero-based) attempt number:
 * min(1000 * 2^attempt, HORIZON_RECONNECT_MAX_MS).
 *
 * @param {number} attempt
 * @returns {number} delay in milliseconds
 */
const reconnectDelay = (attempt) => {
  const exp = RECONNECT_BASE_MS * Math.pow(2, Math.max(0, attempt));
  return Math.min(exp, HORIZON_RECONNECT_MAX_MS);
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
    `[${timestamp()}] 🔄 Reconnect attempt ${attempt + 1} for ${accountId} in ${delay}ms`,
  );

  const timer = setTimeout(async () => {
    reconnectTimers.delete(accountId);
    if (shuttingDown) return;

    try {
      const cursor = await loadCursor();
      reconnectAttempts.set(accountId, attempt + 1);
      watchAccount(accountId, cursor);
    } catch (err) {
      // Never let a reconnect failure crash the process.
      logger.error(
        { err },
        `[${timestamp()}] ❌ Reconnect failed for ${accountId}; retrying`,
      );
      scheduleReconnect(accountId);
    }
  }, delay);

  // Don't keep the event loop alive solely for a pending reconnect.
  if (typeof timer.unref === 'function') timer.unref();

  reconnectTimers.set(accountId, timer);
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

    activeStreams.delete(accountId);
    scheduleReconnect(accountId);
  };

  let closeStream;
  try {
    closeStream = horizon
      .payments()
      .forAccount(accountId)
      .cursor(startCursor)
      .stream({
        onmessage: (payment) => {
          handlePaymentEvent(payment, accountId).catch((err) =>
            logger.error(
              `[${timestamp()}] ⚠️  Unexpected error handling payment event for ${accountId}:`,
              err?.message || err,
            ),
          );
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

    // Start watching new accounts
    for (const { address } of rows) {
      if (!activeStreams.has(address)) {
        watchAccount(address, cursor);
      }
    }

    // Stop watching removed accounts
    for (const [address, closeFn] of activeStreams) {
      if (!currentAddresses.has(address)) {
        logger.info(`[${timestamp()}] 🛑 Stopped watching removed account ${address}`);
        if (typeof closeFn === 'function') closeFn();
        activeStreams.delete(address);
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
// Graceful Shutdown
// ---------------------------------------------------------------------------
const shutdown = async () => {
  logger.info(`\n[${timestamp()}] Shutting down Horizon listener...`);
  shuttingDown = true;
  for (const [address, timer] of reconnectTimers) {
    clearTimeout(timer);
    logger.info(`  Cancelled pending reconnect for ${address}`);
  }
  reconnectTimers.clear();
  for (const [address, closeFn] of activeStreams) {
    if (typeof closeFn === 'function') closeFn();
    logger.info(`  Closed stream for ${address}`);
  }
  activeStreams.clear();
  await closeWebhookQueue();
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      // best-effort disconnect
    }
  }
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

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

  // Start the durable Redis-backed webhook delivery worker.
  startWebhookWorker({ prisma, poolRunFn: poolRun });

  // Periodically check for newly registered accounts
  setInterval(syncWatchedAccounts, POLL_INTERVAL_MS);
};

if (require.main === module) {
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
  HORIZON_RECONNECT_MAX_MS,
};
