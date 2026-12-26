'use strict';

const express = require('express');
const request = require('supertest');
const {
  DEFAULT_REQUEST_DEADLINE_MS,
  resolveRequestDeadlineMs,
  assertWithinDeadline,
  createRequestDeadlineMiddleware,
} = require('../../src/middleware/requestDeadline');
const { ApiError } = require('../../src/errors');
const { buildErrorHandler } = require('../../src/middleware/errorHandler');

function makeSilentLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
}

describe('requestDeadline middleware (#271)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.clearAllMocks();
  });

  test('resolveRequestDeadlineMs parses valid values and falls back to 10000ms', () => {
    delete process.env.API_REQUEST_DEADLINE_MS;
    delete process.env.REQUEST_DEADLINE_MS;
    expect(DEFAULT_REQUEST_DEADLINE_MS).toBe(10_000);
    expect(resolveRequestDeadlineMs()).toBe(10_000);

    process.env.REQUEST_DEADLINE_MS = '4500';
    expect(resolveRequestDeadlineMs()).toBe(4500);

    process.env.API_REQUEST_DEADLINE_MS = '7000';
    expect(resolveRequestDeadlineMs()).toBe(7000);

    expect(resolveRequestDeadlineMs(250)).toBe(250);
    expect(resolveRequestDeadlineMs('0')).toBe(10_000);
    expect(resolveRequestDeadlineMs('-100')).toBe(10_000);
    expect(resolveRequestDeadlineMs('abc')).toBe(10_000);
    expect(resolveRequestDeadlineMs('12.5')).toBe(10_000);
  });

  test('attaches deadline metadata and AbortSignal and completes normally before deadline', async () => {
    const logger = makeSilentLogger();
    const app = express();
    app.use((req, _res, next) => {
      req.correlationId = 'corr-fast';
      next();
    });
    app.use(createRequestDeadlineMiddleware({ deadlineMs: 500, logger }));
    app.get('/fast', (req, res) => {
      assertWithinDeadline(req);
      res.status(200).json({
        deadlineMs: req.deadlineMs,
        hasDeadlineAt: typeof req.deadlineAt === 'number' && req.deadlineAt > Date.now() - 1000,
        remainingPositive: req.remainingDeadlineMs() > 0,
        aborted: req.deadlineSignal.aborted,
        timedout: req.timedout,
      });
    });

    const res = await request(app).get('/fast');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      deadlineMs: 500,
      hasDeadlineAt: true,
      remainingPositive: true,
      aborted: false,
      timedout: false,
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('returns 504 GATEWAY_TIMEOUT, aborts req.deadlineSignal, and suppresses late handler writes', async () => {
    const logger = makeSilentLogger();
    let abortedObserved = false;
    let lateWriteCompleted = false;
    let lateHandlerError = null;

    const app = express();
    app.use((req, _res, next) => {
      req.correlationId = 'corr-slow';
      next();
    });
    app.use(createRequestDeadlineMiddleware({ deadlineMs: 40, logger }));
    app.get('/slow', (req, res) => {
      req.deadlineSignal.addEventListener('abort', () => {
        abortedObserved = true;
      });
      setTimeout(() => {
        try {
          res.status(200).json({ ok: true });
          lateWriteCompleted = true;
        } catch (err) {
          lateHandlerError = err;
        }
      }, 90);
    });
    app.use(buildErrorHandler(() => false));

    const res = await request(app).get('/slow');
    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({
      success: false,
      error: {
        code: 'GATEWAY_TIMEOUT',
        message: 'Request exceeded overall deadline of 40ms',
      },
      correlation_id: 'corr-slow',
    });
    expect(typeof res.body.reference_id).toBe('string');
    expect(abortedObserved).toBe(true);
    expect(logger.error).toHaveBeenCalledTimes(1);

    // Wait for late handler timer to run and verify it does not throw ERR_HTTP_HEADERS_SENT.
    await new Promise((resolve) => setTimeout(resolve, 110));
    expect(lateWriteCompleted).toBe(true);
    expect(lateHandlerError).toBeNull();
  });

  test('assertWithinDeadline prevents post-deadline financial/mutation steps', async () => {
    const logger = makeSilentLogger();
    const mutationSpy = jest.fn();
    let caughtErr = null;

    const app = express();
    app.use(createRequestDeadlineMiddleware({ deadlineMs: 30, logger }));
    app.post('/pay', async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 70));
      try {
        assertWithinDeadline(req);
        mutationSpy();
        res.status(200).json({ paid: true });
      } catch (err) {
        caughtErr = err;
      }
    });

    const res = await request(app).post('/pay');
    expect(res.status).toBe(504);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(mutationSpy).not.toHaveBeenCalled();
    expect(caughtErr).toBeInstanceOf(ApiError);
    expect(caughtErr.code).toBe('GATEWAY_TIMEOUT');
    expect(caughtErr.statusCode).toBe(504);
  });

  test('aborts req.deadlineSignal without crashing when deadline fires after headers are already sent', async () => {
    const logger = makeSilentLogger();
    let signalAborted = false;
    let handlerTimedOut = false;

    const app = express();
    app.use(createRequestDeadlineMiddleware({ deadlineMs: 35, logger }));
    app.get('/stream', (req, res) => {
      res.setHeader('Content-Type', 'text/plain');
      res.write('chunk-1\n');
      req.deadlineSignal.addEventListener('abort', () => {
        signalAborted = true;
        handlerTimedOut = req.timedout;
        res.end();
      });
    });

    const res = await request(app).get('/stream');
    expect(res.status).toBe(200);
    expect(res.text).toContain('chunk-1');
    expect(signalAborted).toBe(true);
    expect(handlerTimedOut).toBe(true);
  });

  test('reads API_REQUEST_DEADLINE_MS dynamically at request time when no explicit override is passed', async () => {
    process.env.API_REQUEST_DEADLINE_MS = '30';
    const logger = makeSilentLogger();

    const app = express();
    app.use(createRequestDeadlineMiddleware({ logger }));
    app.get('/env-slow', (_req, _res) => {
      // Never responds; should time out at 30ms from env.
    });

    const res = await request(app).get('/env-slow');
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('GATEWAY_TIMEOUT');
    expect(res.body.error.message).toBe('Request exceeded overall deadline of 30ms');
  });

  test('passes normal handler errors through to errorHandler before deadline', async () => {
    const logger = makeSilentLogger();
    const app = express();
    app.use(createRequestDeadlineMiddleware({ deadlineMs: 500, logger }));
    app.get('/err', (_req, _res, next) => {
      next(new ApiError('INVALID_INPUT', 'bad input'));
    });
    app.use(buildErrorHandler(() => false));

    const res = await request(app).get('/err');
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'INVALID_INPUT', message: 'bad input' });
    expect(logger.error).not.toHaveBeenCalled();
  });
});
