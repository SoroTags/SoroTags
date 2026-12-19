const request = require('supertest');

// Mock the Stellar SDK to prevent Jest ESM syntax errors
jest.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: jest.fn() },
  StrKey: { isValidEd25519PublicKey: jest.fn(() => true) },
  Keypair: {
    fromPublicKey: jest.fn(() => ({
      verify: jest.fn(() => true)
    }))
  }
}));

jest.mock('redis', () => ({
  createClient: jest.fn(() => null),
}));

// Mock Prisma so it doesn't try to connect to a real database and crash
jest.mock('../prismaClient', () => ({
  prisma: {
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({})
    },
    $transaction: jest.fn().mockResolvedValue([0, []]),
    $disconnect: jest.fn().mockResolvedValue(undefined),
    $queryRaw: jest.fn().mockResolvedValue([{ '1': 1 }])
  }
}));

process.env.NODE_ENV = 'test';
const { app } = require('../server');
const { version } = require('../package.json');

describe('GET /version', () => {
  const originalCommitSha = process.env.COMMIT_SHA;
  const originalContractId = process.env.CONTRACT_ID;

  const restore = (key, value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  afterEach(() => {
    restore('COMMIT_SHA', originalCommitSha);
    restore('CONTRACT_ID', originalContractId);
  });

  test('returns the version, commit, contract and environment', async () => {
    process.env.COMMIT_SHA = 'abc1234';
    process.env.CONTRACT_ID = 'CTESTCONTRACT';

    const res = await request(app).get('/version');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      version,
      commitSha: 'abc1234',
      contractId: 'CTESTCONTRACT',
      nodeEnv: 'test',
    });
  });

  test('reports "unknown" when COMMIT_SHA and CONTRACT_ID are unset', async () => {
    delete process.env.COMMIT_SHA;
    delete process.env.CONTRACT_ID;

    const res = await request(app).get('/version');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ commitSha: 'unknown', contractId: 'unknown' });
  });
});
