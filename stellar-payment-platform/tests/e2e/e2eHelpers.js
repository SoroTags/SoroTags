'use strict';

const { randomUUID } = require('crypto');

// Prefix shared by every record an e2e suite creates. The random suffix scopes
// records to a single run so cleanup never touches another run's data.
// Alphanumeric only and short enough to pass username validation (3-20 chars).
function e2ePrefix() {
  return `e2etest${randomUUID().replace(/-/g, '').slice(0, 6)}`;
}

// Delete every record in the in-memory `store` whose username starts with `prefix`.
function purgeTestRecords(store, prefix) {
  for (const [key, row] of store.entries()) {
    if (row && typeof row.username === 'string' && row.username.startsWith(prefix)) {
      store.delete(key);
    }
  }
}

// Connection string for suites that run against a live stack. Throws rather than
// skipping cleanup, which would silently leave records behind.
function requireDatabaseUrl() {
  const url = process.env.E2E_DB_URL || process.env.DATABASE_URL;
  if (!url) {
    throw new Error('E2E_DB_URL (or DATABASE_URL) must be set so e2e records can be cleaned up');
  }
  return url;
}

// Delete every database row a live run created under `prefix`.
async function purgeDatabaseRecords(prefix) {
  if (!prefix) {
    throw new Error('purgeDatabaseRecords requires a prefix');
  }

  // Loaded here so the mocked suites never need a generated client.
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasourceUrl: requireDatabaseUrl() });
  try {
    await prisma.$transaction([
      prisma.webhookEvent.deleteMany({ where: { payload: { contains: prefix } } }),
      prisma.webhookDLQ.deleteMany({ where: { username: { startsWith: prefix } } }),
      prisma.paymentIntent.deleteMany({
        where: { OR: [{ to: { startsWith: prefix } }, { memo: { contains: prefix } }] },
      }),
      // Webhooks and activity logs are removed with the user (onDelete: Cascade).
      prisma.user.deleteMany({ where: { username: { startsWith: prefix } } }),
    ]);
  } finally {
    await prisma.$disconnect();
  }
}

// Send a JSON request to a live API and return its status and parsed body.
async function apiRequest(baseUrl, { method = 'GET', path, query, body }) {
  const url = new URL(path, baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    url.searchParams.set(key, value);
  }

  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON; leave the raw text for the assertion message.
  }
  return { status: res.status, body: parsed };
}

// Poll `fn` until it returns a truthy value.
async function waitFor(fn, { timeoutMs = 10000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

module.exports = {
  e2ePrefix,
  purgeTestRecords,
  requireDatabaseUrl,
  purgeDatabaseRecords,
  apiRequest,
  waitFor,
};
