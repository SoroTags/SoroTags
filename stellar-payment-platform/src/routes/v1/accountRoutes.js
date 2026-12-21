const express = require('express');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { requireAuth } = require('../../utils/jwt');
const { ApiError } = require('../../errors');

/**
 * Self-service account deletion lifecycle.
 *
 * DELETE /account
 *
 * Soft-deletes every username owned by the authenticated Stellar address
 * (sets `deletedAt`), which removes the account from federation lookups and
 * stops webhook delivery. The operation is idempotent: a second call for an
 * already-deleted account returns 200 with `alreadyDeleted: true` and performs
 * no further writes, so no duplicate or partial state transitions occur.
 *
 * No on-chain (Soroban) action is taken: the Stellar account and its funds
 * remain under the owner's keys; only the platform-side registry record is
 * retired.
 */
module.exports = () => {
  const router = express.Router();
  const { prisma } = require('../../../prismaClient');

  router.delete(
    '/',
    requireAuth,
    asyncHandler(async (req, res) => {
      const address = req.user && (req.user.address || req.user.sub);
      if (!address) {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Token does not identify an account.');
      }

      const deletedAt = new Date();

      const result = await prisma.$transaction(async (tx) => {
        const active = await tx.user.findMany({
          where: { address, deletedAt: null },
          select: { username: true },
        });

        if (active.length === 0) {
          const existing = await tx.user.count({ where: { address } });
          return { deleted: 0, alreadyDeleted: existing > 0 };
        }

        const usernames = active.map((u) => u.username);

        await tx.user.updateMany({
          where: { address, deletedAt: null },
          data: { deletedAt },
        });

        // Retire webhooks for the deleted usernames so no further deliveries
        // are attempted for a retired account.
        await tx.webhook.deleteMany({ where: { username: { in: usernames } } });

        return { deleted: usernames.length, alreadyDeleted: false };
      });

      return res.status(200).json({
        address,
        deletedUsernames: result.deleted,
        alreadyDeleted: result.alreadyDeleted,
        deletedAt: result.deleted ? deletedAt.toISOString() : null,
      });
    }),
  );

  return router;
};
