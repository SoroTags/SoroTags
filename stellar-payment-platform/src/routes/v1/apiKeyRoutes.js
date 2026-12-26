const express = require('express');
const crypto = require('crypto');
const { validateSchema } = require('../../middleware/validateSchema');
const { ApiError } = require('../../errors');
const { requireJson } = require('../../middleware/requireJson');
const { createApiKeyBodySchema, revokeApiKeyBodySchema, rotateApiKeyBodySchema } = require('../../schemas');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { requireAuth } = require('../../utils/jwt');
const { truncateKey } = require('../../utils');

module.exports = (redisClient) => {
  const router = express.Router();
  const { logger } = require('../../logger');
  const { prisma } = require('../../../prismaClient');

  const KEY_PREFIX = 'sk_live_';
  const GRACE_PERIOD_MS = 60 * 60 * 1000; // 1 hour default

  const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

  // SECURITY: API key hash comparisons must ALWAYS use crypto.timingSafeEqual
  // (never `===` or string equality) to avoid timing attacks that could
  // recover the hash character by character. Returns false on length mismatch
  // instead of throwing.
  const safeCompareHash = (incomingHash, storedHash) => {
    if (typeof incomingHash !== 'string' || typeof storedHash !== 'string') {
      return false;
    }
    const incoming = Buffer.from(incomingHash, 'hex');
    const stored = Buffer.from(storedHash, 'hex');
    if (incoming.length !== stored.length) {
      return false;
    }
    return crypto.timingSafeEqual(incoming, stored);
  };

  // Records an API-key lifecycle event (created / rotated / revoked) in the
  // audit_logs table. Only metadata is stored: never the raw key or its hash.
  // Best-effort by design, matching src/middleware/auditLog.js: a failed audit
  // write is logged but must not turn a completed key operation into an error.
  const recordApiKeyAudit = async (req, { action, statusCode, details }) => {
    try {
      const userId = req.user?.sub ?? req.user?.id ?? 'anonymous';
      await prisma.auditLog.create({
        data: {
          action,
          method: req.method,
          path: req.originalUrl.split('?')[0],
          userId: String(userId),
          ipAddress: req.ip || req.socket?.remoteAddress || 'unknown',
          userAgent: req.headers['user-agent'] || null,
          statusCode,
          payload: JSON.stringify(details),
        },
      });
    } catch (err) {
      logger.error(`[Correlation ID: ${req.correlationId}] Failed to persist ${action} audit event`, err);
    }
  };

  // Middleware: require a valid API key in the request
  const requireApiKey = asyncHandler(async (req, res, next) => {
    const authHeader = req.headers.authorization;
    const apiKey = req.headers['x-api-key'];

    let token = apiKey;
    if (!token && authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7);
    }

    if (!token) {
      return next(new ApiError('UNAUTHENTICATED', 'API key required. Provide via X-Api-Key header or Authorization: Bearer <key>'));
    }

    const keyHash = hashKey(token);
    const record = await prisma.apiKey.findUnique({ where: { keyHash } });

    if (!record || !safeCompareHash(keyHash, record.keyHash)) {
      logger.warn({ apiKey: truncateKey(token) }, 'API key authentication failed: invalid key');
      return next(new ApiError('UNAUTHENTICATED', 'Invalid API key'));
    }

    if (record.revokedAt) {
      logger.warn({ apiKey: truncateKey(token) }, 'API key authentication failed: key revoked');
      return next(new ApiError('UNAUTHENTICATED', 'API key has been revoked'));
    }

    if (record.expiresAt && record.expiresAt < new Date()) {
      logger.warn({ apiKey: truncateKey(token) }, 'API key authentication failed: key expired');
      return next(new ApiError('UNAUTHENTICATED', 'API key has expired'));
    }

    // Record lastUsedAt (fire-and-forget so auth latency is unaffected).
    // A failed write must not fail the request, but it must not be silent either.
    prisma.apiKey.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
      .catch((err) => {
        logger.error({ apiKeyId: record.id, err: err && err.message }, 'Failed to record API key lastUsedAt');
      });

    req.apiKeyRecord = record;
    next();
  });

  // POST /auth/api-keys
  // Generate a new API key
  
