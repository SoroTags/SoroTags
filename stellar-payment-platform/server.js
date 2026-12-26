// Load .env first: modules below read their settings when they are required.
require("dotenv").config();
const { tracingSdk } = require("./src/utils/tracing");
require("./config/envCheck");
const express = require("express");
const pinoHttp = require("pino-http");
const cors = require("cors");
const swaggerJsdoc = require("swagger-jsdoc");
const swaggerUi = require("swagger-ui-express");
const {
  securityMiddleware,
  permissionsPolicy,
} = require("./src/middleware/security");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const { createClient } = require("redis");
const { prisma, isPrismaConnectionError } = require("./prismaClient");
const { scheduleCleanupJob, stopCleanupWorker } = require("./src/cleanup-cron");
const { scheduleSoftDeletePurgeJob } = require("./src/soft-delete-purge-cron");
const { schedulePoolMonitoring } = require("./src/db-pool-monitor");
const {
  createShutdownController,
  resolveShutdownTimeoutMs,
} = require("./src/gracefulShutdown");
const { correlationId } = require("./middleware/correlation");
const { idempotencyMiddleware } = require("./middleware/idempotency");
const Filter = require("bad-words");
const compression = require("compression");
const { verifyMultiSignerThreshold } = require("./src/multisigner-verifier");
const { poolGet, poolRun, poolAll } = require("./src/db");
const { logger, httpLogger } = require("./src/logger");
const xss = require("xss");
const { Keypair, StrKey } = require("@stellar/stellar-sdk");
const {
  metricsMiddleware,
  getMetrics,
  getContentType,
  setMetricsSources,
} = require("./src/metrics");
const { validateSchema } = require("./src/middleware/validateSchema");
const {
  buildErrorHandler,
  notFoundHandler,
} = require("./src/middleware/errorHandler");
const { ApiError, errorBody } = require("./src/errors");
const { requireJson } = require("./src/middleware/requireJson");
const { bodySizeLimit } = require("./src/middleware/bodyLimit");
const {
  requestDeadline,
  resolveDeadlineMs,
} = require("./src/middleware/requestDeadline");
const { apiVersion } = require("./src/middleware/apiVersion");
const { metricsAuth } = require("./src/middleware/metricsAuth");
const { deprecationMiddleware } = require("./src/middleware/deprecation");
const {
  registerBodySchema,
  isReservedUsername,
  federationQuerySchema,
  lookupQuerySchema,
  usersQuerySchema,
} = require("./src/schemas");
const Sentry = require("@sentry/node");
const {
  ACTIVITY_ACTIONS,
  recordActivity,
} = require("./src/services/activityService");
const {
  lookupCached,
  federationNameKey,
  federationIdKey,
  federationLookupCached,
  invalidateFederationCache,
} = require("./src/cache");
const {
  paginatedResponse,
  parsePagination,
  parseCursorQuery,
  keysetWhereDesc,
  paginateByKeyset,
  cursorPaginatedResponse,
} = require("./src/pagination");
const {
  normalizeNameTag,
  validateMemo,
  MAX_USERNAMES_PER_ADDRESS,
  PRIMARY_USERNAME_ORDER,
  USER_DATABASE,
  shouldFallbackToLocalRegistry,
} = require("./src/utils");
const { getCachedApprovedOrigins } = require("./src/originCache");

// #295 — Only report to Sentry when a DSN is configured, so local/dev/test
// runs without SENTRY_DSN never try to reach out to Sentry.
if (process.env.SENTRY_DSN) {
  Sentry.init({ dsn: process.env.SENTRY_DSN });
}

const app = express();

