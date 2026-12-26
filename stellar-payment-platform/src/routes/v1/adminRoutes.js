'use strict';

/**
 * src/routes/v1/adminRoutes.js
 *
 * Admin-only endpoints.  All routes require an API key with the `admin` role:
 *  - the ADMIN_API_KEY value, or
 *  - a stored, active API key whose scopes include `admin`.
 * A valid key without the `admin` scope is rejected with 403.
 *
 * Routes
 *  POST /admin/block          – flag (soft-block) an address
 *  GET  /admin/export         – stream transaction records as CSV or JSON
 *  GET  /admin/stats/routing  – fetch historical payment routing statistics
 *  GET  /admin/audit-logs     – page through the admin audit trail
 */
const crypto = require('crypto');
const express = require('express');
const registerAdminExport = require('./adminExport');
const registerAdminDlqRoutes = require('./adminDlqRoutes');
const registerAdminUserRoutes = require('./adminUserRoutes');
const { invalidateFederationCache } = require('../../federationCache');
const { invalidateStatsCache, getCachedStats, buildRoutingStatsCacheKey } = require('../../cache/statsCache');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { validateSchema } = require('../../middleware/validateSchema');
const {
  adminRoutingStatsQuerySchema,
  adminAuditLogsQuerySchema,
} = require('../../schemas');
const { getRoutingStats } = require('../../services/statsService');
const { auditLogMiddleware } = require('../../middleware/auditLog');
const { idempotencyMiddleware } = require('../../../middleware/idempotency');
const { ACTIVITY_ACTIONS, recordActivity, logMany } = require('../../services/activityService');
const { PRIMARY_USERNAME_ORDER, maskIp } = require('../../utils');
const { paginatedResponse } = require('../../pagination');
const { z } = require('zod');
const { reconcilePaymentIntentsFromChain } = require('../../services/paymentIntentReconciliation');

const reconcilePaymentIntentsBodySchema = z.object({
  start_ledger: z.number().int().positive(),
});


module.exports = (redisClient) => {

  const router = express.Router();

  // ── Intercept mutating admin requests for audit logging ───────────────────
  router.use(auditLogMiddleware);

  // ── Idempotency protection for all mutating admin routes (POST/PUT/DELETE).
  // GET endpoints (export, audit-logs) are ignored by the middleware. ────────
  router.use(idempotencyMiddleware(redisClient));

  const getPrisma = () => {
    return require('../../../prismaClient');
  };

  const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

  // Hashing first gives timingSafeEqual the equal-length buffers it requires.
  const matchesAdminEnvKey = (apiKey) => {
    const adminKey = process.env.ADMIN_API_KEY;
    return Boolean(adminKey) && crypto.timingSafeEqual(sha256(apiKey), sha256(adminKey));
  };

  // Authenticates the key, then checks the `admin` role. Unknown, revoked or
  // expired keys get 401; a valid key without the `admin` scope gets 403.
  // Store errors reach the error handler, so they deny access too.
  const adminAuth = asyncHandler(async (req, res, next) => {
    const apiKey = req.headers['x-api-key'] || req.query.api_key;
    if (typeof apiKey !== 'string' || !apiKey) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing API key' });
    }

    if (matchesAdminEnvKey(apiKey)) {
      return next();
    }

    const { prisma } = getPrisma();
    const record = await prisma.apiKey.findUnique({
      where: { keyHash: sha256(apiKey).toString('hex') },
    });
    if (
      !record ||
      record.revokedAt ||
      (record.expiresAt && record.expiresAt <= new Date())
    ) {
      return res.status(401).json({ error: 'Unauthorized: Invalid or missing API key' });
    }

    if (!record.scopes.includes('admin')) {
      return res.status(403).json({ error: 'Forbidden: admin role required' });
    }

    req.apiKeyRecord = record;
    return next();
  });

  registerAdminExport(router, adminAuth, getPrisma);

  /**
   * @openapi
   * /admin/payment-intents/reconcile:
   *   post:
   *     tags:
   *       - v1
   *     summary: Reconcile payment intents against observed payment_router events
   *     description: >
   *       Fetches `routed` events from the configured payment_router contract starting at
   *       `start_ledger` and completes the single PENDING/PROCESSING intent whose sender,
   *       recipient and amount match each event. Ambiguous or unmatched events are left
   *       untouched. Re-running is safe. Soroban RPC only retains recent ledgers, so
   *       `start_ledger` must fall inside the RPC retention window.
   *     parameters:
   *       - in: header
   *         name: x-api-key
   *         required: true
   *         schema:
   *           type: string
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [start_ledger]
   *             properties:
   *               start_ledger:
   *                 type: integer
   *                 minimum: 1
   *     responses:
   *       200:
   *         description: Reconciliation summary
   *       401:
   *         description: Missing or invalid admin API key
   *       502:
   *         description: Failed to fetch contract events from Soroban RPC
   *       503:
   *         description: payment_router contract ID is not configured
   */
  router.post(
    '/admin/payment-intents/reconcile',
    adminAuth,
    validateSchema({ body: reconcilePaymentIntentsBodySchema }),
    asyncHandler(async (req, res) => {
      const { prisma } = getPrisma();
      const summary = await reconcilePaymentIntentsFromChain(prisma, {
        startLedger: req.body.start_ledger,
      });
      return res.status(200).json({ ok: true, data: summary });
    }),
  );

