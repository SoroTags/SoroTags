'use strict';

const express = require('express');
const request = require('supertest');

const mockPaymentIntent = {
  findUnique: jest.fn(),
  updateMany: jest.fn(),
  create: jest.fn(),
};

const mockOutboxEvent = {
  create: jest.fn(),
};

const mockPrisma = {
  paymentIntent: mockPaymentIntent,
  outboxEvent: mockOutboxEvent,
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
  isCancellableStatus,
  cancelPaymentIntent,
} = require('../src/services/paymentIntentStateMachine');

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/v1', paymentRoutes(null));
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('Payment intent cancellation (#235)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('isCancellableStatus', () => {
    it('allows only PENDING (case-insensitive) and rejects all other statuses', () => {
      expect(isCancellableStatus('PENDING')).toBe(true);
      expect(isCancellableStatus('pending')).toBe(true);
      expect(isCancellableStatus('PROCESSING')).toBe(false);
      expect(isCancellableStatus('COMPLETED')).toBe(false);
      expect(isCancellableStatus('FAILED')).toBe(false);
      expect(isCancellableStatus('CANCELLED')).toBe(false);
      expect(isCancellableStatus(null)).toBe(false);
    });
  });

  describe('POST /v1/payments/:id/cancel and /v1/payment-intents/:id/cancel', () => {
    it('cancels an eligible pending payment intent and records optional cancellation reason', async () => {
      const app = buildTestApp();
      mockPaymentIntent.findUnique
        .mockResolvedValueOnce({
          id: 'pi_100',
          status: 'pending',
          metadata: { orderId: 'ord-1' },
        })
        .mockResolvedValueOnce({
          id: 'pi_100',
          status: 'CANCELLED',
          metadata: {
            orderId: 'ord-1',
            cancellationReason: 'Customer requested cancellation',
          },
        });
      mockPaymentIntent.updateMany.mockResolvedValueOnce({ count: 1 });

      const res = await request(app)
        .post('/v1/payments/pi_100/cancel')
        .send({ reason: 'Customer requested cancellation' });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.status).toBe('CANCELLED');
      expect(mockPaymentIntent.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pi_100', status: 'pending' },
          data: expect.objectContaining({
            status: 'CANCELLED',
            metadata: expect.objectContaining({
              orderId: 'ord-1',
              cancellationReason: 'Customer requested cancellation',
            }),
          }),
        })
      );
    });

    it('supports the /v1/payment-intents/:id/cancel alias without a body', async () => {
      const app = buildTestApp();
      mockPaymentIntent.findUnique
        .mockResolvedValueOnce({ id: 'pi_101', status: 'PENDING', metadata: null })
        .mockResolvedValueOnce({ id: 'pi_101', status: 'CANCELLED', metadata: null });
      mockPaymentIntent.updateMany.mockResolvedValueOnce({ count: 1 });

      const res = await request(app).post('/v1/payment-intents/pi_101/cancel').send({});

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('CANCELLED');
    });

    it('returns 404 when the payment intent does not exist', async () => {
      const app = buildTestApp();
      mockPaymentIntent.findUnique.mockResolvedValueOnce(null);

      const res = await request(app).post('/v1/payments/pi_missing/cancel').send({});

      expect(res.status).toBe(404);
      expect(mockPaymentIntent.updateMany).not.toHaveBeenCalled();
    });

    it.each(['PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED'])(
      'returns 409 CONFLICT when cancelling a %s payment intent without mutating DB',
      async (status) => {
        const app = buildTestApp();
        mockPaymentIntent.findUnique.mockResolvedValueOnce({
          id: 'pi_locked',
          status,
          metadata: null,
        });

        const res = await request(app).post('/v1/payments/pi_locked/cancel').send({});

        expect(res.status).toBe(409);
        expect(mockPaymentIntent.updateMany).not.toHaveBeenCalled();
      }
    );

    it('returns 409 CONFLICT when another writer modifies the intent concurrently', async () => {
      const app = buildTestApp();
      mockPaymentIntent.findUnique.mockResolvedValueOnce({
        id: 'pi_race',
        status: 'PENDING',
        metadata: null,
      });
      mockPaymentIntent.updateMany.mockResolvedValueOnce({ count: 0 });

      const res = await request(app).post('/v1/payments/pi_race/cancel').send({});

      expect(res.status).toBe(409);
      expect(mockPaymentIntent.updateMany).toHaveBeenCalledTimes(1);
    });

    it('rejects oversized cancellation reason with 422', async () => {
      const app = buildTestApp();
      const res = await request(app)
        .post('/v1/payments/pi_100/cancel')
        .send({ reason: 'x'.repeat(501) });

      expect(res.status).toBe(422);
      expect(mockPaymentIntent.findUnique).not.toHaveBeenCalled();
    });

    it('cancelPaymentIntent helper rejects non-cancellable intents directly', async () => {
      mockPaymentIntent.findUnique.mockResolvedValueOnce({
        id: 'pi_done',
        status: 'COMPLETED',
        metadata: null,
      });
      await expect(cancelPaymentIntent(mockPrisma, { id: 'pi_done' })).rejects.toThrow(
        /cannot be cancelled/
      );
    });
  });
});
