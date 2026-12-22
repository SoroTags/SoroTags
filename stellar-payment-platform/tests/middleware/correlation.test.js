'use strict';

const express = require('express');
const cors = require('cors');
const request = require('supertest');
const {
  correlationId,
  CORRELATION_HEADER,
  MAX_CORRELATION_ID_LENGTH,
  resolveCorrelationId,
} = require('../../middleware/correlation');
const { idempotencyMiddleware } = require('../../middleware/idempotency');
const { buildErrorHandler, notFoundHandler } = require('../../src/middleware/errorHandler');
const { ApiError } = require('../../src/errors');
const { getCorrelationId, getTraceId } = require('../../src/requestContext');
const { logger } = require('../../src/logger');

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildTestApp() {
  const app = express();
  app.use(correlationId);
  app.use(
    cors({
      origin: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID', 'X-Correlation-ID', 'X-Api-Key'],
      exposedHeaders: ['X-Correlation-ID', 'X-Request-ID'],
      credentials: true,
      optionsSuccessStatus: 200,
    }),
  );
  app.use(express.json());
  app.use(idempotencyMiddleware(null));

  app.get('/ok', async (req, res) => {
    await new Promise((resolve) => setImmediate(resolve));
    res.status(200).json({
      correlationId: req.correlationId,
      contextCorrelationId: getCorrelationId(),
      contextTraceId: getTraceId(),
    });
  });

  app.post('/created', (req, res) => {
    res.status(201).json({ created: true, correlationId: req.correlationId });
  });

  app.delete('/no-content', (_req, res) => {
    res.status(204).end();
  });

  app.get('/not-modified', (_req, res) => {
    res.status(304).end();
  });

  app.get('/stream', (_req, res) => {
    res.removeHeader(CORRELATION_HEADER);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.write('chunk-1\n');
    res.end('chunk-2\n');
  });

  app.get('/write-head-message', (_req, res) => {
    res.removeHeader(CORRELATION_HEADER);
    res.writeHead(200, 'OK', { 'Content-Type': 'text/plain' });
    res.end('done');
  });

  app.get('/boom', (_req, _res, next) => {
    next(new ApiError('INTERNAL_ERROR', 'Simulated failure'));
  });

  app.use(notFoundHandler);
  app.use(buildErrorHandler({ isProduction: true }));
  return app;
}