const swaggerOptions = {
  definition: {
    openapi: "3.0.0",
    info: {
      title: "Stellar Tags API",
      version: "1.0.0",
      description: "API for Stellar Tags",
    },
    servers: [
      {
        url: "http://localhost:5000",
      },
    ],
    components: {
      schemas: {
        Error: {
          type: "object",
          required: ["success", "error"],
          properties: {
            success: { type: "boolean", enum: [false] },
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
            },
            correlation_id: { type: "string" },
          },
        },
      },
      responses: {
        TokenRejected: {
          description:
            "The JWT was rejected. `TOKEN_EXPIRED` means the session ended and the user should log in again; `TOKEN_INVALID` covers malformed, tampered or otherwise unverifiable tokens.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Error" },
              examples: {
                TOKEN_EXPIRED: {
                  value: {
                    success: false,
                    error: {
                      code: "TOKEN_EXPIRED",
                      message: "Your session has expired. Please log in again.",
                    },
                  },
                },
                TOKEN_INVALID: {
                  value: {
                    success: false,
                    error: { code: "TOKEN_INVALID", message: "Invalid token." },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  apis: ["./server.js", "./src/routes/v1/*.js"],
};
const swaggerSpec = swaggerJsdoc(swaggerOptions);
// Swagger UI is mounted ahead of securityMiddleware because the API's strict CSP
// would block its assets, so it needs the Permissions-Policy header separately.
app.use("/api-docs", permissionsPolicy, swaggerUi.serve, swaggerUi.setup(swaggerSpec));

// #31 — Attach a correlation ID to every request before anything else runs so
// all downstream middleware, handlers and logs can reference the same trace.
app.use(correlationId);
app.use(pinoHttp({ logger, autoLogging: false })); // Use autoLogging: false if you want custom logs, or true if you want everything. PR says "Logs incoming HTTP requests", so let's enable it (default is true).
app.disable("x-powered-by");
app.use(securityMiddleware);
const SHUTDOWN_TIMEOUT_MS = resolveShutdownTimeoutMs();
const shutdownController = createShutdownController({
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
  logger,
});
app.use(shutdownController.middleware());

// #271 — One overall deadline per request (REQUEST_DEADLINE_MS, default 10s).
// Replaces connect-timeout, which only flagged the request and did not stop
// the handler or guarantee a single response.
app.use(
  requestDeadline({
    ms: resolveDeadlineMs(process.env.REQUEST_DEADLINE_MS),
  }),
);

app.set("query parser", "simple");
const PORT = process.env.PORT || 5000;
const STELLAR_TAG_DOMAIN = process.env.STELLAR_TAG_DOMAIN;

const envOrigins = process.env.CORS_ALLOWED_ORIGINS
  ? process.env.CORS_ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : [];

const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:3000",
  "https://stellar-tags.vercel.app",
  STELLAR_TAG_DOMAIN,
  process.env.VITE_API_BASE,
  ...envOrigins,
].filter(Boolean);

const corsOptions = {
  origin: async (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    try {
      const approvedOrigins = await getCachedApprovedOrigins(redisClient, () =>
        prisma.approvedOrigin
          .findMany({ select: { origin: true } })
          .then((rows) => rows.map((row) => row.origin)),
      );
      if (approvedOrigins && approvedOrigins.includes(origin)) {
        return callback(null, true);
      }
    } catch (err) {
      logger.error(
        err,
        "Failed to validate CORS origin against approved origins",
      );
    }
    return callback(new Error("Not allowed by CORS"));
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Request-ID", "X-Correlation-ID", "X-Api-Key"],
  // Let cross-origin clients read the correlation ID on successful responses
  // (browsers hide non-safelisted response headers otherwise).
  exposedHeaders: ["X-Correlation-ID", "X-Request-ID"],
  credentials: true,
  // Browser preflights must get 200 OK; some clients treat 204 as a failure.
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));

// Explicitly answer every OPTIONS preflight here, before any router or
// app.all() method-not-allowed handler (e.g. under /admin/*) can return 405.
app.options("*", cors(corsOptions));

// Apply metrics middleware to track all HTTP requests
app.use(metricsMiddleware);

const REDIS_RETRY_MAX = 5;
const REDIS_RETRY_BASE_DELAY_MS = 500;

const redisClient = process.env.REDIS_URL
  ? createClient({
      url: process.env.REDIS_URL,
      socket: {
        reconnectStrategy(retries, cause) {
          if (retries >= REDIS_RETRY_MAX) {
            logger.error(
              { cause },
              `Redis connection failed after ${REDIS_RETRY_MAX} retries`,
            );
            return new Error(
              `Redis connection failed after ${REDIS_RETRY_MAX} retries`,
            );
          }
          const delay = Math.min(
            2 ** retries * REDIS_RETRY_BASE_DELAY_MS,
            10000,
          );
          logger.warn(
            { cause },
            `Redis connection attempt ${retries + 1} failed, retrying in ${delay}ms...`,
          );
          return delay;
        },
      },
    })
  : null;
if (redisClient) {
  redisClient.on("error", (err) => logger.error(err, "Redis client error:"));
  redisClient
    .connect()
    .catch((err) => logger.error(err, "Redis connection error:"));
}

setMetricsSources({ prisma, redisClient });

const v1Router = require("./src/routes/v1")(redisClient);
const v2Router = require("./src/routes/v2")(redisClient);

// #177 — Tiered rate limiting. Authenticated integrators presenting a valid
// X-Api-Key get a higher ceiling than anonymous clients, so a single bot from
// one IP cannot exhaust the shared anonymous pool and deny service to others.
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_AUTHENTICATED =
  parseInt(process.env.RATE_LIMIT_AUTHENTICATED, 10) || 1000;
const RATE_LIMIT_ANONYMOUS =
  parseInt(process.env.RATE_LIMIT_ANONYMOUS, 10) || 100;

// Resolve the API key presented on the request, if any. Accepts the header
// (preferred) or the legacy query-string fallback.
const getRequestApiKey = (req) => {
  const apiKey = req.headers["x-api-key"] || req.query.api_key;
  return typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : null;
};

// Validate an API key against the API key store. Returns the owning record on
// success, or null when the key is missing, unknown, revoked or expired.
const validateApiKey = async (apiKey) => {
  if (!apiKey) return null;
  try {
    const keyHash = crypto.createHash("sha256").update(apiKey).digest("hex");
    const record = await prisma.apiKey.findUnique({ where: { keyHash } });
    if (
      !record ||
      record.revokedAt ||
      (record.expiresAt && record.expiresAt <= new Date())
    ) {
      return null;
    }
    return record;
  } catch (err) {
    // Any failure to validate (store down, malformed key, etc.) must degrade
    // to the anonymous tier rather than granting the higher limit.
    logger.warn({ err }, "API key validation failed; using anonymous tier");
    return null;
  }
};

// Attach the validated API key record (if any) to the request so the limiter
// can pick the right tier without re-validating.
const apiKeyTier = async (req, res, next) => {
  try {
    req.apiKeyRecord = await validateApiKey(getRequestApiKey(req));
  } catch (err) {
    req.apiKeyRecord = null;
  }
  next();
};

// Per-key quota: a key may carry its own requests-per-minute value
// (`rate_limit_per_minute`); keys without one use the global authenticated
// ceiling. Anonymous requests always use the anonymous ceiling.
const requestLimitFor = (req) => {
  if (!req.apiKeyRecord) return RATE_LIMIT_ANONYMOUS;
  return req.apiKeyRecord.rateLimit ?? RATE_LIMIT_AUTHENTICATED;
};

const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  // The effective limit depends on the tier and per-key quota; resolved per request below.
  max: requestLimitFor,
  // Use Redis-backed store when available
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  // Return the standard RateLimit-* headers only
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  // Prometheus scrapes /metrics on a fixed interval from a single address, so
  // counting those scrapes against the shared quota would 429 the scraper.
  skip: (req) => req.path === "/metrics",
  // Key by tier + identifier so the authenticated and anonymous pools are
  // isolated from one another. Authenticated requests are keyed by API key;
  // anonymous requests fall back to the client IP.
  keyGenerator: (req /*, res */) => {
    try {
      if (req.apiKeyRecord) {
        return `auth:${req.apiKeyRecord.keyHash}`;
      }
      return `anon:${req.ip || (req.connection && req.connection.remoteAddress) || ""}`;
    } catch (err) {
      // On error, fall back to IP so rate limiting still works
      return `anon:${req.ip || ""}`;
    }
  },
  // #177 — Include Retry-After on 429 responses so clients know when to retry.
  // Exhaustion response tells the client which quota it hit, how long the
  // window is and when to retry, so integrators don't have to guess.
  handler: (req, res, next, options) => {
    const windowSeconds = Math.max(
      1,
      Math.ceil((options.windowMs || RATE_LIMIT_WINDOW_MS) / 1000),
    );
    const tier = req.apiKeyRecord ? "authenticated" : "anonymous";
    res.set("Retry-After", String(windowSeconds));
    res.status(options.statusCode).json(
      errorBody("RATE_LIMITED", "Rate limit exceeded. Retry after the window resets.", {
        details: {
          tier,
          limit: requestLimitFor(req),
          window_seconds: windowSeconds,
          retry_after_seconds: windowSeconds,
        },
      }),
    );
  },
});

// Per-IP limiter specifically for sensitive, unauthenticated endpoints.
// Keys strictly by client IP so brute-force/spam from a single source is
// blocked regardless of how many account ids are rotated in the payload.
const ipLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  keyGenerator: (req) =>
    req.ip || (req.connection && req.connection.remoteAddress) || "",
});

