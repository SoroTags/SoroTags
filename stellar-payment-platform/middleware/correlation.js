const { v4: uuidv4 } = require('uuid');
const { logger } = require('../src/logger');
const { runWithTraceId } = require('../src/requestContext');

const CORRELATION_HEADER = 'X-Correlation-ID';
const REQUEST_ID_HEADER = 'X-Request-ID';

// #31 — Correlation ID middleware for end-to-end request tracing.
// Reuses an incoming X-Correlation-ID header when present, otherwise generates
// a fresh uuidv4. The ID is exposed on req.correlationId and echoed back on the
// response so callers and downstream services can stitch logs together.
const correlationId = (req, res, next) => {
  const incoming = req.get(CORRELATION_HEADER);
  const id = typeof incoming === 'string' && incoming.trim() ? incoming.trim() : uuidv4();

  // Logs are traced by the caller's X-Request-ID (sent by the dashboard) when
  // there is one, and by the correlation ID otherwise.
  const requestId = req.get(REQUEST_ID_HEADER);
  const traceId = typeof requestId === 'string' && requestId.trim() ? requestId.trim() : id;

  req.correlationId = id;
  res.set(CORRELATION_HEADER, id);

  // Tag request logs with the correlation ID so a single API call can be traced
  // end-to-end across the backend's log output (console and rotating files).
  res.on('finish', () => {
    // 'finish' can fire from a socket callback outside the request's context.
    runWithTraceId(traceId, () => {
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

  runWithTraceId(traceId, () => next());
};

module.exports = { correlationId, CORRELATION_HEADER };
