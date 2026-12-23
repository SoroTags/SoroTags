'use strict';

/**
 * Verifies that a caller controls a custom federation domain (e.g. the
 * `example.com` in `alice*example.com`) on behalf of a Stellar account.
 *
 * Proof is a DNS TXT record published by the domain owner at
 * `_sorotags.<domain>`, whose value binds the domain to the account:
 *
 *   _sorotags.example.com.  TXT  "sorotags-verification=G..."
 *
 * Only someone who can edit the domain's DNS can publish that record, so a
 * successful lookup proves domain control without the server ever fetching
 * a URL supplied by the caller (no SSRF surface). The check is point-in-time
 * and stateless: nothing is persisted, and removing the record un-verifies
 * the domain on the next check.
 */

const dns = require('node:dns').promises;
const { StrKey } = require('@stellar/stellar-sdk');
const { ApiError } = require('../errors');

const CHALLENGE_LABEL = '_sorotags';
const CHALLENGE_PREFIX = 'sorotags-verification=';
const DNS_TIMEOUT_MS = 5000;

// At least two labels, letters-only TLD. Rejects IP literals, single-label
// hosts (e.g. "localhost") and wildcards before any DNS query is made.
const DOMAIN_RE = /^(?=.{1,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// DNS error codes meaning "the name or record does not exist". Anything else
// (timeouts, SERVFAIL, refused) is an upstream failure, not a negative answer.
const NEGATIVE_DNS_CODES = new Set(['ENOTFOUND', 'ENODATA']);

function normalizeDomain(value) {
  if (typeof value !== 'string') return null;
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  return DOMAIN_RE.test(domain) ? domain : null;
}

function buildChallenge(domain, address) {
  return {
    name: `${CHALLENGE_LABEL}.${domain}`,
    value: `${CHALLENGE_PREFIX}${address}`,
  };
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('DNS lookup timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {{ domain: string, address: string }} input
 * @param {{ resolveTxt?: (name: string) => Promise<string[][]>, timeoutMs?: number }} [deps]
 * @returns {Promise<{ domain: string, address: string, verified: boolean, challenge: { name: string, value: string } }>}
 * @throws {ApiError} INVALID_INPUT for a malformed domain or address,
 *   UPSTREAM_ERROR when DNS could not give a definitive answer.
 */
async function verifyFederationDomainOwnership(
  { domain: rawDomain, address: rawAddress },
  { resolveTxt = dns.resolveTxt, timeoutMs = DNS_TIMEOUT_MS } = {},
) {
  const domain = normalizeDomain(rawDomain);
  if (!domain) {
    throw new ApiError('INVALID_INPUT', 'domain must be a valid fully qualified domain name');
  }

  if (typeof rawAddress !== 'string' || !StrKey.isValidEd25519PublicKey(rawAddress)) {
    throw new ApiError('INVALID_INPUT', 'address must be a valid Stellar public key');
  }

  const challenge = buildChallenge(domain, rawAddress);

  let records;
  try {
    records = await withTimeout(resolveTxt(challenge.name), timeoutMs);
  } catch (err) {
    if (NEGATIVE_DNS_CODES.has(err?.code)) {
      records = [];
    } else {
      throw new ApiError('UPSTREAM_ERROR', 'Could not query DNS for domain verification', { cause: err });
    }
  }

  const verified = records.some((chunks) => chunks.join('').trim() === challenge.value);

  return { domain, address: rawAddress, verified, challenge };
}

module.exports = {
  verifyFederationDomainOwnership,
  normalizeDomain,
  buildChallenge,
  CHALLENGE_PREFIX,
};
