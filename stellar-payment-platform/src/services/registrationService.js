const { StrKey } = require('@stellar/stellar-sdk');
const { prisma, withTransaction } = require('../../prismaClient');
const { logger } = require('../logger');
const { recordActivity, ACTIVITY_ACTIONS } = require('./activityService');
const { authenticateUsernameOwner, verifyFreighterSignedMessage } = require('./ownershipService');
const { normalizeNameTag } = require('../utils');
const { isReservedUsername, RESERVED_USERNAME_MESSAGE } = require('../schemas/userSchemas');
const { ApiError } = require('../errors');
const stellarService = require('./stellarService');

// Ownership proofs for an address change must be signed recently. A proof
// older than this window (or dated in the future beyond the clock-skew
// allowance) is rejected so a signature captured earlier cannot be replayed.
const TRANSFER_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
const TRANSFER_PROOF_MAX_SKEW_MS = 60 * 1000;

/**
 * The message both the current and the new address must sign (Freighter
 * signMessage) to authorise a transfer. Binding the usernames, both addresses
 * and the issue time means a proof cannot be reused for another account, another
 * destination, or after it has gone stale.
 */
function transferProofMessage(username, oldAddress, newAddress, issuedAt) {
  return `transfer_address:${username}:${oldAddress}:${newAddress}:${issuedAt}`;
}

/**
 * Verifies that `signature` is a fresh Freighter-style Ed25519 signature by
 * `address` over the transfer message. Key-only proofs are not accepted.
 */
function verifyTransferProof({ message, signature, address, label }) {
  if (typeof signature !== 'string') {
    const error = new Error(`${label} signature must be a base64 string`);
    error.statusCode = 400;
    throw error;
  }
  try {
    verifyFreighterSignedMessage({
      message,
      signature,
      signerAddress: address,
      publicKey: address,
    });
  } catch (err) {
    const isBadInput = err.statusCode === 400;
    const error = new Error(
      isBadInput ? err.message : `Signature verification failed for the ${label} address`,
    );
    error.statusCode = isBadInput ? 400 : 401;
    throw error;
  }
}

async function transferAccount(username, oldAddress, newAddress, oldSignature, newSignature, issuedAt) {
  if (!username) {
    const error = new Error('Username is required');
    error.statusCode = 400;
    throw error;
  }

  // Normalise the username to NFKC and lowercase so lookups are consistent
  // regardless of the Unicode form or casing the caller supplied (federation
  // addresses are case-insensitive).
  const normalizedUsername = username.normalize('NFKC').toLowerCase().trim();

  if (!oldAddress || !newAddress) {
    const error = new Error('Both oldAddress and newAddress are required');
    error.statusCode = 400;
    throw error;
  }

  if (!StrKey.isValidEd25519PublicKey(newAddress)) {
    const error = new Error('Invalid Stellar Public Key format for new address');
    error.statusCode = 400;
    throw error;
  }

  // The new address must exist on-chain before we point the username at it.
  const newAddressExists = await stellarService.accountExists(newAddress);
  if (!newAddressExists) {
    throw new ApiError('INVALID_INPUT', 'Stellar account does not exist on network');
  }

  if (!oldSignature || !newSignature) {
    const error = new Error('Signatures from both old and new addresses are required');
    error.statusCode = 400;
    throw error;
  }

  // Freshness: the proof must carry the time it was signed and be recent.
  if (typeof issuedAt !== 'string') {
    const error = new Error('issuedAt is required (ISO-8601 timestamp of the signed proof)');
    error.statusCode = 400;
    throw error;
  }
  const issuedAtMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedAtMs)) {
    const error = new Error('issuedAt must be a valid ISO-8601 timestamp');
    error.statusCode = 400;
    throw error;
  }
  const nowMs = Date.now();
  if (issuedAtMs > nowMs + TRANSFER_PROOF_MAX_SKEW_MS) {
    const error = new Error('issuedAt is in the future');
    error.statusCode = 400;
    throw error;
  }
  if (nowMs - issuedAtMs > TRANSFER_PROOF_MAX_AGE_MS) {
    const error = new Error('Ownership proof has expired; sign a fresh transfer proof');
    error.statusCode = 401;
    throw error;
  }

  // 1. Verify old address exists and matches username
  const user = await prisma.user.findUnique({
    where: { username: normalizedUsername }
  });

  if (!user) {
    const error = new Error('User not found');
    error.statusCode = 404;
    throw error;
  }

  if (user.address !== oldAddress) {
    const error = new Error('Old address does not match current record');
    error.statusCode = 400;
    throw error;
  }

  // 2 & 3. Both the current and the new address must sign the same fresh
  //    transfer message. Signing proves control of the key; a bare signer key
  //    (as the multisig threshold check accepts) proves nothing and is refused.
  const message = transferProofMessage(normalizedUsername, oldAddress, newAddress, issuedAt);
  verifyTransferProof({ message, signature: oldSignature, address: oldAddress, label: 'current' });
  verifyTransferProof({ message, signature: newSignature, address: newAddress, label: 'new' });

  // 4. Atomically update the address in Prisma. The update is guarded by the
  //    expected current address so a concurrent transfer cannot silently
  //    overwrite a record that changed after our ownership check (no partial
  //    or duplicate transfer).
  const { count } = await prisma.user.updateMany({
    where: { username: normalizedUsername, address: oldAddress },
    data: { address: newAddress },
  });

  if (count === 0) {
    const error = new Error('Old address does not match current record');
    error.statusCode = 409;
    throw error;
  }

  const updatedUser = await prisma.user.findUnique({
    where: { username: normalizedUsername },
  });

  logger.info(`Transferred username ${normalizedUsername} from ${oldAddress} to ${newAddress}`);

  // The ETag-based federation cache will automatically be invalidated for both addresses
  // because the underlying DB data has changed. No manual cache purging is needed.

  return updatedUser;
}

