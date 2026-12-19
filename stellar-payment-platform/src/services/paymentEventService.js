'use strict';

const { rpc, scValToNative, StrKey } = require('@stellar/stellar-sdk');
const { logger } = require('../logger');

const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';

// Soroban RPC can trail Horizon by a few ledgers, so a transaction streamed by
// Horizon may not be found on the first lookup.
const RPC_POLL_ATTEMPTS = 10;

let server;
const getServer = () => {
  if (!server) server = new rpc.Server(RPC_URL);
  return server;
};

/**
 * Text memos are raw bytes on chain. PostgreSQL text cannot hold NUL, so it is
 * stripped rather than letting one malformed memo lose the whole record.
 */
const decodeMemo = (memo) =>
  memo === null || memo === undefined
    ? null
    : Buffer.from(memo).toString('utf8').replaceAll('\0', '');

/**
 * Decode a contract event into the fields of a payment, or `null` when it is
 * not a `routed` event of the given contract. Any contract can emit an event
 * with the same topics, so the emitter is always checked.
 *
 * @param {object} event xdr.ContractEvent
 * @param {string} contractId
 * @returns {{ contractId: string, fromAddress: string, toAddress: string, amount: string, memo: string|null }|null}
 */
const parseRoutedEvent = (event, contractId) => {
  const emitter = event.contractId();
  if (!emitter || StrKey.encodeContract(emitter) !== contractId) return null;

  const body = event.body().v0();
  const [name, fromAddress, toAddress] = body.topics().map((topic) => scValToNative(topic));
  if (name !== 'routed') return null;

  // Contract versions without memo support publish the bare amount.
  const data = scValToNative(body.data());
  const [amount, memo] = Array.isArray(data) ? data : [data, null];

  return {
    contractId,
    fromAddress,
    toAddress,
    amount: String(amount),
    memo: decodeMemo(memo),
  };
};

/**
 * Store every `routed` event emitted by the payment router in the transaction
 * behind a Horizon `invoke_host_function` operation.
 *
 * @param {{ prisma: object, operation: object }} params
 * @returns {Promise<number>} how many events were newly stored
 */
const storePaymentEvents = async ({ prisma, operation }) => {
  const contractId = process.env.CONTRACT_ID;
  if (!contractId) {
    logger.warn('[paymentEvents] CONTRACT_ID is not set; skipping contract payment event');
    return 0;
  }

  const transactionHash = operation.transaction_hash;
  const tx = await getServer().pollTransaction(transactionHash, { attempts: RPC_POLL_ATTEMPTS });
  if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${transactionHash} is ${tx.status} on Soroban RPC`);
  }

  const rows = [];
  tx.events.contractEventsXdr.forEach((events, operationIndex) => {
    events.forEach((event, eventIndex) => {
      const payment = parseRoutedEvent(event, contractId);
      if (!payment) return;
      rows.push({
        eventId: `${transactionHash}-${operationIndex}-${eventIndex}`,
        transactionHash,
        ...payment,
        ...(operation.created_at ? { createdAt: new Date(operation.created_at) } : {}),
      });
    });
  });
  if (rows.length === 0) return 0;

  const { count } = await prisma.paymentEvent.createMany({ data: rows, skipDuplicates: true });
  return count;
};

module.exports = { parseRoutedEvent, storePaymentEvents };
