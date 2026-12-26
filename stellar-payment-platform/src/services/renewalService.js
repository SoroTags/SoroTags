'use strict';

/**
 * Renewal lifecycle for federation tags.
 *
 * Registration grants a tag one term (User.expiresAt). The owner extends it
 * with POST /users/:username/renew. Once expiresAt has passed, the tag stops
 * resolving in federation lookups but stays reserved for its owner, who can
 * still renew it. A NULL expiresAt marks a tag that predates the lifecycle;
 * it never expires and cannot be renewed.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TERM_DAYS = 365;
const MAX_TERM_DAYS = 3650;

/**
 * Reads TAG_TERM_DAYS per call so a bad value fails the request that needs a
 * term instead of crashing the process at import time.
 */
const getTermMs = () => {
  const raw = process.env.TAG_TERM_DAYS;
  if (raw === undefined || raw === '') return DEFAULT_TERM_DAYS * DAY_MS;

  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_TERM_DAYS) {
    throw new Error(`TAG_TERM_DAYS must be an integer between 1 and ${MAX_TERM_DAYS}`);
  }
  return days * DAY_MS;
};

/** Expiry granted to a newly registered tag. */
const computeTermExpiry = (from = new Date()) => new Date(from.getTime() + getTermMs());

/**
 * Expiry after renewing a tag that currently expires at `currentExpiresAt`.
 * Renewing an active tag adds the term to the remaining time, so renewing
 * early never loses days. An already-lapsed tag restarts the term from now.
 */
const computeRenewedExpiry = (currentExpiresAt, now = new Date()) => {
  const base = currentExpiresAt && currentExpiresAt > now ? currentExpiresAt : now;
  return new Date(base.getTime() + getTermMs());
};

/** True once a tag's expiry has passed. A NULL expiry never lapses. */
const isExpired = (expiresAt, now = new Date()) =>
  expiresAt instanceof Date && expiresAt.getTime() <= now.getTime();

module.exports = {
  DEFAULT_TERM_DAYS,
  MAX_TERM_DAYS,
  computeTermExpiry,
  computeRenewedExpiry,
  isExpired,
};
