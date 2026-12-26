'use strict';

/**
 * Central username registration policy (issue #253).
 *
 * Every username rule the API enforces is defined here so the zod schema,
 * the v1 route and the reserved-name checks cannot drift apart:
 *
 *   USERNAME_MIN_LENGTH   Minimum bare-username length. Default 3.
 *   USERNAME_MAX_LENGTH   Maximum bare-username length. Default 20.
 *   USERNAME_RESERVED_EXTRA
 *                         Comma-separated names to block in addition to the
 *                         built-in list, e.g. "brand,official". Additive only:
 *                         the built-in names can never be removed by config.
 *
 * The allowed character set (letters, digits, hyphen) is fixed in code, not
 * configurable, because usernames are embedded in federation addresses.
 *
 * Invalid values throw at startup so a typo fails fast instead of silently
 * loosening the policy.
 */

const DEFAULT_MIN_LENGTH = 3;
const DEFAULT_MAX_LENGTH = 20;
// Hard ceiling on the configurable max length. Federation `q` values are
// capped at 255 characters overall, so a longer username could never be looked up.
const ABSOLUTE_MAX_LENGTH = 64;

const BUILT_IN_RESERVED_USERNAMES = [
  'admin',
  'root',
  'support',
  'system',
  'stellar',
  'api',
  'help',
  'superuser',
  'administrator',
];

function readPositiveIntEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function readReservedExtraEnv(env) {
  const raw = env.USERNAME_RESERVED_EXTRA;
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
}

/**
 * Builds the policy from an env-like object. Exported so tests can build a
 * policy without mutating process.env.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 */
function buildUsernamePolicy(env = process.env) {
  const minLength = readPositiveIntEnv(env, 'USERNAME_MIN_LENGTH', DEFAULT_MIN_LENGTH);
  const maxLength = readPositiveIntEnv(env, 'USERNAME_MAX_LENGTH', DEFAULT_MAX_LENGTH);

  if (minLength > maxLength) {
    throw new Error(
      `USERNAME_MIN_LENGTH (${minLength}) must not exceed USERNAME_MAX_LENGTH (${maxLength})`,
    );
  }
  if (maxLength > ABSOLUTE_MAX_LENGTH) {
    throw new Error(
      `USERNAME_MAX_LENGTH must be at most ${ABSOLUTE_MAX_LENGTH}, got ${maxLength}`,
    );
  }

  const reservedNames = [
    ...new Set([...BUILT_IN_RESERVED_USERNAMES, ...readReservedExtraEnv(env)]),
  ];

  return Object.freeze({
    minLength,
    maxLength,
    pattern: /^[a-zA-Z0-9-]+$/,
    lengthMessage: `username must be between ${minLength} and ${maxLength} characters`,
    charsetMessage: 'username must contain only letters, numbers, and hyphens',
    reservedNames: Object.freeze(reservedNames),
    reservedMessage: 'This username is reserved.',
  });
}

const usernamePolicy = buildUsernamePolicy();

module.exports = {
  usernamePolicy,
  buildUsernamePolicy,
  BUILT_IN_RESERVED_USERNAMES,
  ABSOLUTE_MAX_LENGTH,
};
