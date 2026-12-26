const express = require('express');
const { prisma } = require('../../../prismaClient');
const { normalizeNameTag, etagCache, USER_DATABASE } = require('../../db');
const { PRIMARY_USERNAME_ORDER } = require('../../utils');
const {
  federationNameKey,
  federationIdKey,
  federationLookupCached,
} = require('../../cache');
const { validateSchema } = require('../../middleware/validateSchema');
const { ApiError } = require('../../errors');
const { logger } = require('../../logger');
const { federationQuerySchema } = require('../../schemas');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { requireJson } = require('../../middleware/requireJson');
const { verifyFederationDomainOwnership } = require('../../services/federationDomainService');
const { isExpired } = require('../../services/renewalService');

module.exports = (redisClient) => {
  const router = express.Router();

  
/**
 * @openapi
 * /federation:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /federation
 *     responses:
 *       200:
 *         description: Success
 */
router.get(
  '/federation',
  etagCache,
  validateSchema({ query: federationQuerySchema }),
  asyncHandler(async (req, res, next) => {
    const { q: queryValue, type } = req.query;

    try {
      if (type === 'id') {
        const cacheKey = federationIdKey(queryValue);
        const cached = await federationLookupCached(cacheKey, async () => {
          // #613 — an address can have several usernames; a reverse lookup
          // resolves to the primary one.
          const now = new Date();
          const row = await prisma.user.findFirst({
            where: {
              address: { equals: queryValue, mode: 'insensitive' },
              deletedAt: null,
              // Expired tags do not resolve; NULL expiry never lapses.
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            select: { username: true, address: true, memoType: true, memo: true },
            orderBy: PRIMARY_USERNAME_ORDER,
          });

          if (!row) return null;

          const domain = process.env.DOMAIN || 'localhost';
          const stellar_address = row.username.includes('*') ? row.username : `${row.username}*${domain}`;
          const response = {
            stellar_address,
            account_id: row.address,
          };
          if (row.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          return next(new ApiError('NOT_FOUND', 'Address not found'));
        }

        return res.json(cached);
      } else if (type === 'name' || !type) {
        const nameTag = normalizeNameTag(queryValue);
        const queryName = nameTag.toLowerCase();
        const cacheKey = federationNameKey(queryName);

        const cached = await federationLookupCached(cacheKey, async () => {
          const row = await prisma.user.findFirst({
            where: {
              username: { equals: queryName, mode: 'insensitive' },
              deletedAt: null,
            },
            select: { username: true, address: true, memoType: true, memo: true, expiresAt: true },
          });

          // Check the row before the USER_DATABASE fallback below, so an
          // expired tag cannot resolve through the static map either.
          if (row && isExpired(row.expiresAt)) return null;

          const address = row?.address || USER_DATABASE[queryName];
          if (!address) return null;

          const response = {
            stellar_address: queryName,
            account_id: address,
          };
          if (row?.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          return next(new ApiError('NOT_FOUND', 'Name tag not found'));
        }

        return res.json(cached);
      } else {
        return next(
          new ApiError('INVALID_INPUT', "Unsupported query type. Supported types: 'id', 'name'"),
        );
      }
    } catch (error) {
      logger.error({ err: error }, 'FEDERATION LOOKUP ERROR:');
      const dbError = new Error('Database lookup failed', { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  }),
  );

  /**
   * @openapi
   * /federation/domains/verify:
   *   post:
   *     tags:
   *       - v1
   *     description: >
   *       Checks whether the custom federation domain is controlled by the
   *       given account. Publish the returned `challenge.value` as a TXT record
   *       at `challenge.name`, then call again. Stateless; nothing is stored.
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [domain, address]
   *             properties:
   *               domain:
   *                 type: string
   *                 example: example.com
   *               address:
   *                 type: string
   *                 example: GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ
   *     responses:
   *       200:
   *         description: Verification result
   *       400:
   *         description: Malformed domain or address
   *       502:
   *         description: DNS lookup could not complete
   */
  router.post(
    '/federation/domains/verify',
    requireJson,
    asyncHandler(async (req, res) => {
      const { domain, address } = req.body || {};
      const result = await verifyFederationDomainOwnership({ domain, address });
      res.set('Cache-Control', 'no-store');
      res.json({ ok: true, ...result });
    }),
  );

  return router;
};