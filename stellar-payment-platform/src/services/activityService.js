'use strict';

/**
 * #599 — Self-service activity trail.
 *
 * Records the account-affecting events a user can review for their own
 * username. Writes never propagate a failure to the caller: an activity row is
 * a record of the request, not part of it, so a logging outage must not turn a
 * successful registration into a 500.
 */

const { logger } = require('../logger');

const ACTIVITY_ACTIONS = {
  USER_REGISTERED: 'user.registered',
  USER_UNREGISTERED: 'user.unregistered',
  ALIAS_REMOVED: 'alias.removed',
  USER_TRANSFERRED: 'user.transferred',
  USER_RENAMED: 'user.renamed',
  USER_RENEWED: 'user.renewed',
  USER_BLOCKED: 'user.blocked',
  WEBHOOK_CREATED: 'webhook.created',
  WEBHOOK_DELETED: 'webhook.deleted',
  WEBHOOK_TESTED: 'webhook.tested',
  WEBHOOK_SECRET_ROTATED: 'webhook.secret_rotated',
};

const MAX_METADATA_BYTES = 2 * 1024;
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

const clientIp = (req) => {
  const forwarded = req?.headers?.['x-forwarded-for'];
  if (forwarded) {
    const first = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : forwarded[0];
    if (first) return first;
  }
  return req?.ip || req?.socket?.remoteAddress || null;
};

/**
 * Drops metadata that would bloat a row. The trail is meant to be skimmed, so
 * an oversized blob is worth less than the event it belongs to.
 */
const boundMetadata = (metadata) => {
  if (metadata === null || metadata === undefined) return null;
  try {
    if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > MAX_METADATA_BYTES) {
      return { truncated: true };
    }
    return metadata;
  } catch {
    return null;
  }
};

const buildActivityRow = ({ username, action, metadata = null, req = null }) => ({
  username,
  action,
  metadata: boundMetadata(metadata),
  ipAddress: req ? clientIp(req) : null,
});

/**
 * Writes one activity row inside an existing transaction. Unlike
 * {@link recordActivity}, failures propagate so the surrounding transaction
 * rolls back: use this when the event must commit or fail together with the
 * change it records (e.g. a registration), so no partial state is persisted.
 *
 * @param {object} tx - Prisma transaction client.
 * @param {{username: string, action: string, metadata?: object, req?: object}} event
 */
const recordActivityInTransaction = async (tx, event) => {
  if (!event.username || !event.action) {
    throw new Error('recordActivityInTransaction requires username and action');
  }
  return tx.activityLog.create({ data: buildActivityRow(event) });
};

/**
 * Writes one activity row. Resolves to null instead of throwing when the write
 * fails, so callers can await it inline without guarding.
 */
const recordActivity = async (prisma, { username, action, metadata = null, req = null }) => {
  if (!username || !action) return null;

  try {
    return await prisma.activityLog.create({ data: buildActivityRow({ username, action, metadata, req }) });
  } catch (err) {
    logger.error(err, `[activity] Failed to record ${action} for ${username}`);
    return null;
  }
};

/**
 * Writes many activity rows in a single Prisma `createMany` call.
 *
 * Operations that produce several events at once (e.g. blocking an address
 * that owns multiple usernames, bulk imports) would otherwise issue N
 * sequential `create` round-trips. This batches them into one statement.
 *
 * Like {@link recordActivity}, a logging failure never propagates to the
 * caller: the trail is a record of the request, not part of it.
 *
 * @param {object} prisma - Prisma client instance.
 * @param {Array<{username: string, action: string, metadata?: object, req?: object}>} events
 * @returns {Promise<{count: number}>} the createMany result (or a zero count on failure).
 */
const logMany = async (prisma, events = []) => {
  if (!Array.isArray(events) || events.length === 0) {
    return { count: 0 };
  }

  const data = events
    .filter((event) => event && event.username && event.action)
    .map((event) => ({
      username: event.username,
      action: event.action,
      metadata: boundMetadata(event.metadata ?? null),
      ipAddress: event.req ? clientIp(event.req) : null,
    }));

  if (data.length === 0) return { count: 0 };

  try {
    return await prisma.activityLog.createMany({ data, skipDuplicates: false });
  } catch (err) {
    logger.error(err, `[activity] Failed to record ${data.length} activity events`);
    return { count: 0 };
  }
};

/**
 * Parses the optional `startDate` / `endDate` query params.
 * @returns {{ range: object|null, error: string|null }}
 */
const parseDateRange = ({ startDate, endDate } = {}) => {
  const bounds = {};

  if (startDate) {
    const gte = new Date(startDate);
    if (Number.isNaN(gte.getTime())) return { range: null, error: 'Invalid startDate' };
    bounds.gte = gte;
  }

  if (endDate) {
    const lte = new Date(endDate);
    if (Number.isNaN(lte.getTime())) return { range: null, error: 'Invalid endDate' };
    bounds.lte = lte;
  }

  if (bounds.gte && bounds.lte && bounds.gte > bounds.lte) {
    return { range: null, error: 'startDate must not be after endDate' };
  }

  return { range: Object.keys(bounds).length > 0 ? bounds : null, error: null };
};

/**
 * One page of a user's trail, newest first. `id` breaks ties so rows written in
 * the same millisecond keep a stable order across pages.
 */
const listActivity = async (prisma, { username, page = 1, limit = DEFAULT_PAGE_SIZE, range = null }) => {
  const take = Math.min(MAX_PAGE_SIZE, Math.max(1, limit));
  const skip = (Math.max(1, page) - 1) * take;
  const where = { username, ...(range && { createdAt: range }) };

  const [total, rows] = await Promise.all([
    prisma.activityLog.count({ where }),
    prisma.activityLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
    }),
  ]);

  return { rows, total };
};

// ip_address is intentionally excluded: admin-initiated actions (e.g. blocks)
// are recorded under the target user's trail with the admin's IP, which would
// leak the admin's address to the user viewing their own activity.
const serializeActivity = (row) => ({
  id: row.id,
  action: row.action,
  metadata: row.metadata ?? null,
  created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
});

module.exports = {
  ACTIVITY_ACTIONS,
  recordActivity,
  recordActivityInTransaction,
  logMany,
  listActivity,
  parseDateRange,
  serializeActivity,
  clientIp,
  MAX_METADATA_BYTES,
  MAX_PAGE_SIZE,
  DEFAULT_PAGE_SIZE,
};
