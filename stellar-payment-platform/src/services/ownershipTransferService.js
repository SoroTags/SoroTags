'use strict';

const crypto = require('crypto');
const { Keypair, StrKey } = require('@stellar/stellar-sdk');
const { prisma, withTransaction } = require('../../prismaClient');
const { ApiError } = require('../errors');
const { normalizeNameTag } = require('../utils');
const { invalidateFederationCache: invalidateLocalFederationCache } = require('../cache');
const federationCache = require('../federationCache');
const { recordActivity } = require('./activityService');

const DEFAULT_TRANSFER_TTL_MS = 15 * 60 * 1000; // 15 minutes
const TRANSFER_KEY_PREFIX = 'tag_ownership_transfer:';

function verifyStellarSignature(publicKey, message, signatureBase64) {
  if (!publicKey || !StrKey.isValidEd25519PublicKey(publicKey)) {
    return false;
  }
  if (!signatureBase64 || typeof signatureBase64 !== 'string') {
    return false;
  }
  try {
    const keypair = Keypair.fromPublicKey(publicKey);
    const sigBytes = Buffer.from(signatureBase64, 'base64');
    return keypair.verify(Buffer.from(message, 'utf8'), sigBytes);
  } catch {
    return false;
  }
}

function buildInitiateMessage(username, targetAddress) {
  return `transfer_initiate:${username}:${targetAddress}`;
}

function buildAcceptMessage({ transferId, username, fromAddress, toAddress, expiresAt }) {
  return `transfer_accept:id=${transferId}:username=${username}:from=${fromAddress}:to=${toAddress}:expires_at=${expiresAt}`;
}

function buildCancelMessage(transferId, username) {
  return `transfer_cancel:id=${transferId}:username=${username}`;
}

function createTransferStore(redisClient) {
  const byId = new Map();
  const activeByUsername = new Map();

  return {
    async save(record, ttlMs) {
      const key = `${TRANSFER_KEY_PREFIX}${record.id}`;
      const ttlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
      if (redisClient && redisClient.isReady) {
        await redisClient.set(key, JSON.stringify(record), { EX: ttlSeconds });
        if (record.status === 'pending') {
          await redisClient.set(
            `${TRANSFER_KEY_PREFIX}active:${record.username}`,
            record.id,
            { EX: ttlSeconds },
          );
        } else {
          await redisClient.del(`${TRANSFER_KEY_PREFIX}active:${record.username}`);
        }
        return;
      }
      byId.set(record.id, { ...record });
      if (record.status === 'pending') {
        activeByUsername.set(record.username, record.id);
      } else if (activeByUsername.get(record.username) === record.id) {
        activeByUsername.delete(record.username);
      }
    },

    async get(transferId) {
      const key = `${TRANSFER_KEY_PREFIX}${transferId}`;
      if (redisClient && redisClient.isReady) {
        const raw = await redisClient.get(key);
        return raw ? JSON.parse(raw) : null;
      }
      const found = byId.get(transferId);
      return found ? { ...found } : null;
    },

    async getActiveForUsername(username, nowMs = Date.now()) {
      let activeId;
      if (redisClient && redisClient.isReady) {
        activeId = await redisClient.get(`${TRANSFER_KEY_PREFIX}active:${username}`);
      } else {
        activeId = activeByUsername.get(username);
      }
      if (!activeId) return null;

      const record = await this.get(activeId);
      if (!record || record.status !== 'pending' || Date.parse(record.expiresAt) <= nowMs) {
        if (!redisClient || !redisClient.isReady) {
          activeByUsername.delete(username);
        }
        return null;
      }
      return record;
    },
  };
}

const defaultTransferStore = createTransferStore(null);

async function initiateOwnershipTransfer({
  username: rawUsername,
  targetAddress,
  senderSignature,
  store = defaultTransferStore,
  prismaClient = prisma,
  ttlMs = DEFAULT_TRANSFER_TTL_MS,
  now = new Date(),
}) {
  if (!rawUsername || typeof rawUsername !== 'string' || !rawUsername.trim()) {
    throw new ApiError('INVALID_INPUT', 'Username is required');
  }
  if (!targetAddress || !StrKey.isValidEd25519PublicKey(targetAddress)) {
    throw new ApiError('INVALID_INPUT', 'Invalid Stellar public key for targetAddress');
  }
  if (!senderSignature || typeof senderSignature !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Sender signature is required');
  }

  const normalizedUsername = normalizeNameTag(rawUsername).toLowerCase();
  const user = await prismaClient.user.findFirst({
    where: { username: normalizedUsername, deletedAt: null },
  });
  if (!user) {
    throw new ApiError('NOT_FOUND', 'Stellar tag not found');
  }

  if (user.address === targetAddress) {
    throw new ApiError('INVALID_INPUT', 'Target address must differ from current owner address');
  }

  const initiateMessage = buildInitiateMessage(normalizedUsername, targetAddress);
  if (!verifyStellarSignature(user.address, initiateMessage, senderSignature)) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Invalid current-owner signature for ownership transfer initiation',
    );
  }

  const existingActive = await store.getActiveForUsername(normalizedUsername, now.getTime());
  if (existingActive) {
    throw new ApiError(
      'CONFLICT',
      'An active ownership transfer is already pending for this Stellar tag',
    );
  }

  const transferId = crypto.randomUUID();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const acceptMessage = buildAcceptMessage({
    transferId,
    username: normalizedUsername,
    fromAddress: user.address,
    toAddress: targetAddress,
    expiresAt,
  });

  const record = {
    id: transferId,
    username: normalizedUsername,
    fromAddress: user.address,
    toAddress: targetAddress,
    status: 'pending',
    acceptMessage,
    createdAt,
    expiresAt,
    completedAt: null,
    cancelledAt: null,
  };

  await store.save(record, ttlMs);
  return record;
}

