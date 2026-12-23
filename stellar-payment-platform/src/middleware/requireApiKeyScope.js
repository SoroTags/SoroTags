'use strict';

const { ApiError } = require('../errors');

/**
 * Scopes a stored API key may carry (see createApiKeyBodySchema).
 * `admin` is the only scope that implies the others.
 */
const ADMIN_SCOPE = 'admin';

/**
 * Returns middleware that allows the request only when the authenticated API
 * key (set on `req.apiKeyRecord` by the API key authenticator) holds the
 * required scope. A key with `admin` satisfies every scope; otherwise the
 * scope must be listed exactly.
 *
 * Must run after API key authentication. A missing key record is treated as
 * unauthenticated rather than silently allowed, so a route mounted without the
 * authenticator fails closed.
 *
 * @param {string} requiredScope one of: read, write, admin
 */
const requireApiKeyScope = (requiredScope) => {
  if (typeof requiredScope !== 'string' || requiredScope.trim() === '') {
    throw new TypeError('requireApiKeyScope: a scope name is required');
  }

  return (req, res, next) => {
    const record = req.apiKeyRecord;
    if (!record) {
      return next(new ApiError('UNAUTHENTICATED', 'API key required'));
    }

    const granted = Array.isArray(record.scopes) ? record.scopes : [];
    if (granted.includes(ADMIN_SCOPE) || granted.includes(requiredScope)) {
      return next();
    }

    return next(new ApiError('FORBIDDEN', `API key is missing the required scope: ${requiredScope}`));
  };
};

module.exports = { requireApiKeyScope };
