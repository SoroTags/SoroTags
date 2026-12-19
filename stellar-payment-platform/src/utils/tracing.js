// ---------------------------------------------------------------------------
// OpenTelemetry tracing
// ---------------------------------------------------------------------------
// Must be the first module server.js requires: instrumentation works by
// patching `http`, `express`, etc. as they are loaded, so anything required
// before this file is not traced.
//
// Tracing is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. No exporter is
// configured here on purpose: NodeSDK then defaults to OTLP and reads the
// standard OTEL_* variables, which keeps the app independent of any vendor.
// ---------------------------------------------------------------------------

// server.js loads .env later than this, so load it here for the OTEL_* values.
require('dotenv').config();

let tracingSdk = null;

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  // Required lazily so the SDK costs nothing while tracing is disabled.
  const { NodeSDK } = require('@opentelemetry/sdk-node');
  const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node');
  const { PrismaInstrumentation } = require('@prisma/instrumentation');

  tracingSdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME || 'stellar-tags-api',
    instrumentations: [
      getNodeAutoInstrumentations({
        // We are tracing Express, HTTP, and Prisma out-of-the-box
        '@opentelemetry/instrumentation-express': { enabled: true },
        '@opentelemetry/instrumentation-http': { enabled: true },
      }),
      new PrismaInstrumentation(),
    ],
  });

  tracingSdk.start();
}

// Flushed by gracefulShutdown in server.js; null while tracing is disabled.
module.exports = { tracingSdk };
