'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const OWNER_ADDRESS = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const RECIPIENT_ADDRESS = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

jest.mock('@stellar/stellar-sdk', () => {
  const nodeCrypto = require('crypto');
  return {
    StrKey: {
      isValidEd25519PublicKey: (addr) =>
        typeof addr === 'string' && /^G[A-Z2-7]{55}$/.test(addr),
    },
    Keypair: {
      fromPublicKey: (publicKey) => ({
        verify: (dataBuffer, sigBuffer) => {
          const expected = nodeCrypto
            .createHmac('sha256', publicKey)
            .update(dataBuffer)
            .digest();
          return (
            Buffer.isBuffer(sigBuffer) &&
            sigBuffer.length === expected.length &&
            nodeCrypto.timingSafeEqual(sigBuffer, expected)
          );
        },
      }),
    },
    Horizon: {
      Server: jest.fn(),
    },
  };
});

jest.mock('../src/db', () => ({
  poolGet: jest.fn(),
  poolRun: jest.fn(),
  poolAll: jest.fn(),
  etagCache: (req, res, next) => next(),
}));

const mockUsers = new Map();
const mockPrisma = {
  user: {
    findFirst: jest.fn(async ({ where }) => {
      const u = mockUsers.get(where.username);
      if (!u || (where.deletedAt === null && u.deletedAt !== null)) return null;
      return { ...u };
    }),
    count: jest.fn(async ({ where }) => {
      let count = 0;
      for (const u of mockUsers.values()) {
        if (u.address === where.address && u.deletedAt === null) count += 1;
      }
      return count;
    }),
    update: jest.fn(async ({ where, data }) => {
      const u = mockUsers.get(where.username);
      const updated = { ...u, ...data };
      mockUsers.set(where.username, updated);
      return updated;
    }),
  },
  activityLog: {
    create: jest.fn(async ({ data }) => data),
  },
};

jest.mock('../prismaClient', () => ({
  prisma: mockPrisma,
  withTransaction: jest.fn(async (fn) => fn(mockPrisma)),
}));

const userRoutes = require('../src/routes/v1/userRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const {
  buildInitiateMessage,
  buildCancelMessage,
  createTransferStore,
  initiateOwnershipTransfer,
  completeOwnershipTransfer,
} = require('../src/services/ownershipTransferService');

