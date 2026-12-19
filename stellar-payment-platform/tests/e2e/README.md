# End-to-End (E2E) Tests

This directory contains end-to-end tests that exercise the platform against a **running local dev stack** (not mocked). The suites cover individual endpoints as well as the full product journey.

## Suites

| File | Description |
| --- | --- |
| `registration.e2e.test.js` | Registration endpoint in isolation. |
| `federation.e2e.test.js` | Federation resolution endpoint in isolation. |
| `full-flow.e2e.test.js` | Full journey: register a user → resolve via `GET /federation` → create a payment intent → simulate webhook delivery → assert the webhook payload. |
| `payment-flow.test.js` | Real payment on testnet: register two accounts → route XLM through the `payment_router` contract → assert the recipient's ledger balance increased → deregister both. Skipped unless `E2E_TESTNET=true`. |

## Required Environment Setup

The tests require a running dev stack (API + database + federation service + webhook receiver). The following environment variables must be set before running any suite:

| Variable | Required | Description |
| --- | --- | --- |
| `E2E_BASE_URL` | Yes | Base URL of the running API, e.g. `http://localhost:3000`. |
| `E2E_FEDERATION_DOMAIN` | Yes | Federation domain used to build `user*domain` addresses, e.g. `localhost`. |
| `E2E_WEBHOOK_URL` | Yes | URL of the webhook receiver the payment service delivers to, e.g. `http://localhost:4000/webhooks/payment`. |
| `E2E_WEBHOOK_SECRET` | Yes | Shared secret used to sign/verify webhook payloads. |
| `E2E_DB_URL` | Yes | Connection string of the stack's database, used to delete the run's records. Falls back to `DATABASE_URL`. |
| `E2E_TIMEOUT_MS` | No | Per-test timeout in milliseconds (default `30000`). |

If any required variable is missing, the suites fail fast with a clear error rather than silently skipping.

### Testnet payment flow

`payment-flow.test.js` submits real testnet transactions, so it is opt-in and has its own variables:

| Variable | Required | Description |
| --- | --- | --- |
| `E2E_TESTNET` | Yes | Set to `true` to run the suite. It is skipped otherwise, including in the default `npm test` run. |
| `PAYMENT_ROUTER_CONTRACT_ID` | Yes | ID (`C...`) of a deployed and initialized testnet `payment_router` contract. |
| `E2E_BASE_URL` | No | Base URL of the running API (default `http://localhost:5000`). |
| `E2E_TESTNET_SENDER_SECRET` | No | Secret key (`S...`) of a testnet account to pay from. A new account is created when unset. |
| `E2E_TESTNET_RECIPIENT_PUBLIC` | No | Public key (`G...`) of a testnet account to pay. A new account is created when unset. |
| `SOROBAN_RPC_URL` | No | Soroban RPC endpoint (default `https://soroban-testnet.stellar.org`). |
| `HORIZON_BASE` | No | Horizon endpoint (default `https://horizon-testnet.stellar.org`). |

Accounts that do not exist on testnet yet are funded through Friendbot. Never use a mainnet key here.

```bash
E2E_TESTNET=true PAYMENT_ROUTER_CONTRACT_ID=C... npx jest tests/e2e/payment-flow.test.js --runInBand
```

In CI, run the **Testnet E2E** workflow (`.github/workflows/e2e.yml`) by hand from the Actions tab. It takes the contract ID and accounts as optional inputs, and falls back to the `PAYMENT_ROUTER_CONTRACT_ID` and `E2E_TESTNET_RECIPIENT_PUBLIC` repository variables and the `E2E_TESTNET_SENDER_SECRET` secret.

## Starting the Local Dev Stack

1. Install dependencies:

   ```bash
   npm install
   ```

2. Start the stack (API, database, federation service, and webhook receiver). Use the project's standard dev command, e.g.:

   ```bash
   npm run dev
   ```

3. Confirm the API is reachable:

   ```bash
   curl -sf "$E2E_BASE_URL/health"
   ```

4. Confirm the webhook receiver is reachable:

   ```bash
   curl -sf "$E2E_WEBHOOK_URL" -o /dev/null -w "%{http_code}\n" || true
   ```

Wait until both services report healthy before running the tests.

## Running the E2E Suites

Run all e2e suites:

```bash
npm run test:e2e
```

Run a single suite, e.g. the full flow:

```bash
npx jest tests/e2e/full-flow.e2e.test.js --runInBand
```

Notes:

- Use `--runInBand` so suites do not race on shared state.
- Tests must run against a live stack; they will not pass against mocks.

## Test Isolation

Suites can run repeatedly without a database reset:

- Every suite calls `e2ePrefix()` once and starts all its usernames with the result (a short fixed tag plus random characters from a UUID). Usernames are limited to 20 characters and cannot contain underscores, so the prefix is kept short.
- Every suite has an `afterAll` hook that deletes only the records carrying its prefix. Jest runs `afterAll` even when `beforeAll` or a test fails.
- Suites that mock Prisma clean their in-memory store with `purgeTestRecords(store, prefix)`. Suites that run against a live stack use `purgeDatabaseRecords(prefix)`, which also removes payment intents, webhook events and dead-letter entries.

New suites must follow the same pattern.

## CI Workflow

The **End-to-End Flow Tests** workflow (`.github/workflows/e2e-flow-tests.yml`) runs the e2e suites (including `full-flow.e2e.test.js`) against a freshly started dev stack. Expectations:

- The workflow starts the dev stack and waits for health checks to pass before running tests.
- All required environment variables above are provided by the workflow (secrets for `E2E_WEBHOOK_SECRET`, defaults for URLs).
- The e2e step runs with `--runInBand` and fails the build on any assertion failure.
- Logs from the API and webhook receiver are uploaded as artifacts on failure to aid debugging.

If you add a new e2e suite, ensure it is picked up by the `test:e2e` script and that the CI workflow's environment provides everything it needs.