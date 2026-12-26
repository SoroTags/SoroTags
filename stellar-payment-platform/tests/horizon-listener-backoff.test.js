'use strict';

const mockStreamClose = jest.fn();
const mockStream = jest.fn();
const mockCursor = jest.fn(() => ({ stream: mockStream }));
const mockForAccount = jest.fn(() => ({ cursor: mockCursor }));
const mockPayments = jest.fn(() => ({ forAccount: mockForAccount }));
const mockHealthFire = jest.fn().mockResolvedValue({ sequence: 12345 });

const mockPrisma = {
  user: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  $disconnect: jest.fn().mockResolvedValue(undefined),
};

const mockDispatchPaymentWebhooks = jest.fn().mockResolvedValue(undefined);
const mockCloseWebhookQueue = jest.fn().mockResolvedValue(undefined);

jest.mock('../prismaClient', () => ({
  prisma: mockPrisma,
}));

jest.mock('../src/db', () => ({
  poolGet: jest.fn(),
  poolRun: jest.fn(),
}));

jest.mock('../src/webhookWorker', () => ({
  dispatchPaymentWebhooks: (...args) => mockDispatchPaymentWebhooks(...args),
  startWebhookWorker: jest.fn(),
  closeWebhookQueue: () => mockCloseWebhookQueue(),
}));

jest.mock('../src/services/stellarService', () => ({
  horizon: {
    payments: (...args) => mockPayments(...args),
    ledgers: () => ({ latest: () => ({ call: jest.fn().mockResolvedValue({}) }) }),
  },
  createBreaker: () => ({
    fire: (...args) => mockHealthFire(...args),
  }),
}));

jest.mock('../src/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const {
  reconnectDelay,
  scheduleReconnect,
  cancelReconnect,
  watchAccount,
  syncWatchedAccounts,
  shutdown,
  resetListenerState,
  RECONNECT_BASE_MS,
  HORIZON_RECONNECT_MAX_MS,
  HORIZON_RECONNECT_JITTER,
  activeStreams,
  reconnectTimers,
  reconnectAttempts,
} = require('../horizonListener');

const ACCOUNT_A = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const ACCOUNT_B = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

