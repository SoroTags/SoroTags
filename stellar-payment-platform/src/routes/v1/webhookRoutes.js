const express = require('express');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { prisma } = require('../../../prismaClient');
const { poolGet, poolRun, poolAll } = require('../../db');
const { logger } = require('../../logger');
const { ApiError } = require('../../errors');
const { asyncHandler } = require('../../middleware/asyncHandler');
const { shouldFallbackToLocalRegistry } = require('../../utils');
const { idempotencyMiddleware } = require('../../../middleware/idempotency');
const { authenticateUsernameOwner } = require('../../services/ownershipService');
const { ACTIVITY_ACTIONS, recordActivity } = require('../../services/activityService');
const {
  encryptSecret,
  decryptSecret,
  activePreviousSecret,
  SECRET_ROTATION_OVERLAP_MS,
} = require('../../utils/webhookSecret');
const { SUPPORTED_WEBHOOK_EVENTS, findUnsupportedWebhookEvents } = require('../../services/webhookEvents');
const { sendWebhookWithDetails, SSRF_ERROR_CODE } = require('../../webhookWorker');

module.exports = (redisClient) => {
  const router = express.Router();

  // ── Idempotency protection for mutating webhook routes (POST /webhooks and
  // DELETE /webhooks/:id). Duplicate requests within 24h return the cached
  // 2xx response. Read-only GET /webhooks is ignored. ────────────────────────
  router.use(idempotencyMiddleware(redisClient));



const DEFAULT_FEDERATION_DOMAIN = 'localhost';

const authenticateWebhookCall = (req) =>
  authenticateUsernameOwner({
    username: req.body?.username,
    signature: req.body?.signature,
    signerAddress: req.body?.signerAddress,
    issuedAt: req.body?.issuedAt,
    operation: typeof req.body?.operation === 'string' ? req.body.operation : 'webhook',
  });

const isValidWebhookUrl = (url) => {
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

const normalizeWebhookEvents = (input) => {
  if (input === undefined || input === null) return ['*'];
  const raw = Array.isArray(input) ? input : [input];
  const events = raw
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim())
    .filter((value, index, arr) => arr.indexOf(value) === index);

  if (events.length === 0) return ['*'];
  if (events.includes('*')) return ['*'];

  return events;
};
const getWebhookSecret = (req) => {
  const headerValue = req.get ? req.get('X-Webhook-Secret') || req.get('X-Stellar-Tags-Secret') : '';
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const secret = typeof body.secret === 'string' ? body.secret : (typeof body.webhookSecret === 'string' ? body.webhookSecret : headerValue);
  return typeof secret === 'string' && secret.trim() ? secret.trim() : '';
};

const getPayloadForVerification = (body) => {
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'payload')) {
   return body.payload;
  }

  if (body && typeof body === 'object' && !Array.isArray(body)) {
   const { secret, webhookSecret, signature, ...rest } = body;
   if (Object.keys(rest).length > 0) {
     return rest;
   }
  }

  return body;
};

const normalizeSignature = (value) => {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^sha256=/i, '');
};

const getSigningPayloadBuffer = (payload) => {
  if (Buffer.isBuffer(payload)) return payload;
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  if (payload === undefined || payload === null) {
   throw new Error('Missing required field: payload.');
  }
  return Buffer.from(JSON.stringify(payload), 'utf8');
};

