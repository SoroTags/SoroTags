'use strict';

/**
 * Full payment flow against Stellar testnet: register two accounts through a
 * running API, route a payment through the payment_router contract, and confirm
 * on the ledger that the recipient was paid.
 *
 * Opt-in through E2E_TESTNET=true because it needs network access and a running
 * server. See tests/e2e/README.md for the environment variables.
 */

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { e2ePrefix } = require('./e2eHelpers');

const BASE_URL = (process.env.E2E_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');
const HORIZON_URL = process.env.HORIZON_BASE || 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';

const PAYMENT_STROOPS = 10_000_000n; // 1 XLM

const describeTestnet = process.env.E2E_TESTNET === 'true' ? describe : describe.skip;

const execFileAsync = promisify(execFile);

const runClient = async (command, env = {}) => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.join(__dirname, 'testnetClient.js'), command],
    { env: { ...process.env, ...env } },
  );
  return JSON.parse(stdout);
};

const waitFor = async (check, description, { attempts = 20, intervalMs = 2000 } = {}) => {
  for (let i = 0; i < attempts; i += 1) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${description}`);
};

const api = async (method, route, body) => {
  const res = await fetch(`${BASE_URL}${route}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

/** Returns the account's Horizon record, or null when it does not exist. */
const findAccount = async (address) => {
  const res = await fetch(`${HORIZON_URL}/accounts/${address}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon returned ${res.status} for ${address}`);
  return res.json();
};

const ensureFunded = async (address) => {
  if (await findAccount(address)) return;

  const res = await fetch(`${FRIENDBOT_URL}?addr=${address}`);
  if (!res.ok) {
    throw new Error(`Friendbot could not fund ${address}: ${res.status} ${await res.text()}`);
  }
  await waitFor(() => findAccount(address), `${address} to appear on Horizon`);
};

const nativeBalance = async (address) => {
  const account = await findAccount(address);
  const { balance } = account.balances.find((entry) => entry.asset_type === 'native');
  // Horizon reports balances as decimal strings with exactly 7 decimals.
  return BigInt(balance.replace('.', ''));
};

describeTestnet('Payment flow on testnet', () => {
  jest.setTimeout(180_000);

  const prefix = e2ePrefix();
  const registered = [];
  let accounts;

  const register = async (username, address) => {
    const res = await api('POST', '/api/v1/register', { username, address });
    if (res.status === 201) registered.push(username);
    return res;
  };

  beforeAll(async () => {
    if (!process.env.PAYMENT_ROUTER_CONTRACT_ID) {
      throw new Error('PAYMENT_ROUTER_CONTRACT_ID must be set to run the testnet payment flow');
    }

    accounts = await runClient('accounts');
    await ensureFunded(accounts.senderAddress);
    await ensureFunded(accounts.recipientAddress);
  });

  afterAll(async () => {
    const results = await Promise.all(
      registered.map((username) => api('DELETE', `/api/v1/register/${username}`)),
    );
    expect(results.map((res) => res.status)).toEqual(registered.map(() => 200));
  });

  test('registers both accounts, routes a payment and increases the recipient balance', async () => {
    const { senderSecret, senderAddress, recipientAddress } = accounts;

    expect(await register(`${prefix}s`, senderAddress)).toMatchObject({
      status: 201,
      body: { address: senderAddress },
    });
    expect(await register(`${prefix}r`, recipientAddress)).toMatchObject({
      status: 201,
      body: { address: recipientAddress },
    });

    const balanceBefore = await nativeBalance(recipientAddress);

    const payment = await runClient('pay', {
      SENDER_SECRET: senderSecret,
      RECIPIENT_ADDRESS: recipientAddress,
      AMOUNT_STROOPS: PAYMENT_STROOPS.toString(),
    });
    expect(payment.status).toBe('SUCCESS');

    // Horizon ingests ledgers slightly after the RPC server reports them.
    const balanceAfter = await waitFor(async () => {
      const balance = await nativeBalance(recipientAddress);
      return balance === balanceBefore ? null : balance;
    }, 'the recipient balance to change');

    // The contract keeps a platform fee, so the recipient gets at most the
    // routed amount.
    const received = balanceAfter - balanceBefore;
    expect(received > 0n).toBe(true);
    expect(received <= PAYMENT_STROOPS).toBe(true);
  });
});
