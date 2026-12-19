const http = require('http');
const client = require('prom-client');
const { getPoolMetrics } = require('./db-pool-monitor');
const { logger } = require('./logger');

// Collect default Node.js metrics (memory, CPU, event loop, etc.)
const collectDefaultMetrics = client.collectDefaultMetrics;
collectDefaultMetrics({ prefix: 'stellar_tags_' });

// Custom counter: total HTTP requests by method, route, status
const httpRequestCounter = new client.Counter({
  name: 'stellar_tags_http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
});

// Custom histogram: request duration in seconds, bucketed for SLO work
// (10ms, 50ms, 100ms, 500ms, 1s, 5s) so p50/p95/p99 latency can be derived.
const httpRequestDuration = new client.Histogram({
  name: 'stellar_tags_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
});

// The Prisma and Redis clients are created after this module is imported, so
// they are registered later via setMetricsSources and read at scrape time.
let prismaSource = null;
let redisSource = null;

/**
 * Registers the live clients the connection gauges report on. Passing a null
 * client (e.g. Redis with no REDIS_URL) leaves its gauge reporting zero.
 */
function setMetricsSources({ prisma, redisClient } = {}) {
  if (prisma !== undefined) prismaSource = prisma;
  if (redisClient !== undefined) redisSource = redisClient;
}

const EMPTY_POOL = { active: 0, idle: 0, size: 0, waiters: 0 };

// Every pool gauge needs the same snapshot, and prom-client collects them
// concurrently within one scrape. Sharing the in-flight promise keeps that to a
// single $metrics.json() call per scrape instead of one per gauge.
let inFlightPoolRead = null;

function readPoolMetrics() {
  if (!prismaSource) {
    return Promise.resolve(EMPTY_POOL);
  }

  if (!inFlightPoolRead) {
    inFlightPoolRead = getPoolMetrics(prismaSource)
      .then((metrics) => metrics || EMPTY_POOL)
      .finally(() => {
        inFlightPoolRead = null;
      });
  }

  return inFlightPoolRead;
}

// Gauge: database connections currently open in the Prisma pool
const dbPoolConnectionsOpen = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_open',
  help: 'Database connections currently open in the Prisma pool',
  async collect() {
    this.set((await readPoolMetrics()).size);
  },
});

// Gauge: open connections currently executing a query
const dbPoolConnectionsBusy = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_busy',
  help: 'Database connections currently executing a query',
  async collect() {
    this.set((await readPoolMetrics()).active);
  },
});

// Gauge: open connections not currently in use
const dbPoolConnectionsIdle = new client.Gauge({
  name: 'stellar_tags_db_pool_connections_idle',
  help: 'Database connections open but not currently in use',
  async collect() {
    this.set((await readPoolMetrics()).idle);
  },
});

// Gauge: queries queued because every pooled connection is busy
const dbPoolQueriesWaiting = new client.Gauge({
  name: 'stellar_tags_db_pool_queries_waiting',
  help: 'Queries queued waiting for a free database connection',
  async collect() {
    this.set((await readPoolMetrics()).waiters);
  },
});

// Gauge: the shared Redis client holds a single connection, so this reports 1
// while that connection is ready for commands and 0 otherwise.
const redisConnectionsActive = new client.Gauge({
  name: 'stellar_tags_redis_connections_active',
  help: 'Redis connections ready to accept commands (0 when unconfigured or disconnected)',
  collect() {
    this.set(redisSource?.isReady ? 1 : 0);
  },
});

// Counter: webhook deliveries by final outcome. Retried attempts are not counted
// until the delivery either succeeds or fails for good.
const webhookDeliveriesTotal = new client.Counter({
  name: 'webhook_deliveries_total',
  help: 'Total number of webhook deliveries by final outcome',
  labelNames: ['status'],
});

// Export both series from the start so rate() sees the first increment.
webhookDeliveriesTotal.inc({ status: 'success' }, 0);
webhookDeliveriesTotal.inc({ status: 'failure' }, 0);

// Histogram: duration of each delivery attempt. Attempts abort after 10s.
const webhookDeliveryDuration = new client.Histogram({
  name: 'webhook_delivery_duration_seconds',
  help: 'Duration of webhook delivery attempts in seconds',
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
});

