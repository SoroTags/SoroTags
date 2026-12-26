const { StrKey } = require('@stellar/stellar-sdk');
const { prisma, withTransaction } = require('../../prismaClient');
const { verifyMultiSignerThreshold } = require('../multisigner-verifier');
const { logger } = require('../logger');
const { recordActivity, ACTIVITY_ACTIONS } = require('./activityService');
const { authenticateUsernameOwner } = require('./ownershipService');
const { normalizeNameTag } = require('../utils');
const { isReservedUsername, RESERVED_USERNAME_MESSAGE } = require('../schemas/userSchemas');
const { ApiError } = require('../errors');

async function transferAccount(username, oldAddress, newAddress, oldSignature, newSignature) {
  if (!username) {
    const error = new Error('Username is required');
    error.statusCode = 400;
    throw error;
  }

  // Normalise the username to lowercase so lookups are consistent regardless
  // of the casing the caller supplied (federation addresses are case-insensitive).
  const normalizedUsername = username.toLowerCase().trim();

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

  if (!oldSignature || !newSignature) {
    const error = new Error('Signatures from both old and new addresses are required');
    error.statusCode = 400;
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

  // 2. Verify old signature against the current address
  const oldVerification = await verifyMultiSignerThreshold(oldAddress, [oldSignature], {
    operationType: 'management',
  });
  if (!oldVerification.success) {
    const error = new Error(oldVerification.errorMessage || 'Signature verification failed for the current address');
    error.statusCode = 401;
    throw error;
  }

  // 3. Verify new signature against the new address
  const newVerification = await verifyMultiSignerThreshold(newAddress, [newSignature], {
    operationType: 'management',
  });
  if (!newVerification.success) {
    const error = new Error(newVerification.errorMessage || 'Signature verification failed for the new address');
    error.statusCode = 401;
    throw error;
  }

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

module.exports = {
  transferAccount,
  removeAlias,
  removeOwnedAlias,
  renameOwnedTag,
};
