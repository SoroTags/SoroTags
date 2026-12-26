const crypto = require('crypto');
const { logger } = require('../src/logger');
const { ApiError } = require('../src/errors');

const IDEMPOTENCY_HEADER = 'X-Idempotency-Key';
const STANDARD_IDEMPOTENCY_HEADER = 'Idempotency-Key';
const CACHE_EXPIRATION_SECONDS = 24 * 60 * 60; // 24 hours

// Stable JSON serialization so that semantically identical payloads (key order
// differences, etc.) produce the same fingerprint.
const stableStringify = (value) => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
};

const fingerprintRequest = (req) =>
  crypto
    .createHash('sha256')
    .update(stableStringify({ body: req.body ?? null, query: req.query ?? null }))
    .digest('hex');

// Methods that create or mutate server-side state and therefore benefit from
// idempotency protection against retries/double-clicks. Read-only methods
// (GET, HEAD, OPTIONS) are never idempotency-protected.
const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * Idempotency Middleware Factory
 * 
 * If an X-Idempotency-Key header is provided, this middleware:
 * 1. Checks Redis (or an in-memory Map fallback) for a cached response.
 * 2. Returns the cached response immediately if found.
 * 3. Otherwise, intercepts res.json() to save successful responses (2xx) for future identical requests.
 * 
 * @param {import('redis').RedisClientType | null} redisClient 
 */
const idempotencyMiddleware = (redisClient) => {
  // Fallback memory cache if redis is not available
  const memoryCache = new Map();

  return async (req, res, next) => {
    // 1. Only process requests that mutate state
    if (!MUTATING_METHODS.includes(req.method)) {
      return next();
    }

    const legacyKey = req.get(IDEMPOTENCY_HEADER);
    const standardKey = req.get(STANDARD_IDEMPOTENCY_HEADER);
    if (legacyKey && standardKey && legacyKey.trim() !== standardKey.trim()) {
      return next(
        new ApiError('INVALID_INPUT', 'Conflicting Idempotency-Key and X-Idempotency-Key headers')
      );
    }

    const idempotencyKey = standardKey || legacyKey;
    if (!idempotencyKey || typeof idempotencyKey !== 'string') {
      return next();
    }

    // 2. Validate the key (basic length check to prevent massive keys)
    const key = idempotencyKey.trim();
    if (!key || key.length > 128) {
      return next(new ApiError('INVALID_INPUT', 'Invalid or too long X-Idempotency-Key'));
    }

    // Include the method and path in the cache key so identical keys on
    // different endpoints/methods do not collide.
    const cacheKey = `idempotency:${req.method}:${req.path}:${crypto.createHash('sha256').update(key).digest('hex')}`;
    const fingerprint = fingerprintRequest(req);

    try {
      // 3. Check for existing cached response
      if (redisClient && redisClient.isReady) {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const { status, body, fingerprint: storedFingerprint } = JSON.parse(cached);
          if (storedFingerprint && storedFingerprint !== fingerprint) {
            return next(
              new ApiError(
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency key was already used with a different request payload',
                409,
              ),
            );
          }
          res.setHeader('X-Idempotent-Replay', 'true');
          return res.status(status).json(body);
        }
      } else {
        const cached = memoryCache.get(cacheKey);
        if (cached) {
          // Check expiration for memory cache manually
          if (Date.now() > cached.expiresAt) {
            memoryCache.delete(cacheKey);
          } else if (cached.fingerprint && cached.fingerprint !== fingerprint) {
            return next(
              new ApiError(
                'IDEMPOTENCY_KEY_CONFLICT',
                'Idempotency key was already used with a different request payload',
                409,
              ),
            );
          } else {
            res.setHeader('X-Idempotent-Replay', 'true');
            return res.status(cached.status).json(cached.body);
          }
        }
      }
    } catch (err) {
      logger.error('Error reading idempotency key from cache:', err);
      // Fail open: proceed with request if cache is unavailable
    }

    // 4. Intercept the response
    const originalJson = res.json.bind(res);

    res.json = (body) => {
      // Only cache successful responses (2xx status codes)
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const cacheData = {
          status: res.statusCode,
          body,
          fingerprint,
        };

        try {
          if (redisClient && redisClient.isReady) {
            // Save to redis asynchronously
            redisClient.setEx(cacheKey, CACHE_EXPIRATION_SECONDS, JSON.stringify(cacheData)).catch((err) => {
              logger.error('Error saving idempotency key to redis:', err);
            });
          } else {
            memoryCache.set(cacheKey, {
              ...cacheData,
              expiresAt: Date.now() + CACHE_EXPIRATION_SECONDS * 1000
            });

            // Very basic memory cleanup to prevent memory leaks (probabilistic)
            if (memoryCache.size > 1000) {
              const now = Date.now();
              for (const [k, v] of memoryCache.entries()) {
                if (now > v.expiresAt) {
                  memoryCache.delete(k);
                }
              }
            }
          }
        } catch (err) {
          logger.error('Error saving idempotency key to cache:', err);
        }
      }

      // Restore original json method to prevent recursive loops if body modification happens
      res.json = originalJson;
      return originalJson(body);
    };

    next();
  };
};

module.exports = { idempotencyMiddleware, IDEMPOTENCY_HEADER };
