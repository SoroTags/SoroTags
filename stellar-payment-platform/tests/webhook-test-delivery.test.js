'use strict';

const crypto = require('crypto');
const dns = require('dns');
const express = require('express');
const request = require('supertest');

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: () => true,
  },
  Keypair: {
    fromPublicKey: () => ({ verify: () => true }),
  },
  Horizon: { Server: jest.fn() },
}));

const mockPoolGet = jest.fn();
const mockPoolRun = jest.fn();
const mockPoolAll = jest.fn();

jest.mock('../src/db', () => ({
  poolGet: (...args) => mockPoolGet(...args),
  poolRun: (...args) => mockPoolRun(...args),
  poolAll: (...args) => mockPoolAll(...args),
}));

const webhookStore = [];
const mockPrisma = {
  webhook: {
    findFirst: jest.fn(async ({ where }) =>
      webhookStore.find((w) => w.id === where.id && w.username === where.username) || null,
    ),
    update: jest.fn(),
  },
  activityLog: {
    create: jest.fn().mockResolvedValue({ id: 'act-1' }),
  },
};

jest.mock('../prismaClient', () => ({
  prisma: mockPrisma,
}));

const webhookRoutes = require('../src/routes/v1/webhookRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const { encryptSecret, KEY_ENV } = require('../src/utils/webhookSecret');
const { computeSignature } = require('../src/webhookWorker');

const PUBLIC_IP = '93.184.216.34';

function buildApp(apiKeyOwner = null) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (apiKeyOwner) {
      req.apiKey = { id: `key-${apiKeyOwner}`, ownerId: apiKeyOwner };
    }
    next();
  });
  app.use('/v1', webhookRoutes(null));
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('POST /v1/webhooks/:id/test signed test-delivery operation (#262)', () => {
  let mockDnsLookup;
  let originalSecretKey;

  beforeEach(() => {
    jest.clearAllMocks();
    webhookStore.length = 0;
    originalSecretKey = process.env[KEY_ENV];
    delete process.env[KEY_ENV];
    global.fetch = jest.fn();
    mockDnsLookup = jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: PUBLIC_IP, family: 4 }]);
  });

  afterEach(() => {
    mockDnsLookup.mockRestore();
    delete global.fetch;
    if (originalSecretKey === undefined) {
      delete process.env[KEY_ENV];
    } else {
      process.env[KEY_ENV] = originalSecretKey;
    }
  });

  test('delivers a signed webhook.test payload with matching HMAC headers and encrypted secret decryption', async () => {
    process.env[KEY_ENV] = crypto.randomBytes(32).toString('hex');
    const plaintextSecret = 'whsec_test_signing_key_123456';
    const encryptedSecret = encryptSecret(plaintextSecret);

    webhookStore.push({
      id: 'wh-1',
      username: 'alice*localhost',
      url: 'https://merchant.example/webhooks',
      secret: encryptedSecret,
      events: ['payment.received'],
    });

    global.fetch.mockResolvedValue({ ok: true, status: 202 });

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-1/test');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      delivered: true,
      webhook_id: 'wh-1',
      event: 'webhook.test',
      url: 'https://merchant.example/webhooks',
      status: 202,
    });
    expect(res.body.event_id).toMatch(/^test-/);
    expect(typeof res.body.timestamp).toBe('string');
    expect(typeof res.body.duration_ms).toBe('number');
    // Plaintext secret must never be exposed in the response
    expect(JSON.stringify(res.body)).not.toContain(plaintextSecret);

    // Verify outbound request headers and signature
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [targetUrl, fetchOpts] = global.fetch.mock.calls[0];
    expect(targetUrl).toBe('https://merchant.example/webhooks');
    expect(fetchOpts.method).toBe('POST');
    expect(fetchOpts.redirect).toBe('manual');

    const sentPayload = JSON.parse(fetchOpts.body);
    expect(sentPayload).toMatchObject({
      event: 'webhook.test',
      event_id: res.body.event_id,
      test: true,
      data: {
        webhook_id: 'wh-1',
        username: 'alice*localhost',
      },
    });

    const tsHeader = fetchOpts.headers['X-Webhook-Timestamp'];
    const sigHeader = fetchOpts.headers['X-Webhook-Signature'];
    const aliasHeader = fetchOpts.headers['X-Stellar-Tags-Signature'];
    const expectedSig = computeSignature(plaintextSecret, tsHeader, fetchOpts.body);

    expect(tsHeader).toBe(res.body.timestamp);
    expect(sigHeader).toBe(expectedSig);
    expect(aliasHeader).toBe(expectedSig);

    // Test deliveries must not mutate webhook delivery tracking state
    expect(mockPrisma.webhook.update).not.toHaveBeenCalled();
  });

  test('returns 404 when webhook does not exist or belongs to another user', async () => {
    webhookStore.push({
      id: 'wh-other',
      username: 'bob*localhost',
      url: 'https://bob.example/webhooks',
      secret: 'bob-secret',
      events: ['*'],
    });

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-other/test');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      ok: false,
      error: {
        code: 'WEBHOOK_NOT_FOUND',
        message: 'Webhook not found.',
      },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('returns 502 with remote HTTP status when endpoint rejects the test delivery', async () => {
    webhookStore.push({
      id: 'wh-fail',
      username: 'alice*localhost',
      url: 'https://merchant.example/fail',
      secret: 'secret-1',
      events: ['*'],
    });

    global.fetch.mockResolvedValue({ ok: false, status: 503 });

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-fail/test');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      ok: false,
      delivered: false,
      webhook_id: 'wh-fail',
      event: 'webhook.test',
      status: 503,
      error: {
        code: 'WEBHOOK_DELIVERY_FAILED',
        message: 'Webhook responded with HTTP 503',
      },
    });
  });

  test('returns 504 when outbound test delivery times out', async () => {
    webhookStore.push({
      id: 'wh-timeout',
      username: 'alice*localhost',
      url: 'https://merchant.example/slow',
      secret: 'secret-1',
      events: ['*'],
    });

    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    global.fetch.mockRejectedValue(abortErr);

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-timeout/test');

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      ok: false,
      delivered: false,
      webhook_id: 'wh-timeout',
      error: {
        code: 'WEBHOOK_DELIVERY_TIMEOUT',
      },
    });
  });

  test('returns 400 SSRF_BLOCKED and does not fetch when webhook URL targets a private or non-HTTPS host', async () => {
    webhookStore.push({
      id: 'wh-ssrf',
      username: 'alice*localhost',
      url: 'http://127.0.0.1:8080/internal',
      secret: 'secret-1',
      events: ['*'],
    });

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-ssrf/test');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      ok: false,
      delivered: false,
      webhook_id: 'wh-ssrf',
      error: {
        code: 'SSRF_BLOCKED',
      },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('falls back to local registry poolGet when Prisma is unavailable', async () => {
    const prismaErr = Object.assign(new Error('connect ECONNREFUSED'), { code: 'P1001' });
    mockPrisma.webhook.findFirst.mockRejectedValueOnce(prismaErr);
    mockPoolGet.mockResolvedValueOnce({
      id: 'wh-local',
      username: 'alice*localhost',
      url: 'https://merchant.example/local',
      secret: 'local-secret',
      events: '["*"]',
    });
    global.fetch.mockResolvedValue({ ok: true, status: 200 });

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-local/test');

    expect(res.status).toBe(200);
    expect(res.body.delivered).toBe(true);
    expect(mockPoolGet).toHaveBeenCalledTimes(1);
  });

  test('returns 502 when network transport fails during test delivery', async () => {
    webhookStore.push({
      id: 'wh-net',
      username: 'alice*localhost',
      url: 'https://merchant.example/down',
      secret: 'secret-1',
      events: ['*'],
    });

    global.fetch.mockRejectedValue(new Error('fetch failed: ECONNREFUSED'));

    const app = buildApp('alice*localhost');
    const res = await request(app).post('/v1/webhooks/wh-net/test');

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      ok: false,
      delivered: false,
      status: null,
      error: {
        code: 'WEBHOOK_DELIVERY_FAILED',
      },
    });
  });
});
