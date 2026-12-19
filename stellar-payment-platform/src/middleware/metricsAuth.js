'use strict';

const crypto = require('crypto');

// A dual-stack listener reports IPv4 clients in their IPv4-mapped IPv6 form.
const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

// Hashing first gives timingSafeEqual the equal-length buffers it requires.
const tokensMatch = (provided, expected) =>
  crypto.timingSafeEqual(sha256(provided), sha256(expected));

/**
 * Guards GET /metrics, which exposes operational data.
 *
 * With METRICS_TOKEN set, requests must send `Authorization: Bearer <token>`.
 * Without it, only clients connecting from 127.0.0.1 are served. The socket
 * address is used rather than any forwarded header, which a client can forge.
 */
const metricsAuth = (req, res, next) => {
  const metricsToken = process.env.METRICS_TOKEN;

  if (metricsToken) {
    const [, provided] = /^Bearer (.+)$/i.exec(req.headers.authorization || '') || [];
    if (!provided || !tokensMatch(provided, metricsToken)) {
      return res
        .status(401)
        .set('WWW-Authenticate', 'Bearer')
        .json({ error: 'Unauthorized: missing or invalid metrics token' });
    }
    return next();
  }

  if (!LOCAL_ADDRESSES.has(req.socket.remoteAddress)) {
    return res
      .status(403)
      .json({ error: 'Forbidden: metrics are only available from 127.0.0.1' });
  }
  return next();
};

module.exports = { metricsAuth };