app.use(cors(corsOptions));

// #588 — Per-route request body size limits. A single JSON parser enforces a
// cap that depends on the endpoint type (auth 1kb / standard 10kb / bulk 100kb)
// instead of the previous uniform 10kb, and answers oversized payloads with 413.
app.use(bodySizeLimit);

// #177 — Resolve the API key tier before the limiter runs so it can apply the
// authenticated or anonymous ceiling, and fall back to anonymous for invalid
// keys.
app.use(apiKeyTier);
app.use(limiter);
const isPrimitive = (v) =>
  v === null || v === undefined || typeof v !== "object";

const rejectNestedObjects = (req, res, next) => {
  const sources = [req.query, req.body];
  for (const source of sources) {
    if (source && typeof source === "object") {
      for (const val of Object.values(source)) {
        if (!isPrimitive(val)) {
          // Responds directly rather than delegating, so the middleware stays
          // usable on its own — the same way validateSchema behaves.
          return res
            .status(400)
            .json(
              errorBody(
                "INVALID_INPUT",
                "Invalid parameter type: nested objects and arrays are not allowed.",
                { correlationId: req.correlationId },
              ),
            );
        }
      }
    }
  }
  next();
};

app.use(rejectNestedObjects);

// Enable HTTP response compression for responses exceeding 1KB (1024 bytes)
app.use(compression({ threshold: 1024 }));

const cleanupJob = scheduleCleanupJob();
const softDeletePurgeJob = scheduleSoftDeletePurgeJob(prisma);
const poolMonitor = schedulePoolMonitoring(prisma);
shutdownController.registerWorker("pool-monitor", poolMonitor);
shutdownController.registerWorker("cleanup-cron", cleanupJob);
shutdownController.registerWorker("soft-delete-purge-cron", softDeletePurgeJob);
if (tracingSdk) {
  shutdownController.registerWorker("otel-tracing", {
    close: () => tracingSdk.shutdown(),
  });
}

