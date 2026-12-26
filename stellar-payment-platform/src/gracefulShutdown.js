'use strict';

const { errorBody } = require('./errors');

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

function resolveShutdownTimeoutMs(rawValue = process.env.SHUTDOWN_TIMEOUT_MS) {
  if (typeof rawValue === 'number') {
    return Number.isInteger(rawValue) && rawValue > 0
      ? rawValue
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }
  if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue.trim())) {
    return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(rawValue.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_SHUTDOWN_TIMEOUT_MS;
}

function normalizeWorker(nameOrWorker, maybeWorker) {
  if (typeof nameOrWorker === 'string') {
    if (!maybeWorker) return null;
    if (typeof maybeWorker === 'function') {
      return { name: nameOrWorker, drain: maybeWorker };
    }
    if (typeof maybeWorker === 'object') {
      return { name: nameOrWorker, ...maybeWorker };
    }
    return null;
  }
  if (!nameOrWorker) return null;
  if (typeof nameOrWorker === 'function') {
    return { name: nameOrWorker.name || 'worker', drain: nameOrWorker };
  }
  if (typeof nameOrWorker === 'object') {
    return { name: nameOrWorker.name || 'worker', ...nameOrWorker };
  }
  return null;
}

function hasAsyncDrain(worker) {
  if (!worker) return false;
  return typeof worker.drain === 'function' || typeof worker.close === 'function';
}

/**
 * Creates a coordinated graceful-shutdown controller that:
 *  1. Tracks in-flight HTTP requests and rejects new requests with 503 + Connection: close
 *     once shutdown begins.
 *  2. Stops periodic schedulers immediately so no new background work starts.
 *  3. Drains active HTTP connections (closing idle keep-alive sockets immediately).
 *  4. Drains all registered background workers before disconnecting Prisma and Redis.
 *  5. Enforces a bounded shutdown deadline (SHUTDOWN_TIMEOUT_MS) with forced exit on timeout.
 */
function createShutdownController({
  timeoutMs = resolveShutdownTimeoutMs(),
  logger = console,
  exit = (code) => process.exit(code),
} = {}) {
  let shuttingDown = false;
  let inFlightRequests = 0;
  let activeServer = null;
  const registeredWorkers = [];

  const registerWorker = (nameOrWorker, maybeWorker) => {
    const normalized = normalizeWorker(nameOrWorker, maybeWorker);
    if (normalized) {
      registeredWorkers.push(normalized);
    }
    return normalized;
  };

  const middleware = () => (req, res, next) => {
    if (shuttingDown) {
      res.setHeader('Connection', 'close');
      return res
        .status(503)
        .json(
          errorBody(
            'SERVICE_UNAVAILABLE',
            'Server is shutting down; please retry shortly.',
            { correlationId: req.correlationId },
          ),
        );
    }

    inFlightRequests += 1;
    let finished = false;
    const onDone = () => {
      if (finished) return;
      finished = true;
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      if (shuttingDown && activeServer && typeof activeServer.closeIdleConnections === 'function') {
        activeServer.closeIdleConnections();
      }
    };
    res.once('finish', onDone);
    res.once('close', onDone);
    return next();
  };

  const stopSchedulers = (workers) => {
    for (const worker of workers) {
      if (worker && typeof worker.stop === 'function') {
        try {
          worker.stop();
        } catch (err) {
          logger.error(err, `Error stopping scheduler "${worker.name}" during shutdown:`);
        }
      }
    }
  };

  const drainWorkers = async (workers) => {
    const drainable = workers.filter(hasAsyncDrain);
    if (drainable.length === 0) return;

    await Promise.allSettled(
      drainable.map(async (worker) => {
        try {
          if (typeof worker.drain === 'function') {
            await worker.drain();
          } else if (typeof worker.close === 'function') {
            await worker.close();
          }
        } catch (err) {
          logger.error(err, `Error draining worker "${worker.name}" during shutdown:`);
        }
      }),
    );
  };

  const shutdown = (server, prismaClient, signal, redis = null, options = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    activeServer = server || null;

    const effectiveTimeoutMs = resolveShutdownTimeoutMs(options.timeoutMs ?? timeoutMs);
    const extraWorkers = Array.isArray(options.workers)
      ? options.workers.map((w) => normalizeWorker(w)).filter(Boolean)
      : [];
    const allWorkers = [...registeredWorkers, ...extraWorkers];

    logger.info(
      `\nReceived ${signal}. Shutting down gracefully (in-flight HTTP requests: ${inFlightRequests})...`,
    );

    stopSchedulers(allWorkers);

    const timer = setTimeout(() => {
      logger.error(
        `Graceful shutdown timed out after ${effectiveTimeoutMs / 1000}s ` +
          `(remaining in-flight HTTP requests: ${inFlightRequests}), forcing exit.`,
      );
      if (server && typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch (_err) {
          // Best-effort socket teardown before forced exit.
        }
      }
      exit(1);
    }, effectiveTimeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    const finishResources = async () => {
      const asyncWorkers = allWorkers.filter(hasAsyncDrain);
      if (asyncWorkers.length > 0) {
        await drainWorkers(asyncWorkers);
      }
      if (prismaClient && typeof prismaClient.$disconnect === 'function') {
        try {
          await prismaClient.$disconnect();
        } catch (err) {
          logger.error(err, 'Error disconnecting Prisma during shutdown:');
        }
      }
      if (redis && typeof redis.quit === 'function') {
        try {
          await redis.quit();
        } catch (err) {
          logger.error(err, 'Error disconnecting Redis during shutdown:');
        }
      }
      clearTimeout(timer);
      exit(0);
    };

    if (server && typeof server.close === 'function') {
      server.close(() => {
        finishResources();
      });
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    } else {
      finishResources();
    }
  };

  return {
    middleware,
    registerWorker,
    shutdown,
    isShuttingDown: () => shuttingDown,
    getInFlightRequests: () => inFlightRequests,
  };
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  resolveShutdownTimeoutMs,
  createShutdownController,
};
