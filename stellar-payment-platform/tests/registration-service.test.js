'use strict';

/**
 * Unit tests for src/services/registrationService.js — transferAccount.
 */

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: (value) =>
      typeof value === 'string' && value.startsWith('G') && value.length === 56,
  },
}));

jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
  },
}));

jest.mock('../src/multisigner-verifier', () => ({
  verifyMultiSignerThreshold: jest.fn(),
}));

jest.mock('../src/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../src/services/stellarService', () => ({
  accountExists: jest.fn(),
}));

const { prisma } = require('../prismaClient');
const { verifyMultiSignerThreshold } = require('../src/multisigner-verifier');
const { accountExists } = require('../src/services/stellarService');
const { transferAccount, registerAccount } = require('../src/services/registrationService');

const VALID_NEW_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

describe('transferAccount', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    verifyMultiSignerThreshold.mockResolvedValue({ success: true });
    prisma.user.findUnique.mockResolvedValue({
      username: 'alice',
      address: 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
    });
    prisma.user.update.mockResolvedValue({ username: 'alice', address: VALID_NEW_ADDRESS });
    prisma.user.updateMany.mockResolvedValue({ count: 1 });
    prisma.user.findUnique
      .mockResolvedValueOnce({
        username: 'alice',
        address: 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
      })
      .mockResolvedValue({ username: 'alice', address: VALID_NEW_ADDRESS });
  });

  it('transfers a username to a new verified address', async () => {
    const updated = await transferAccount(
      'alice',
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
      VALID_NEW_ADDRESS,
      'sig-old',
      'sig-new',
    );

    expect(updated.address).toBe(VALID_NEW_ADDRESS);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        username: 'alice',
        address: 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
      },
      data: { address: VALID_NEW_ADDRESS },
    });
    expect(verifyMultiSignerThreshold).toHaveBeenCalledTimes(2);
  });

  it('rejects a concurrent transfer with 409 and does not overwrite', async () => {
    prisma.user.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      transferAccount(
        'alice',
        'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
        VALID_NEW_ADDRESS,
        'sig-old',
        'sig-new',
      ),
    ).rejects.toMatchObject({
      message: 'Old address does not match current record',
      statusCode: 409,
    });
  });

  it('rejects a missing username', async () => {
    await expect(
      transferAccount('', 'old', VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({ message: 'Username is required', statusCode: 400 });
  });

  it('rejects missing addresses', async () => {
    await expect(
      transferAccount('alice', null, VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({
      message: 'Both oldAddress and newAddress are required',
      statusCode: 400,
    });
  });

  it('rejects an invalid new Stellar address', async () => {
    await expect(
      transferAccount('alice', 'old', 'not-valid', 's1', 's2'),
    ).rejects.toMatchObject({
      message: 'Invalid Stellar Public Key format for new address',
      statusCode: 400,
    });
  });

  it('rejects missing signatures', async () => {
    await expect(
      transferAccount('alice', 'old', VALID_NEW_ADDRESS, '', 's2'),
    ).rejects.toMatchObject({
      message: 'Signatures from both old and new addresses are required',
      statusCode: 400,
    });
  });

  it('rejects an unknown user with 404', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(
      transferAccount('ghost', 'old', VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({ message: 'User not found', statusCode: 404 });
  });

  it('rejects an address that does not match the current record', async () => {
    await expect(
      transferAccount('alice', 'GDIFFERENTADDRESS', VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({
      message: 'Old address does not match current record',
      statusCode: 400,
    });
  });

  it('rejects a failed old-address signature verification', async () => {
    verifyMultiSignerThreshold.mockResolvedValue({
      success: false,
      errorMessage: 'Old signature invalid',
    });
    await expect(
      transferAccount('alice', 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ', VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({ message: 'Old signature invalid', statusCode: 401 });
  });

  it('rejects a failed new-address signature verification', async () => {
    verifyMultiSignerThreshold
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, errorMessage: 'New signature invalid' });
    await expect(
      transferAccount('alice', 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ', VALID_NEW_ADDRESS, 's1', 's2'),
    ).rejects.toMatchObject({ message: 'New signature invalid', statusCode: 401 });
  });

  // ── Username normalisation ────────────────────────────────────────────────────

  it('normalises a mixed-case username to lowercase before the DB lookup', async () => {
    await transferAccount(
      'Alice',
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
      VALID_NEW_ADDRESS,
      'sig-old',
      'sig-new',
    );

    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { username: 'alice' } });
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { username: 'alice' } }),
    );
  });

  it('normalises an ALL-CAPS username to lowercase before the DB lookup', async () => {
    await transferAccount(
      'ALICE',
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
      VALID_NEW_ADDRESS,
      'sig-old',
      'sig-new',
    );

    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { username: 'alice' } });
  });
});

describe('registerAccount', () => {
  const FUNDED_ADDRESS = 'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ';
  const UNFUNDED_ADDRESS = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue(null);
    prisma.user.create = jest.fn().mockResolvedValue({
      username: 'bob',
      address: FUNDED_ADDRESS,
    });
  });

  it('registers a funded Stellar address successfully', async () => {
    accountExists.mockResolvedValue(true);

    const created = await registerAccount('bob', FUNDED_ADDRESS);

    expect(accountExists).toHaveBeenCalledWith(FUNDED_ADDRESS);
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: { username: 'bob', address: FUNDED_ADDRESS },
    });
    expect(created).toEqual({ username: 'bob', address: FUNDED_ADDRESS });
  });

  it('rejects an unfunded address with 400 INVALID_INPUT and does not insert', async () => {
    accountExists.mockResolvedValue(false);

    await expect(registerAccount('bob', UNFUNDED_ADDRESS)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Stellar account does not exist on network',
      statusCode: 400,
    });

    expect(accountExists).toHaveBeenCalledWith(UNFUNDED_ADDRESS);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('rejects with 400 INVALID_INPUT when Horizon returns 404', async () => {
    accountExists.mockRejectedValue(
      Object.assign(new Error('Not Found'), { response: { status: 404 } }),
    );

    await expect(registerAccount('bob', UNFUNDED_ADDRESS)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'Stellar account does not exist on network',
      statusCode: 400,
    });

    expect(prisma.user.create).not.toHaveBeenCalled();
  });
});