/**
 * Soft-deletes a username (alias or primary) and emits an activity log entry.
 *
 * When the removed username is a non-primary alias the action is
 * ALIAS_REMOVED so the activity trail distinguishes alias removals from
 * full account deletions (USER_UNREGISTERED).  The address and the alias
 * username are both written to metadata so reverse-federation lookups can be
 * audited.
 *
 * @param {string} username  - Normalised username to remove.
 * @param {object} [req]     - Express request object (for IP / user-agent).
 * @returns {Promise<{username: string, address: string, isPrimary: boolean}>}
 */
async function removeAlias(username, req) {
  const existing = await prisma.user.findFirst({
    where: { username, deletedAt: null },
  });

  if (!existing) {
    const err = new Error('Username not found or already deleted');
    err.statusCode = 404;
    throw err;
  }

  await withTransaction(async (tx) => {
    await tx.user.update({
      where: { username },
      data: { deletedAt: new Date() },
    });
  });

  const action = existing.isPrimary
    ? ACTIVITY_ACTIONS.USER_UNREGISTERED
    : ACTIVITY_ACTIONS.ALIAS_REMOVED;

  await recordActivity(prisma, {
    username,
    action,
    metadata: {
      username,
      address: existing.address,
      is_primary: existing.isPrimary,
    },
    req,
  });

  logger.info(`Removed ${existing.isPrimary ? 'primary account' : 'alias'} ${username} (address: ${existing.address})`);

  return { username, address: existing.address, isPrimary: existing.isPrimary };
}

/**
 * Authenticates ownership of an alias and soft-deletes it, refusing to remove
 * the address's primary username so reverse-federation resolution stays intact.
 *
 * @param {object} params
 * @param {string} params.username
 * @param {string|string[]} params.signature
 * @param {string} [params.signerAddress]
 * @param {number|string} [params.issuedAt] Unix ms when the proof was signed (must be fresh)
 * @param {object} [params.req]
 * @returns {Promise<{username: string, address: string, isPrimary: false, removed: true}>}
 */
async function removeOwnedAlias({ username, signature, signerAddress, issuedAt, req }) {
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new ApiError('INVALID_INPUT', 'Username is required');
  }
  const normalizedUsername = normalizeNameTag(username).toLowerCase();

  await authenticateUsernameOwner({
    username: normalizedUsername,
    signature,
    signerAddress,
    issuedAt,
    operation: 'remove_alias',
  });

  const existing = await prisma.user.findFirst({
    where: { username: normalizedUsername, deletedAt: null },
  });

  if (!existing) {
    throw new ApiError('NOT_FOUND', 'Alias not found or already removed');
  }

  if (existing.isPrimary) {
    throw new ApiError(
      'CONFLICT',
      'Cannot remove the primary username via the alias endpoint; promote another alias to primary first',
    );
  }

  await withTransaction(async (tx) => {
    const result = await tx.user.updateMany({
      where: { username: normalizedUsername, deletedAt: null, isPrimary: false },
      data: { deletedAt: new Date() },
    });
    if (!result || result.count === 0) {
      throw new ApiError('CONFLICT', 'Alias was modified concurrently; removal rejected');
    }
  });

  await recordActivity(prisma, {
    username: normalizedUsername,
    action: ACTIVITY_ACTIONS.ALIAS_REMOVED,
    metadata: {
      username: normalizedUsername,
      address: existing.address,
      is_primary: false,
    },
    req,
  });

  logger.info(`Removed owned alias ${normalizedUsername} (address: ${existing.address})`);

  return {
    username: normalizedUsername,
    address: existing.address,
    isPrimary: false,
    removed: true,
  };
}

