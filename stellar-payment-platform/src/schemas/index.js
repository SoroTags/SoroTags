'use strict';

const { z } = require('zod');
const xss = require('xss');

/**
 * Zod transform that strips HTML/JS tags from a string using the `xss`
 * library. Apply this after `.trim()` on every free-text field that could be
 * stored and later rendered in a browser context. Fields whose content is
 * structurally constrained (Stellar addresses, numeric codes, enums) do not
 * need this because their shape already prohibits injection payloads.
 *
 * Usage:
 *   z.string().trim().transform(sanitizeString)
 *   // or via the helper:
 *   sanitized(z.string().trim().optional())
 */
const sanitizeString = (value) => {
  if (value === undefined || value === null) return value;
  return xss(value, { whiteList: {}, stripIgnoreTag: true, stripIgnoreTagBody: ['script', 'style'] });
};

/**
 * Wraps a Zod string schema with XSS sanitization as its final transform.
 * The schema must already be a ZodString (or ZodOptional<ZodString>) — add
 * .trim() and any other refinements before passing it in.
 *
 * @param {import('zod').ZodType} schema
 * @returns {import('zod').ZodType}
 */
const sanitized = (schema) => schema.transform(sanitizeString);

// Query values arrive as strings. Page and limit clamp rather than reject, so
// `?limit=1000` keeps returning the maximum page size instead of erroring.
// When a value is absent (undefined) the .default() kicks in after the
// preprocess step, so missing params resolve to the documented defaults
// (page=1, limit=10) without any extra branching in the handlers.
const clampedInt = (fallback, min, max) =>
  z
    .preprocess((value) => {
      if (value === undefined || value === null || value === '') return undefined;
      const parsed = parseInt(value, 10);
      if (Number.isNaN(parsed)) return undefined;
      return Math.min(max, Math.max(min, parsed));
    }, z.number().int().min(min).max(max).optional())
    .default(fallback);

const paginationFields = {
  page: clampedInt(1, 1, Number.MAX_SAFE_INTEGER),
  limit: clampedInt(10, 1, 100),
};

// Opaque keyset-pagination continuation token. Only shape-checked here; the
// handlers own decoding and answer 400 on an unparseable cursor.
const cursorField = {
  cursor: z.string().trim().min(1).max(512).optional(),
};

// Lookup keys are passed to the database as-is, so they are only checked for
// type and length here. Format checking of addresses stays with StrKey in the
// handlers, which knows the real Stellar base32 alphabet and checksum.
const lookupString = z.string().trim().min(1).max(256);

const optionalLookupString = lookupString.optional();

/**
 * POST /register body.
 *
 * The bare username is validated here; the server appends the federation
 * suffix afterwards. Addresses are only required to be non-empty strings at
 * this layer because the handler runs the authoritative StrKey check and
 * answers 400 with a Stellar-specific message.
 */
const registerBodySchema = z
  .object({
    username: z
      .string({ error: 'username is required' })
      .trim()
      .min(3, 'username must be between 3 and 20 characters')
      .max(20, 'username must be between 3 and 20 characters')
      .regex(/^[a-zA-Z0-9-]+$/, 'username must contain only letters, numbers, and hyphens'),
    // Only required to be a non-empty string: StrKey in the handler is the
    // authoritative format check and answers 400 with a Stellar-specific
    // message. Adding a length bound here would reject payloads before they
    // reach that check, which the injection-safety tests rely on.
    address: z
      .string({ error: 'address is required' })
      .trim()
      .min(1, 'address cannot be empty'),
    // Memo and signature fields are only shape-checked here. validateMemo owns
    // the cross-field pairing and per-type format rules (and their 400
    // responses), and an empty signature legitimately means "unsigned".
    // Free-text fields are sanitized against XSS payloads before reaching the
    // handler layer.
    memo_type: sanitized(z.string().trim().optional()),
    memo: sanitized(z.string().trim().optional()),
    signature: z.string().trim().optional(),
    signerAddress: z.string().trim().optional(),
  })
  .loose();

