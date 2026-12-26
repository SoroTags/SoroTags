'use strict';

const mockStreamHandlers = new Map();
const mockDispatchPaymentWebhooks = jest.fn().mockResolvedValue(undefined);

jest.mock('redis', () => ({ createClient: jest.fn(() => null) }));
jest.mock('../prismaClient', () => ({
  prisma: {
    user: { findMany: jest.fn().mockResolvedValue([]) },
    $disconnect: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../src/db', () => ({
  poolGet: jest.fn(),
  poolRun: jest.fn(),
}));
jest.mock('../src/webhookWorker', () => ({
  dispatchPaymentWebhooks: (...args) => mockDispatchPaymentWebhooks(...args),
  startWebhookWorker: jest.fn(),
  closeWebhookQueue: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/stellarService', () => ({
  horizon: {
    ledgers: () => ({ latest: () => ({ call: jest.fn().mockResolvedValue({}) }) }),
    payments: () => ({
      forAccount: (accountId) => ({
        cursor: () => ({
          stream: (handlers) => {
            mockStreamHandlers.set(accountId, handlers);
            return jest.fn();
          },
        }),
      }),
    }),
  },
  createBreaker: (fn) => ({ fire: fn }),
}));

const {
  buildEventDedupKey,
  claimHorizonEvent,
  releaseHorizonEvent,
  resetDedupState,
  handlePaymentEvent,
  watchAccount,
} = require('../horizonListener');

const SAMPLE_TX_HASH = 'A1B2C3D4E5F600112233445566778899AABBCCDDEEFF00112233445566778899';

const makePayment = (overrides = {}) => ({
  id: '123456789',
  paging_token: '123456789',
  type: 'payment',
  type_i: 1,
  transaction_successful: true,
  transaction_hash: SAMPLE_TX_HASH,
  ledger: 500001,
  from: 'GA_SENDER_ACCOUNT',
  to: 'GB_RECIPIENT_ACCOUNT',
  amount: '25.0000000',
  asset_type: 'native',
  created_at: '2026-12-22T18:00:00Z',
  ...overrides,
});

describe('horizonListener — event deduplication by network and ledger transaction', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetDedupState();
    mockStreamHandlers.clear();
  });

  test('buildEventDedupKey scopes by normalized network and lowercase transaction hash', () => {
    const testnetKey = buildEventDedupKey(makePayment(), 'TESTNET');
    const publicKey = buildEventDedupKey(makePayment(), ' public ');

    expect(testnetKey).toBe(`horizon:event:testnet:${SAMPLE_TX_HASH.toLowerCase()}`);
    expect(publicKey).toBe(`horizon:event:public:${SAMPLE_TX_HASH.toLowerCase()}`);
    expect(testnetKey).not.toBe(publicKey);
  });

  test('buildEventDedupKey falls back cleanly when transaction_hash is missing', () => {
    expect(
      buildEventDedupKey({ ledger: 42, id: 'op-9' }, 'testnet'),
    ).toBe('horizon:event:testnet:ledger:42:op-9');

    expect(
      buildEventDedupKey({ paging_token: 'pt-77' }, 'public'),
    ).toBe('horizon:event:public:op:pt-77');

    expect(buildEventDedupKey({}, 'testnet')).toBeNull();
    expect(buildEventDedupKey(null, 'testnet')).toBeNull();
  });

  test('deduplicates concurrent events for the same network and ledger transaction across sender and recipient streams', async () => {
    const payment = makePayment();
    const dispatchFn = jest.fn().mockResolvedValue(undefined);

    const [first, second] = await Promise.all([
      handlePaymentEvent(payment, 'GA_SENDER_ACCOUNT', { network: 'testnet', dispatchFn }),
      handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', { network: 'testnet', dispatchFn }),
    ]);

    expect(dispatchFn).toHaveBeenCalledTimes(1);
    expect([first.processed, second.processed].filter(Boolean)).toHaveLength(1);
    expect([first.duplicate, second.duplicate].filter(Boolean)).toHaveLength(1);
  });

  test('isolates deduplication across different Stellar networks for the same transaction hash', async () => {
    const payment = makePayment();
    const dispatchFn = jest.fn().mockResolvedValue(undefined);

    const onTestnet = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'testnet',
      dispatchFn,
    });
    const onPublic = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'public',
      dispatchFn,
    });

    expect(onTestnet.processed).toBe(true);
    expect(onPublic.processed).toBe(true);
    expect(dispatchFn).toHaveBeenCalledTimes(2);
  });

  test('enforces cross-instance deduplication via Redis SET NX EX and falls back on Redis error', async () => {
    const payment = makePayment();
    const redisStore = new Set();
    const fakeRedis = {
      isOpen: true,
      isReady: true,
      set: jest.fn(async (key, _val, opts) => {
        expect(opts).toEqual({ NX: true, EX: 600 });
        if (redisStore.has(key)) return null;
        redisStore.add(key);
        return 'OK';
      }),
      del: jest.fn(async (key) => {
        redisStore.delete(key);
        return 1;
      }),
    };

    const dispatchFn = jest.fn().mockResolvedValue(undefined);

    // Instance 1 claims and dispatches.
    const res1 = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'testnet',
      redis: fakeRedis,
      ttlSec: 600,
      dispatchFn,
    });
    expect(res1).toMatchObject({ processed: true, duplicate: false, source: 'redis' });

    // Simulate restart / second instance with empty in-memory map.
    resetDedupState();

    const res2 = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'testnet',
      redis: fakeRedis,
      ttlSec: 600,
      dispatchFn,
    });
    expect(res2).toMatchObject({ processed: false, duplicate: true, source: 'redis' });
    expect(dispatchFn).toHaveBeenCalledTimes(1);

    // Failing Redis falls back to in-memory dedup without crashing.
    resetDedupState();
    const brokenRedis = {
      isOpen: true,
      isReady: true,
      set: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    const claimA = await claimHorizonEvent(payment, { network: 'testnet', redis: brokenRedis });
    const claimB = await claimHorizonEvent(payment, { network: 'testnet', redis: brokenRedis });
    expect(claimA).toMatchObject({ duplicate: false, source: 'memory' });
    expect(claimB).toMatchObject({ duplicate: true, source: 'memory' });
  });

  test('evicts oldest entries at maxEntries cap and expires entries after TTL', async () => {
    const t0 = 1_700_000_000_000;
    const p1 = makePayment({ transaction_hash: 'tx1' });
    const p2 = makePayment({ transaction_hash: 'tx2' });
    const p3 = makePayment({ transaction_hash: 'tx3' });

    await claimHorizonEvent(p1, { network: 'testnet', redis: null, ttlSec: 60, maxEntries: 2, now: t0 });
    await claimHorizonEvent(p2, { network: 'testnet', redis: null, ttlSec: 60, maxEntries: 2, now: t0 + 1000 });
    // Inserting p3 evicts oldest (p1) when maxEntries = 2.
    await claimHorizonEvent(p3, { network: 'testnet', redis: null, ttlSec: 60, maxEntries: 2, now: t0 + 2000 });

    const p2Again = await claimHorizonEvent(p2, { network: 'testnet', redis: null, ttlSec: 60, maxEntries: 2, now: t0 + 3000 });
    expect(p2Again.duplicate).toBe(true);

    // After TTL expires, p2 is eligible again.
    const p2Expired = await claimHorizonEvent(p2, { network: 'testnet', redis: null, ttlSec: 60, maxEntries: 2, now: t0 + 70_000 });
    expect(p2Expired.duplicate).toBe(false);
  });

  test('ignores non-payment events and unsuccessful ledger transactions', async () => {
    const dispatchFn = jest.fn().mockResolvedValue(undefined);

    const nonPayment = await handlePaymentEvent({ type: 'create_account', type_i: 0 }, 'GA_SENDER_ACCOUNT', { dispatchFn });
    expect(nonPayment).toMatchObject({ processed: false, reason: 'non_payment' });

    const failedTx = await handlePaymentEvent(makePayment({ transaction_successful: false }), 'GB_RECIPIENT_ACCOUNT', { dispatchFn });
    expect(failedTx).toMatchObject({ processed: false, reason: 'failed_transaction' });
    expect(dispatchFn).not.toHaveBeenCalled();
  });

  test('releases dedup claim when webhook dispatch fails so a replay can safely retry', async () => {
    const payment = makePayment({ transaction_hash: 'retryable_tx_1' });
    const fakeRedis = {
      isOpen: true,
      isReady: true,
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };

    const failingDispatch = jest.fn().mockRejectedValueOnce(new Error('DB temporarily unavailable'));
    const firstAttempt = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'testnet',
      redis: fakeRedis,
      dispatchFn: failingDispatch,
    });

    expect(firstAttempt.processed).toBe(false);
    expect(firstAttempt.error).toBeInstanceOf(Error);
    expect(fakeRedis.del).toHaveBeenCalledWith('horizon:event:testnet:retryable_tx_1');

    // Replay succeeds because the failed claim was released.
    const succeedingDispatch = jest.fn().mockResolvedValueOnce(undefined);
    const retryAttempt = await handlePaymentEvent(payment, 'GB_RECIPIENT_ACCOUNT', {
      network: 'testnet',
      redis: fakeRedis,
      dispatchFn: succeedingDispatch,
    });
    expect(retryAttempt.processed).toBe(true);
    expect(succeedingDispatch).toHaveBeenCalledTimes(1);
  });

  test('watchAccount streams for sender and recipient deduplicate the same payment event', async () => {
    watchAccount('GA_STREAM_1', 'now');
    watchAccount('GB_STREAM_2', 'now');

    const payment = makePayment({ transaction_hash: 'stream_dedup_tx_99' });
    mockStreamHandlers.get('GA_STREAM_1').onmessage(payment);
    mockStreamHandlers.get('GB_STREAM_2').onmessage(payment);

    await new Promise((resolve) => setImmediate(resolve));

    expect(mockDispatchPaymentWebhooks).toHaveBeenCalledTimes(1);
    expect(mockDispatchPaymentWebhooks).toHaveBeenCalledWith(
      expect.objectContaining({ payment }),
    );
  });

  test('releaseHorizonEvent is safe with null key', async () => {
    await expect(releaseHorizonEvent(null)).resolves.toBeUndefined();
  });
});