router.post('/webhooks/verify-test', asyncHandler(async (req, res, next) => {
  try {
   const secret = getWebhookSecret(req);
   if (!secret) {
     return res.status(400).json({
       ok: false,
       error: {
         code: 'MISSING_WEBHOOK_SECRET',
         message: 'Missing required webhook secret. Provide secret or webhookSecret in the request body or X-Webhook-Secret header.',
       },
     });
   }

   const signatureHeader = normalizeSignature(
     req.get ? (req.get('X-Webhook-Signature') || req.get('X-Stellar-Tags-Signature') || req.body?.signature) : (req.body?.signature || '')
   );
   if (!signatureHeader) {
     return res.status(400).json({
       ok: false,
       error: {
         code: 'MISSING_SIGNATURE',
         message: 'Missing required X-Webhook-Signature header.',
       },
     });
   }

   const payload = getPayloadForVerification(req.body);
   const rawPayload = getSigningPayloadBuffer(payload);
   const expectedSignature = crypto.createHmac('sha256', secret).update(rawPayload).digest('hex');

   const expectedBuffer = Buffer.from(expectedSignature, 'hex');
   const receivedBuffer = Buffer.from(signatureHeader, 'hex');

   if (expectedBuffer.length !== receivedBuffer.length) {
     return res.status(401).json({
       ok: false,
       valid: false,
       error: {
         code: 'INVALID_WEBHOOK_SIGNATURE',
         message: 'The provided signature does not match the webhook secret and payload.',
       },
       expectedSignature,
       receivedSignature: signatureHeader,
     });
   }

   let valid;
   try {
     valid = crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
   } catch (error) {
     valid = false;
   }

   if (!valid) {
     return res.status(401).json({
       ok: false,
       valid: false,
       error: {
         code: 'INVALID_WEBHOOK_SIGNATURE',
         message: 'The provided signature does not match the webhook secret and payload.',
       },
       expectedSignature,
       receivedSignature: signatureHeader,
     });
   }

   return res.status(200).json({
     ok: true,
     valid: true,
     message: 'Webhook signature verification succeeded.',
     expectedSignature,
     receivedSignature: signatureHeader,
   });
  } catch (err) {
   if (err.statusCode) return next(err);
   logger.error('[webhooks] POST /webhooks/verify-test failed:', err.message);
   const error = new Error(err.message || 'Failed to verify webhook signature');
   error.statusCode = 400;
   return next(error);
  }
}));

/**
 * @openapi
 * /webhooks:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /webhooks
 *     responses:
 *       200:
 *         description: Success
 */
router.post('/webhooks', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json')) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await authenticateWebhookCall(req);
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const events = normalizeWebhookEvents(req.body?.events);

    if (!isValidWebhookUrl(rawUrl)) {
      return res.status(400).json({ error: 'Invalid webhook URL. Must be http or https.' });
    }

    // Reject unknown event names so a typo'd subscription fails loudly instead
    // of silently never receiving anything.
    const unsupportedEvents = findUnsupportedWebhookEvents(events);
    if (unsupportedEvents.length > 0) {
      return res.status(400).json({
        error: `Unsupported webhook event(s): ${unsupportedEvents.join(', ')}. Supported events: ${SUPPORTED_WEBHOOK_EVENTS.join(', ')}, or '*'.`,
      });
    }

    const secret = crypto.randomBytes(32).toString('hex');
    // The plaintext secret is returned to the caller once; at rest it is stored
    // encrypted (AES-256-GCM) so a database leak does not expose HMAC keys.
    const storedSecret = encryptSecret(secret);
    const id = uuidv4();
    const now = new Date();

    let webhook;
    try {
      webhook = await prisma.webhook.create({
        data: {
          id,
          username: user.username,
          url: rawUrl,
          secret: storedSecret,
          events,
          createdAt: now,
        },
      });
    } catch (error) {
      if (
        error?.code === 'P2002' &&
        Array.isArray(error.meta?.target) &&
        error.meta.target.includes('username') &&
        error.meta.target.includes('url')
      ) {
        const conflictError = new Error('A webhook with this URL is already registered for the user.');
        conflictError.statusCode = 409;
        return next(conflictError);
      }
      if (!shouldFallbackToLocalRegistry(error)) throw error;

      await poolRun(
        `INSERT INTO webhooks (id, username, url, secret, events, created_at, last_sent_at, failing_since)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL)`,
        [id, user.username, rawUrl, storedSecret, JSON.stringify(events), now.toISOString()],
      );
      webhook = { id, username: user.username, url: rawUrl, events, createdAt: now.toISOString() };
    }

    await recordActivity(prisma, {
      username: user.username,
      action: ACTIVITY_ACTIONS.WEBHOOK_CREATED,
      metadata: { webhook_id: webhook.id, url: rawUrl, events },
      req,
    });

    return res.status(201).json({
      ok: true,
      webhook: {
        id: webhook.id,
        username: webhook.username,
        url: webhook.url,
        events: Array.isArray(webhook.events) ? webhook.events : normalizeWebhookEvents(webhook.events),
        secret,
        created_at: (webhook.createdAt instanceof Date
          ? webhook.createdAt
          : new Date(webhook.createdAt)
        ).toISOString(),
      },
      note: 'Save the secret securely — it will only be returned once. Signatures for webhook payloads are computed with HMAC-SHA256 using this secret.',
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] POST /webhooks failed:', err.message);
    const generic = new Error('Failed to register webhook');
    generic.statusCode = 500;
    return next(generic);
  }
}));


