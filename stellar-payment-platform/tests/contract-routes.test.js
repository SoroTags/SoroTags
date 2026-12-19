'use strict';

/**
 * Unit tests for src/routes/v1/contractRoutes.js.
 */

const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');
const express = require('express');

const mockGetContractStatus = jest.fn();
jest.mock('../src/services/contractService', () => ({
  getContractStatus: (...args) => mockGetContractStatus(...args),
}));

const contractRoutes = require('../src/routes/v1/contractRoutes');

const buildApp = () => {
  const app = express();
  app.use(contractRoutes);
  return app;
};

describe('GET /contract/status', () => {
  beforeEach(() => {
    mockGetContractStatus.mockReset();
  });

  it('returns contract status with 200', async () => {
    mockGetContractStatus.mockResolvedValue({ contract_id: 'C123', version: 1 });
    const res = await request(buildApp()).get('/contract/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ contract_id: 'C123', version: 1 });
  });

  it('returns 500 with a configuration message when CONTRACT_ID is missing', async () => {
    mockGetContractStatus.mockRejectedValue(new Error('CONTRACT_ID environment variable is not set'));
    const res = await request(buildApp()).get('/contract/status');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Contract configuration is missing' });
  });

  it('returns 500 with a generic message for other failures', async () => {
    mockGetContractStatus.mockRejectedValue(new Error('upstream exploded'));
    const res = await request(buildApp()).get('/contract/status');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to fetch contract status' });
  });
});

// Runs the service in a plain Node process: that is how the server loads it, and
// Jest cannot load the real Stellar SDK, which depends on ESM-only packages.
describe('contractService startup validation', () => {
  const VALID_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';

  const loadService = (contractId) =>
    spawnSync(process.execPath, ['-e', "require('./src/services/contractService')"], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PAYMENT_ROUTER_CONTRACT_ID: contractId,
        CONTRACT_ID: '',
      },
      encoding: 'utf8',
    });

  it('fails with a descriptive error when PAYMENT_ROUTER_CONTRACT_ID is missing', () => {
    const { status, stderr } = loadService('');
    expect(status).not.toBe(0);
    expect(stderr).toContain('PAYMENT_ROUTER_CONTRACT_ID environment variable is not set');
  });

  it('fails with a descriptive error when PAYMENT_ROUTER_CONTRACT_ID is malformed', () => {
    const { status, stderr } = loadService('not-a-contract');
    expect(status).not.toBe(0);
    expect(stderr).toContain('PAYMENT_ROUTER_CONTRACT_ID is invalid: "not-a-contract"');
  });

  it('loads normally with a valid contract ID', () => {
    const { status, stderr } = loadService(VALID_CONTRACT_ID);
    expect(stderr).not.toContain('PAYMENT_ROUTER_CONTRACT_ID');
    expect(status).toBe(0);
  });
});
