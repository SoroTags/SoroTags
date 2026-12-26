'use strict';

const crypto = require('node:crypto');
const { ApiError, errorBody } = require('../errors');
const { logger: defaultLogger } = require('../logger');

const DEFAULT_REQUEST_DEADLINE_MS = 10_000;

/**
 * Resolves the overall per-request deadline in milliseconds from env or a raw override.
 * Checks API_REQUEST_DEADLINE_MS first, then REQUEST_DEADLINE_MS, falling back to 10000ms
 * whenever the value is unset or not a strictly positive safe integer.
 */
function resolveRequestDeadlineMs(
  rawValue = process.env.API_REQUEST_DEADLINE_MS ?? process.env.REQUEST_DEADLINE_MS,
) {
  if (typeof rawValue === 'number') {
    return Number.isInteger(rawValue) && rawValue > 0
      ? rawValue
      : DEFAULT_REQUEST_DEADLINE_MS;
  }
  if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue.trim())) {
    return DEFAULT_REQUEST_DEADLINE_MS;
  }
  const parsed = Number.parseInt(rawValue.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_REQUEST_DEADLINE_MS;
}

/**
 * Guard helper for handlers performing multi-step or financial work.
 * Throws ApiError('GATEWAY_TIMEOUT') if the request's overall deadline has already expired.
 */
function assertWithinDeadline(req) {
  if (!req) return;
  if (req.timedout || (req.deadlineSignal && req.deadlineSignal.aborted)) {
    const reason = req.deadlineSignal && req.deadlineSignal.reason;
    if (reason instanceof ApiError) {
      throw reason;
    }
    const deadlineMs = req.deadlineMs || DEFAULT_REQUEST_DEADLINE_MS;
    throw new ApiError(
      'GATEWAY_TIMEOUT',
      `Request exceeded overall deadline of ${deadlineMs}ms`,
    );
  }
}

/**
 * Express middleware that enforces an overall request deadline for API handlers.
 *
 * Attaches:
 *   - `req.deadlineMs`: effective deadline duration in milliseconds
 *   - `req.deadlineAt`: epoch timestamp (ms) when the deadline expires
 *   - `req.deadlineSignal`: AbortSignal that aborts with ApiError('GATEWAY_TIMEOUT') on expiry
 *   - `req.remainingDeadlineMs()`: remaining budget in milliseconds (clamped >= 0)
 *   - `req.timedout`: boolean set to true once the deadline expires
 *
 * If the handler has not sent headers when the deadline fires, the middleware immediately
 * responds with HTTP 504 GATEWAY_TIMEOUT in the standard error envelope and suppresses
 * late writes from the timed-out handler to prevent ERR_HTTP_HEADERS_SENT crashes.
 */
function createRequestDeadlineMiddleware({
  deadlineMs,
  logger = defaultLogger,
} = {}) {
  return (req, res, next) => {
    const effectiveDeadlineMs = resolveRequestDeadlineMs(
      deadlineMs !== undefined
        ? deadlineMs
        : (process.env.API_REQUEST_DEADLINE_MS ?? process.env.REQUEST_DEADLINE_MS),
    );

    const controller = new AbortController();
    const startedAt = Date.now();

    req.deadlineMs = effectiveDeadlineMs;
    req.deadlineAt = startedAt + effectiveDeadlineMs;
    req.deadlineSignal = controller.signal;
    req.timedout = false;
    req.remainingDeadlineMs = () => Math.max(0, req.deadlineAt - Date.now());

    let settled = false;
    let deadlineResponseSent = false;
    let timer;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
    };

    const originalEnd = res.end.bind(res);
    const originalSend = typeof res.send === 'function' ? res.send.bind(res) : null;
    const originalJson = typeof res.json === 'function' ? res.json.bind(res) : null;

    const suppressLateWrite = () => deadlineResponseSent;

    if (originalSend) {
      res.send = (...args) => {
        if (suppressLateWrite()) return res;
        return originalSend(...args);
      };
    }
    if (originalJson) {
      res.json = (...args) => {
        if (suppressLateWrite()) return res;
        return originalJson(...args);
      };
    }
    res.end = (...args) => {
      if (suppressLateWrite()) return res;
      return originalEnd(...args);
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.timedout = true;

      const timeoutErr = new ApiError(
        'GATEWAY_TIMEOUT',
        `Request exceeded overall deadline of ${effectiveDeadlineMs}ms`,
      );
      controller.abort(timeoutErr);

      const referenceId = crypto.randomUUID();
      logger.error(
        {
          correlationId: req.correlationId,
          referenceId,
          method: req.method,
          path: req.originalUrl || req.url,
          deadlineMs: effectiveDeadlineMs,
        },
        `[Correlation ID: ${req.correlationId}] [Error ID: ${referenceId}] Request deadline exceeded (${effectiveDeadlineMs}ms)`,
      );

      if (!res.headersSent && !res.writableEnded) {
        res.status(504);
        const body = errorBody('GATEWAY_TIMEOUT', timeoutErr.message, {
          correlationId: req.correlationId,
          referenceId,
        });
        if (originalJson) {
          originalJson(body);
        } else {
          res.setHeader('Content-Type', 'application/json');
          originalEnd(JSON.stringify(body));
        }
        deadlineResponseSent = true;
      }
    }, effectiveDeadlineMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    res.once('finish', cleanup);
    res.once('close', cleanup);

    return next();
  };
}

module.exports = {
  DEFAULT_REQUEST_DEADLINE_MS,
  resolveRequestDeadlineMs,
  assertWithinDeadline,
  createRequestDeadlineMiddleware,
};
