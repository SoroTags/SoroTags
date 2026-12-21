const express = require('express');
const xss = require('xss');
const { z } = require('zod');
const { validateSchema } = require('../../middleware/validateSchema');
const { ApiError } = require('../../errors');
const { requireJson } = require('../../middleware/requireJson');
const { verifyEmailBodySchema, verifyEmailConfirmBodySchema } = require('../../schemas');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { signToken } = require('../../utils/jwt');
const {
  createSingleUseChallengeStore,
  issueSingleUseChallenge,
  verifyAndConsumeChallenge,
} = require('../../services/walletChallengeLifecycle');

const walletChallengeBodySchema = z.object({
  address: z.string().trim().min(1, 'Stellar wallet address is required').max(128),
});

const walletVerifyBodySchema = z.object({
  address: z.string().trim().min(1).max(128),
  nonce: z.string().trim().min(16).max(128),
  signature: z.string().trim().min(1).max(512),
});

module.exports = (redisClient) => {
  const router = express.Router();
  const { logger } = require('../../logger');
  const walletChallengeStore = createSingleUseChallengeStore(redisClient);

  const makeKey = (email) => `email_verification:${email.toLowerCase()}`;

  // Redis holds the OTPs, so an unconfigured client is reported before the
  // payload is inspected.
  const requireRedis = (req, res, next) => {
    if (!redisClient) {
      return next(new ApiError('SERVICE_UNAVAILABLE', 'Redis is not configured'));
    }
    return next();
  };

  // POST /auth/verify-email
  // Body: { email }
  
/**
 * @openapi
 * /verify-email:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /verify-email
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/verify-email', requireRedis, requireJson, validateSchema({ body: verifyEmailBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const safeEmail = xss(req.body.email);

      // Generate 6-digit OTP
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const key = makeKey(safeEmail);

      // Store in Redis with 10 minute TTL
      await redisClient.set(key, otp, { EX: 600 });

      // In production this should send an email. For now log the OTP so devs can test.
      logger.info(`[Correlation ID: ${req.correlationId}] Sent OTP for ${safeEmail}`);
      logger.debug(`[Correlation ID: ${req.correlationId}] OTP for ${safeEmail}: ${otp}`);

      return res.json({ ok: true, method: 'email', message: 'OTP sent' });
    } catch (err) {
      return next(err);
    }
  }));

  // POST /auth/verify-email/confirm
  // Body: { email, code }
  
/**
 * @openapi
 * /verify-email/confirm:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /verify-email/confirm
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/verify-email/confirm', requireRedis, requireJson, validateSchema({ body: verifyEmailConfirmBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const safeEmail = xss(req.body.email);
      const { code } = req.body;

      const key = makeKey(safeEmail);
      const stored = await redisClient.get(key);

      if (!stored) {
        return next(new ApiError('NOT_FOUND', 'Verification code not found or expired'));
      }

      if (stored !== code) {
        return next(new ApiError('INVALID_INPUT', 'Invalid verification code'));
      }

      // On success, remove key
      await redisClient.del(key);

      // Issue a signed RS256 JWT so the caller can authenticate subsequent requests.
      let token = null;
      try {
        token = signToken({ sub: safeEmail, email: safeEmail });
      } catch {
        // JWT keys not configured — return verification result without a token.
      }

      return res.json({ ok: true, verified: true, ...(token && { token }) });
    } catch (err) {
      return next(err);
    }
  }));

  /**
   * @openapi
   * /wallet/challenge:
   *   post:
   *     tags:
   *       - v1
   *     summary: Issue a single-use, time-limited wallet authentication challenge
   *     responses:
   *       200:
   *         description: Challenge issued
   */
  router.post(
    '/wallet/challenge',
    requireJson,
    validateSchema({ body: walletChallengeBodySchema }),
    asyncHandler(async (req, res) => {
      const challenge = await issueSingleUseChallenge({
        address: req.body.address,
        store: walletChallengeStore,
      });
      return res.status(200).json({ ok: true, data: challenge });
    }),
  );

  /**
   * @openapi
   * /wallet/verify:
   *   post:
   *     tags:
   *       - v1
   *     summary: Atomically consume and verify a single-use wallet challenge
   *     responses:
   *       200:
   *         description: Challenge verified and consumed
   *       401:
   *         description: Challenge replayed, expired, or signature invalid
   */
  router.post(
    '/wallet/verify',
    requireJson,
    validateSchema({ body: walletVerifyBodySchema }),
    asyncHandler(async (req, res) => {
      const result = await verifyAndConsumeChallenge({
        address: req.body.address,
        nonce: req.body.nonce,
        signature: req.body.signature,
        store: walletChallengeStore,
      });
      return res.status(200).json({ ok: true, ...result });
    }),
  );

  return router;
};
