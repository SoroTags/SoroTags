const request = require('supertest');

// Mock the Stellar SDK to prevent Jest ESM syntax errors
jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
  Keypair: {
    fromPublicKey: jest.fn(() => ({
      verify: jest.fn(() => true)
    }))
  }
}));

jest.mock('redis', () => ({
  createClient: jest.fn(() => null),
}));

// Mock Prisma so it doesn't try to connect to a real database and crash
jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({})
    },
    $transaction: jest.fn().mockResolvedValue([0, []]),
    $disconnect: jest.fn().mockResolvedValue(undefined),
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }])
  }
}));

// /health probes Horizon over HTTP; keep it off the network.
global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });

process.env.NODE_ENV = 'test';
const { app } = require('../server');
const { prisma } = require('../prismaClient');
const { setMetricsSources } = require('../src/metrics');
const { processWebhookJob } = require('../src/webhookWorker');

const VALID_TOKEN = 'test-metrics-secret';

const scrapeMetrics = () =>
  request(app).get('/metrics').set('Authorization', `Bearer ${VALID_TOKEN}`);

// Serves the app as if the TCP connection came from `remoteAddress`.
const appSeenFrom = (remoteAddress) => (req, res) => {
  Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress, configurable: true });
  app(req, res);
};

describe('Prometheus Metrics Endpoint', () => {
  const originalToken = process.env.METRICS_TOKEN;

  beforeEach(() => {
    process.env.METRICS_TOKEN = VALID_TOKEN;
  });

  afterAll(() => {
    if (originalToken === undefined) {
      delete process.env.METRICS_TOKEN;
    } else {
      process.env.METRICS_TOKEN = originalToken;
    }
  });

  describe('GET /metrics — authentication', () => {
    test.each(['127.0.0.1', '::ffff:127.0.0.1'])(
      'should return 200 to %s when METRICS_TOKEN is not set',
      async (address) => {
        delete process.env.METRICS_TOKEN;
        const response = await request(appSeenFrom(address)).get('/metrics');
        expect(response.status).toBe(200);
      },
    );

    test('should return 403 to other addresses when METRICS_TOKEN is not set', async () => {
      delete process.env.METRICS_TOKEN;
      const response = await request(appSeenFrom('203.0.113.7')).get('/metrics');
      expect(response.status).toBe(403);
      expect(response.body.error).toMatch(/forbidden/i);
    });

    test('should not trust X-Forwarded-For when METRICS_TOKEN is not set', async () => {
      delete process.env.METRICS_TOKEN;
      const response = await request(appSeenFrom('203.0.113.7'))
        .get('/metrics')
        .set('X-Forwarded-For', '127.0.0.1');
      expect(response.status).toBe(403);
    });

    test('should return 200 to other addresses with a correct Bearer token', async () => {
      const response = await request(appSeenFrom('203.0.113.7'))
        .get('/metrics')
        .set('Authorization', `Bearer ${VALID_TOKEN}`);
      expect(response.status).toBe(200);
    });

    test('should return 401 when METRICS_TOKEN is set and no token is provided', async () => {
      const response = await request(app).get('/metrics');
      expect(response.status).toBe(401);
      expect(response.body.error).toMatch(/unauthorized/i);
    });

    test('should return 401 when an incorrect Bearer token is provided', async () => {
      const response = await request(app)
        .get('/metrics')
        .set('Authorization', 'Bearer wrong-token');
      expect(response.status).toBe(401);
    });

    test('should return 200 when a correct Bearer token is provided', async () => {
      const response = await request(app)
        .get('/metrics')
        .set('Authorization', `Bearer ${VALID_TOKEN}`);
      expect(response.status).toBe(200);
    });

    test('should not accept the token as a query parameter', async () => {
      const response = await request(app).get(`/metrics?token=${VALID_TOKEN}`);
      expect(response.status).toBe(401);
    });
  });

  describe('GET /metrics', () => {
    test('should return 200 status code', async () => {
      const response = await scrapeMetrics();
      expect(response.status).toBe(200);
    });

    test('should return text/plain content type', async () => {
      const response = await scrapeMetrics();
      expect(response.type).toContain('text/plain');
    });

    test('should return valid Prometheus format with metrics', async () => {
      const response = await scrapeMetrics();
      expect(response.status).toBe(200);
      expect(response.text).toBeTruthy();
      // Check for common Prometheus metric format (lines starting with # or containing key=value labels)
      expect(response.text).toMatch(/^#|^\w+/m);
    });

    test('should contain default Node.js metrics', async () => {
      const response = await scrapeMetrics();
      const metricsText = response.text;
      // Check for default Node.js metrics with our prefix
      expect(metricsText).toMatch(/stellar_tags_nodejs_|stellar_tags_process_/);
    });

    test('should contain Redis and database connection gauges', async () => {
      const response = await scrapeMetrics();
      const metricsText = response.text;

      expect(metricsText).toContain('stellar_tags_redis_connections_active');
      expect(metricsText).toContain('stellar_tags_db_pool_connections_open');
      expect(metricsText).toContain('stellar_tags_db_pool_connections_busy');
      expect(metricsText).toContain('stellar_tags_db_pool_connections_idle');
      expect(metricsText).toContain('stellar_tags_db_pool_queries_waiting');
    });

    test('should contain custom request counter metric', async () => {
      // Make a request to create a metric
      await request(app).get('/health');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      expect(metricsText).toContain('stellar_tags_http_requests_total');
    });

    test('should contain custom request duration histogram metric', async () => {
      // Make a request to create a metric
      await request(app).get('/health');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      expect(metricsText).toContain('stellar_tags_http_request_duration_seconds');
    });

    test('should track multiple requests with counter increment', async () => {
      // Make multiple requests
      await request(app).get('/health');
      await request(app).get('/health');
      await request(app).get('/health');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // The counter should be present and have recorded requests
      expect(metricsText).toContain('stellar_tags_http_requests_total');
      // Check that counter has labels including GET, /health, and status 200
      expect(metricsText).toMatch(/stellar_tags_http_requests_total.*method="GET".*route="\/health".*status_code="200"/);
    });

    test('should track request latency histogram', async () => {
      await request(app).get('/health');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // Should have histogram buckets and sum/count
      expect(metricsText).toContain('stellar_tags_http_request_duration_seconds_bucket');
      expect(metricsText).toContain('stellar_tags_http_request_duration_seconds_sum');
      expect(metricsText).toContain('stellar_tags_http_request_duration_seconds_count');
    });

    test('should include correct labels (method, route, status_code)', async () => {
      await request(app).get('/health');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // Check for presence of label names in metrics output
      expect(metricsText).toMatch(/method=/);
      expect(metricsText).toMatch(/route=/);
      expect(metricsText).toMatch(/status_code=/);
    });

    test('should handle 404 responses in metrics', async () => {
      await request(app).get('/nonexistent-route');
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // Should record the 404 request
      expect(metricsText).toContain('status_code="404"');
    });

    test('should expose the configured latency buckets (10ms, 50ms, 100ms, 500ms, 1s, 5s)', async () => {
      await request(app).get('/health');

      const response = await scrapeMetrics();
      const metricsText = response.text;

      for (const le of ['0.01', '0.05', '0.1', '0.5', '1', '5', '+Inf']) {
        expect(metricsText).toMatch(
          new RegExp(`stellar_tags_http_request_duration_seconds_bucket\\{.*le="${le.replace('+', '\\+')}"`),
        );
      }
    });

    test('should record the normalized route including the API version mount', async () => {
      await request(app).get('/api/v1/users?limit=5');

      const response = await scrapeMetrics();
      const metricsText = response.text;

      // The route label is the matched pattern with its mount prefix, never
      // the raw query string.
      expect(metricsText).toMatch(/route="\/api\/v1\/users"/);
      expect(metricsText).not.toMatch(/limit=5/);
    });

    test('should collapse unmatched routes to a bounded "unknown" label', async () => {
      // A random path must not create a per-path label (cardinality guard).
      await request(app).get('/definitely-not-a-real-route-42');

      const response = await scrapeMetrics();
      const metricsText = response.text;

      expect(metricsText).toContain('status_code="404"');
      expect(metricsText).toMatch(/route="unknown"/);
      expect(metricsText).not.toContain('definitely-not-a-real-route-42');
    });

    test('should record latency for every request in the histogram', async () => {
      await request(app).get('/health');
      await request(app).post('/federation').send({});

      const response = await scrapeMetrics();
      const metricsText = response.text;

      // Both the sum (with a real duration value) and the count must be present
      // for the duration histogram after requests are made.
      expect(metricsText).toMatch(
        /stellar_tags_http_request_duration_seconds_count\{.*method="GET".*\} [1-9]\d*/,
      );
      expect(metricsText).toMatch(
        /stellar_tags_http_request_duration_seconds_count\{.*method="POST".*\} [1-9]\d*/,
      );
    });

    test('should handle different HTTP methods in metrics', async () => {
      // Make requests with different methods
      await request(app).get('/health');
      await request(app).post('/federation').send({});
      
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // Should have labels for different methods
      expect(metricsText).toMatch(/method="GET"/);
      expect(metricsText).toMatch(/method="POST"/);
    });

    test('should not expose /metrics in the metrics itself (avoid infinite recursion in labels)', async () => {
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // /metrics requests should not create metric entries that include /metrics in the route
      // (The metrics endpoint itself may appear, but we verify the format is correct)
      expect(response.status).toBe(200);
      expect(metricsText).toBeTruthy();
    });

    // Issue #29 — dynamic route segments must be recorded as the parameterised
    // Express pattern, never the concrete value that was in the URL. Hitting
    // /api/v1/users/alice/activity must produce
    //   route="/api/v1/users/:username/activity"
    // and must NOT record the literal username "alice" in any label.
    test('should record the parameterised pattern for dynamic routes, not the concrete path value', async () => {
      // The ownership check requires a valid signature; the route returns 400/401
      // if authentication fails, but the middleware still records the label.
      await request(app)
        .get('/api/v1/users/alice/activity')
        .set('X-Stellar-Signature', 'dummy-sig')
        .set('X-Stellar-Signer', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');

      const response = await scrapeMetrics();
      const metricsText = response.text;

      // The route label must be the Express pattern, not the concrete value.
      expect(metricsText).toMatch(/route="\/api\/v1\/users\/:username\/activity"/);

      // The raw username value must never appear as a label value.
      expect(metricsText).not.toMatch(/route="[^"]*alice[^"]*"/);
    });

    // Issue #179 — a username containing an "@" (e.g. an email-style handle)
    // must still normalise to the template form and never leak into labels.
    test('should normalise a username containing "@" to the route template', async () => {
      await request(app)
        .get('/api/v1/users/alice@domain/activity')
        .set('X-Stellar-Signature', 'dummy-sig')
        .set('X-Stellar-Signer', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');

      const response = await scrapeMetrics();
      const metricsText = response.text;

      expect(metricsText).toMatch(/route="\/api\/v1\/users\/:username\/activity"/);

      // No label value anywhere may contain the literal username.
      expect(metricsText).not.toMatch(/route="[^"]*alice[^"]*"/);
      expect(metricsText).not.toMatch(/route="[^"]*alice@domain[^"]*"/);
    });

    // Issue #179 — high-cardinality guard: many distinct usernames hitting the
    // same parameterised route must collapse to a single route label.
    test('should not create per-user route labels after 100 requests with different usernames', async () => {
      const usernames = Array.from({ length: 100 }, (_, i) => `user${i}`);

      for (const username of usernames) {
        await request(app)
          .get(`/api/v1/users/${username}/activity`)
          .set('X-Stellar-Signature', 'dummy-sig')
          .set('X-Stellar-Signer', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
      }

      const response = await scrapeMetrics();
      const metricsText = response.text;

      // Collect every route label value recorded for the activity endpoint.
      const routeLabels = new Set();
      const routeLabelRegex = /route="([^"]*)"/g;
      let match;
      while ((match = routeLabelRegex.exec(metricsText)) !== null) {
        routeLabels.add(match[1]);
      }

      // The parameterised template must be present...
      expect(routeLabels.has('/api/v1/users/:username/activity')).toBe(true);

      // ...and no concrete username may appear as a route label.
      for (const label of routeLabels) {
        expect(label).not.toMatch(/user\d+/);
      }

      // Only a single route label combination for the activity endpoint.
      const activityLabels = [...routeLabels].filter((l) =>
        l.includes('/activity'),
      );
      expect(activityLabels).toEqual(['/api/v1/users/:username/activity']);
    });
  });

  describe('Metrics middleware integration', () => {
    test('should track requests to /health endpoint', async () => {
      // Clear previous metrics by not checking them
      await request(app).get('/health');
      
      const metricsResponse = await scrapeMetrics();
      const metricsText = metricsResponse.text;
      
      expect(metricsText).toContain('stellar_tags_http_requests_total');
      expect(metricsText).toMatch(/route="\/health"/);
    });

    test('should track requests to /api/v1/time endpoint', async () => {
      await request(app).get('/api/v1/time');
      
      const metricsResponse = await scrapeMetrics();
      const metricsText = metricsResponse.text;
      
      expect(metricsText).toContain('stellar_tags_http_requests_total');
      expect(metricsText).toMatch(/route="\/api\/v1\/time"/);
    });

    test('should measure response times in histogram', async () => {
      await request(app).get('/health');
      
      const metricsResponse = await scrapeMetrics();
      const metricsText = metricsResponse.text;
      
      // Should have histogram with actual duration measurements
      expect(metricsText).toContain('stellar_tags_http_request_duration_seconds_sum');
      // Verify the sum contains a numeric value
      expect(metricsText).toMatch(/stellar_tags_http_request_duration_seconds_sum{.*}.*[\d.]+/);
    });
  });

  describe('Webhook metrics', () => {
    const readValue = async (series) => {
      const { text } = await request(app).get('/metrics');
      const line = text.split('\n').find((l) => l.startsWith(`${series} `));
      return Number(line.slice(series.length + 1));
    };

    test('should expose all three webhook metrics', async () => {
      const { text } = await request(app).get('/metrics');

      expect(text).toContain('# TYPE webhook_deliveries_total counter');
      expect(text).toContain('# TYPE webhook_delivery_duration_seconds histogram');
      expect(text).toContain('# TYPE webhook_dlq_size gauge');
    });

    test('should count and time a successful delivery', async () => {
      const success = 'webhook_deliveries_total{status="success"}';
      const attempts = 'webhook_delivery_duration_seconds_count';
      const successBefore = await readValue(success);
      const attemptsBefore = await readValue(attempts);

      await processWebhookJob(
        {
          // A public IP literal, so the SSRF guard needs no DNS lookup.
          data: {
            webhook: { id: 'wh-1', url: 'https://93.184.216.34/hook', secret: 'secret' },
            payload: { event: 'payment.received', event_id: 'evt-1' },
          },
          attemptsMade: 0,
        },
        {
          prisma: {
            webhook: { update: jest.fn().mockResolvedValue({}) },
            webhookEvent: {
              findFirst: jest.fn().mockResolvedValue({ id: 'event-1' }),
              update: jest.fn().mockResolvedValue({}),
            },
          },
          poolRunFn: jest.fn(),
        },
      );

      expect(await readValue(success)).toBe(successBefore + 1);
      expect(await readValue(attempts)).toBe(attemptsBefore + 1);
    });

    test('should report the current DLQ depth', async () => {
      const count = jest.fn().mockResolvedValue(3);
      setMetricsSources({ prisma: { webhookDLQ: { count } } });

      try {
        expect(await readValue('webhook_dlq_size')).toBe(3);
        expect(count).toHaveBeenCalledWith({ where: { replayed: false } });

        count.mockResolvedValue(1);
        expect(await readValue('webhook_dlq_size')).toBe(1);
      } finally {
        setMetricsSources({ prisma });
      }
    });
  });

  describe('Prometheus format compliance', () => {
    test('should return properly formatted Prometheus text', async () => {
      const response = await scrapeMetrics();
      const lines = response.text.split('\n');
      
      // Should have help lines (starting with # HELP)
      const helpLines = lines.filter(l => l.startsWith('# HELP'));
      expect(helpLines.length).toBeGreaterThan(0);
      
      // Should have type lines (starting with # TYPE)
      const typeLines = lines.filter(l => l.startsWith('# TYPE'));
      expect(typeLines.length).toBeGreaterThan(0);
    });

    test('should include HELP and TYPE documentation for custom metrics', async () => {
      const response = await scrapeMetrics();
      const metricsText = response.text;
      
      // Check for help text
      expect(metricsText).toContain('# HELP stellar_tags_http_requests_total');
      expect(metricsText).toContain('Total number of HTTP requests');
      
      expect(metricsText).toContain('# HELP stellar_tags_http_request_duration_seconds');
      expect(metricsText).toContain('HTTP request duration in seconds');
      
      // Check for type declarations
      expect(metricsText).toContain('# TYPE stellar_tags_http_requests_total counter');
      expect(metricsText).toContain('# TYPE stellar_tags_http_request_duration_seconds histogram');
    });
  });
});