async function completeOwnershipTransfer({
  username: rawUsername,
  transferId,
  recipientSignature,
  store = defaultTransferStore,
  prismaClient = prisma,
  transactionFn = withTransaction,
  redisClient = null,
  req = undefined,
  now = new Date(),
}) {
  if (!transferId || typeof transferId !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Transfer id is required');
  }
  if (!recipientSignature || typeof recipientSignature !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Recipient signature is required');
  }

  const record = await store.get(transferId);
  if (!record) {
    throw new ApiError('NOT_FOUND', 'Ownership transfer not found');
  }

  if (rawUsername) {
    const normalizedUsername = normalizeNameTag(rawUsername).toLowerCase();
    if (record.username !== normalizedUsername) {
      throw new ApiError('NOT_FOUND', 'Ownership transfer does not match the specified Stellar tag');
    }
  }

  if (record.status !== 'pending') {
    throw new ApiError('CONFLICT', `Ownership transfer is already ${record.status}`);
  }

  if (Date.parse(record.expiresAt) <= now.getTime()) {
    record.status = 'expired';
    await store.save(record, 60_000);
    throw new ApiError('UNAUTHENTICATED', 'Ownership transfer request has expired');
  }

  if (!verifyStellarSignature(record.toAddress, record.acceptMessage, recipientSignature)) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Invalid recipient signature for ownership transfer acceptance',
    );
  }

  const updatedUser = await transactionFn(async (tx) => {
    const current = await tx.user.findFirst({
      where: { username: record.username, deletedAt: null },
    });
    if (!current) {
      throw new ApiError('NOT_FOUND', 'Stellar tag no longer exists');
    }
    if (current.address !== record.fromAddress) {
      throw new ApiError(
        'CONFLICT',
        'Stellar tag ownership changed after transfer initiation',
      );
    }

    const recipientExistingCount = await tx.user.count({
      where: { address: record.toAddress, deletedAt: null },
    });

    const transferred = await tx.user.update({
      where: { username: record.username },
      data: {
        address: record.toAddress,
        isPrimary: recipientExistingCount === 0,
      },
    });

    return transferred;
  });

  record.status = 'completed';
  record.completedAt = now.toISOString();
  await store.save(record, DEFAULT_TRANSFER_TTL_MS);

  invalidateLocalFederationCache(record.username, record.fromAddress);
  invalidateLocalFederationCache(record.username, record.toAddress);
  if (redisClient) {
    await federationCache.invalidateFederationCache(
      redisClient,
      record.fromAddress,
      record.username,
    );
    await federationCache.invalidateFederationCache(
      redisClient,
      record.toAddress,
      record.username,
    );
  }

  await recordActivity(prismaClient, {
    username: record.username,
    action: 'TAG_OWNERSHIP_TRANSFERRED',
    metadata: {
      transfer_id: record.id,
      from_address: record.fromAddress,
      to_address: record.toAddress,
    },
    req,
  });

  return { transfer: record, user: updatedUser };
}

async function cancelOwnershipTransfer({
  username: rawUsername,
  transferId,
  senderSignature,
  store = defaultTransferStore,
  now = new Date(),
}) {
  if (!transferId || typeof transferId !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Transfer id is required');
  }
  if (!senderSignature || typeof senderSignature !== 'string') {
    throw new ApiError('INVALID_INPUT', 'Sender signature is required');
  }

  const record = await store.get(transferId);
  if (!record) {
    throw new ApiError('NOT_FOUND', 'Ownership transfer not found');
  }

  if (rawUsername) {
    const normalizedUsername = normalizeNameTag(rawUsername).toLowerCase();
    if (record.username !== normalizedUsername) {
      throw new ApiError('NOT_FOUND', 'Ownership transfer does not match the specified Stellar tag');
    }
  }

  if (record.status !== 'pending') {
    throw new ApiError('CONFLICT', `Ownership transfer is already ${record.status}`);
  }

  const cancelMessage = buildCancelMessage(record.id, record.username);
  if (!verifyStellarSignature(record.fromAddress, cancelMessage, senderSignature)) {
    throw new ApiError(
      'UNAUTHENTICATED',
      'Invalid owner signature for ownership transfer cancellation',
    );
  }

  record.status = 'cancelled';
  record.cancelledAt = now.toISOString();
  await store.save(record, DEFAULT_TRANSFER_TTL_MS);

  return record;
}

module.exports = {
  DEFAULT_TRANSFER_TTL_MS,
  buildInitiateMessage,
  buildAcceptMessage,
  buildCancelMessage,
  createTransferStore,
  defaultTransferStore,
  initiateOwnershipTransfer,
  completeOwnershipTransfer,
  cancelOwnershipTransfer,
};
