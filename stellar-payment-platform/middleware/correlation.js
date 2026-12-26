const { v4: uuidv4 } = require('uuid');
const { logger } = require('../src/logger');
const { runWithRequestContext } = require('../src/requestContext');

const CORRELATION_HEADER = 'X-Correlation-ID';
const REQUEST_ID_HEADER = 'X-Request-ID';
const MAX_CORRELATION_ID_LENGTH = 128;
// Printable non-whitespace ASCII only (prevents header injection / control chars).
const SAFE_CORRELATION_ID_RE = /^[\x21-\x7e]{1,128}$/;

/**
 * Validate and normalise an incoming X-Correlation-ID header.
 * Returns the trimmed caller-supplied identifier when it is safe and within
 * the maximum length; otherwise generates a fresh UUID v4.
 *
 * @param {unknown} incoming
 * @returns {string}
 */
const resolveCorrelationId = (incoming) => {
  if (typeof incoming === 'string') {
    const trimmed = incoming.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_CORRELATION_ID_LENGTH && SAFE_CORRELATION_ID_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return uuidv4();
};

const hasCorrelationHeader = (headers) => {
  if (!headers) return false;
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (typeof headers[i] === 'string' && headers[i].toLowerCase() === 'x-correlation-id') {
        return true;
      }
    }
    return false;
  }
  if (typeof headers === 'object') {
    return Object.keys(headers).some((k) => k.toLowerCase() === 'x-correlation-id');
  }
  return false;
};

// #31 — Correlation ID middleware for end-to-end request tracing.
// Reuses a valid incoming X-Correlation-ID header when present, otherwise generates
// a fresh uuidv4. The ID is exposed on req.correlationId and echoed back on the
// response headers (for both successful and error responses) so callers and
// downstream services can stitch logs together.
const correlationId = (req, res, next) => {
  const incoming = req.get(CORRELATION_HEADER);
  const id = resolveCorrelationId(incoming);

  // Logs are traced by the caller's X-Request-ID (sent by the dashboard) when
  // there is one, and by the correlation ID otherwise.
  const requestId = req.get(REQUEST_ID_HEADER);
  const traceId = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : id;

  req.correlationId = id;
  res.set(CORRELATION_HEADER, id);

  // Guarantee X-Correlation-ID is emitted even if a downstream handler calls
  // res.writeHead() directly or removes headers before flushing the response.
  if (typeof res.writeHead === 'function') {
    const originalWriteHead = res.writeHead.bind(res);
    res.writeHead = function writeHeadWithCorrelation(statusCode, statusMessage, headers) {
      if (!res.headersSent) {
        const headerArg = typeof statusMessage === 'string' ? headers : statusMessage;
        if (!hasCorrelationHeader(headerArg) && !res.getHeader(CORRELATION_HEADER)) {
          res.setHeader(CORRELATION_HEADER, id);
        }
      }
      return originalWriteHead(statusCode, statusMessage, headers);
    };
  }

  // Tag request logs with the correlation ID so a single API call can be traced
  // end-to-end across the backend's log output (console and rotating files).
  res.on('finish', () => {
    // 'finish' can fire from a socket callback outside the request's context.
    runWithRequestContext({ traceId, correlationId: id }, () => {
      logger.info(
        {
          correlationId: id,
          method: req.method,
          url: req.originalUrl,
          statusCode: res.statusCode,
        },
        `${req.method} ${req.originalUrl} ${res.statusCode}`,
      );
    });
  });

  runWithRequestContext({ traceId, correlationId: id }, () => next());
};

module.exports = {
  correlationId,
  CORRELATION_HEADER,
  REQUEST_ID_HEADER,
  MAX_CORRELATION_ID_LENGTH,
  resolveCorrelationId,
};