/**
 * @openapi
 * /admin/block:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /admin/block
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/admin/block', adminAuth, asyncHandler(async (req, res, next) => {
    const { prisma, withTransaction } = getPrisma();
    const { address } = req.body;

    if (!address || typeof address !== 'string') {
      return res.status(400).json({ error: 'Missing or invalid address' });
    }

    try {
      // #613 dropped the unique index on address, so a single `update` keyed on
      // it no longer resolves. An address can now carry several usernames and
      // blocking it has to flag every one of them.
      const flaggedAt = new Date();
      const { count } = await prisma.user.updateMany({
        where: { address, deletedAt: null },
        data: { flaggedAt },
      });

      if (count === 0) {
        return res.status(404).json({ error: 'Address not found' });
      }

      const blocked = await prisma.user.findMany({
        where: { address, deletedAt: null },
        orderBy: PRIMARY_USERNAME_ORDER,
        select: { username: true },
      });
      const usernames = blocked.map((user) => user.username);

      for (const username of usernames) {
        await invalidateFederationCache(redisClient, address, username);
      }
      // Batch the per-username activity rows into a single insert instead of
      // one round-trip per username.
      await logMany(
        prisma,
        usernames.map((username) => ({
          username,
          action: ACTIVITY_ACTIONS.USER_BLOCKED,
          metadata: { address },
          req,
        })),
      );
      await invalidateStatsCache(redisClient);

      return res.status(200).json({
        message: 'Address successfully blocked',
        username: usernames[0],
        usernames,
        address,
        flaggedAt,
      });
    } catch (error) {
      return next(error);
    }
  }));

  registerAdminDlqRoutes(router, adminAuth, getPrisma);

  // ── GET /admin/stats/routing ─────────────────────────────────────────────

  /**
   * Returns historical payment routing aggregation statistics (volume, fees, counts)
   * grouped by day, week, or month with optional date-range and asset filtering.
   *
   * Query parameters:
   *  - startDate (optional) YYYY-MM-DD inclusive lower bound on createdAt
   *  - endDate   (optional) YYYY-MM-DD inclusive upper bound on createdAt
   *  - groupBy   (optional) 'day' (default) | 'week' | 'month'
   *  - interval  (optional) alias for groupBy
   *  - assetCode (optional) filter by asset code
   */
  router.get(
    '/admin/stats/routing',
    adminAuth,
    validateSchema({ query: adminRoutingStatsQuerySchema }),
    asyncHandler(async (req, res) => {
      const { startDate, endDate, groupBy, interval, assetCode } = req.query;
      const { prisma } = getPrisma();

      const resolvedGroupBy = interval || groupBy || 'day';

      const cacheKey = buildRoutingStatsCacheKey({
        startDate,
        endDate,
        groupBy: resolvedGroupBy,
        assetCode,
      });

      const stats = await getCachedStats(
        redisClient,
        () =>
          getRoutingStats({
            prisma,
            startDate,
            endDate,
            groupBy: resolvedGroupBy,
            assetCode,
          }),
        { key: cacheKey },
      );

      return res.status(200).json({
        success: true,
        ...stats,
      });
    }),
  );

  registerAdminUserRoutes(router, adminAuth, getPrisma);

  // ── GET /admin/audit-logs ────────────────────────────────────────────────

  /**
   * Retrieves admin audit logs, newest first, one page at a time.
   *
   * Query parameters:
   *  - page  (optional) 1-based page number, default 1
   *  - limit (optional) rows per page, default 50, clamped to 1-100
   */
  
/**
 * @openapi
 * /admin/audit-logs:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /admin/audit-logs
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *       - in: query
 *         name: limit
 *         description: Rows per page. Larger values are clamped to 100.
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 50
 *     responses:
 *       200:
 *         description: Success
 */
router.get(
    '/admin/audit-logs',
    adminAuth,
    validateSchema({ query: adminAuditLogsQuerySchema }),
    asyncHandler(async (req, res) => {
      const { prisma } = getPrisma();
      const { page, limit } = req.query;
      const [total, logs] = await Promise.all([
        prisma.auditLog.count(),
        prisma.auditLog.findMany({
          skip: (page - 1) * limit,
          take: limit,
          // `id` breaks ties so rows sharing a timestamp keep a stable order
          // across pages.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      ]);
      const { data, meta } = paginatedResponse(
        logs.map((log) => ({ ...log, ipAddress: maskIp(log.ipAddress) })),
        total,
        { page, limit },
      );

      return res.status(200).json({
        success: true,
        count: data.length,
        data,
        meta,
      });
    }),
  );

  return router;
};