/**
 * Renames an owned tag (username) to a new local part on the same domain.
 *
 * Collision-safe: the target is checked against every row, including
 * soft-deleted ones, because `username` is the primary key and a deleted
 * name still occupies it. The check and the update run in one transaction,
 * and a concurrent claim of the same name is rejected by the primary-key
 * constraint (P2002), which is mapped to 409. The owner's signature is taken
 * over `rename_to:<newTag>`, so it authorises exactly this target and cannot
 * be replayed to rename to a different one.
 *
 * Primary status and the owning address are preserved. Child rows (webhooks,
 * activity logs) follow the rename through their ON UPDATE CASCADE foreign keys.
 *
 * @param {object} params
 * @param {string} params.username     - Current full tag, e.g. "alice*example.com".
 * @param {string} params.newUsername  - New local part only, e.g. "alice2".
 * @param {string|string[]} params.signature
 * @param {string} [params.signerAddress]
 * @param {object} [params.req]
 * @returns {Promise<{username: string, previousUsername: string, address: string, isPrimary: boolean}>}
 */
async function renameOwnedTag({ username, newUsername, signature, signerAddress, req }) {
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new ApiError('INVALID_INPUT', 'Username is required');
  }
  if (!newUsername || typeof newUsername !== 'string' || !newUsername.trim()) {
    throw new ApiError('INVALID_INPUT', 'newUsername is required');
  }

  const currentTag = normalizeNameTag(username).toLowerCase();
  const separatorIndex = currentTag.indexOf('*');
  const currentDomain = currentTag.slice(separatorIndex + 1);
  const newLocalPart = newUsername.trim().toLowerCase();

  // The domain is inherited from the current tag. Accepting a full tag here
  // would let a rename move a name onto another federation domain.
  if (newLocalPart.includes('*')) {
    throw new ApiError('INVALID_INPUT', 'newUsername must be the local part only; the domain cannot change');
  }
  if (!/^[a-z0-9-]{3,20}$/.test(newLocalPart)) {
    throw new ApiError('INVALID_INPUT', 'newUsername must be 3-20 characters: letters, numbers, and hyphens');
  }
  if (isReservedUsername(newLocalPart)) {
    throw new ApiError('FORBIDDEN', RESERVED_USERNAME_MESSAGE);
  }
  if (newLocalPart === currentTag.slice(0, separatorIndex)) {
    throw new ApiError('INVALID_INPUT', 'newUsername must differ from the current username');
  }

  const newTag = `${newLocalPart}*${currentDomain}`;

  await authenticateUsernameOwner({
    username: currentTag,
    signature,
    signerAddress,
    operation: `rename_to:${newTag}`,
  });

  let renamed;
  try {
    renamed = await withTransaction(async (tx) => {
      const existing = await tx.user.findFirst({
        where: { username: currentTag, deletedAt: null },
      });
      if (!existing) {
        throw new ApiError('NOT_FOUND', 'Username not found or already removed');
      }

      // Soft-deleted rows hold their name too, so no deletedAt filter here.
      const taken = await tx.user.findUnique({ where: { username: newTag } });
      if (taken) {
        throw new ApiError('CONFLICT', 'Username is already taken. Please choose another.');
      }

      const { count } = await tx.user.updateMany({
        where: { username: currentTag, deletedAt: null },
        data: { username: newTag },
      });
      if (count === 0) {
        throw new ApiError('CONFLICT', 'Username was modified concurrently; rename rejected');
      }

      return existing;
    });
  } catch (error) {
    if (error.code === 'P2002') {
      throw new ApiError('CONFLICT', 'Username is already taken. Please choose another.');
    }
    throw error;
  }

  await recordActivity(prisma, {
    username: newTag,
    action: ACTIVITY_ACTIONS.USER_RENAMED,
    metadata: {
      from_username: currentTag,
      to_username: newTag,
      address: renamed.address,
      is_primary: renamed.isPrimary,
    },
    req,
  });

  logger.info(`Renamed tag ${currentTag} to ${newTag} (address: ${renamed.address})`);

  return {
    username: newTag,
    previousUsername: currentTag,
    address: renamed.address,
    isPrimary: renamed.isPrimary,
  };
}

/**
 * Registers a username for a Stellar address after verifying that the address
 * exists on-chain. Returns the created/updated user record.
 *
 * @param {object} params
 * @param {string} params.username
 * @param {string} params.address
 * @param {boolean} [params.isPrimary]
 * @returns {Promise<object>}
 */
async function registerUsername({ username, address, isPrimary = true }) {
  if (!username || typeof username !== 'string' || !username.trim()) {
    throw new ApiError('INVALID_INPUT', 'Username is required');
  }
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new ApiError('INVALID_INPUT', 'Invalid Stellar Public Key format');
  }

  const normalizedUsername = normalizeNameTag(username).toLowerCase();

  const exists = await stellarService.accountExists(address);
  if (!exists) {
    throw new ApiError('INVALID_INPUT', 'Stellar account does not exist on network');
  }

  return prisma.user.create({
    data: {
      username: normalizedUsername,
      address,
      isPrimary,
    },
  });
}

module.exports = {
  transferAccount,
  removeAlias,
  removeOwnedAlias,
  renameOwnedTag,
  registerUsername,
};