const DLQ_READ_TIMEOUT_MS = 1000;
let inFlightDlqRead = null;

async function countDlqEntries() {
  try {
    return await prismaSource.webhookDLQ.count({ where: { replayed: false } });
  } catch (err) {
    logger.warn({ err }, '[metrics] Could not read webhook DLQ size');
    return null;
  }
}

// Resolves to null when the size is unavailable. The wait is bounded because a
// saturated pool would otherwise stall the scrape, hiding the pool gauges
// exactly when they matter; a slow query is shared by later scrapes.
async function readDlqSize() {
  if (!prismaSource?.webhookDLQ) return null;

  if (!inFlightDlqRead) {
    inFlightDlqRead = countDlqEntries().finally(() => {
      inFlightDlqRead = null;
    });
  }

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), DLQ_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([inFlightDlqRead, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Gauge: dead-lettered webhooks not yet replayed. Read from the database at
// scrape time so replays and pruning, which may happen in another process, are
// reflected too. Keeps its last value when the database cannot be read.
const webhookDlqSize = new client.Gauge({
  name: 'webhook_dlq_size',
  help: 'Webhook deliveries in the dead-letter queue awaiting replay',
  async collect() {
    const size = await readDlqSize();
    if (Number.isFinite(size)) this.set(size);
  },
});

/**
 * Express middleware that tracks request count and latency.
 * Attach to app BEFORE route handlers.
 */
function metricsMiddleware(req, res, next) {
  const start = Date.now();

  res.on('finish', () => {
    const duration = (Date.now() - start) / 1000;
    // Normalize the route label: use the matched route template from
    // req.route.path (e.g. "/users/:username/activity") so concrete parameter
    // values never become label values, include the router mount prefix
    // (e.g. "/api/v1"), and collapse unmatched/404 paths to "unknown" so label
    // cardinality stays bounded even under arbitrary-path probing.
    const route = req.route?.path
      ? `${req.baseUrl || ''}${req.route.path}`
      : 'unknown';
    const labels = {
      method: req.method,
      route,
      status_code: res.statusCode.toString(),
    };

    httpRequestCounter.inc(labels);
    httpRequestDuration.observe(labels, duration);
  });

  next();
}

/**
 * Returns Prometheus-format metrics as a string.
 */
async function getMetrics() {
  return client.register.metrics();
}

/**
 * Returns the content type for Prometheus scraping.
 */
function getContentType() {
  return client.register.contentType;
}

/**
 * Serves GET /metrics on its own port, for processes without an Express app.
 * Honours METRICS_TOKEN the same way the API server's /metrics route does.
 *
 * @param {number|string} port
 * @returns {import('http').Server}
 */
function startMetricsServer(port) {
  const server = http.createServer(async (req, res) => {
    const [pathname, query = ''] = req.url.split('?');
    if (req.method !== 'GET' || pathname !== '/metrics') {
      res.writeHead(404).end();
      return;
    }

    const token = process.env.METRICS_TOKEN;
    const authHeader = req.headers.authorization || '';
    const provided = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : new URLSearchParams(query).get('token');
    if (token && provided !== token) {
      res.writeHead(401).end();
      return;
    }

    try {
      const metrics = await getMetrics();
      res.writeHead(200, { 'Content-Type': getContentType() }).end(metrics);
    } catch (err) {
      logger.error({ err }, '[metrics] Failed to collect metrics');
      res.writeHead(500).end();
    }
  });

  // Losing metrics must not take the host process down with it.
  server.on('error', (err) => {
    logger.error({ err }, `[metrics] Metrics server error on port ${port}`);
  });

  return server.listen(port, () => {
    logger.info(`[metrics] Serving /metrics on port ${port}`);
  });
}

module.exports = {
  metricsMiddleware,
  getMetrics,
  getContentType,
  startMetricsServer,
  setMetricsSources,
  dbPoolConnectionsOpen,
  dbPoolConnectionsBusy,
  dbPoolConnectionsIdle,
  dbPoolQueriesWaiting,
  redisConnectionsActive,
  webhookDeliveriesTotal,
  webhookDeliveryDuration,
  webhookDlqSize,
};
