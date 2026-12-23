'use strict';

/**
 * #271 — Overall request deadline for API handlers.
 *
 * Every request gets a single time budget. When the budget is spent:
 *
 *   - The client receives one 503 in the standard error envelope (if no
 *     response has started yet).
 *   - Any later write from the handler (json, send, write, end) is dropped
 *     and logged, so a slow handler can never produce a second response.
 *   - `req.deadline.signal` (an AbortSignal) fires, so handlers doing
 *     multi-step work, especially money movement, can check
 *     `req.deadline.signal.aborted` before the next irreversible step.
 *   - If a response has already started (e.g. a streamed export), the socket
 *     is destroyed instead of being left open past the budget. The client sees
 *     a truncated response rather than a silently incomplete one.
 *
 * The budget is `REQUEST_DEADLINE_MS` (default 10000) and is cleared as soon as
 * the response finishes, so it never outlives the request.
 *
 * Note: this cannot roll back side effects a handler already committed. It
 * bounds how long a request can run and guarantees exactly one response.
 */

const { errorBody, DEFAULT_MESSAGES } = require('../errors');
const { logger } = require('../logger');

const DEFAULT_DEADLINE_MS = 10_000;

/** Parses REQUEST_DEADLINE_MS; falls back to the default for anything invalid. */
const resolveDeadlineMs = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DEADLINE_MS;
};

/** Response methods that can put bytes on the wire or change them. */
const GUARDED_METHODS = ['json', 'send', 'write', 'end'];

/**
 * @param {{ ms?: number }} [options]
 * @returns {import('express').RequestHandler}
 */
const requestDeadline = ({ ms = DEFAULT_DEADLINE_MS } = {}) => {
  const deadlineMs = resolveDeadlineMs(ms);

  return (req, res, next) => {
    const controller = new AbortController();
    req.deadline = { ms: deadlineMs, signal: controller.signal };
    req.timedout = false;

    // Keep the unguarded originals so the deadline's own 503 can still be written.
    const originals = {};
    GUARDED_METHODS.forEach((method) => {
      originals[method] = res[method];
    });

    const timer = setTimeout(() => {
      req.timedout = true;
      controller.abort();

      logger.warn(
        { correlationId: req.correlationId, method: req.method, path: req.path, deadlineMs },
        `[Correlation ID: ${req.correlationId}] Request exceeded its ${deadlineMs}ms deadline`,
      );

      if (res.headersSent) {
        // A streamed response is already on the wire; cut it rather than leave it open.
        res.destroy();
        return;
      }

      // Written through the unguarded end(): res.json() would route through the
      // guarded send() above and be dropped.
      const body = JSON.stringify(
        errorBody('SERVICE_UNAVAILABLE', DEFAULT_MESSAGES.SERVICE_UNAVAILABLE, {
          correlationId: req.correlationId,
        }),
      );
      res.status(503);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', Buffer.byteLength(body));
      originals.end.call(res, body);
    }, deadlineMs);

    const clear = () => clearTimeout(timer);
    res.once('finish', clear);
    res.once('close', clear);

    // After the deadline, the handler may still try to respond. Drop those
    // writes so the client gets exactly one response.
    GUARDED_METHODS.forEach((method) => {
      res[method] = function guardedAfterDeadline(...args) {
        if (req.timedout) {
          logger.warn(
            { correlationId: req.correlationId, method: req.method, path: req.path },
            `[Correlation ID: ${req.correlationId}] Dropped response.${method} after deadline`,
          );
          return this;
        }
        return originals[method].apply(this, args);
      };
    });

    next();
  };
};

module.exports = { requestDeadline, resolveDeadlineMs, DEFAULT_DEADLINE_MS };
