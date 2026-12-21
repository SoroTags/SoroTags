'use strict';

const crypto = require('crypto');
const { Keypair, StrKey } = require('@stellar/stellar-sdk');
const { ApiError } = require('../errors');
const { signToken } = require('../utils/jwt');

const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const CHALLENGE_KEY_PREFIX = 'wallet_net_auth_challenge:';

const STELLAR_NETWORK_PASSPHRASES = Object.freeze({
  TESTNET: 'Test SDF Network ; September 2015',
  PUBLIC: 'Public Global Stellar Network ; September 2015',
  FUTURENET: 'Test SDF Future Network ; October 2022',
  STANDALONE: 'Standalone Network ; February 2017',
});

const PASSPHRASE_TO_NETWORK = Object.freeze({
  [STELLAR_NETWORK_PASSPHRASES.TESTNET]: 'TESTNET',
  [STELLAR_NETWORK_PASSPHRASES.PUBLIC]: 'PUBLIC',
  [STELLAR_NETWORK_PASSPHRASES.FUTURENET]: 'FUTURENET',
  [STELLAR_NETWORK_PASSPHRASES.STANDALONE]: 'STANDALONE',
});

function normalizeNetworkName(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === 'MAINNET' || upper === 'PUBNET') return 'PUBLIC';
  if (STELLAR_NETWORK_PASSPHRASES[upper]) return upper;
  return null;
}

function computeNetworkId(networkPassphrase) {
  return crypto
    .createHash('sha256')
    .update(String(networkPassphrase), 'utf8')
    .digest('hex');
}

function resolveConfiguredStellarNetwork(env = process.env) {
  const explicitPassphrase = (
    env.STELLAR_NETWORK_PASSPHRASE ||
    env.NETWORK_PASSPHRASE ||
    ''
  ).trim();
  const explicitNetwork = normalizeNetworkName(env.STELLAR_NETWORK);

  if (explicitPassphrase) {
    const inferredNetwork = PASSPHRASE_TO_NETWORK[explicitPassphrase] || 'CUSTOM';
    if (
      explicitNetwork &&
      inferredNetwork !== 'CUSTOM' &&
      explicitNetwork !== inferredNetwork
    ) {
      throw new ApiError(
        'INTERNAL_ERROR',
        `Conflicting Stellar network configuration: STELLAR_NETWORK=${explicitNetwork} does not match passphrase for ${inferredNetwork}`,
      );
    }
    return {
      network: explicitNetwork || inferredNetwork,
      networkPassphrase: explicitPassphrase,
      networkId: computeNetworkId(explicitPassphrase),
    };
  }

  const network = explicitNetwork || 'TESTNET';
  const networkPassphrase = STELLAR_NETWORK_PASSPHRASES[network];
  return {
    network,
    networkPassphrase,
    networkId: computeNetworkId(networkPassphrase),
  };
}

function createNetworkChallengeStore(redisClient) {
  const memory = new Map();

  return {
    async set(nonce, record, ttlMs) {
      const key = `${CHALLENGE_KEY_PREFIX}${nonce}`;
      const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      if (redisClient && redisClient.isReady) {
        await redisClient.set(key, JSON.stringify(record), { EX: ttlSeconds });
        return;
      }
      memory.set(key, record);
    },

    async get(nonce) {
      const key = `${CHALLENGE_KEY_PREFIX}${nonce}`;
      if (redisClient && redisClient.isReady) {
        const raw = await redisClient.get(key);
        return raw ? JSON.parse(raw) : null;
      }
      return memory.get(key) || null;
    },

    async del(nonce) {
      const key = `${CHALLENGE_KEY_PREFIX}${nonce}`;
      if (redisClient && redisClient.isReady) {
        await redisClient.del(key);
        return;
      }
      memory.delete(key);
    },
  };
}

function buildNetworkBoundChallengeMessage({
  domain,
  address,
  nonce,
  network,
  networkPassphrase,
  networkId,
  issuedAt,
  expiresAt,
}) {
  return [
    'sorotags-auth-v1',
    `domain=${domain}`,
    `address=${address}`,
    `network=${network}`,
    `network_passphrase=${networkPassphrase}`,
    `network_id=${networkId}`,
    `nonce=${nonce}`,
    `issued_at=${issuedAt}`,
    `expires_at=${expiresAt}`,
  ].join('\n');
}

