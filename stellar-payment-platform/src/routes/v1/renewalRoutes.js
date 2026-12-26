const express = require('express');
const { prisma } = require('../../../prismaClient');
const { normalizeNameTag } = require('../../utils');
const { ApiError } = require('../../errors');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { idempotencyMiddleware } = require('../../../middleware/idempotency');
const { authenticateUsernameOwner } = require('../../services/ownershipService');
const { ACTIVITY_ACTIONS, recordActivity } = require('../../services/activityService');
const { computeRenewedExpiry } = require('../../services/renewalService');

module.exports = (redisClient) => {
  const router = express.Router();

  /**
   * @openapi
   * /users/{username}/renew:
   *   post:
   *     tags:
   *       - v1
   *     description: Extend the expiry of a tag by one term. Requires a signature over `renew:<username>` from the account owner, passed in X-Stellar-Signature (or the body) with X-Stellar-Signer (or signerAddress).
   *     responses:
   *       200:
   *         description: Tag renewed; returns the new expires_at.
   *       404:
   *         description: Username not found.
   *       409:
   *         description: Tag does not expire, or it changed while renewing; retry.
   */
  router.post(
    '/users/:username/renew',
    idempotencyMiddleware(redisClient),
    asyncHandler(async (req, res, next) => {
      const username = normalizeNameTag(
        typeof req.params.username === 'string' ? req.params.username.trim() : '',
      ).toLowerCase();

      if (!username) {
        return next(new ApiError('INVALID_INPUT', 'Missing username parameter.'));
      }

      const signature = req.get('X-Stellar-Signature') || req.body?.signature;
      const signerAddress = req.get('X-Stellar-Signer') || req.body?.signerAddress;

      await authenticateUsernameOwner({
        username,
        signature,
        signerAddress,
        operation: 'renew',
      });

      const existing = await prisma.user.findFirst({
        where: { username, deletedAt: null },
        select: { username: true, expiresAt: true },
      });

      if (!existing) {
        return next(new ApiError('NOT_FOUND', 'Username not found.'));
      }

      // A tag without an expiry was never on the lifecycle. Renewing it would
      // silently start a clock the owner did not ask for, so refuse.
      if (!existing.expiresAt) {
        return next(new ApiError('CONFLICT', 'This tag does not expire, so there is nothing to renew.'));
      }

      const now = new Date();
      const newExpiresAt = computeRenewedExpiry(existing.expiresAt, now);

      // Compare-and-set on the expiry we read. If a concurrent renewal already
      // moved it, this write matches nothing and the term is not added twice.
      const { count } = await prisma.user.updateMany({
        where: { username, deletedAt: null, expiresAt: existing.expiresAt },
        data: { expiresAt: newExpiresAt },
      });

      if (count !== 1) {
        return next(new ApiError('CONFLICT', 'Tag changed while renewing. Retry the request.'));
      }

      await recordActivity(prisma, {
        username,
        action: ACTIVITY_ACTIONS.USER_RENEWED,
        metadata: {
          previous_expires_at: existing.expiresAt.toISOString(),
          expires_at: newExpiresAt.toISOString(),
        },
        req,
      });

      return res.status(200).json({
        ok: true,
        username,
        renewed: true,
        expires_at: newExpiresAt.toISOString(),
      });
    }),
  );

  return router;
};