const DEFAULT_WEBHOOK_PAGE_LIMIT = 20;
const MAX_WEBHOOK_PAGE_LIMIT = 100;

const parseWebhookLimit = (raw) => {
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_WEBHOOK_PAGE_LIMIT;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new ApiError('INVALID_INPUT', 'Invalid limit parameter. Must be a positive integer.');
  }
  return Math.min(parsed, MAX_WEBHOOK_PAGE_LIMIT);
};

const resolveWebhookListOwner = async (req) => {
  if (req.apiKey && typeof req.apiKey.ownerId === 'string' && req.apiKey.ownerId.trim()) {
    return { username: req.apiKey.ownerId.trim() };
  }
  if (req.user && typeof req.user.username === 'string' && req.user.username.trim()) {
    return { username: req.user.username.trim() };
  }
  return authenticateWebhookCall(req);
};

const findOwnedWebhook = async (id, username) => {
  try {
    return await prisma.webhook.findFirst({
      where: { id, username },
      select: {
        id: true,
        username: true,
        url: true,
        secret: true,
        events: true,
      },
    });
  } catch (error) {
    if (!shouldFallbackToLocalRegistry(error)) throw error;
    const row = await poolGet(
      'SELECT id, username, url, secret, events FROM webhooks WHERE id = $1 AND username = $2',
      [id, username],
    );
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      url: row.url,
      secret: row.secret,
      events: Array.isArray(row.events)
        ? row.events
        : (typeof row.events === 'string' ? JSON.parse(row.events || '[]') : ['*']),
    };
  }
};

/**
 * @openapi
 * /webhooks:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /webhooks — paginated list of webhooks for the authenticated caller
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 */
router.get('/webhooks', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await resolveWebhookListOwner(req);
    const limit = parseWebhookLimit(req.query?.limit);
    const cursor = typeof req.query?.cursor === 'string' && req.query.cursor.trim()
      ? req.query.cursor.trim()
      : null;

    let webhooks;
    try {
      const findArgs = {
        where: { username: user.username },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      };
      if (cursor) {
        findArgs.cursor = { id: cursor };
        findArgs.skip = 1;
      }
      webhooks = await prisma.webhook.findMany(findArgs);
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const rows = await poolAll(
        `SELECT id, username, url, events, created_at, last_sent_at, failing_since
         FROM webhooks WHERE username = $1 ORDER BY created_at DESC, id DESC`,
        [user.username],
      );
      let mapped = rows.map((r) => ({
        id: r.id,
        username: r.username,
        url: r.url,
        events: Array.isArray(r.events) ? r.events : (typeof r.events === 'string' ? JSON.parse(r.events || '[]') : ['*']),
        createdAt: r.created_at,
        lastSentAt: r.last_sent_at,
        failingSince: r.failing_since,
      }));
      if (cursor) {
        const idx = mapped.findIndex((r) => r.id === cursor);
        mapped = idx >= 0 ? mapped.slice(idx + 1) : [];
      }
      webhooks = mapped.slice(0, limit + 1);
    }

    const hasMore = webhooks.length > limit;
    const pageItems = hasMore ? webhooks.slice(0, limit) : webhooks;
    const nextCursor = hasMore ? pageItems[pageItems.length - 1].id : null;

    return res.status(200).json({
      ok: true,
      webhooks: pageItems.map((w) => {
        const createdIso = (w.createdAt instanceof Date ? w.createdAt : new Date(w.createdAt)).toISOString();
        return {
          id: w.id,
          url: w.url,
          events: Array.isArray(w.events) ? w.events : normalizeWebhookEvents(w.events),
          createdAt: createdIso,
          created_at: createdIso,
          last_sent_at: w.lastSentAt
            ? (w.lastSentAt instanceof Date ? w.lastSentAt : new Date(w.lastSentAt)).toISOString()
            : null,
          failing_since: w.failingSince
            ? (w.failingSince instanceof Date ? w.failingSince : new Date(w.failingSince)).toISOString()
            : null,
        };
      }),
      nextCursor,
      hasMore,
      pagination: {
        limit,
        nextCursor,
        hasMore,
      },
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] GET /webhooks failed:', err.message);
    const generic = new Error('Failed to list webhooks');
    generic.statusCode = 500;
    return next(generic);
  }
}));

