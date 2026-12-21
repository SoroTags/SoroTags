'use strict';

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const VALID_ADDRESS = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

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
  signToken: jest.fn((payload) => `jwt-single-use-${payload.sub}`),
}));

const authRoutes = require('../src/routes/v1/authRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const {
  MIN_CHALLENGE_TTL_MS,
  DEFAULT_CHALLENGE_TTL_MS,
  MAX_CHALLENGE_TTL_MS,
  resolveChallengeTtlMs,
  createSingleUseChallengeStore,
  issueSingleUseChallenge,
  verifyAndConsumeChallenge,
} = require('../src/services/walletChallengeLifecycle');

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

describe('Single-use and time-limited wallet authentication challenges (#226)', () => {
  test('clamps and resolves challenge TTL bounds safely', () => {
    expect(resolveChallengeTtlMs(undefined)).toBe(DEFAULT_CHALLENGE_TTL_MS);
    expect(resolveChallengeTtlMs('not-a-number')).toBe(DEFAULT_CHALLENGE_TTL_MS);
    expect(resolveChallengeTtlMs('0')).toBe(DEFAULT_CHALLENGE_TTL_MS);
    expect(resolveChallengeTtlMs('500')).toBe(MIN_CHALLENGE_TTL_MS);
    expect(resolveChallengeTtlMs(String(60 * 60 * 1000))).toBe(MAX_CHALLENGE_TTL_MS);
    expect(resolveChallengeTtlMs('90000')).toBe(90000);
  });

  test('enforces single-use consumption and rejects sequential replay with 401', async () => {
    const app = buildTestApp();

    const issueRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS });

    expect(issueRes.status).toBe(200);
    expect(issueRes.body.data.singleUse).toBe(true);
    expect(issueRes.body.data.ttlMs).toBe(DEFAULT_CHALLENGE_TTL_MS);

    const { nonce, message } = issueRes.body.data;
    const signature = signMessage(VALID_ADDRESS, message);

    const firstVerify = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS, nonce, signature });

    expect(firstVerify.status).toBe(200);
    expect(firstVerify.body.authenticated).toBe(true);
    expect(firstVerify.body.singleUseConsumed).toBe(true);

    const replayVerify = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS, nonce, signature });

    expect(replayVerify.status).toBe(401);
    expect(replayVerify.body.error.code).toBe('UNAUTHENTICATED');
    expect(replayVerify.body.error.message).toMatch(/already been used/i);
  });

  test('prevents concurrent double-consumption of the same challenge nonce', async () => {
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
      getDel: jest.fn(async (k) => {
        // Simulate async I/O latency to exercise the in-flight race guard
        await new Promise((r) => setTimeout(r, 15));
        const val = backing.get(k) || null;
        backing.delete(k);
        return val;
      }),
    };

    const store = createSingleUseChallengeStore(fakeRedis);
    const challenge = await issueSingleUseChallenge({
      address: VALID_ADDRESS,
      store,
      ttlMs: 60_000,
    });
    const signature = signMessage(VALID_ADDRESS, challenge.message);

    const results = await Promise.allSettled([
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: challenge.nonce,
        signature,
        store,
      }),
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: challenge.nonce,
        signature,
        store,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(fakeRedis.getDel).toHaveBeenCalledTimes(1);
  });

  test('rejects challenges at or past their expiration timestamp and prunes expired records', async () => {
    const store = createSingleUseChallengeStore(null);
    const issuedAt = new Date('2026-12-20T10:00:00.000Z');
    const challenge = await issueSingleUseChallenge({
      address: VALID_ADDRESS,
      store,
      ttlMs: 30_000,
      now: issuedAt,
    });
    const signature = signMessage(VALID_ADDRESS, challenge.message);

    // Exact boundary (expiresAt === now) must fail as expired
    await expect(
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: challenge.nonce,
        signature,
        store,
        now: new Date('2026-12-20T10:00:30.000Z'),
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: expect.stringMatching(/expired/i),
    });

    // Separate challenge pruned before consume returns NOT_FOUND
    const stale = await issueSingleUseChallenge({
      address: VALID_ADDRESS,
      store,
      ttlMs: 15_000,
      now: issuedAt,
    });
    expect(store.pruneExpired(Date.parse('2026-12-20T10:01:00.000Z'))).toBe(1);

    await expect(
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: stale.nonce,
        signature: signMessage(VALID_ADDRESS, stale.message),
        store,
        now: new Date('2026-12-20T10:01:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('consumes challenge even on invalid signature attempt to prevent brute-force reuse', async () => {
    const store = createSingleUseChallengeStore(null);
    const challenge = await issueSingleUseChallenge({
      address: VALID_ADDRESS,
      store,
      ttlMs: 60_000,
    });

    await expect(
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: challenge.nonce,
        signature: Buffer.from('wrong').toString('base64'),
        store,
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    // Even presenting the real signature afterwards fails as replay
    await expect(
      verifyAndConsumeChallenge({
        address: VALID_ADDRESS,
        nonce: challenge.nonce,
        signature: signMessage(VALID_ADDRESS, challenge.message),
        store,
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: expect.stringMatching(/already been used/i),
    });
  });
});