/**
 * GET /federation query.
 *
 * `q` must be a federation address of the form <username>*<domain>: a
 * non-empty string of at most 255 characters containing exactly one `*`
 * separator with non-empty parts on both sides. Validating the shape here
 * gives a deterministic INVALID_INPUT 400 before any database round-trip.
 */
const federationQuerySchema = z
  .object({
    q: z
      .string({ error: "Missing 'q' parameter" })
      .trim()
      .min(1, "Missing 'q' parameter")
      .max(255, "'q' must be 255 characters or less")
      .regex(
        /^[^*]+\*[^*]+$/,
        "Invalid federation address format. Expected <username>*<domain> (e.g. alice*example.com)",
      ),
    type: z
      .enum(['id', 'name'], "Unsupported query type. Supported types: 'id', 'name'")
      .optional(),
  })
  .loose();

/**
 * GET /lookup query. Exactly one of `address` (exact match) or `search`
 * (paginated) drives the handler, so at least one must be present.
 */
const lookupQuerySchema = z
  .object({
    address: optionalLookupString,
    search: optionalLookupString,
    all: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => v === 'true'),
    ...paginationFields,
    ...cursorField,
  })
  .loose()
  .refine((value) => Boolean(value.address || value.search), {
    error:
      "Missing required parameter: provide 'address' for exact lookup or 'search' for paginated search",
    path: ['address'],
  });

/** GET /users query. Both filters are optional; listing everything is valid. */
const usersQuerySchema = z
  .object({
    search: optionalLookupString,
    ...paginationFields,
    ...cursorField,
  })
  .loose();

/** GET /accounts/:account/payments query. The account itself is checked with
 * StrKey in the handler, which knows the real Stellar key format. */
const accountPaymentsQuerySchema = z
  .object({
    limit: clampedInt(25, 1, 100), // default 25, min 1, max 100
    cursor: z.string().trim().min(1).optional(),
    order: z.enum(['asc', 'desc']).catch('desc'),
  })
  .loose();

/** GET /users/:username/activity query. Dates are only shape-checked here;
 * the handler parses them so it can report which bound was unparseable. */
const activityQuerySchema = z
  .object({
    ...paginationFields,
    startDate: z.string().trim().min(1).max(64).optional(),
    endDate: z.string().trim().min(1).max(64).optional(),
  })
  .loose();

/** POST /auth/verify-email and /auth/verify-email/confirm */
const verifyEmailBodySchema = z
  .object({
    email: z.string({ error: 'email is required' }).trim().email('a valid email is required'),
  })
  .loose();

const verifyEmailConfirmBodySchema = verifyEmailBodySchema.extend({
  code: z
    .string({ error: 'code is required' })
    .trim()
    .regex(/^\d{6}$/, 'code must be a 6-digit number'),
});

/** GET /transactions/export query. */
const exportQuerySchema = z
  .object({
    address: z.string({ error: 'address is required' }).trim().min(1, 'address is required'),
    order: z.enum(['asc', 'desc']).default('desc'),
  })
  .loose();

/** POST /admin/block */
const adminBlockBodySchema = z
  .object({
    address: z.string({ error: 'Missing or invalid address' }).trim().min(1, 'Missing or invalid address'),
  })
  .loose();

/**
 * GET /admin/export query.
 *
 * - `format`    csv (default) | json
 * - `startDate` optional ISO date string (YYYY-MM-DD), inclusive lower bound
 * - `endDate`   optional ISO date string (YYYY-MM-DD), inclusive upper bound
 */
const adminExportQuerySchema = z
  .object({
    format: z.enum(['csv', 'json']).catch('csv'),
    startDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .optional(),
    endDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .optional(),
  })
  .loose()
  .refine(
    (value) => {
      if (value.startDate && value.endDate) {
        return new Date(value.startDate) <= new Date(value.endDate);
      }
      return true;
    },
    { error: 'startDate must be on or before endDate', path: ['startDate'] },
  );

