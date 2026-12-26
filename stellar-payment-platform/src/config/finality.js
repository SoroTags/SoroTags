'use strict';

/**
 * Per-network payment finality requirements.
 *
 * A payment is final once it has been included in a closed ledger and at least
 * `required` ledgers have closed since (counting its own ledger, so 1 means
 * "included in a closed ledger"). The requirement can be overridden per network
 * with FINALITY_LEDGERS_<NETWORK>, e.g. FINALITY_LEDGERS_PUBLIC=3.
 *
 * Unknown networks and invalid overrides throw; a payment is never treated as
 * final on a guess.
 */

const DEFAULT_FINALITY_LEDGERS = Object.freeze({
  testnet: 1,
  public: 1,
});

const MAX_FINALITY_LEDGERS = 1000;

const ENV_PREFIX = 'FINALITY_LEDGERS_';

function normalizeNetwork(network) {
  const key = String(network || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_FINALITY_LEDGERS, key)) {
    throw new Error(`Unknown network "${network}" for payment finality requirements`);
  }
  return key;
}

/**
 * Returns the number of ledgers required for finality on `network`.
 *
 * @param {string} network - "testnet" or "public" (case-insensitive)
 * @param {object} [env=process.env]
 * @returns {number}
 */
function getFinalityLedgers(network, env = process.env) {
  const key = normalizeNetwork(network);
  const envName = `${ENV_PREFIX}${key.toUpperCase()}`;
  const raw = env[envName];

  if (raw === undefined || raw === '') {
    return DEFAULT_FINALITY_LEDGERS[key];
  }

  const value = Number(raw);
  if (!/^\d+$/.test(String(raw).trim()) || !Number.isSafeInteger(value) || value < 1 || value > MAX_FINALITY_LEDGERS) {
    throw new Error(
      `${envName} must be an integer between 1 and ${MAX_FINALITY_LEDGERS}; got "${raw}"`
    );
  }
  return value;
}

/**
 * Returns true when a payment included in `paymentLedger` has met the finality
 * requirement for `network` given the current `latestLedger`.
 *
 * @param {object} params
 * @param {string} params.network
 * @param {number} params.paymentLedger - Ledger sequence the payment was included in
 * @param {number} params.latestLedger - Latest closed ledger sequence
 * @param {object} [params.env=process.env]
 * @returns {boolean}
 */
function isPaymentFinal({ network, paymentLedger, latestLedger, env = process.env }) {
  const required = getFinalityLedgers(network, env);

  if (!Number.isSafeInteger(paymentLedger) || paymentLedger < 1) {
    throw new Error(`paymentLedger must be a positive integer; got ${paymentLedger}`);
  }
  if (!Number.isSafeInteger(latestLedger) || latestLedger < 1) {
    throw new Error(`latestLedger must be a positive integer; got ${latestLedger}`);
  }

  const confirmations = latestLedger - paymentLedger + 1;
  return confirmations >= required;
}

module.exports = {
  DEFAULT_FINALITY_LEDGERS,
  MAX_FINALITY_LEDGERS,
  getFinalityLedgers,
  isPaymentFinal,
};
