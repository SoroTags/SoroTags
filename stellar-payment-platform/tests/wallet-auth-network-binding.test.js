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
  signToken: jest.fn((payload) => `jwt-${payload.network}-${payload.sub}`),
}));

const authRoutes = require('../src/routes/v1/authRoutes');
const { buildErrorHandler } = require('../src/middleware/errorHandler');
const {
  STELLAR_NETWORK_PASSPHRASES,
  computeNetworkId,
  resolveConfiguredStellarNetwork,
  createNetworkChallengeStore,
  issueNetworkBoundChallenge,
  verifyNetworkBoundChallenge,
} = require('../src/services/walletNetworkChallengeService');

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

describe('Network-bound wallet authentication challenges (#227)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test('resolves configured Stellar network from env vars and rejects conflicting network/passphrase config', () => {
    expect(resolveConfiguredStellarNetwork({})).toEqual({
      network: 'TESTNET',
      networkPassphrase: STELLAR_NETWORK_PASSPHRASES.TESTNET,
      networkId: computeNetworkId(STELLAR_NETWORK_PASSPHRASES.TESTNET),
    });

    expect(
      resolveConfiguredStellarNetwork({ STELLAR_NETWORK: 'mainnet' }),
    ).toEqual({
      network: 'PUBLIC',
      networkPassphrase: STELLAR_NETWORK_PASSPHRASES.PUBLIC,
      networkId: computeNetworkId(STELLAR_NETWORK_PASSPHRASES.PUBLIC),
    });

    expect(() =>
      resolveConfiguredStellarNetwork({
        STELLAR_NETWORK: 'TESTNET',
        NETWORK_PASSPHRASE: STELLAR_NETWORK_PASSPHRASES.PUBLIC,
      }),
    ).toThrow(/Conflicting Stellar network configuration/);
  });

  test('binds challenge message and verified session token to the configured Stellar network', async () => {
    process.env.STELLAR_NETWORK = 'PUBLIC';
    delete process.env.NETWORK_PASSPHRASE;
    delete process.env.STELLAR_NETWORK_PASSPHRASE;

    const app = buildTestApp();

    const issueRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS, network: 'mainnet' });

    expect(issueRes.status).toBe(200);
    expect(issueRes.body.data.network).toBe('PUBLIC');
    expect(issueRes.body.data.networkPassphrase).toBe(
      STELLAR_NETWORK_PASSPHRASES.PUBLIC,
    );
    expect(issueRes.body.data.networkId).toBe(
      computeNetworkId(STELLAR_NETWORK_PASSPHRASES.PUBLIC),
    );
    expect(issueRes.body.data.message).toContain(
      `network_passphrase=${STELLAR_NETWORK_PASSPHRASES.PUBLIC}`,
    );

    const { nonce, message } = issueRes.body.data;
    const signature = signMessage(VALID_ADDRESS, message);

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({ address: VALID_ADDRESS, nonce, signature, network: 'PUBLIC' });

    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body).toMatchObject({
      ok: true,
      authenticated: true,
      address: VALID_ADDRESS,
      network: 'PUBLIC',
      networkPassphrase: STELLAR_NETWORK_PASSPHRASES.PUBLIC,
      token: `jwt-PUBLIC-${VALID_ADDRESS}`,
    });
  });

  test('rejects challenge issuance when requested network mismatches server configuration with 409', async () => {
    process.env.STELLAR_NETWORK = 'TESTNET';
    const app = buildTestApp();

    const res = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS, network: 'PUBLIC' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  test('rejects cross-network verification when a TESTNET challenge is submitted to a PUBLIC server', async () => {
    const store = createNetworkChallengeStore(null);

    const testnetChallenge = await issueNetworkBoundChallenge({
      address: VALID_ADDRESS,
      env: { STELLAR_NETWORK: 'TESTNET' },
      store,
    });
    const signature = signMessage(VALID_ADDRESS, testnetChallenge.message);

    await expect(
      verifyNetworkBoundChallenge({
        address: VALID_ADDRESS,
        nonce: testnetChallenge.nonce,
        signature,
        env: { STELLAR_NETWORK: 'PUBLIC' },
        store,
      }),
    ).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
      message: expect.stringMatching(/cannot be verified on "PUBLIC"/),
    });
  });

  test('rejects verification when caller supplies a mismatched networkPassphrase with 401', async () => {
    process.env.STELLAR_NETWORK = 'TESTNET';
    const app = buildTestApp();

    const issueRes = await request(app)
      .post('/v1/auth/wallet/challenge')
      .send({ address: VALID_ADDRESS });

    const { nonce, message } = issueRes.body.data;
    const signature = signMessage(VALID_ADDRESS, message);

    const verifyRes = await request(app)
      .post('/v1/auth/wallet/verify')
      .send({
        address: VALID_ADDRESS,
        nonce,
        signature,
        networkPassphrase: STELLAR_NETWORK_PASSPHRASES.PUBLIC,
      });

    expect(verifyRes.status).toBe(401);
    expect(verifyRes.body.error.code).toBe('UNAUTHENTICATED');
  });
});