/**
 * GET /admin/stats/routing query.
 *
 * - `startDate` optional ISO date string (YYYY-MM-DD), inclusive lower bound
 * - `endDate`   optional ISO date string (YYYY-MM-DD), inclusive upper bound
 * - `groupBy`   optional grouping interval ('day' | 'week' | 'month'), defaults to 'day'
 * - `interval`  optional alias for groupBy ('day' | 'week' | 'month')
 * - `assetCode` optional Stellar asset code filter
 */
const adminRoutingStatsQuerySchema = z
  .object({
    startDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'startDate must be YYYY-MM-DD')
      .optional(),
    endDate: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'endDate must be YYYY-MM-DD')
      .optional(),
    groupBy: z.enum(['day', 'week', 'month']).optional().default('day'),
    interval: z.enum(['day', 'week', 'month']).optional(),
    assetCode: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{1,12}$/, 'assetCode must be 1-12 uppercase letters or digits')
      .optional(),
  })
  .loose()
  .refine(
    (value) => {
      if (value.startDate && value.endDate) {
        return new Date(value.startDate) <= new Date(value.endDate);
      }
      return true;
    },
    { error: 'startDate must be on or before endDate', path: ['startDate'] },
  );
/** POST /auth/api-keys - generate a new API key */
const createApiKeyBodySchema = z
  .object({
    name: sanitized(
      z
        .string({ error: 'name is required' })
        .trim()
        .min(1, 'name cannot be empty')
        .max(100, 'name must be 100 characters or less'),
    ),
    owner_id: sanitized(
      z
        .string({ error: 'owner_id is required' })
        .trim()
        .min(1, 'owner_id cannot be empty')
        .max(256, 'owner_id must be 256 characters or less'),
    ),
    scopes: z
      .string()
      .trim()
      .optional()
      .default('read,write')
      .refine(
        (val) => val.split(',').every((s) => ['read', 'write', 'admin'].includes(s.trim())),
        { error: 'scopes must be a comma-separated list of: read, write, admin' },
      ),
    expires_in_hours: z
      .number({ error: 'expires_in_hours must be a number' })
      .int()
      .min(1, 'expires_in_hours must be at least 1')
      .max(8760, 'expires_in_hours must be at most 8760 (1 year)')
      .optional(),
    rate_limit_per_minute: z
      .number({ error: 'rate_limit_per_minute must be a number' })
      .int({ error: 'rate_limit_per_minute must be an integer' })
      .min(1, 'rate_limit_per_minute must be at least 1')
      .max(100000, 'rate_limit_per_minute must be at most 100000')
      .optional(),
  })
  .loose();

/** POST /auth/api-keys/:id/revoke - revoke an API key */
const revokeApiKeyBodySchema = z
  .object({
    revoked_by: sanitized(
      z
        .string({ error: 'revoked_by is required' })
        .trim()
        .min(1, 'revoked_by cannot be empty')
        .max(256, 'revoked_by must be 256 characters or less'),
    ),
  })
  .loose();

/** POST /auth/api-keys/:id/rotate - rotate an API key */
const rotateApiKeyBodySchema = z
  .object({
    name: sanitized(
      z
        .string()
        .trim()
        .min(1, 'name cannot be empty')
        .max(100, 'name must be 100 characters or less'),
    ).optional(),
    grace_period_hours: z
      .number({ error: 'grace_period_hours must be a number' })
      .int()
      .min(0, 'grace_period_hours must be at least 0')
      .max(24, 'grace_period_hours must be at most 24')
      .default(1)
      .optional(),
  })
  .loose();

module.exports = {
  sanitizeString,
  sanitized,
  ...require('./userSchemas'),
  ...require('./adminSchemas'),
};