/**
 * @openapi
 * /:
 *   post:
 *     tags:
 *       - v1
 *     description: >-
 *       Create an API key. Optional `expires_in_hours` (integer, 1-8760) sets
 *       when the key expires; omit it for a key that never expires. Expired
 *       keys are rejected with UNAUTHENTICATED.
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         $ref: '#/components/responses/TokenRejected'
 */
router.post('/', requireAuth, requireJson, validateSchema({ body: createApiKeyBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const { name, owner_id, scopes: scopesStr, expires_in_hours, rate_limit_per_minute } = req.body;

      const scopes = scopesStr.split(',').map((s) => s.trim()).filter(Boolean);
      const rawKey = KEY_PREFIX + crypto.randomBytes(32).toString('hex');
      const keyHash = hashKey(rawKey);
      const keyPrefix = rawKey.slice(0, 12);

      const expiresAt = expires_in_hours
        ? new Date(Date.now() + expires_in_hours * 60 * 60 * 1000)
        : null;

      const record = await prisma.apiKey.create({
        data: {
          name,
          ownerId: owner_id,
          keyHash,
          keyPrefix,
          scopes: scopes.length > 0 ? scopes : ['read', 'write'],
          expiresAt,
          rateLimit: rate_limit_per_minute ?? null,
        },
      });

      logger.info(`[Correlation ID: ${req.correlationId}] API key created: ${record.id} for owner ${owner_id}`);
      await recordApiKeyAudit(req, {
        action: 'API_KEY_CREATED',
        statusCode: 201,
        details: { apiKeyId: record.id, ownerId: owner_id, name: record.name, scopes: record.scopes, expiresAt: record.expiresAt },
      });

      return res.status(201).json({
        success: true,
        data: {
          id: record.id,
          name: record.name,
          key: rawKey,
          key_prefix: record.keyPrefix,
          owner_id: record.ownerId,
          scopes: record.scopes,
          expires_at: record.expiresAt,
          rate_limit_per_minute: record.rateLimit,
          created_at: record.createdAt,
        },
        message: 'Save this API key securely. It will not be shown again.',
      });
    } catch (err) {
      return next(err);
    }
  }));

  // GET /auth/api-keys
  // List API keys for an owner
  
/**
 * @openapi
 * /:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         $ref: '#/components/responses/TokenRejected'
 */
router.get('/', requireAuth, asyncHandler(async (req, res, next) => {
    try {
      const ownerId = req.query.owner_id;
      if (!ownerId) {
        return next(new ApiError('INVALID_INPUT', 'owner_id query parameter is required'));
      }

      const keys = await prisma.apiKey.findMany({
        where: { ownerId },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          name: true,
          keyPrefix: true,
          ownerId: true,
          scopes: true,
          expiresAt: true,
          revokedAt: true,
          revokedBy: true,
          lastUsedAt: true,
          rateLimit: true,
          createdAt: true,
        },
      });

      return res.json({ success: true, data: keys });
    } catch (err) {
      return next(err);
    }
  }));

  // POST /auth/api-keys/:id/revoke
  // Revoke a specific API key
  
/**
 * @openapi
 * /:id/revoke:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /:id/revoke
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         $ref: '#/components/responses/TokenRejected'
 */
router.post('/:id/revoke', requireAuth, requireJson, validateSchema({ body: revokeApiKeyBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const { id } = req.params;
      const { revoked_by } = req.body;

      const record = await prisma.apiKey.findUnique({ where: { id } });

      if (!record) {
        return next(new ApiError('NOT_FOUND', 'API key not found'));
      }

      if (record.revokedAt) {
        return next(new ApiError('CONFLICT', 'API key is already revoked'));
      }

      const updated = await prisma.apiKey.update({
        where: { id },
        data: {
          revokedAt: new Date(),
          revokedBy: revoked_by,
        },
      });

      logger.info(`[Correlation ID: ${req.correlationId}] API key revoked: ${id} by ${revoked_by}`);
      await recordApiKeyAudit(req, {
        action: 'API_KEY_REVOKED',
        statusCode: 200,
        details: { apiKeyId: id, ownerId: record.ownerId, revokedBy: revoked_by },
      });

      return res.json({
        success: true,
        data: {
          id: updated.id,
          name: updated.name,
          revoked_at: updated.revokedAt,
          revoked_by: updated.revokedBy,
        },
      });
    } catch (err) {
      return next(err);
    }
  }));

  // POST /auth/api-keys/:id/rotate
  // Rotate an API key: generate new key; old key expires at the end of a bounded grace period
  