/**
 * @openapi
 * /webhooks/{id}/deliveries:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /webhooks/{id}/deliveries — paginated delivery history for one webhook owned by the authenticated caller. Payloads are not included.
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Success
 *       400:
 *         description: Invalid limit parameter
 *       404:
 *         description: Webhook not found for the caller
 */
router.get('/webhooks/:id/deliveries', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await resolveWebhookListOwner(req);
    const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';
    if (!id) {
      return res.status(400).json({ error: 'Webhook id is required in URL path.' });
    }
    const limit = parseWebhookLimit(req.query?.limit);
    const cursor = typeof req.query?.cursor === 'string' && req.query.cursor.trim()
      ? req.query.cursor.trim()
      : null;

    // Ownership gate: a webhook the caller does not own is reported as missing,
    // so deliveries for other users' endpoints are never readable.
    const owned = await prisma.webhook.findFirst({
      where: { id, username: user.username },
      select: { id: true },
    });
    if (!owned) {
      return res.status(404).json({ error: 'Webhook not found.' });
    }

    const findArgs = {
      where: { merchantId: id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        eventType: true,
        status: true,
        attemptCount: true,
        lastError: true,
        deliveredAt: true,
        createdAt: true,
      },
    };
    if (cursor) {
      findArgs.cursor = { id: cursor };
      findArgs.skip = 1;
    }
    const rows = await prisma.webhookEvent.findMany(findArgs);

    const hasMore = rows.length > limit;
    const pageItems = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? pageItems[pageItems.length - 1].id : null;

    const toIso = (value) => (value ? (value instanceof Date ? value : new Date(value)).toISOString() : null);

    return res.status(200).json({
      ok: true,
      webhookId: id,
      deliveries: pageItems.map((row) => ({
        id: row.id,
        event_type: row.eventType,
        status: row.status,
        attempt_count: row.attemptCount,
        last_error: row.lastError,
        delivered_at: toIso(row.deliveredAt),
        created_at: toIso(row.createdAt),
      })),
      nextCursor,
      hasMore,
      pagination: {
        limit,
        nextCursor,
        hasMore,
      },
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] GET /webhooks/:id/deliveries failed:', err.message);
    const generic = new Error('Failed to list webhook deliveries');
    generic.statusCode = 500;
    return next(generic);
  }
}));


/**
 * @openapi
 * /webhooks/:id:
 *   delete:
 *     tags:
 *       - v1
 *     description: DELETE /webhooks/:id
 *     responses:
 *       200:
 *         description: Success
 */
router.delete('/webhooks/:id', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await authenticateWebhookCall(req);
    const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';

    if (!id) {
      return res.status(400).json({ error: 'Webhook id is required in URL path.' });
    }

    let deletedCount = 0;
    try {
      const deleted = await prisma.webhook.deleteMany({
        where: { id, username: user.username },
      });
      deletedCount = deleted.count;
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const result = await poolRun(
        'DELETE FROM webhooks WHERE id = $1 AND username = $2',
        [id, user.username],
      );
      deletedCount = result?.changes || 0;
    }

    if (deletedCount === 0) {
      return res.status(404).json({ error: 'Webhook not found.' });
    }

    await recordActivity(prisma, {
      username: user.username,
      action: ACTIVITY_ACTIONS.WEBHOOK_DELETED,
      metadata: { webhook_id: id },
      req,
    });

    return res.status(200).json({ ok: true, deleted: true });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] DELETE /webhooks/:id failed:', err.message);
    const generic = new Error('Failed to delete webhook');
    generic.statusCode = 500;
    return next(generic);
  }
}));

/**
 * @openapi
 * /webhooks/{id}/test:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /webhooks/:id/test — send a signed non-financial test delivery to a registered webhook endpoint
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Signed test delivery succeeded
 *       400:
 *         description: Invalid webhook id or SSRF-blocked target URL
 *       404:
 *         description: Webhook not found for authenticated caller
 *       502:
 *         description: Remote webhook endpoint rejected or failed delivery
 *       504:
 *         description: Remote webhook endpoint timed out
 */