// ---------------------------------------------------------------------------
// #51 — ETag Caching Middleware for Federation Endpoint
// ---------------------------------------------------------------------------
// RFC 7232 §3.2: If-None-Match is a list of entity-tags compared weakly, or "*".
const ifNoneMatchMatches = (headerValue, etag) => {
  if (!headerValue) return false;
  if (headerValue.trim() === "*") return true;
  const opaque = (tag) => tag.trim().replace(/^W\//, "");
  return headerValue
    .split(",")
    .some((candidate) => opaque(candidate) === opaque(etag));
};

const etagCache = (req, res, next) => {
  const originalJson = res.json.bind(res);

  res.json = (body) => {
    // Only successful bodies are cacheable representations; error bodies
    // (e.g. validation failures carrying a per-request correlationId) are sent as-is.
    if (res.statusCode !== 200) {
      return originalJson(body);
    }

    const bodyString = JSON.stringify(body);
    const hash = crypto.createHash("sha256").update(bodyString).digest("hex");
    const etag = `"${hash}"`;

    res.set("ETag", etag);

    if (ifNoneMatchMatches(req.get("If-None-Match"), etag)) {
      return res.status(304).end();
    }

    return originalJson(body);
  };

  next();
};

const getLocalUserByAddress = async (address) =>
  poolGet(
    "SELECT username, address FROM username_registry WHERE address = $1 AND deleted_at IS NULL LIMIT 1",
    [address],
  );

const getLocalUserByUsername = async (username) =>
  poolGet(
    "SELECT username, address FROM username_registry WHERE username = $1 LIMIT 1",
    [username],
  );

const listLocalUsers = async (search, page, limit, cursorPoint = null) => {
  const searchPattern = `%${search}%`;
  const LIKE_FILTER =
    "WHERE (username LIKE ? COLLATE NOCASE OR address LIKE ? COLLATE NOCASE)";

  if (cursorPoint) {
    // Keyset mode for the fallback path as well. created_at is stored as an
    // ISO-8601 string, so lexicographic comparison matches chronological
    // ordering and the tuple predicate seeks straight past the cursor row.
    const rows = await poolAll(
      `SELECT username, address, created_at
      FROM username_registry
      ${LIKE_FILTER}
      AND (created_at < ? OR (created_at = ? AND username < ?))
      ORDER BY created_at DESC, username DESC
      LIMIT ?`,
      [
        searchPattern,
        searchPattern,
        String(cursorPoint.createdAt),
        String(cursorPoint.createdAt),
        String(cursorPoint.username),
        limit + 1,
      ],
    );
    const normalized = rows.map((row) => ({
      username: row.username,
      address: row.address,
      createdAt: row.created_at,
    }));
    const {
      rows: pageRows,
      hasMore,
      nextCursor,
    } = paginateByKeyset(normalized, limit);
    return cursorPaginatedResponse(
      pageRows.map((user) => ({
        username: user.username,
        address: user.address,
        created_at: user.createdAt,
      })),
      { limit, nextCursor, hasMore },
    );
  }

  const skip = (page - 1) * limit;
  const rows = await poolAll(
    `SELECT username, address, created_at
     FROM username_registry
     WHERE username ILIKE $1 OR address ILIKE $1
     ORDER BY created_at DESC
     LIMIT $2 OFFSET $3`,
    [searchPattern, limit, skip],
  );

  const countRow = await poolGet(
    `SELECT COUNT(*) AS "totalCount"
     FROM username_registry
     WHERE username ILIKE $1 OR address ILIKE $1`,
    [searchPattern],
  );

  const totalCount = Number(countRow?.totalCount || 0);
  return paginatedResponse(
    rows.map((user) => ({
      username: user.username,
      address: user.address,
      created_at: user.created_at,
    })),
    totalCount,
    { page, limit },
  );
};

const registerLocalUser = async ({ username, address, isPrimary = false }) => {
  // Rely on the UNIQUE constraint on username_registry.username rather than a
  // pre-check SELECT so concurrent requests cannot both pass the existence check
  // and then race to insert, producing a duplicate or an unhandled error.
  try {
    await poolRun(
      `INSERT INTO username_registry (username, address, created_at)
       VALUES ($1, $2, $3)`,
      [username, address, new Date().toISOString()],
    );
  } catch (err) {
    // 23505 = PostgreSQL unique_violation; SQLITE_CONSTRAINT covers SQLite.
    if (err.code === '23505' || err.code === 'SQLITE_CONSTRAINT' ||
        (err.message && err.message.includes('UNIQUE'))) {
      const conflictError = new Error(
        'Username is already taken. Please choose another.',
      );
      conflictError.statusCode = 409;
      throw conflictError;
    }
    throw err;
  }
};

/**
 * @openapi
 * /version:
 *   get:
 *     tags:
 *       - v1
 *     summary: Report the running deployment version
 *     responses:
 *       200:
 *         description: Deployment metadata
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [version, commitSha, contractId, nodeEnv]
 *               properties:
 *                 version:
 *                   type: string
 *                   description: Server version from package.json
 *                   example: 1.0.0
 *                 commitSha:
 *                   type: string
 *                   description: Commit the server was built from, or "unknown"
 *                 contractId:
 *                   type: string
 *                   description: Configured payment router contract, or "unknown"
 *                 nodeEnv:
 *                   type: string
 *                   example: production
 */
app.get("/version", (_req, res) => {
  const packageJson = require("./package.json");
  res.json({
    version: packageJson.version,
    commitSha: process.env.COMMIT_SHA || "unknown",
    contractId: process.env.CONTRACT_ID || "unknown",
    nodeEnv: process.env.NODE_ENV || "development",
  });
});

// Expose /metrics endpoint for Prometheus to scrape

/**
 * @openapi
 * /metrics:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /metrics
 *     responses:
 *       200:
 *         description: Success
 *       401:
 *         description: Unauthorized — missing or invalid METRICS_TOKEN
 *       403:
 *         description: Forbidden — METRICS_TOKEN is unset and the client is not 127.0.0.1
 */
app.get("/metrics", metricsAuth, async (req, res) => {
  try {
    res.set("Content-Type", getContentType());
    const metrics = await getMetrics();
    res.end(metrics);
  } catch (err) {
    logger.error(err, `[Correlation ID: ${req.correlationId}] Metrics error`);
    res.status(500).end(err.message);
  }
});

/**
 * @openapi
 * /federation:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /federation. Successful responses carry an ETag; send it back in If-None-Match to receive 304 Not Modified when the record is unchanged.
 *     responses:
 *       200:
 *         description: Success
 *         headers:
 *           ETag:
 *             description: Hash of the JSON body; changes only when the record changes.
 *             schema:
 *               type: string
 *       304:
 *         description: Not modified. The If-None-Match header matched the current ETag (weak tags, comma-separated lists and "*" are accepted).
 */
app.get(
  "/federation",
  ipLimiter,
  etagCache,
  validateSchema({ query: federationQuerySchema }),
  async (req, res, next) => {
    const { q: queryValue, type } = req.query;

    try {
      if (type === "id") {
        const cacheKey = federationIdKey(queryValue);
        const cached = await federationLookupCached(cacheKey, async () => {
          // #613 — an address can have several usernames; a reverse lookup
          // resolves to the primary one.
          const row = await prisma.user.findFirst({
            where: {
              address: { equals: queryValue, mode: "insensitive" },
              deletedAt: null,
            },
            select: {
              username: true,
              address: true,
              memoType: true,
              memo: true,
              flaggedAt: true,
            },
            orderBy: PRIMARY_USERNAME_ORDER,
          });

          if (!row) return null;
          if (row.flaggedAt) {
            const forbiddenError = new Error("Address is blocked");
            forbiddenError.statusCode = 403;
            throw forbiddenError;
          }

          const response = {
            stellar_address: `${row.username}*${process.env.DOMAIN || "localhost"}`,
            account_id: row.address,
          };
          if (row.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          return next(new ApiError("NOT_FOUND", "Address not found"));
        }

        return res.json(cached);
      } else if (type === "name" || !type) {
        const nameTag = normalizeNameTag(queryValue);
        const queryName = nameTag.toLowerCase();
        const cacheKey = federationNameKey(queryName);

        const cached = await federationLookupCached(cacheKey, async () => {
          let row;
          try {
            row = await prisma.user.findFirst({
              where: { username: queryName, deletedAt: null },
              select: {
                address: true,
                memoType: true,
                memo: true,
                flaggedAt: true,
              },
            });

            if (row && row.flaggedAt) {
              const forbiddenError = new Error("Address is blocked");
              forbiddenError.statusCode = 403;
              throw forbiddenError;
            }
          } catch (error) {
            if (error.statusCode === 403) throw error;
            if (!shouldFallbackToLocalRegistry(error)) {
              throw error;
            }

            const localRow = await getLocalUserByUsername(queryName);
            row = localRow
              ? { address: localRow.address, memoType: null, memo: null }
              : null;
          }

          const address = row?.address || USER_DATABASE[queryName];
          if (!address) return null;

          const response = {
            stellar_address: address,
            account_id: address,
          };
          if (row?.memoType) {
            response.memo_type = row.memoType;
            response.memo = row.memo;
          }
          return response;
        });

        if (!cached) {
          return next(new ApiError("NOT_FOUND", "Name tag not found"));
        }

        return res.json(cached);
      } else {
        return next(
          new ApiError(
            "INVALID_INPUT",
            "Unsupported query type. Supported types: 'id', 'name'",
          ),
        );
      }
    } catch (error) {
      const dbError = new Error("Database lookup failed", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);

// Initialise profanity filter once at module load (reused across requests).
const profanityFilter = new Filter();
const verifyFreighterRegistrationSignature = ({
  username,
  address,
  signature,
  signerAddress,
}) => {
  const message = `register:${username}:${address}`;
  const claimedSigner = signerAddress || address;

  if (!StrKey.isValidEd25519PublicKey(claimedSigner)) {
    const error = new Error("Invalid signer address format.");
    error.statusCode = 400;
    throw error;
  }

  const keypair = Keypair.fromPublicKey(claimedSigner);

  let signatureBuffer;
  if (Buffer.isBuffer(signature)) {
    signatureBuffer = signature;
  } else if (typeof signature === "string") {
    // If it's a 128-char hex string
    if (signature.length === 128 && /^[0-9a-fA-F]+$/.test(signature)) {
      signatureBuffer = Buffer.from(signature, "hex");
    } else {
      signatureBuffer = Buffer.from(signature, "base64");
      // If the resulting buffer is 86-88 bytes long, it might be the ASCII bytes of a base64 string (double encoded)
      if (signatureBuffer.length >= 80 && signatureBuffer.length <= 90) {
        const text = signatureBuffer.toString("utf8");
        if (/^[a-zA-Z0-9+/]+={0,2}$/.test(text)) {
          signatureBuffer = Buffer.from(text, "base64");
        }
      }
    }
  } else {
    throw new Error("Invalid message signature format.");
  }

  // --- SEP-0053 Verification Logic ---
  // Freighter adds a specific prefix and hashes the payload before signing
  const prefix = Buffer.from("Stellar Signed Message:\n", "utf8");
  const messageBytes = Buffer.from(message, "utf8");
  const payload = Buffer.concat([prefix, messageBytes]);
  const messageHash = crypto.createHash("sha256").update(payload).digest();

  // Verify against the hashed payload (SEP-0053) first
  if (!keypair.verify(messageHash, signatureBuffer)) {
    // If that fails, try verifying the raw message directly in case the wallet used signBlob
    if (!keypair.verify(messageBytes, signatureBuffer)) {
      // Also try verifying the payload without hashing it
      if (!keypair.verify(payload, signatureBuffer)) {
        const error = new Error("Signature verification failed.");
        error.statusCode = 401;
        throw error;
      }
    }
  }

  if (claimedSigner !== address) {
    const error = new Error(
      "Signer address does not match the connected wallet.",
    );
    error.statusCode = 401;
    throw error;
  }

  return claimedSigner;
};

/**
 * Registration endpoint with multi-signer threshold verification
 *
 * For single-signer accounts:
 * - Signature must be the account's public key or a registered signer
 * - Basic validation of address format
 *
 * For multi-signer accounts (enterprise):
 * - Fetches account signers and thresholds from Horizon
 * - Validates that provided signature(s) meet minimum threshold
 * - Ensures authorization requirements are satisfied
 */

/**
 * @openapi
 * /register:
 *   post:
 *     tags:
 *       - v1
 *     description: POST /register
 *     responses:
 *       200:
 *         description: Success
 */
app.post(
  "/register",
  ipLimiter,
  idempotencyMiddleware(redisClient),
  requireJson,
  (req, _res, next) => {
    if (isReservedUsername(req.body?.username)) {
      return next(new ApiError("FORBIDDEN", "This username is reserved."));
    }
    return next();
  },
  validateSchema({ body: registerBodySchema }),
  async (req, res, next) => {
    // registerBodySchema has already guaranteed that username is a trimmed
    // 3-20 character alphanumeric string and address is a non-empty trimmed
    // string, so those shape checks are not repeated here.
    const safeUsername = xss(req.body.username);
    const username = normalizeNameTag(safeUsername);
    const {
      address,
      memo_type: memoType,
      memo,
      signature = "",
      signerAddress = "",
    } = req.body;

    if (address.toUpperCase().startsWith("S")) {
      return next(
        new ApiError(
          "INVALID_INPUT",
          "Never share your Secret Key. Please register using your Public Key (starts with G).",
        ),
      );
    }

    // Extract the username part before the * for the profanity check
    const usernameLocalPart = username.includes("*")
      ? username.split("*")[0]
      : username;

    // Reject usernames containing profanity or offensive words.
    if (profanityFilter.isProfane(usernameLocalPart)) {
      return next(
        new ApiError("INVALID_INPUT", "Username contains restricted words"),
      );
    }

    if (!StrKey.isValidEd25519PublicKey(address)) {
      return next(new ApiError("INVALID_INPUT", "Invalid Stellar address"));
    }

    const memoError = validateMemo(memoType, memo);
    if (memoError) {
      return next(new ApiError("INVALID_INPUT", memoError));
    }

    const normalizedUsername = username.toLowerCase();

    try {
      // #613 — an address may carry several usernames (aliases). Registration
      // adds another while the address is under the cap; the first username
      // registered for an address becomes its primary. Reverse (type=id)
      // federation lookups resolve to that primary.
      let usernameCount = 0;
      try {
        usernameCount = await prisma.user.count({
          where: { address, deletedAt: null },
        });
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        // Degraded path: the exact alias count is unavailable, so fall back to
        // a presence check. The 5-username cap is enforced best-effort here.
        usernameCount = (await getLocalUserByAddress(address)) ? 1 : 0;
      }

      if (usernameCount >= MAX_USERNAMES_PER_ADDRESS) {
        return next(
          new ApiError(
            "CONFLICT",
            `This address already has the maximum of ${MAX_USERNAMES_PER_ADDRESS} federation usernames.`,
          ),
        );
      }
      const isPrimary = usernameCount === 0;

      let verificationResult = null;
      if (signature) {
        const isLegacyPublicKeyFlow =
          StrKey.isValidEd25519PublicKey(signature) && !signerAddress;

        if (isLegacyPublicKeyFlow) {
          verificationResult = await verifyMultiSignerThreshold(
            address,
            [signature],
            {
              operationType: "management",
            },
          );

          if (!verificationResult.success) {
            const verificationError = new Error(
              verificationResult.errorMessage ||
                "Signature verification failed",
            );
            verificationError.statusCode = 401;
            throw verificationError;
          }
        } else {
          const claimedSigner = verifyFreighterRegistrationSignature({
            username: req.body.username,
            address: req.body.address, // Make sure this is using the raw body too!
            signature,
            signerAddress,
          });

          verificationResult = {
            success: true,
            accountId: claimedSigner,
            operationType: "message",
            requiredThreshold: 1,
            totalWeight: 1,
            signatureCount: 1,
            uniqueSignerCount: 1,
            signatures: [
              {
                publicKey: claimedSigner,
                weight: 1,
                isValid: true,
              },
            ],
            thresholds: {
              low_threshold: 1,
              med_threshold: 1,
              high_threshold: 1,
            },
            signerCount: 1,
            errorMessage: null,
          };
        }
      }

      try {
        await prisma.user.create({
          data: {
            username: normalizedUsername,
            address,
            isPrimary,
            ...(memoType && { memoType, memo }),
          },
        });
        // Invalidate any stale federation cache entries for this username/address
        invalidateFederationCache(normalizedUsername, address);
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        await registerLocalUser({
          username: normalizedUsername,
          address,
          isPrimary,
        });
      }

      await recordActivity(prisma, {
        username: normalizedUsername,
        action: ACTIVITY_ACTIONS.USER_REGISTERED,
        metadata: {
          address,
          is_primary: isPrimary,
          ...(memoType && { memo_type: memoType }),
        },
        req,
      });

      return res.status(201).json({
        ok: true,
        username: normalizedUsername,
        address,
        is_primary: isPrimary,
        federation_address: `${normalizedUsername}*${process.env.DOMAIN || "localhost"}`,
        ...(verificationResult && {
          verification: {
            accountId: verificationResult.accountId,
            signerCount: verificationResult.signerCount,
            thresholdMet: verificationResult.success,
            requiredThreshold: verificationResult.requiredThreshold,
            providedWeight: verificationResult.totalWeight,
          },
        }),
        ...(memoType && { memo_type: memoType, memo }),
      });
    } catch (error) {
      if (
        error.code === "23505" ||
        error.code === "P2002" ||
        (error.message && error.message.includes("UNIQUE"))
      ) {
        return next(
          new ApiError(
            "CONFLICT",
            "Username is already taken. Please choose another.",
          ),
        );
      }

      // Handle verification errors
      if (error.message && error.message.includes("Account not found")) {
        const notFoundError = new Error(
          `Account not found on Horizon: ${address}`,
        );
        notFoundError.statusCode = 404;
        return next(notFoundError);
      }

      // Handle signature verification errors
      if (error.statusCode === 401) {
        return next(error);
      }

      // A Horizon timeout keeps its own code and 502 status
      if (error.code === "UPSTREAM_ERROR") {
        return next(error);
      }

      // Handle other errors
      logger.error({ err: error.message }, "Registration error:");
      const registrationError = new Error(
        `Registration verification failed: ${error.message}`,
      );
      registrationError.statusCode = 500;
      return next(registrationError);
    }
  },
);

app.all("/register", (req, res, next) =>
  next(new ApiError("METHOD_NOT_ALLOWED")),
);

/**
 * @openapi
 * /aliases/{username}/primary:
 *   post:
 *     tags:
 *       - v1
 *     summary: Promote an existing alias to be the primary username for its address
 *     description: >
 *       Requires authentication. Only the owner of the alias may promote it.
 *       Promoting an alias that is already primary is a no-op success.
 *     parameters:
 *       - in: path
 *         name: username
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: The alias is now the primary username for its address
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Caller does not own this alias
 *       404:
 *         description: Alias not found
 */
app.post(
  "/aliases/:username/primary",
  requireAuth,
  asyncHandler(async (req, res, next) => {
    const username = String(req.params.username || "").toLowerCase();
    const callerAddress = req.user && (req.user.address || req.user.publicKey);

    if (!callerAddress) {
      return next(new ApiError("UNAUTHORIZED"));
    }

    const alias = await prisma.user.findFirst({
      where: { username, deletedAt: null },
    });

    if (!alias) {
      return next(new ApiError("NOT_FOUND", "Alias not found"));
    }

    if (alias.address !== callerAddress) {
      return next(
        new ApiError("FORBIDDEN", "Only the alias owner can promote it"),
      );
    }

    if (alias.isPrimary) {
      return res.json({
        ok: true,
        username: alias.username,
        address: alias.address,
        is_primary: true,
      });
    }

    // Demote the current primary and promote this alias atomically so a
    // failure can never leave the address with zero or two primaries.
    await prisma.$transaction([
      prisma.user.updateMany({
        where: { address: alias.address, deletedAt: null, isPrimary: true },
        data: { isPrimary: false },
      }),
      prisma.user.update({
        where: { username: alias.username },
        data: { isPrimary: true },
      }),
    ]);

    return res.json({
      ok: true,
      username: alias.username,
      address: alias.address,
      is_primary: true,
    });
  }),
);

/**
 * @openapi
 * /lookup:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /lookup
 *     responses:
 *       200:
 *         description: Success
 */
app.get(
  "/lookup",
  validateSchema({ query: lookupQuerySchema }),
  async (req, res, next) => {
    const { address = "", search = "" } = req.query;

    if (address) {
      try {
        const result = await lookupCached(address, async () => {
          let row;
          try {
            // #613 — an address can have several usernames; return the primary.
            row = await prisma.user.findFirst({
              where: { address, deletedAt: null },
              select: { username: true },
              orderBy: PRIMARY_USERNAME_ORDER,
            });
          } catch (error) {
            if (!shouldFallbackToLocalRegistry(error)) {
              throw error;
            }
            row = await getLocalUserByAddress(address);
          }
          return row ? { username: row.username, address } : null;
        });

        if (!result) {
          const notFoundError = new Error(
            "Username not found for this address",
          );
          notFoundError.statusCode = 404;
          return next(notFoundError);
        }

        return res.json(result);
      } catch (err) {
        logger.error(err, "🚨 ACTUAL PRISMA ERROR:");

        const dbError = new Error("Database lookup failed", { cause: err });
        dbError.statusCode = 500;
        return next(dbError);
      }
    }

    const {
      limit: cursorLimit,
      cursor,
      invalid: invalidCursor,
    } = parseCursorQuery(req.query);
    const { page, limit, skip } = parsePagination(req.query);
    if (invalidCursor) {
      return next(new ApiError("INVALID_INPUT", "Invalid cursor parameter"));
    }

    const where = {
      deletedAt: null,
      OR: [
        { username: { contains: search, mode: "insensitive" } },
        { address: { contains: search, mode: "insensitive" } },
      ],
    };

    try {
      let response = null;
      try {
        if (cursor) {
          // Keyset mode: seek straight past the cursor row instead of skipping
          // every preceding row, so deep pages cost the same as page one.
          const candidates = await prisma.user.findMany({
            where: { AND: [where, keysetWhereDesc(cursor)] },
            orderBy: [{ createdAt: "desc" }, { username: "desc" }],
            take: cursorLimit + 1,
          });
          const { rows, hasMore, nextCursor } = paginateByKeyset(
            candidates,
            cursorLimit,
          );
          response = cursorPaginatedResponse(
            rows.map((user) => ({
              username: user.username,
              address: user.address,
              created_at: user.createdAt.toISOString(),
            })),
            { limit: cursorLimit, nextCursor, hasMore },
          );
        } else {
          const [totalCount, rows] = await prisma.$transaction([
            prisma.user.count({ where }),
            prisma.user.findMany({
              where,
              orderBy: [{ createdAt: "desc" }, { username: "desc" }],
              skip,
              take: limit,
            }),
          ]);

          response = paginatedResponse(
            rows.map((user) => ({
              username: user.username,
              address: user.address,
              created_at: user.createdAt.toISOString(),
            })),
            totalCount,
            { page, limit },
          );
        }
      } catch (error) {
        if (!shouldFallbackToLocalRegistry(error)) {
          throw error;
        }

        response = await listLocalUsers(search, page, limit, cursor);
      }

      return res.json(response);
    } catch (error) {
      const dbError = new Error("Database lookup failed", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);

/**
 * @openapi
 * /users:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /users
 *     responses:
 *       200:
 *         description: Success
 */
app.get(
  "/users",
  validateSchema({ query: usersQuerySchema }),
  async (req, res, next) => {
    const {
      limit: cursorLimit,
      cursor,
      invalid: invalidCursor,
    } = parseCursorQuery(req.query);
    const { page, limit, skip } = parsePagination(req.query);
    if (invalidCursor) {
      return next(new ApiError("INVALID_INPUT", "Invalid cursor parameter"));
    }
    const search = req.query.search ?? null;

    const where = search
      ? {
          deletedAt: null,
          OR: [
            { username: { contains: search, mode: "insensitive" } },
            { address: { contains: search, mode: "insensitive" } },
          ],
        }
      : { deletedAt: null };

    try {
      if (cursor) {
        // Keyset mode: seek straight past the cursor row instead of skipping
        // every preceding row, so deep pages cost the same as page one.
        const candidates = await prisma.user.findMany({
          where: { AND: [where, keysetWhereDesc(cursor)] },
          orderBy: [{ createdAt: "desc" }, { username: "desc" }],
          take: cursorLimit + 1,
        });
        const { rows, hasMore, nextCursor } = paginateByKeyset(
          candidates,
          cursorLimit,
        );
        const data = rows.map((user) => ({
          username: user.username,
          address: user.address,
          created_at: user.createdAt ? user.createdAt.toISOString() : undefined,
        }));
        return res.json(
          cursorPaginatedResponse(data, {
            limit: cursorLimit,
            nextCursor,
            hasMore,
          }),
        );
      }

      const [totalCount, rows] = await prisma.$transaction([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { username: "desc" }],
          skip,
          take: limit,
        }),
      ]);

      const totalPages = Math.ceil(totalCount / limit);
      const data = rows.map((user) => ({
        username: user.username,
        address: user.address,
        created_at: user.createdAt ? user.createdAt.toISOString() : undefined,
      }));

      res.json({
        data,
        meta: {
          total: totalCount,
          totalCount,
          page,
          currentPage: page,
          limit,
          totalPages,
        },
        totalCount,
        totalPages,
        currentPage: page,
      });
    } catch (error) {
      const dbError = new Error("Database error", { cause: error });
      dbError.statusCode = 500;
      return next(dbError);
    }
  },
);
// Request versioning: URI (/api/v1, /api/v2) first, then Accept-Version /
// API-Version header, defaulting to v1. Routers below then decide routing.
app.use(apiVersion);

// RFC 8594 deprecation headers: attaches Deprecation/Sunset/Link to endpoints
// listed in src/config/deprecations.js and logs a server-side warning.
app.use(deprecationMiddleware());

// v2 first so an explicit /api/v2 request wins over the unversioned fallback.
app.use("/api/v2", v2Router);
// Explicit v1 mount, then /api (no version) and the legacy unversioned root
// both resolve to v1 so existing clients keep working unchanged.
app.use("/api/v1", v1Router);
// #492 — Strict rate limiter for auth/login endpoints. These are prime
// brute-force targets, so they get a much tighter budget than the global
// limiter. Uses the same Redis-backed store so the limit is shared across
// all distributed nodes.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  store: redisClient
    ? new RedisStore({
        sendCommand: (...args) => redisClient.sendCommand(args),
      })
    : undefined,
  standardHeaders: true,
  legacyHeaders: true,
  message: errorBody(
    "RATE_LIMITED",
    "Too many requests, please try again later.",
  ),
  keyGenerator: (req) =>
    req.ip || (req.connection && req.connection.remoteAddress) || "",
});

app.use("/api", v1Router);
app.use("/", v1Router);
// Auth endpoints (email OTP verification) - uses Redis when available
app.use(
  "/auth",
  authLimiter,
  require("./src/routes/v1/authRoutes")(redisClient),
);

// API key management endpoints (rotation, invalidation, listing)
app.use("/auth/api-keys", require("./src/routes/v1/apiKeyRoutes")(redisClient));

// #497 — Expose RSA public key as a JWKS document so external services can
// verify RS256-signed tokens without sharing a secret.

/**
 * @openapi
 * /.well-known/jwks.json:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /.well-known/jwks.json
 *     responses:
 *       200:
 *         description: Success
 */
app.get("/.well-known/jwks.json", (_req, res) => {
  try {
    const { getJwks } = require("./src/utils/jwt");
    const jwks = getJwks();
    res.setHeader("Content-Type", "application/json");
    // Cache for 1 hour — key rotations are infrequent and consumers should
    // re-fetch on verification failure anyway.
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.json(jwks);
  } catch (err) {
    logger.warn({ err }, "JWKS endpoint: JWT_PUBLIC_KEY is not configured");
    return res
      .status(503)
      .json({ error: "JWKS not available: public key not configured." });
  }
});

/**
 * @openapi
 * /.well-known/stellar.toml:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /.well-known/stellar.toml
 *     responses:
 *       200:
 *         description: Success
 *       404:
 *         description: No domain is configured (STELLAR_TAG_DOMAIN unset or invalid)
 */
app.get("/.well-known/stellar.toml", (_req, res, next) => {
  // Accept STELLAR_TAG_DOMAIN as either a bare host (example.com) or a URL
  // (https://example.com/); the scheme and trailing slash are stripped.
  const configuredHost = (process.env.STELLAR_TAG_DOMAIN || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const domainIsValid = /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/i.test(
    configuredHost,
  );

  const federationServer =
    process.env.FEDERATION_SERVER_URL ||
    (domainIsValid ? `https://${configuredHost}/federation` : null);

  // Never publish "https://undefined/federation" or a value that could break
  // out of the quoted TOML string.
  if (!federationServer) {
    return next(
      new ApiError("NOT_FOUND", "stellar.toml is not configured for this domain."),
    );
  }

  res.header("Access-Control-Allow-Origin", "*");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.send(`FEDERATION_SERVER="${federationServer}"\n`);
});

/**
 * @openapi
 * /api/v1/time:
 *   get:
 *     tags:
 *       - v1
 *     description: GET /api/v1/time
 *     responses:
 *       200:
 *         description: Success
 */
app.get("/api/v1/time", (_req, res) => {
  res.status(200).json({ time: new Date().toISOString() });
});

app.use(require("./src/routes/v1/healthRoutes")(redisClient));

// #295 — Report 5xx errors to Sentry (via defaultShouldHandleError) before
// they reach our own JSON error handler below.
if (process.env.SENTRY_DSN) {
  Sentry.setupExpressErrorHandler(app);
}

// Unmatched routes and every error share the standard envelope.
app.use(notFoundHandler);
app.use(buildErrorHandler(isPrismaConnectionError));

const gracefulShutdown = (
  server,
  prismaClient,
  signal,
  redis = null,
  options = {},
) => shutdownController.shutdown(server, prismaClient, signal, redis, options);

if (require.main === module) {
  const {
    checkMigrations,
    enforceMigrationPolicy,
  } = require("./src/migrate-check");

  const startServer = () => {
    const server = app.listen(PORT, "0.0.0.0", () => {
      logger.info(`Server successfully initialized on port ${PORT}`);
    });

    server.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        logger.error(
          e,
          `Port ${PORT} is in use, forcing shutdown so Railway can restart cleanly.`,
        );
        process.exit(1);
      }
    });

    process.on("SIGTERM", (sig) =>
      gracefulShutdown(server, prisma, sig, redisClient),
    );
    process.on("SIGINT", (sig) =>
      gracefulShutdown(server, prisma, sig, redisClient),
    );
  };

  // Verify the database is not out of sync with the Prisma migrations before
  // binding a port, so schema drift surfaces as a clear startup error instead
  // of a cryptic failure on the first query. In strict mode this exits
  // (non-zero) when migrations are pending; in permissive mode it warns and
  // continues. The server only boots once the result is known.
  checkMigrations()
    .then((result) => {
      const { shouldExit } = enforceMigrationPolicy(result);
      if (shouldExit) {
        logger.error(
          "[migrate-check] Aborting startup: database migrations are not applied.",
        );
        process.exit(1);
      }
      startServer();
    })
    .catch((err) => {
      // Unexpected failure running the check itself — refuse to start deceptively
      // healthy when we couldn't validate schema parity.
      logger.error(
        err,
        "[migrate-check] Failed to verify migration status at startup.",
      );
      process.exit(1);
    });
}

module.exports = {
  app,
  gracefulShutdown,
  shutdownController,
  rejectNestedObjects,
  validateMemo,
};
