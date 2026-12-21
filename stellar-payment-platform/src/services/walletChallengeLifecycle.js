'use strict';

const crypto = require('crypto');
const { Keypair, StrKey } = require('@stellar/stellar-sdk');
const { ApiError } = require('../errors');
const { signToken } = require('../utils/jwt');

const MIN_CHALLENGE_TTL_MS = 10 * 1000; // 10 seconds
const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CHALLENGE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const CHALLENGE_KEY_PREFIX = 'wallet_auth_challenge:';
const CONSUMED_KEY_PREFIX = 'wallet_auth_consumed:';

function resolveChallengeTtlMs(rawValue = process.env.WALLET_CHALLENGE_TTL_MS) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return DEFAULT_CHALLENGE_TTL_MS;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_CHALLENGE_TTL_MS;
  }
  return Math.min(MAX_CHALLENGE_TTL_MS, Math.max(MIN_CHALLENGE_TTL_MS, Math.floor(parsed)));
}

function createSingleUseChallengeStore(redisClient) {
  const active = new Map();
  const consumed = new Map(); // nonce -> expiresAtMs
  const inFlight = new Set();

  function pruneExpired(nowMs = Date.now()) {
    let pruned = 0;
    for (const [key, entry] of active.entries()) {
      if (Date.parse(entry.expiresAt) <= nowMs) {
        active.delete(key);
        pruned += 1;
      }
    }
    for (const [key, expiresAtMs] of consumed.entries()) {
      if (expiresAtMs <= nowMs) {
        consumed.delete(key);
      }
    }
    return pruned;
  }

  return {
    pruneExpired,

    async save(nonce, record, ttlMs) {
      const key = `${CHALLENGE_KEY_PREFIX}${nonce}`;
      const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      if (redisClient && redisClient.isReady) {
        await redisClient.set(key, JSON.stringify(record), { EX: ttlSeconds });
        return;
      }
      active.set(key, record);
    },

    async consume(nonce, nowMs = Date.now()) {
      const key = `${CHALLENGE_KEY_PREFIX}${nonce}`;
      const consumedKey = `${CONSUMED_KEY_PREFIX}${nonce}`;

      if (inFlight.has(key)) {
        return { status: 'replay', record: null };
      }

      inFlight.add(key);
      try {
        if (redisClient && redisClient.isReady) {
          let raw = null;
          if (typeof redisClient.getDel === 'function') {
            raw = await redisClient.getDel(key);
          } else {
            raw = await redisClient.get(key);
            if (raw) {
              await redisClient.del(key);
            }
          }

          if (!raw) {
            const wasConsumed = await redisClient.get(consumedKey);
            if (wasConsumed) {
              return { status: 'replay', record: null };
            }
            return { status: 'missing', record: null };
          }

          const record = JSON.parse(raw);
          const remainingSeconds = Math.max(
            1,
            Math.ceil((Date.parse(record.expiresAt) - nowMs) / 1000),
          );
          await redisClient.set(consumedKey, '1', { EX: remainingSeconds });

          if (Date.parse(record.expiresAt) <= nowMs) {
            return { status: 'expired', record };
          }
          return { status: 'ok', record };
        }

        const record = active.get(key) || null;
        if (!record) {
          if (consumed.has(key)) {
            return { status: 'replay', record: null };
          }
          return { status: 'missing', record: null };
        }

        active.delete(key);
        const expiresAtMs = Date.parse(record.expiresAt);
        consumed.set(key, expiresAtMs);

        if (expiresAtMs <= nowMs) {
          return { status: 'expired', record };
        }
        return { status: 'ok', record };
      } finally {
        inFlight.delete(key);
      }
    },
  };
}

function buildWalletChallengeMessage({ domain, address, nonce, issuedAt, expiresAt }) {
  return `sorotags-auth:domain=${domain}:address=${address}:nonce=${nonce}:issued_at=${issuedAt}:expires_at=${expiresAt}`;
}

async function issueSingleUseChallenge({
  address,
  domain = process.env.DOMAIN || 'localhost',
  store,
  ttlMs = resolveChallengeTtlMs(),
  now = new Date(),
}) {
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new ApiError('INVALID_INPUT', 'Invalid Stellar public key');
  }

  const effectiveTtlMs = resolveChallengeTtlMs(ttlMs);
  const nonce = crypto.randomBytes(32).toString('hex');
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + effectiveTtlMs).toISOString();
  const message = buildWalletChallengeMessage({
    domain,
    address,
    nonce,
    issuedAt,
    expiresAt,
  });

  const record = {
    nonce,
    address,
    domain,
    message,
    issuedAt,
    expiresAt,
    ttlMs: effectiveTtlMs,
    singleUse: true,
  };

  await store.save(nonce, record, effectiveTtlMs);
  return record;
}

async function verifyAndConsumeChallenge({
  address,
  nonce,
  signature,
  store,
  now = new Date(),
  signTokenFn = signToken,
}) {
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new ApiError('INVALID_INPUT', 'Invalid Stellar public key');
  }
  if (!nonce || typeof nonce !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Challenge nonce is required');
  }
  if (!signature || typeof signature !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Wallet signature is required');
  }

  const outcome = await store.consume(nonce, now.getTime());

  if (outcome.status === 'replay') {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Authentication challenge has already been used',
    );
  }
  if (outcome.status === 'expired') {
    throw new ApiError('UNAUTHENTICATED', 'Authentication challenge has expired');
  }
  if (outcome.status !== 'ok' || !outcome.record) {
    throw new ApiError('NOT_FOUND', 'Authentication challenge not found or expired');
  }

  const { record } = outcome;
  if (record.address !== address) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Challenge does not belong to the supplied wallet address',
    );
  }

  let verified = false;
  try {
    const keypair = Keypair.fromPublicKey(address);
    const sigBytes = Buffer.from(signature, 'base64');
    verified = keypair.verify(Buffer.from(record.message, 'utf8'), sigBytes);
  } catch {
    verified = false;
  }

  if (!verified) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Invalid wallet signature for authentication challenge',
    );
  }

  let token = null;
  try {
    token = signTokenFn({ sub: address, address, authMethod: 'wallet' });
  } catch {
    // JWT signing keys may not be configured in minimal environments
  }

  return {
    authenticated: true,
    address,
    singleUseConsumed: true,
    ...(token ? { token } : {}),
  };
}

module.exports = {
  MIN_CHALLENGE_TTL_MS,
  DEFAULT_CHALLENGE_TTL_MS,
  MAX_CHALLENGE_TTL_MS,
  resolveChallengeTtlMs,
  createSingleUseChallengeStore,
  buildWalletChallengeMessage,
  issueSingleUseChallenge,
  verifyAndConsumeChallenge,
};