function sign(address, message) {
  return crypto
    .createHmac('sha256', address)
    .update(Buffer.from(message, 'utf8'))
    .digest('base64');
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/v1', userRoutes);
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('Verified two-party ownership-transfer workflow for Stellar tags (#228)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUsers.clear();
    mockUsers.set('alice*localhost', {
      username: 'alice*localhost',
      address: OWNER_ADDRESS,
      isPrimary: true,
      deletedAt: null,
    });
  });

  test('completes a verified two-party initiate -> accept transfer and blocks replay', async () => {
    const app = buildApp();
    const initSig = sign(
      OWNER_ADDRESS,
      buildInitiateMessage('alice*localhost', RECIPIENT_ADDRESS),
    );

    const initRes = await request(app)
      .post('/v1/users/alice/transfer/initiate')
      .send({
        targetAddress: RECIPIENT_ADDRESS,
        senderSignature: initSig,
      });

    expect(initRes.status).toBe(201);
    expect(initRes.body.ok).toBe(true);
    expect(initRes.body.transfer).toMatchObject({
      username: 'alice*localhost',
      fromAddress: OWNER_ADDRESS,
      toAddress: RECIPIENT_ADDRESS,
      status: 'pending',
    });

    const { id: transferId, acceptMessage } = initRes.body.transfer;

    // Duplicate concurrent initiation while pending is rejected with 409
    const dupRes = await request(app)
      .post('/v1/users/alice/transfer/initiate')
      .send({
        targetAddress: RECIPIENT_ADDRESS,
        senderSignature: initSig,
      });
    expect(dupRes.status).toBe(409);

    // Wrong recipient signature fails with 401 and preserves owner
    const badAcceptRes = await request(app)
      .post(`/v1/users/alice/transfer/${transferId}/accept`)
      .send({
        recipientSignature: sign(OWNER_ADDRESS, acceptMessage),
      });
    expect(badAcceptRes.status).toBe(401);
    expect(mockUsers.get('alice*localhost').address).toBe(OWNER_ADDRESS);

    // Valid recipient signature completes transfer atomically
    const acceptRes = await request(app)
      .post(`/v1/users/alice/transfer/${transferId}/accept`)
      .send({
        recipientSignature: sign(RECIPIENT_ADDRESS, acceptMessage),
      });

    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.ok).toBe(true);
    expect(acceptRes.body.transfer.status).toBe('completed');
    expect(acceptRes.body.user.address).toBe(RECIPIENT_ADDRESS);
    expect(mockUsers.get('alice*localhost').address).toBe(RECIPIENT_ADDRESS);
    expect(mockPrisma.activityLog.create).toHaveBeenCalledTimes(1);

    // Replaying acceptance on completed transfer fails with 409
    const replayRes = await request(app)
      .post(`/v1/users/alice/transfer/${transferId}/accept`)
      .send({
        recipientSignature: sign(RECIPIENT_ADDRESS, acceptMessage),
      });
    expect(replayRes.status).toBe(409);
  });

  test('rejects invalid owner signature and self-transfers on initiation', async () => {
    const app = buildApp();

    const selfRes = await request(app)
      .post('/v1/users/alice/transfer/initiate')
      .send({
        targetAddress: OWNER_ADDRESS,
        senderSignature: sign(
          OWNER_ADDRESS,
          buildInitiateMessage('alice*localhost', OWNER_ADDRESS),
        ),
      });
    expect(selfRes.status).toBe(400);

    const forgedRes = await request(app)
      .post('/v1/users/alice/transfer/initiate')
      .send({
        targetAddress: RECIPIENT_ADDRESS,
        senderSignature: sign(
          RECIPIENT_ADDRESS,
          buildInitiateMessage('alice*localhost', RECIPIENT_ADDRESS),
        ),
      });
    expect(forgedRes.status).toBe(401);
  });

  test('allows current owner to cancel a pending transfer and rejects non-owner cancellation', async () => {
    const app = buildApp();
    mockUsers.set('bob*localhost', {
      username: 'bob*localhost',
      address: OWNER_ADDRESS,
      isPrimary: true,
      deletedAt: null,
    });

    const initRes = await request(app)
      .post('/v1/users/bob/transfer/initiate')
      .send({
        targetAddress: RECIPIENT_ADDRESS,
        senderSignature: sign(
          OWNER_ADDRESS,
          buildInitiateMessage('bob*localhost', RECIPIENT_ADDRESS),
        ),
      });
    expect(initRes.status).toBe(201);
    const { id: transferId, acceptMessage } = initRes.body.transfer;

    const badCancel = await request(app)
      .post(`/v1/users/bob/transfer/${transferId}/cancel`)
      .send({
        senderSignature: sign(
          RECIPIENT_ADDRESS,
          buildCancelMessage(transferId, 'bob*localhost'),
        ),
      });
    expect(badCancel.status).toBe(401);

    const okCancel = await request(app)
      .post(`/v1/users/bob/transfer/${transferId}/cancel`)
      .send({
        senderSignature: sign(
          OWNER_ADDRESS,
          buildCancelMessage(transferId, 'bob*localhost'),
        ),
      });
    expect(okCancel.status).toBe(200);
    expect(okCancel.body.transfer.status).toBe('cancelled');

    // Recipient cannot accept after owner cancelled
    const postCancelAccept = await request(app)
      .post(`/v1/users/bob/transfer/${transferId}/accept`)
      .send({
        recipientSignature: sign(RECIPIENT_ADDRESS, acceptMessage),
      });
    expect(postCancelAccept.status).toBe(409);
  });

  test('rejects accepting an expired ownership transfer with 401', async () => {
    const store = createTransferStore(null);
    const t0 = new Date('2026-12-20T12:00:00.000Z');
    const transfer = await initiateOwnershipTransfer({
      username: 'alice*localhost',
      targetAddress: RECIPIENT_ADDRESS,
      senderSignature: sign(
        OWNER_ADDRESS,
        buildInitiateMessage('alice*localhost', RECIPIENT_ADDRESS),
      ),
      store,
      prismaClient: mockPrisma,
      ttlMs: 60_000,
      now: t0,
    });

    await expect(
      completeOwnershipTransfer({
        username: 'alice*localhost',
        transferId: transfer.id,
        recipientSignature: sign(RECIPIENT_ADDRESS, transfer.acceptMessage),
        store,
        prismaClient: mockPrisma,
        transactionFn: async (fn) => fn(mockPrisma),
        now: new Date('2026-12-20T12:05:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    expect(mockUsers.get('alice*localhost').address).toBe(OWNER_ADDRESS);
  });
});
