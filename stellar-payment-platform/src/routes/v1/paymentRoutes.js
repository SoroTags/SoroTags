const express = require('express');
const { z } = require('zod');
const { prisma } = require('../../../prismaClient');
const { validateSchema } = require('../../middleware/validateSchema');
const { requireJson } = require('../../middleware/requireJson');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { ApiError } = require('../../errors');
const { paymentIntentSchema, bulkPaymentSchema } = require('../../schemas/paymentSchema');
const { StrKey } = require('@stellar/stellar-sdk');
const { logger } = require('../../logger');
const { idempotencyMiddleware } = require('../../../middleware/idempotency');
const {
  updatePaymentIntentStatus,
  cancelPaymentIntent,
} = require('../../services/paymentIntentStateMachine');

const paymentIntentIdParamsSchema = z.object({
  id: z.string().trim().min(1, 'Payment intent id is required').max(128),
});

const cancelPaymentIntentBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .optional();

module.exports = (redisClient) => {
  const router = express.Router();
  
  // ── Idempotency protection for payment intent creation (POST /payments, POST /payments/bulk).
  // Supports Idempotency-Key and X-Idempotency-Key; identical retries within 24h replay the
  // original 201 response while payload mismatches return 409 CONFLICT. ──
  router.use(idempotencyMiddleware(redisClient));

  const createSingleIntentHandler = asyncHandler(async (req, res, next) => {
    const intent = req.body;
    if (!StrKey.isValidEd25519PublicKey(intent.from)) {
      const err = new Error("Invalid Stellar public key for 'from'");
      err.statusCode = 400;
      throw err;
    }
    if (!StrKey.isValidEd25519PublicKey(intent.to)) {
      const err = new Error("Invalid Stellar public key for 'to'");
      err.statusCode = 400;
      throw err;
    }

    try {
      const created = await prisma.paymentIntent.create({
        data: {
          externalId: intent.external_id,
          from: intent.from,
          to: intent.to,
          amount: intent.amount,
          asset: intent.asset,
          memoType: intent.memo_type,
          memo: intent.memo,
          metadata: intent.metadata,
        },
      });
      return res.status(201).json({
        ok: true,
        data: {
          id: created.id,
          external_id: created.externalId,
          status: created.status,
        },
      });
    } catch (error) {
      logger.error('Payment intent registration failed:', error);
      const dbErr = new Error('Failed to register payment intent');
      dbErr.statusCode = 500;
      return next(dbErr);
    }
  });

  /**
   * @openapi
   * /payments:
   *   post:
   *     tags:
   *       - v1
   *     summary: Create a payment intent with optional Idempotency-Key protection
   *     responses:
   *       201:
   *         description: Payment intent created
   *       409:
   *         description: Idempotency key reused with a different payload
   */
  router.post(
    '/payments',
    requireJson,
    validateSchema({ body: paymentIntentSchema }),
    createSingleIntentHandler,
  );
  router.post(
    '/payment-intents',
    requireJson,
    validateSchema({ body: paymentIntentSchema }),
    createSingleIntentHandler,
  );

  // POST /payments/bulk

/**
 * @openapi
 * /payments/bulk:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /payments/bulk
 *     responses:
 *       200:
 *         description: Success
 */
  router.post('/payments/bulk', requireJson, validateSchema({ body: bulkPaymentSchema }), asyncHandler(async (req, res, next) => {
  const intents = req.body;

  // Additional per-item validation that requires runtime logic
  for (const idx in intents) {
    const intent = intents[idx];
    if (!StrKey.isValidEd25519PublicKey(intent.from)) {
      const err = new Error(`Invalid Stellar public key for 'from' at index ${idx}`);
      err.statusCode = 400;
      throw err;
    }
    if (!StrKey.isValidEd25519PublicKey(intent.to)) {
      const err = new Error(`Invalid Stellar public key for 'to' at index ${idx}`);
      err.statusCode = 400;
      throw err;
    }
  }

  try {
    const createOps = intents.map((intent) => prisma.paymentIntent.create({
      data: {
        externalId: intent.external_id,
        from: intent.from,
        to: intent.to,
        amount: intent.amount,
        asset: intent.asset,
        memoType: intent.memo_type,
        memo: intent.memo,
        metadata: intent.metadata,
      },
    }));

    const created = await prisma.$transaction(createOps);

    return res.status(201).json({ ok: true, count: created.length, data: created.map((c) => ({ id: c.id, external_id: c.externalId })) });
  } catch (error) {
    logger.error('Bulk payment registration failed:', error);
    const dbErr = new Error('Failed to register payment intents');
    dbErr.statusCode = 500;
    return next(dbErr);
  }
}));

  const getPaymentIntentHandler = asyncHandler(async (req, res, next) => {
    const params = paymentIntentIdParamsSchema.safeParse(req.params);
    if (!params.success) {
      return next(new ApiError('INVALID_INPUT', params.error.issues[0].message));
    }
    const { id } = params.data;
    const intent = await prisma.paymentIntent.findUnique({ where: { id } });
    if (!intent) {
      return next(new ApiError('NOT_FOUND', `Payment intent ${id} not found`));
    }
    return res.status(200).json({
      ok: true,
      data: {
        id: intent.id,
        external_id: intent.externalId,
        from: intent.from,
        to: intent.to,
        amount: intent.amount,
        asset: intent.asset,
        memo_type: intent.memoType,
        memo: intent.memo,
        metadata: intent.metadata,
        status: intent.status,
        created_at: intent.createdAt,
      },
    });
  });

  /**
   * @openapi
   * /payments/{id}:
   *   get:
   *     tags:
   *       - v1
   *     summary: Retrieve a payment intent by id
   *     description: Returns the payment intent identified by the path id. Returns 404 if no payment intent exists with that id.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Payment intent found
   *       400:
   *         description: Invalid payment intent id
   *       404:
   *         description: Payment intent not found
   */
  router.get('/payments/:id', getPaymentIntentHandler);
  router.get('/payment-intents/:id', getPaymentIntentHandler);

  const cancelHandler = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const reason = req.body && typeof req.body === 'object' ? req.body.reason : undefined;
    const cancelled = await cancelPaymentIntent(prisma, { id, reason });
    return res.status(200).json({
      ok: true,
      data: cancelled,
    });
  });

  /**
   * @openapi
   * /payments/{id}/cancel:
   *   post:
   *     tags:
   *       - v1
   *     summary: Cancel an eligible pending payment intent
   *     description: Transitions a PENDING payment intent to CANCELLED atomically. Returns 404 if not found or 409 if the intent is no longer cancellable.
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Payment intent cancelled
   *       404:
   *         description: Payment intent not found
   *       409:
   *         description: Payment intent is not in a cancellable status
   */
  router.post(
    '/payments/:id/cancel',
    validateSchema({
      params: paymentIntentIdParamsSchema,
      body: cancelPaymentIntentBodySchema,
    }),
    cancelHandler,
  );

  router.post(
    '/payment-intents/:id/cancel',
    validateSchema({
      params: paymentIntentIdParamsSchema,
      body: cancelPaymentIntentBodySchema,
    }),
    cancelHandler,
  );

  return router;
};