describe('Horizon listener bounded exponential backoff (#267)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    resetListenerState();
    mockStream.mockImplementation(() => mockStreamClose);
    mockHealthFire.mockResolvedValue({ sequence: 12345 });
    mockPrisma.user.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    resetListenerState();
    jest.useRealTimers();
  });

  describe('reconnectDelay', () => {
    test('doubles exponentially and caps at maxMs when jitter is 0', () => {
      const opts = { baseMs: 1000, maxMs: 10000, jitter: 0 };
      expect(reconnectDelay(0, opts)).toBe(1000);
      expect(reconnectDelay(1, opts)).toBe(2000);
      expect(reconnectDelay(2, opts)).toBe(4000);
      expect(reconnectDelay(3, opts)).toBe(8000);
      expect(reconnectDelay(4, opts)).toBe(10000);
      expect(reconnectDelay(50, opts)).toBe(10000);
      expect(reconnectDelay(2000, opts)).toBe(10000);
    });

    test('applies downward jitter strictly bounded within [capped*(1-jitter), capped]', () => {
      const minDelay = reconnectDelay(2, {
        baseMs: 1000,
        maxMs: 60000,
        jitter: 0.25,
        random: () => 0,
      });
      const midDelay = reconnectDelay(2, {
        baseMs: 1000,
        maxMs: 60000,
        jitter: 0.25,
        random: () => 0.5,
      });
      const maxDelay = reconnectDelay(2, {
        baseMs: 1000,
        maxMs: 60000,
        jitter: 0.25,
        random: () => 1,
      });

      expect(minDelay).toBe(3000);
      expect(midDelay).toBe(3500);
      expect(maxDelay).toBe(4000);
    });

    test('never exceeds maxMs even at high attempt counts with jitter', () => {
      for (let attempt = 0; attempt < 25; attempt += 1) {
        const delay = reconnectDelay(attempt);
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(HORIZON_RECONNECT_MAX_MS);
      }
      expect(RECONNECT_BASE_MS).toBeGreaterThan(0);
      expect(HORIZON_RECONNECT_JITTER).toBeGreaterThanOrEqual(0);
      expect(HORIZON_RECONNECT_JITTER).toBeLessThanOrEqual(1);
    });

    test('handles negative or non-finite attempt inputs safely', () => {
      const opts = { baseMs: 1000, maxMs: 60000, jitter: 0 };
      expect(reconnectDelay(-5, opts)).toBe(1000);
      expect(reconnectDelay(Number.NaN, opts)).toBe(1000);
      expect(reconnectDelay(undefined, opts)).toBe(1000);
    });
  });

  describe('stream disconnect, backoff progression, and recovery', () => {
    test('reconnects with increasing bounded delays and resets backoff on payment recovery', async () => {
      const handlers = [];
      mockStream.mockImplementation((opts) => {
        handlers.push(opts);
        return mockStreamClose;
      });

      watchAccount(ACCOUNT_A, 'now');
      expect(activeStreams.has(ACCOUNT_A)).toBe(true);
      expect(handlers).toHaveLength(1);

      // First disconnect -> schedules attempt 1
      handlers[0].onerror(new Error('stream dropped'));
      expect(activeStreams.has(ACCOUNT_A)).toBe(false);
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(true);

      // Duplicate onerror on the same closed stream must not double-schedule
      const firstTimer = reconnectTimers.get(ACCOUNT_A);
      handlers[0].onerror(new Error('duplicate error'));
      expect(reconnectTimers.get(ACCOUNT_A)).toBe(firstTimer);

      // Advance timers to fire attempt 1
      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_MS);
      expect(reconnectAttempts.get(ACCOUNT_A)).toBe(1);
      expect(handlers).toHaveLength(2);

      // Second disconnect -> schedules attempt 2
      handlers[1].onerror(new Error('still unreachable'));
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(true);
      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_MS * 2);
      expect(reconnectAttempts.get(ACCOUNT_A)).toBe(2);
      expect(handlers).toHaveLength(3);

      // Stream recovers by delivering a valid payment event
      handlers[2].onmessage({
        type: 'payment',
        from: ACCOUNT_B,
        to: ACCOUNT_A,
        amount: '10.0000000',
        asset_type: 'native',
        transaction_hash: 'tx_recover_1',
        paging_token: 'cursor-101',
        created_at: '2026-12-22T00:00:00Z',
      });

      expect(reconnectAttempts.get(ACCOUNT_A)).toBe(0);
      expect(mockDispatchPaymentWebhooks).toHaveBeenCalledTimes(1);
    });

    test('handles synchronous stream open failures without throwing and schedules reconnect', () => {
      mockStream.mockImplementationOnce(() => {
        throw new Error('ECONNRESET');
      });

      expect(() => watchAccount(ACCOUNT_A, 'now')).not.toThrow();
      expect(activeStreams.has(ACCOUNT_A)).toBe(false);
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(true);
    });

    test('deduplicates scheduleReconnect calls for the same account', () => {
      scheduleReconnect(ACCOUNT_A);
      const timer = reconnectTimers.get(ACCOUNT_A);
      scheduleReconnect(ACCOUNT_A);
      expect(reconnectTimers.get(ACCOUNT_A)).toBe(timer);
      expect(reconnectTimers.size).toBe(1);
    });

    test('cancelReconnect clears pending timer and attempt count', () => {
      scheduleReconnect(ACCOUNT_A);
      reconnectAttempts.set(ACCOUNT_A, 3);

      expect(cancelReconnect(ACCOUNT_A)).toBe(true);
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(false);
      expect(reconnectAttempts.has(ACCOUNT_A)).toBe(false);
      expect(cancelReconnect(ACCOUNT_A)).toBe(false);
    });
  });

  describe('syncWatchedAccounts and shutdown cleanup', () => {
    test('does not bypass an active backoff timer during periodic account sync', async () => {
      mockPrisma.user.findMany.mockResolvedValue([{ address: ACCOUNT_A }]);

      scheduleReconnect(ACCOUNT_A);
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(true);

      await syncWatchedAccounts();

      expect(mockStream).not.toHaveBeenCalled();
      expect(activeStreams.has(ACCOUNT_A)).toBe(false);
      expect(reconnectTimers.has(ACCOUNT_A)).toBe(true);
    });

    test('cancels pending reconnect timers when an account is removed from the registry', async () => {
      scheduleReconnect(ACCOUNT_A);
      reconnectAttempts.set(ACCOUNT_A, 4);
      mockPrisma.user.findMany.mockResolvedValue([{ address: ACCOUNT_B }]);

      await syncWatchedAccounts();

      expect(reconnectTimers.has(ACCOUNT_A)).toBe(false);
      expect(reconnectAttempts.has(ACCOUNT_A)).toBe(false);
      expect(activeStreams.has(ACCOUNT_B)).toBe(true);
    });

    test('shutdown cancels pending reconnects, closes active streams, and blocks new schedules', async () => {
      watchAccount(ACCOUNT_A, 'now');
      scheduleReconnect(ACCOUNT_B);

      await shutdown({ exit: false });

      expect(mockStreamClose).toHaveBeenCalledTimes(1);
      expect(activeStreams.size).toBe(0);
      expect(reconnectTimers.size).toBe(0);
      expect(reconnectAttempts.size).toBe(0);
      expect(mockCloseWebhookQueue).toHaveBeenCalledTimes(1);
      expect(mockPrisma.$disconnect).toHaveBeenCalledTimes(1);

      // No new reconnects or streams may start after shutdown
      scheduleReconnect(ACCOUNT_A);
      watchAccount(ACCOUNT_B, 'now');
      expect(reconnectTimers.size).toBe(0);
      expect(activeStreams.size).toBe(0);
    });
  });
});
