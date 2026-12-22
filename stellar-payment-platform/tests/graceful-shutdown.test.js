'use strict';

const http = require('node:http');
const express = require('express');
const {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  resolveShutdownTimeoutMs,
  createShutdownController,
} = require('../src/gracefulShutdown');

jest.mock('node-cron', () => ({
  schedule: jest.fn(),
}));

const cron = require('node-cron');
const { scheduleCleanupJob } = require('../src/cleanup-cron');
const { scheduleSoftDeletePurgeJob } = require('../src/soft-delete-purge-cron');

function makeSilentLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
}

describe('gracefulShutdown — HTTP request and worker draining (#270)', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  test('resolveShutdownTimeoutMs validates positive integers and falls back to 10000ms', () => {
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(10_000);
    expect(resolveShutdownTimeoutMs('15000')).toBe(15_000);
    expect(resolveShutdownTimeoutMs(2500)).toBe(2500);
    expect(resolveShutdownTimeoutMs('0')).toBe(10_000);
    expect(resolveShutdownTimeoutMs('-50')).toBe(10_000);
    expect(resolveShutdownTimeoutMs('abc')).toBe(10_000);
    expect(resolveShutdownTimeoutMs(undefined)).toBe(10_000);
  });

  test('drains an in-flight HTTP request to completion while rejecting new requests with 503 + Connection: close', async () => {
    const logger = makeSilentLogger();
    const exitSpy = jest.fn();
    const controller = createShutdownController({ timeoutMs: 5000, logger, exit: exitSpy });

    let releaseSlowRequest;
    const slowRequestStarted = new Promise((resolve) => {
      const app = express();
      app.use(controller.middleware());
      app.get('/slow', (_req, res) => {
        resolve();
        releaseSlowRequest = () => res.status(200).json({ ok: true });
      });
      app.get('/fast', (_req, res) => res.status(200).json({ fast: true }));
      globalThis.__shutdownTestApp = app;
    });

    const server = http.createServer(globalThis.__shutdownTestApp);
    delete globalThis.__shutdownTestApp;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const prismaDisconnect = jest.fn().mockResolvedValue(undefined);
    const workerDrain = jest.fn().mockResolvedValue(undefined);
    controller.registerWorker('webhook-worker', { close: workerDrain });

    const requestJson = (path) =>
      new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port, path }, (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: raw ? JSON.parse(raw) : null,
            });
          });
        });
        req.on('error', reject);
      });

    try {
      const slowPromise = requestJson('/slow');
      await slowRequestStarted;
      expect(controller.getInFlightRequests()).toBe(1);

      // Start graceful shutdown while /slow is in flight.
      controller.shutdown(server, { $disconnect: prismaDisconnect }, 'SIGTERM');
      expect(controller.isShuttingDown()).toBe(true);
      expect(prismaDisconnect).not.toHaveBeenCalled();
      expect(workerDrain).not.toHaveBeenCalled();

      // Simulate a request hitting the middleware during shutdown (e.g. on a reused socket).
      const mw = controller.middleware();
      const mockRes = {
        setHeader: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      const nextSpy = jest.fn();
      mw({ correlationId: 'corr-1' }, mockRes, nextSpy);
      expect(nextSpy).not.toHaveBeenCalled();
      expect(mockRes.setHeader).toHaveBeenCalledWith('Connection', 'close');
      expect(mockRes.status).toHaveBeenCalledWith(503);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
          correlation_id: 'corr-1',
        }),
      );

      // Finish the in-flight request; shutdown should now drain workers and disconnect Prisma.
      releaseSlowRequest();
      const slowResult = await slowPromise;
      expect(slowResult.status).toBe(200);
      expect(slowResult.body).toEqual({ ok: true });

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(controller.getInFlightRequests()).toBe(0);
      expect(workerDrain).toHaveBeenCalledTimes(1);
      expect(prismaDisconnect).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });

  test('stops schedulers first, drains HTTP, then drains workers before Prisma and Redis', async () => {
    const order = [];
    const logger = makeSilentLogger();
    const exitSpy = jest.fn((code) => order.push(`exit:${code}`));
    const controller = createShutdownController({ timeoutMs: 5000, logger, exit: exitSpy });

    controller.registerWorker('pool-monitor', {
      stop: () => order.push('pool-monitor.stop'),
    });
    controller.registerWorker('webhook-worker', {
      stop: () => order.push('webhook-worker.stop'),
      close: async () => {
        order.push('webhook-worker.close:start');
        await Promise.resolve();
        order.push('webhook-worker.close:done');
      },
    });

    const mockServer = {
      closeIdleConnections: jest.fn(() => order.push('server.closeIdleConnections')),
      close: jest.fn((cb) => {
        order.push('server.close');
        cb();
      }),
    };
    const mockPrisma = {
      $disconnect: jest.fn(async () => {
        order.push('prisma.$disconnect');
      }),
    };
    const mockRedis = {
      quit: jest.fn(async () => {
        order.push('redis.quit');
      }),
    };

    controller.shutdown(mockServer, mockPrisma, 'SIGTERM', mockRedis);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(order).toEqual([
      'pool-monitor.stop',
      'webhook-worker.stop',
      'server.close',
      'webhook-worker.close:start',
      'server.closeIdleConnections',
      'webhook-worker.close:done',
      'prisma.$disconnect',
      'redis.quit',
      'exit:0',
    ]);
  });

  test('continues draining remaining workers, Prisma, and Redis if one worker fails to close', async () => {
    const logger = makeSilentLogger();
    const exitSpy = jest.fn();
    const controller = createShutdownController({ timeoutMs: 5000, logger, exit: exitSpy });

    const healthyWorkerClose = jest.fn().mockResolvedValue(undefined);
    controller.registerWorker('broken-worker', {
      close: jest.fn().mockRejectedValue(new Error('worker boom')),
    });
    controller.registerWorker('healthy-worker', {
      close: healthyWorkerClose,
    });

    const mockServer = { close: jest.fn((cb) => cb()) };
    const mockPrisma = { $disconnect: jest.fn().mockResolvedValue(undefined) };
    const mockRedis = { quit: jest.fn().mockResolvedValue(undefined) };

    controller.shutdown(mockServer, mockPrisma, 'SIGINT', mockRedis);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(logger.error).toHaveBeenCalled();
    expect(healthyWorkerClose).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$disconnect).toHaveBeenCalledTimes(1);
    expect(mockRedis.quit).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('forces exit(1) and closes all connections when worker draining exceeds SHUTDOWN_TIMEOUT_MS', () => {
    jest.useFakeTimers();
    const logger = makeSilentLogger();
    const exitSpy = jest.fn();
    const controller = createShutdownController({ timeoutMs: 2000, logger, exit: exitSpy });

    controller.registerWorker('stuck-worker', {
      drain: () => new Promise(() => {}),
    });

    const mockServer = {
      close: jest.fn((cb) => cb()),
      closeAllConnections: jest.fn(),
    };
    const mockPrisma = { $disconnect: jest.fn().mockResolvedValue(undefined) };

    controller.shutdown(mockServer, mockPrisma, 'SIGTERM');
    jest.advanceTimersByTime(2000);

    expect(mockServer.closeAllConnections).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$disconnect).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  test('ignores duplicate shutdown signals and drains per-call options.workers exactly once', async () => {
    const logger = makeSilentLogger();
    const exitSpy = jest.fn();
    const controller = createShutdownController({ timeoutMs: 5000, logger, exit: exitSpy });

    const extraWorkerDrain = jest.fn().mockResolvedValue(undefined);
    const mockServer = { close: jest.fn((cb) => cb()) };
    const mockPrisma = { $disconnect: jest.fn().mockResolvedValue(undefined) };

    controller.shutdown(mockServer, mockPrisma, 'SIGTERM', null, { workers: [extraWorkerDrain] });
    controller.shutdown(mockServer, mockPrisma, 'SIGINT', null, { workers: [extraWorkerDrain] });

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockServer.close).toHaveBeenCalledTimes(1);
    expect(extraWorkerDrain).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$disconnect).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  test('cleanup-cron and soft-delete-purge-cron handles stop scheduling and drain in-flight runs', async () => {
    let cleanupCallback;
    const cleanupTask = { stop: jest.fn() };
    cron.schedule.mockImplementationOnce((_expr, cb) => {
      cleanupCallback = cb;
      return cleanupTask;
    });

    let resolveDeleteMany;
    const prismaForCleanup = {
      user: {
        deleteMany: jest.fn(() => new Promise((r) => { resolveDeleteMany = () => r({ count: 1 }); })),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    const cleanupHandle = scheduleCleanupJob(prismaForCleanup);
    const runPromise = cleanupCallback();

    let drained = false;
    const drainPromise = cleanupHandle.drain().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(cleanupTask.stop).toHaveBeenCalledTimes(1);
    expect(drained).toBe(false);

    resolveDeleteMany();
    await Promise.all([runPromise, drainPromise]);
    expect(drained).toBe(true);

    // Soft-delete purge cron handle
    let purgeCallback;
    const purgeTask = { stop: jest.fn() };
    cron.schedule.mockImplementationOnce((_expr, cb) => {
      purgeCallback = cb;
      return purgeTask;
    });

    let resolveFindMany;
    const prismaForPurge = {
      user: {
        findMany: jest.fn(() => new Promise((r) => { resolveFindMany = () => r([]); })),
      },
    };

    const purgeHandle = scheduleSoftDeletePurgeJob(prismaForPurge);
    const purgeRun = purgeCallback();
    let purgeDrained = false;
    const purgeDrain = purgeHandle.drain().then(() => {
      purgeDrained = true;
    });

    await Promise.resolve();
    expect(purgeTask.stop).toHaveBeenCalledTimes(1);
    expect(purgeDrained).toBe(false);

    resolveFindMany();
    await Promise.all([purgeRun, purgeDrain]);
    expect(purgeDrained).toBe(true);
  });
});
