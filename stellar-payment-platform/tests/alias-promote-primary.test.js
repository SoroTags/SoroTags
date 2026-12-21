'use strict';

const express = require('express');
const request = require('supertest');

const mockUser = {
  findFirst: jest.fn(),
  updateMany: jest.fn(),
  update: jest.fn(),
};

const mockPrisma = {
  user: mockUser,
  activityLog: { create: jest.fn(async () => ({})) },
};

const mockAuthenticateUsernameOwner = jest.fn();
const mockInvalidateFederationCache = jest.fn();

jest.mock('@stellar/stellar-sdk', () => ({
  StrKey: {
    isValidEd25519PublicKey: (key) => typeof key === 'string' && /^G[A-Z2-7]{55}$/.test(key),
  },
  Keypair: { fromPublicKey: jest.fn() },
  Horizon: { Server: jest.fn() },
}));

jest.mock('../src/db', () => ({
  poolGet: jest.fn(),
  poolRun: jest.fn(),
  poolAll: jest.fn(),
  etagCache: (_req, _res, next) => next(),
}));

jest.mock('../prismaClient', () => ({
  prisma: mockPrisma,
  withTransaction: jest.fn(async (fn) => fn(mockPrisma)),
}));

jest.mock('../src/services/ownershipService', () => ({
  authenticateUsernameOwner: (...args) => mockAuthenticateUsernameOwner(...args),
}));

jest.mock('../src/cache', () => ({
  lookupCached: jest.fn(),
  invalidateFederationCache: (...args) => mockInvalidateFederationCache(...args),
}));

jest.mock('../src/services/activityService', () => ({
  ACTIVITY_ACTIONS: {
    USER_REGISTERED: 'USER_REGISTERED',
    USER_UNREGISTERED: 'USER_UNREGISTERED',
    ALIAS_REMOVED: 'ALIAS_REMOVED',
  },
  recordActivity: jest.fn(async () => ({})),
  listActivity: jest.fn(async () => []),
  parseDateRange: jest.fn(),
  serializeActivity: jest.fn(),
}));

const userRoutes = require('../src/routes/v1/userRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const { ApiError } = require('../src/errors');

const OWNER_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

function buildTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/v1', userRoutes);
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('Promote existing alias to primary endpoint (#229)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('atomically demotes previous primary, promotes target alias, and invalidates cache', async () => {
    const app = buildTestApp();
    mockAuthenticateUsernameOwner.mockResolvedValueOnce({
      username: 'payments*localhost',
      address: OWNER_ADDRESS,
      isPrimary: false,
    });
    mockUser.findFirst
      .mockResolvedValueOnce({
        username: 'payments*localhost',
        address: OWNER_ADDRESS,
        isPrimary: false,
        deletedAt: null,
      })
      .mockResolvedValueOnce({
        username: 'main*localhost',
      });
    mockUser.updateMany.mockResolvedValueOnce({ count: 1 });
    mockUser.update.mockResolvedValueOnce({
      username: 'payments*localhost',
      address: OWNER_ADDRESS,
      isPrimary: true,
    });

    const res = await request(app)
      .post('/v1/aliases/payments/primary')
      .send({ signature: 'valid-sig', signerAddress: OWNER_ADDRESS });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      username: 'payments*localhost',
      address: OWNER_ADDRESS,
      is_primary: true,
      previous_primary: 'main*localhost',
      changed: true,
    });
    expect(mockUser.updateMany).toHaveBeenCalledWith({
      where: { address: OWNER_ADDRESS, deletedAt: null, isPrimary: true },
      data: { isPrimary: false },
    });
    expect(mockUser.update).toHaveBeenCalledWith({
      where: { username: 'payments*localhost' },
      data: { isPrimary: true },
    });
    expect(mockInvalidateFederationCache).toHaveBeenCalledWith('payments*localhost', OWNER_ADDRESS);
    expect(mockInvalidateFederationCache).toHaveBeenCalledWith('main*localhost', OWNER_ADDRESS);
  });

  it('is idempotent when promoting an alias that is already primary via PUT /v1/users/:username/primary', async () => {
    const app = buildTestApp();
    mockAuthenticateUsernameOwner.mockResolvedValueOnce({
      username: 'main*localhost',
      address: OWNER_ADDRESS,
      isPrimary: true,
    });
    mockUser.findFirst.mockResolvedValueOnce({
      username: 'main*localhost',
      address: OWNER_ADDRESS,
      isPrimary: true,
      deletedAt: null,
    });

    const res = await request(app)
      .put('/v1/users/main/primary')
      .set('X-Signature', 'header-sig');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      username: 'main*localhost',
      address: OWNER_ADDRESS,
      is_primary: true,
      previous_primary: 'main*localhost',
      changed: false,
    });
    expect(mockUser.updateMany).not.toHaveBeenCalled();
    expect(mockUser.update).not.toHaveBeenCalled();
    expect(mockInvalidateFederationCache).not.toHaveBeenCalled();
  });

  it('returns 401 when ownership verification fails', async () => {
    const app = buildTestApp();
    mockAuthenticateUsernameOwner.mockRejectedValueOnce(
      new ApiError('UNAUTHENTICATED', 'Signature verification failed')
    );

    const res = await request(app)
      .post('/v1/aliases/payments/primary')
      .send({ signature: 'bad-sig' });

    expect(res.status).toBe(401);
    expect(mockUser.updateMany).not.toHaveBeenCalled();
  });

  it('returns 404 when alias is not found or soft-deleted', async () => {
    const app = buildTestApp();
    mockAuthenticateUsernameOwner.mockResolvedValueOnce({
      username: 'missing*localhost',
      address: OWNER_ADDRESS,
      isPrimary: false,
    });
    mockUser.findFirst.mockResolvedValueOnce(null);

    const res = await request(app)
      .post('/v1/aliases/missing/primary')
      .send({ signature: 'valid-sig' });

    expect(res.status).toBe(404);
    expect(mockUser.updateMany).not.toHaveBeenCalled();
  });
});