describe('correlation middleware — response headers on successful and error responses', () => {
  let app;
  let infoSpy;

  beforeEach(() => {
    app = buildTestApp();
    infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns a generated UUID v4 X-Correlation-ID on 200 OK matching req, context, and finish log', async () => {
    const res = await request(app).get('/ok');

    expect(res.status).toBe(200);
    const headerId = res.headers['x-correlation-id'];
    expect(headerId).toMatch(UUID_V4_RE);
    expect(res.body.correlationId).toBe(headerId);
    expect(res.body.contextCorrelationId).toBe(headerId);
    expect(res.body.contextTraceId).toBe(headerId);

    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: headerId,
        method: 'GET',
        url: '/ok',
        statusCode: 200,
      }),
      'GET /ok 200',
    );
  });

  test('returns X-Correlation-ID on 201 Created, 204 No Content, and 304 Not Modified responses', async () => {
    const created = await request(app).post('/created').send({ item: 'tag' });
    expect(created.status).toBe(201);
    expect(created.headers['x-correlation-id']).toMatch(UUID_V4_RE);
    expect(created.body.correlationId).toBe(created.headers['x-correlation-id']);

    const noContent = await request(app).delete('/no-content');
    expect(noContent.status).toBe(204);
    expect(noContent.headers['x-correlation-id']).toMatch(UUID_V4_RE);

    const notModified = await request(app).get('/not-modified');
    expect(notModified.status).toBe(304);
    expect(notModified.headers['x-correlation-id']).toMatch(UUID_V4_RE);
  });

  test('echoes valid caller-supplied X-Correlation-ID (trimmed) on successful responses', async () => {
    const customId = 'trace-order-2026-abc123';
    const res = await request(app)
      .get('/ok')
      .set('X-Correlation-ID', `  ${customId}  `)
      .set('X-Request-ID', 'dashboard-req-99');

    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toBe(customId);
    expect(res.body.correlationId).toBe(customId);
    expect(res.body.contextCorrelationId).toBe(customId);
    expect(res.body.contextTraceId).toBe('dashboard-req-99');
  });

  test('replaces blank, over-length, or unsafe incoming X-Correlation-ID values with a fresh UUID v4', () => {
    expect(resolveCorrelationId(undefined)).toMatch(UUID_V4_RE);
    expect(resolveCorrelationId('   ')).toMatch(UUID_V4_RE);
    expect(resolveCorrelationId('a'.repeat(MAX_CORRELATION_ID_LENGTH + 1))).toMatch(UUID_V4_RE);
    expect(resolveCorrelationId('bad\r\nInjected: 1')).toMatch(UUID_V4_RE);
    expect(resolveCorrelationId('has spaces inside')).toMatch(UUID_V4_RE);
    expect(resolveCorrelationId('valid_id.123:abc-xyz')).toBe('valid_id.123:abc-xyz');
  });

  test('preserves X-Correlation-ID on streamed responses using res.writeHead() even if removed earlier', async () => {
    const supplied = 'stream-corr-42';
    const res1 = await request(app).get('/stream').set('X-Correlation-ID', supplied);
    expect(res1.status).toBe(200);
    expect(res1.headers['x-correlation-id']).toBe(supplied);
    expect(res1.text).toBe('chunk-1\nchunk-2\n');

    const res2 = await request(app).get('/write-head-message').set('X-Correlation-ID', supplied);
    expect(res2.status).toBe(200);
    expect(res2.headers['x-correlation-id']).toBe(supplied);
    expect(res2.text).toBe('done');
  });

  test('preserves existing error response behaviour with matching header and body correlation_id', async () => {
    const supplied = 'err-corr-500';
    const res404 = await request(app).get('/does-not-exist').set('X-Correlation-ID', supplied);
    expect(res404.status).toBe(404);
    expect(res404.headers['x-correlation-id']).toBe(supplied);
    expect(res404.body.correlation_id).toBe(supplied);

    const res500 = await request(app).get('/boom').set('X-Correlation-ID', supplied);
    expect(res500.status).toBe(500);
    expect(res500.headers['x-correlation-id']).toBe(supplied);
    expect(res500.body.correlation_id).toBe(supplied);
  });

  test('exposes X-Correlation-ID in CORS headers and allows it in preflight', async () => {
    const preflight = await request(app)
      .options('/ok')
      .set('Origin', 'https://stellar-tags.vercel.app')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'X-Correlation-ID');

    expect(preflight.status).toBe(200);
    expect(preflight.headers['access-control-allow-headers']).toContain('X-Correlation-ID');

    const res = await request(app)
      .get('/ok')
      .set('Origin', 'https://stellar-tags.vercel.app');

    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toMatch(UUID_V4_RE);
    expect(res.headers['access-control-expose-headers']).toContain('X-Correlation-ID');
  });

  test('returns current request X-Correlation-ID on idempotent 201 replay', async () => {
    const first = await request(app)
      .post('/created')
      .set('Idempotency-Key', 'idem-corr-1')
      .set('X-Correlation-ID', 'first-corr-id')
      .send({ item: 'tag' });

    expect(first.status).toBe(201);
    expect(first.headers['x-correlation-id']).toBe('first-corr-id');

    const replay = await request(app)
      .post('/created')
      .set('Idempotency-Key', 'idem-corr-1')
      .set('X-Correlation-ID', 'replay-corr-id')
      .send({ item: 'tag' });

    expect(replay.status).toBe(201);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.headers['x-correlation-id']).toBe('replay-corr-id');
  });
});
