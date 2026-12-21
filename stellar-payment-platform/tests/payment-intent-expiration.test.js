'use strict';

const express = require('express');
const request = require('supertest');

const mockPaymentIntent = {
  findUnique: jest.fn(),
  updateMany: jest.fn(),
  create: jest.fn(),
};

const mockPrisma = {
  paymentIntent: mockPaymentIntent,
  $transaction: jest.fn(async (arg) =>
    typeof arg === 'function' ? arg(mockPrisma) : Promise.all(arg)
  ),
};

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: (key) => typeof key === 'string' && /^G[A-Z2-7]{55}$/.test(key),
  },
}));

jest.mock('../prismaClient', () => ({
  prisma: mockPrisma,
}));

const paymentRoutes = require('../src/routes/v1/paymentRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const {
  DEFAULT_PAYMENT_INTENT_TTL_MS,
  resolvePaymentIntentTtlMs,
  isPaymentIntentStale,
  expireStalePaymentIntents,
  isValidTransition,
} = require('../src/services/paymentIntentStateMachine');

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/v1', paymentRoutes(null));
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('Stale payment intent expiration (#234)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('resolvePaymentIntentTtlMs and transition rules', () => {
    it('reads PAYMENT_INTENT_TTL_MS, PAYMENT_INTENT_TTL_SECONDS, and falls back to default', () => {
      expect(resolvePaymentIntentTtlMs({})).toBe(DEFAULT_PAYMENT_INTENT_TTL_MS);
      expect(resolvePaymentIntentTtlMs({ PAYMENT_INTENT_TTL_MS: '60000' })).toBe(60000);
      expect(resolvePaymentIntentTtlMs({ PAYMENT_INTENT_TTL_SECONDS: '120' })).toBe(120000);
      expect(resolvePaymentIntentTtlMs({ PAYMENT_INTENT_TTL_MS: '-10' })).toBe(
        DEFAULT_PAYMENT_INTENT_TTL_MS
      );
      expect(resolvePaymentIntentTtlMs({ PAYMENT_INTENT_TTL_SECONDS: 'abc' })).toBe(
        DEFAULT_PAYMENT_INTENT_TTL_MS
      );
    });

    it('treats EXPIRED as a terminal state reachable only from PENDING', () => {
      expect(isValidTransition('PENDING', 'EXPIRED')).toBe(true);
      expect(isValidTransition('PROCESSING', 'EXPIRED')).toBe(false);
      expect(isValidTransition('COMPLETED', 'EXPIRED')).toBe(false);
      expect(isValidTransition('EXPIRED', 'PROCESSING')).toBe(false);
      expect(isValidTransition('EXPIRED', 'COMPLETED')).toBe(false);
    });
  });

  describe('isPaymentIntentStale', () => {
    const now = new Date('2026-12-20T12:00:00.000Z');

    it('identifies stale pending intents and ignores fresh or non-pending intents', () => {
      expect(
        isPaymentIntentStale(
          { status: 'pending', createdAt: new Date('2026-12-20T11:44:59.000Z') },
          { ttlMs: 15 * 60 * 1000, now }
        )
      ).toBe(true);

      expect(
        isPaymentIntentStale(
          { status: 'PENDING', createdAt: new Date('2026-12-20T11:45:00.000Z') },
          { ttlMs: 15 * 60 * 1000, now }
        )
      ).toBe(true);

      expect(
        isPaymentIntentStale(
          { status: 'PENDING', createdAt: new Date('2026-12-20T11:50:00.000Z') },
          { ttlMs: 15 * 60 * 1000, now }
        )
      ).toBe(false);

      expect(
        isPaymentIntentStale(
          { status: 'PROCESSING', createdAt: new Date('2026-12-20T10:00:00.000Z') },
          { ttlMs: 15 * 60 * 1000, now }
        )
      ).toBe(false);
    });
  });

  describe('expireStalePaymentIntents and POST /v1/payments/expire-stale', () => {
    it('atomically expires only stale pending payment intents', async () => {
      const now = new Date('2026-12-20T12:00:00.000Z');
      mockPaymentIntent.updateMany.mockResolvedValueOnce({ count: 3 });

      const summary = await expireStalePaymentIntents(mockPrisma, {
        ttlMs: 300_000,
        now,
      });

      expect(summary).toEqual({
        expiredCount: 3,
        ttlMs: 300_000,
        cutoff: '2026-12-20T11:55:00.000Z',
      });
      expect(mockPaymentIntent.updateMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['PENDING', 'pending'] },
          createdAt: { lte: new Date('2026-12-20T11:55:00.000Z') },
        },
        data: { status: 'EXPIRED' },
      });
    });

    it('exposes POST /v1/payments/expire-stale with optional ttlMs override and validation', async () => {
      const app = buildTestApp();
      mockPaymentIntent.updateMany.mockResolvedValueOnce({ count: 2 });

      const res = await request(app)
        .post('/v1/payments/expire-stale')
        .send({ ttlMs: 60_000 });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.expiredCount).toBe(2);
      expect(res.body.data.ttlMs).toBe(60_000);

      const badRes = await request(app)
        .post('/v1/payments/expire-stale')
        .send({ ttlMs: -5 });
      expect(badRes.status).toBe(422);
    });
  });
});