/**
 * @openapi
 * /:id/rotate:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /:id/rotate
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         $ref: '#/components/responses/TokenRejected'
 */
router.post('/:id/rotate', requireAuth, requireJson, validateSchema({ body: rotateApiKeyBodySchema }), asyncHandler(async (req, res, next) => {
    try {
      const { id } = req.params;
      const { name, grace_period_hours = 1 } = req.body;

      const oldRecord = await prisma.apiKey.findUnique({ where: { id } });

      if (!oldRecord) {
        return next(new ApiError('NOT_FOUND', 'API key not found'));
      }

      if (oldRecord.revokedAt) {
        return next(new ApiError('CONFLICT', 'API key is already revoked'));
      }

      // An expired key must not be rotated: the replacement would inherit the
      // already-past expiresAt and be unusable from the moment it is issued.
      if (oldRecord.expiresAt && oldRecord.expiresAt <= new Date()) {
        return next(new ApiError('CONFLICT', 'API key has expired and cannot be rotated'));
      }

      // A key already rotated out is still active during its overlap window.
      // Rotating it again would copy its shortened expiry onto the new key.
      if (oldRecord.revokedBy === 'rotation') {
        return next(new ApiError('CONFLICT', 'API key has already been rotated'));
      }

      // Generate new key
      const rawKey = KEY_PREFIX + crypto.randomBytes(32).toString('hex');
      const keyHash = hashKey(rawKey);
      const keyPrefix = rawKey.slice(0, 12);

      // Old key stays valid for a bounded overlap window: its expiresAt is set to the
      // end of the grace period (never later than its existing expiry). requireApiKey
      // rejects it once that time passes. Not revokedAt, which would cut it off now.
      const requestedGraceEnd = new Date(Date.now() + grace_period_hours * 60 * 60 * 1000);
      const graceExpiresAt = oldRecord.expiresAt && oldRecord.expiresAt < requestedGraceEnd
        ? oldRecord.expiresAt
        : requestedGraceEnd;

      // Known limitation: two concurrent rotations of the same key can both pass the
      // checks above. Making this atomic needs an interactive transaction.
      const [newRecord] = await prisma.$transaction([
        prisma.apiKey.create({
          data: {
            name: name || oldRecord.name,
            ownerId: oldRecord.ownerId,
            keyHash,
            keyPrefix,
            scopes: oldRecord.scopes,
            expiresAt: oldRecord.expiresAt,
            rateLimit: oldRecord.rateLimit,
          },
        }),
        prisma.apiKey.update({
          where: { id },
          data: {
            expiresAt: graceExpiresAt,
            revokedBy: 'rotation',
          },
        }),
      ]);

      logger.info(`[Correlation ID: ${req.correlationId}] API key rotated: ${id} -> ${newRecord.id} (grace period: ${grace_period_hours}h)`);
      await recordApiKeyAudit(req, {
        action: 'API_KEY_ROTATED',
        statusCode: 201,
        details: {
          oldApiKeyId: id,
          newApiKeyId: newRecord.id,
          ownerId: oldRecord.ownerId,
          gracePeriodHours: grace_period_hours,
          oldKeyGraceExpiresAt: graceExpiresAt,
        },
      });

      return res.status(201).json({
        success: true,
        data: {
          new_key: {
            id: newRecord.id,
            name: newRecord.name,
            key: rawKey,
            key_prefix: newRecord.keyPrefix,
            owner_id: newRecord.ownerId,
            scopes: newRecord.scopes,
            expires_at: newRecord.expiresAt,
            rate_limit_per_minute: newRecord.rateLimit,
            created_at: newRecord.createdAt,
          },
          old_key: {
            id: oldRecord.id,
            grace_period_expires_at: graceExpiresAt,
          },
        },
        message: 'New API key created. Old key will remain active during the grace period.',
      });
    } catch (err) {
      return next(err);
    }
  }));

  return router;
};