function assertRequestedNetworkMatches(
  configured,
  { requestedNetwork, requestedNetworkPassphrase },
  errorCode,
) {
  if (requestedNetwork !== undefined && requestedNetwork !== null) {
    const normalized = normalizeNetworkName(requestedNetwork);
    if (!normalized || normalized !== configured.network) {
      throw new ApiError(
        errorCode,
        `Requested Stellar network "${requestedNetwork}" does not match configured network "${configured.network}"`,
      );
    }
  }

  if (
    requestedNetworkPassphrase !== undefined &&
    requestedNetworkPassphrase !== null
  ) {
    if (requestedNetworkPassphrase.trim() !== configured.networkPassphrase) {
      throw new ApiError(
        errorCode,
        'Requested Stellar network passphrase does not match configured server network',
      );
    }
  }
}

async function issueNetworkBoundChallenge({
  address,
  requestedNetwork,
  requestedNetworkPassphrase,
  domain = process.env.DOMAIN || 'localhost',
  env = process.env,
  store,
  ttlMs = DEFAULT_CHALLENGE_TTL_MS,
  now = new Date(),
}) {
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new ApiError('INVALID_INPUT', 'Invalid Stellar public key');
  }

  const configured = resolveConfiguredStellarNetwork(env);
  assertRequestedNetworkMatches(
    configured,
    { requestedNetwork, requestedNetworkPassphrase },
    'CONFLICT',
  );

  const nonce = crypto.randomBytes(32).toString('hex');
  const issuedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const message = buildNetworkBoundChallengeMessage({
    domain,
    address,
    nonce,
    network: configured.network,
    networkPassphrase: configured.networkPassphrase,
    networkId: configured.networkId,
    issuedAt,
    expiresAt,
  });

  const record = {
    nonce,
    address,
    domain,
    network: configured.network,
    networkPassphrase: configured.networkPassphrase,
    networkId: configured.networkId,
    message,
    issuedAt,
    expiresAt,
  };

  await store.set(nonce, record, ttlMs);
  return record;
}

async function verifyNetworkBoundChallenge({
  address,
  nonce,
  signature,
  requestedNetwork,
  requestedNetworkPassphrase,
  env = process.env,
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

  const configured = resolveConfiguredStellarNetwork(env);
  assertRequestedNetworkMatches(
    configured,
    { requestedNetwork, requestedNetworkPassphrase },
    'UNAUTHENTICATED',
  );

  const record = await store.get(nonce);
  if (!record) {
    throw new ApiError('NOT_FOUND', 'Authentication challenge not found or expired');
  }

  if (
    record.network !== configured.network ||
    record.networkPassphrase !== configured.networkPassphrase ||
    record.networkId !== configured.networkId
  ) {
    throw new ApiError(
      'UNAUTHENTICATED',
      `Challenge was issued for Stellar network "${record.network}" and cannot be verified on "${configured.network}"`,
    );
  }

  if (record.address !== address) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Challenge does not belong to the supplied wallet address',
    );
  }

  if (Date.parse(record.expiresAt) <= now.getTime()) {
    await store.del(nonce);
    throw new ApiError('UNAUTHENTICATED', 'Authentication challenge has expired');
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
      'Invalid wallet signature for network-bound authentication challenge',
    );
  }

  await store.del(nonce);

  let token = null;
  try {
    token = signTokenFn({
      sub: address,
      address,
      authMethod: 'wallet',
      network: configured.network,
      networkId: configured.networkId,
    });
  } catch {
    // JWT signing keys may not be configured in minimal environments
  }

  return {
    authenticated: true,
    address,
    network: configured.network,
    networkPassphrase: configured.networkPassphrase,
    networkId: configured.networkId,
    ...(token ? { token } : {}),
  };
}

module.exports = {
  STELLAR_NETWORK_PASSPHRASES,
  normalizeNetworkName,
  computeNetworkId,
  resolveConfiguredStellarNetwork,
  createNetworkChallengeStore,
  buildNetworkBoundChallengeMessage,
  issueNetworkBoundChallenge,
  verifyNetworkBoundChallenge,
};
