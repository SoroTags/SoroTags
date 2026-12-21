'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const VALID_ADDRESS_A = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const VALID_ADDRESS_B = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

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
  };
});

jest.mock('../src/utils/jwt', () => ({
  signToken: jest.fn((payload) => `jwt-for-${payload.sub}`),
}));

const authRoutes = require('../src/routes/v1/authRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const {
  createChallengeStore,
  issueWalletChallenge,
  verifyWalletChallenge,
} = require('../src/services/walletAuthService');

function signMessage(address, message) {
  return crypto
    .createHmac('sha256', address)
    .update(Buffer.from(message, 'utf8'))
    .digest('base64');
}

function buildTestApp(redisClient = null) {
  const app = express();
  app.use(express.json());
  app.use('/v1/auth', authRoutes(redisClient));
  app.use(buildErrorHandler({ isPrismaConnectionError: () => false }));
  return app;
}

describe('Wallet-signature challenge authentication flow (#225)', () => {
  test('issues a challenge and verifies a valid signature to mint a session token', async () => {
    const app = buildTestApp();

    const challengeRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS_A });

    expect(challengeRes.status).toBe(200);
    expect(challengeRes.body.ok).toBe(true);
    expect(challengeRes.body.data).toMatchObject({
      address: VALID_ADDRESS_A,
    });
    expect(challengeRes.body.data.nonce).toHaveLength(64);
    expect(challengeRes.body.data.message).toContain(VALID_ADDRESS_A);
    expect(challengeRes.body.data.message).toContain(challengeRes.body.data.nonce);
    expect(Date.parse(challengeRes.body.data.expiresAt)).toBeGreaterThan(
      Date.parse(challengeRes.body.data.issuedAt),
    );

    const { nonce, message } = challengeRes.body.data;
    const signature = signMessage(VALID_ADDRESS_A, message);

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS_A, nonce, signature });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body).toEqual(
      expect.objectContaining({
        ok: true,
        authenticated: true,
        address: VALID_ADDRESS_A,
        token: `jwt-for-${VALID_ADDRESS_A}`,
      }),
    );

    // Replaying the consumed challenge fails
    const replayRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS_A, nonce, signature });
    expect([401, 404]).toContain(replayRes.status);
  });

  test('rejects invalid Stellar public keys on challenge issuance with 400', async () => {
    const app = buildTestApp();

    const res = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: 'not-a-stellar-key' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INPUT');
  });

  test('rejects an invalid wallet signature with 401', async () => {
    const app = buildTestApp();

    const challengeRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS_A });

    const { nonce } = challengeRes.body.data;
    const wrongSignature = Buffer.from('bad-signature').toString('base64');

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS_A, nonce, signature: wrongSignature });

    expect(verifyRes.status).toBe(401);
    expect(verifyRes.body.error.code).toBe('UNAUTHENTICATED');
  });

  test('rejects verifying a challenge issued to a different wallet address with 401', async () => {
    const app = buildTestApp();

    const challengeRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS_A });

    const { nonce, message } = challengeRes.body.data;
    const sigFromOtherWallet = signMessage(VALID_ADDRESS_B, message);

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({
        address: VALID_ADDRESS_B,
        nonce,
        signature: sigFromOtherWallet,
      });

    expect(verifyRes.status).toBe(401);
    expect(verifyRes.body.error.code).toBe('UNAUTHENTICATED');
  });

  test('rejects an unknown challenge nonce with 404', async () => {
    const app = buildTestApp();

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({
        address: VALID_ADDRESS_A,
        nonce: 'a'.repeat(64),
        signature: Buffer.from('sig').toString('base64'),
      });

    expect(verifyRes.status).toBe(404);
    expect(verifyRes.body.error.code).toBe('NOT_FOUND');
  });

  test('rejects an expired challenge and removes it from the store', async () => {
    const store = createChallengeStore(null);
    const issuedAt = new Date('2026-12-20T00:00:00.000Z');
    const challenge = await issueWalletChallenge({
      address: VALID_ADDRESS_A,
      store,
      ttlMs: 60_000,
      now: issuedAt,
    });

    const signature = signMessage(VALID_ADDRESS_A, challenge.message);

    await expect(
      verifyWalletChallenge({
        address: VALID_ADDRESS_A,
        nonce: challenge.nonce,
        signature,
        store,
        now: new Date('2026-12-20T00:02:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    expect(await store.get(challenge.nonce)).toBeNull();
  });

  test('uses Redis storage when a ready Redis client is provided', async () => {
    const backing = new Map();
    const fakeRedis = {
      isReady: true,
      set: jest.fn(async (k, v) => {
        backing.set(k, v);
      }),
      get: jest.fn(async (k) => backing.get(k) || null),
      del: jest.fn(async (k) => {
        backing.delete(k);
      }),
    };

    const app = buildTestApp(fakeRedis);

    const challengeRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS_A });
    expect(challengeRes.status).toBe(200);
    expect(fakeRedis.set).toHaveBeenCalledTimes(1);

    const { nonce, message } = challengeRes.body.data;
    const signature = signMessage(VALID_ADDRESS_A, message);

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS_A, nonce, signature });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.authenticated).toBe(true);
    expect(fakeRedis.get).toHaveBeenCalledTimes(1);
    expect(fakeRedis.del).toHaveBeenCalledTimes(1);
  });
});