router.post('/webhooks/:id/test', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await resolveWebhookListOwner(req);
    const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';

    if (!id) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          message: 'Webhook id is required in URL path.',
        },
      });
    }

    const webhook = await findOwnedWebhook(id, user.username);
    if (!webhook) {
      return res.status(404).json({
        ok: false,
        error: {
          code: 'WEBHOOK_NOT_FOUND',
          message: 'Webhook not found.',
        },
      });
    }

    let signingSecret;
    try {
      signingSecret = decryptSecret(webhook.secret);
    } catch (decryptErr) {
      logger.error('[webhooks] Failed to decrypt signing secret for test delivery:', decryptErr.message);
      return res.status(500).json({
        ok: false,
        delivered: false,
        webhook_id: webhook.id,
        error: {
          code: 'WEBHOOK_SECRET_UNAVAILABLE',
          message: 'Unable to prepare signing key for webhook test delivery.',
        },
      });
    }

    const eventId = `test-${uuidv4()}`;
    const payload = {
      event: 'webhook.test',
      event_id: eventId,
      test: true,
      timestamp: new Date().toISOString(),
      network: process.env.HORIZON_NETWORK || 'testnet',
      data: {
        webhook_id: webhook.id,
        username: webhook.username,
        message: 'Test webhook delivery from Stellar Tags',
      },
    };

    try {
      const delivery = await sendWebhookWithDetails(webhook.url, payload, signingSecret);

      await recordActivity(prisma, {
        username: user.username,
        action: ACTIVITY_ACTIONS.WEBHOOK_TESTED,
        metadata: {
          webhook_id: webhook.id,
          event_id: eventId,
          status: delivery.status ?? 200,
          delivered: true,
        },
        req,
      });

      return res.status(200).json({
        ok: true,
        delivered: true,
        webhook_id: webhook.id,
        event: payload.event,
        event_id: eventId,
        url: webhook.url,
        status: delivery.status ?? 200,
        timestamp: delivery.timestamp,
        duration_ms: delivery.durationMs ?? null,
      });
    } catch (deliveryErr) {
      await recordActivity(prisma, {
        username: user.username,
        action: ACTIVITY_ACTIONS.WEBHOOK_TESTED,
        metadata: {
          webhook_id: webhook.id,
          event_id: eventId,
          status: deliveryErr.status ?? null,
          delivered: false,
        },
        req,
      });

      if (deliveryErr && deliveryErr.code === SSRF_ERROR_CODE) {
        return res.status(400).json({
          ok: false,
          delivered: false,
          webhook_id: webhook.id,
          event: payload.event,
          event_id: eventId,
          url: webhook.url,
          error: {
            code: SSRF_ERROR_CODE,
            message: deliveryErr.message,
          },
        });
      }

      if (deliveryErr && deliveryErr.name === 'AbortError') {
        return res.status(504).json({
          ok: false,
          delivered: false,
          webhook_id: webhook.id,
          event: payload.event,
          event_id: eventId,
          url: webhook.url,
          error: {
            code: 'WEBHOOK_DELIVERY_TIMEOUT',
            message: 'Webhook test delivery timed out.',
          },
        });
      }

      return res.status(502).json({
        ok: false,
        delivered: false,
        webhook_id: webhook.id,
        event: payload.event,
        event_id: eventId,
        url: webhook.url,
        status: Number.isInteger(deliveryErr?.status) ? deliveryErr.status : null,
        duration_ms: Number.isFinite(deliveryErr?.durationMs) ? deliveryErr.durationMs : null,
        error: {
          code: 'WEBHOOK_DELIVERY_FAILED',
          message: deliveryErr?.message || 'Webhook test delivery failed.',
        },
      });
    }
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] POST /webhooks/:id/test failed:', err.message);
    const generic = new Error('Failed to send webhook test delivery');
    generic.statusCode = 500;
    return next(generic);
  }
}));

  router.post('/webhooks/verify-test', (req, res) => {
    const { secret, payload } = req.body;
    const signature = req.headers['x-webhook-signature'];

    if (!secret || !payload) {
      return res.status(400).json({ error: 'Missing secret or payload' });
    }

    const expectedSignature = crypto.createHmac('sha256', secret).update(payload).digest('hex');

    if (signature === expectedSignature) {
      return res.status(200).json({
        ok: true,
        valid: true,
        message: 'Signature verification succeeded',
        expectedSignature,
      });
    } else {
      return res.status(401).json({
        ok: false,
        valid: false,
        error: { code: 'INVALID_WEBHOOK_SIGNATURE' },
        receivedSignature: signature,
      });
    }
  });

