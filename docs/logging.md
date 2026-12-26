# Logging schema

The API server (`stellar-payment-platform/src/logger.js`) writes one JSON object
per log record to stdout.

## Default metadata

These two fields are on every record, in every environment, including the
request logs written for each HTTP call:

| Field | Type | Description |
| --- | --- | --- |
| `service` | string | Always `stellar-payment-platform`. Use it to separate this service from others in a shared log platform. |
| `version` | string | The `version` in `stellar-payment-platform/package.json`, read once at startup. |

The logger in the root `src/logger.js` adds the same `service` value, with the
`version` from the root `package.json`.

## Production records

With `NODE_ENV=production`, records have these fields:

| Field | Present | Description |
| --- | --- | --- |
| `timestamp` | always | ISO 8601 time |
| `level` | always | `info`, `warn`, `error`, ... |
| `service` | always | See [Default metadata](#default-metadata) |
| `version` | always | See [Default metadata](#default-metadata) |
| `message` | always | Log message |
| `traceId` | during a request | The `X-Request-ID` request header, or the correlation ID if it was not sent |
| `error` | when an error is logged | `type`, `message` and `stack` |

Any other fields passed to the logger are added at the top level.

```json
{
  "level": "info",
  "timestamp": "2026-12-19T10:15:30.000Z",
  "service": "stellar-payment-platform",
  "version": "1.0.0",
  "traceId": "req-123",
  "message": "Registered tag"
}
```

Outside production, the time is in `time` (epoch milliseconds), the message is
in `msg` and errors are under `err`.

## Correlation response header

Every HTTP response — including successful `2xx`/`3xx` responses, streamed
exports, and error responses — includes an `X-Correlation-ID` response header
set by `stellar-payment-platform/middleware/correlation.js`:

- If the client sends a valid `X-Correlation-ID` request header (1–128
  printable non-whitespace ASCII characters), the server trims and echoes that
  exact identifier in the `X-Correlation-ID` response header.
- If the header is missing, blank, or invalid, the server generates a fresh
  UUID v4 and returns it in `X-Correlation-ID`.
- The same identifier is attached to `req.correlationId`, recorded as
  `correlationId` in the request completion log, and included as
  `correlation_id` in JSON error bodies.
- Cross-origin responses expose `X-Correlation-ID` via
  `Access-Control-Expose-Headers` and accept it in
  `Access-Control-Allow-Headers` so browser clients can correlate requests end
  to end.

## Filtering by service

Grafana Loki:

```text
{job="stellar-tags"} | json | service="stellar-payment-platform"
```

Replace the `job` label with the one your log collector sets.

Datadog treats `service` as a reserved attribute, so
`service:stellar-payment-platform` works without extra setup.