/**
 * @openapi
 * /webhooks/{id}/rotate-secret:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /webhooks/:id/rotate-secret — issues a new signing secret. The old secret keeps signing X-Webhook-Previous-Signature for 24h.
 *     responses:
 *       200:
 *         description: Success
 *       409:
 *         description: A previous secret is still in its overlap window, or the secret changed concurrently.
 */
router.post('/webhooks/:id/rotate-secret', asyncHandler(async (req, res, next) => {
  try {
    if (!req.is('application/json') && Object.keys(req.body || {}).length > 0) {
      return res.status(415).json({ error: 'Unsupported Media Type. Please send application/json' });
    }

    const user = await authenticateWebhookCall(req);
    const id = typeof req.params?.id === 'string' ? req.params.id.trim() : '';

    if (!id) {
      return res.status(400).json({ error: 'Webhook id is required in URL path.' });
    }

    let current;
    try {
      current = await prisma.webhook.findFirst({
        where: { id, username: user.username },
        select: { id: true, url: true, secret: true, previousSecret: true, previousSecretExpiresAt: true },
      });
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const [row] = await poolAll(
        'SELECT id, url, secret, previous_secret, previous_secret_expires_at FROM webhooks WHERE id = $1 AND username = $2',
        [id, user.username],
      );
      current = row
        ? {
          id: row.id,
          url: row.url,
          secret: row.secret,
          previousSecret: row.previous_secret,
          previousSecretExpiresAt: row.previous_secret_expires_at,
        }
        : null;
    }

    if (!current) {
      return res.status(404).json({ error: 'Webhook not found.' });
    }

    // Rotating again would drop the secret that merchants may still be
    // verifying with, so wait for the overlap window to close first.
    const now = new Date();
    if (activePreviousSecret(current, now)) {
      const conflictError = new Error('A previous signing secret is still in its overlap window. Rotate again after previous_secret_expires_at.');
      conflictError.statusCode = 409;
      return next(conflictError);
    }

    const secret = crypto.randomBytes(32).toString('hex');
    const storedSecret = encryptSecret(secret);
    const expiresAt = new Date(now.getTime() + SECRET_ROTATION_OVERLAP_MS);

    // Compare-and-swap on the current secret: of two concurrent rotations,
    // only one can match and the other is rejected instead of silently
    // discarding the first new secret.
    let updatedCount = 0;
    try {
      const result = await prisma.webhook.updateMany({
        where: { id, username: user.username, secret: current.secret },
        data: {
          secret: storedSecret,
          previousSecret: current.secret,
          previousSecretExpiresAt: expiresAt,
        },
      });
      updatedCount = result.count;
    } catch (error) {
      if (!shouldFallbackToLocalRegistry(error)) throw error;
      const result = await poolRun(
        `UPDATE webhooks
            SET secret = $1, previous_secret = $2, previous_secret_expires_at = $3
          WHERE id = $4 AND username = $5 AND secret = $6`,
        [storedSecret, current.secret, expiresAt.toISOString(), id, user.username, current.secret],
      );
      updatedCount = result?.changes || 0;
    }

    if (updatedCount === 0) {
      const conflictError = new Error('The webhook secret changed while rotating. Retry the rotation.');
      conflictError.statusCode = 409;
      return next(conflictError);
    }

    await recordActivity(prisma, {
      username: user.username,
      action: ACTIVITY_ACTIONS.WEBHOOK_SECRET_ROTATED,
      metadata: { webhook_id: id, previous_secret_expires_at: expiresAt.toISOString() },
      req,
    });

    return res.status(200).json({
      ok: true,
      webhook: {
        id,
        url: current.url,
        secret,
        previous_secret_expires_at: expiresAt.toISOString(),
      },
      note: 'Save the new secret securely — it will only be returned once. Until previous_secret_expires_at, deliveries also carry X-Webhook-Previous-Signature, signed with the old secret.',
    });
  } catch (err) {
    if (err.statusCode) return next(err);
    logger.error('[webhooks] POST /webhooks/:id/rotate-secret failed:', err.message);
    const generic = new Error('Failed to rotate webhook secret');
    generic.statusCode = 500;
    return next(generic);
  }
}));

  router.all('/webhooks', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'Method Not Allowed' });
    }
    res.status(404).end();
  });

  return router;
};
