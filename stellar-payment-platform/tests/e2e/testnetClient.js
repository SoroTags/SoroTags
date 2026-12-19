'use strict';

/**
 * Stellar SDK operations for payment-flow.test.js, run as a separate process
 * because Jest cannot load the SDK (it depends on ESM-only packages).
 *
 *   node testnetClient.js accounts   Resolve the sender and recipient accounts
 *   node testnetClient.js pay        Route a payment through payment_router
 *
 * Input comes from environment variables, so keys never appear in a command
 * line. The result is printed as JSON.
 */

const {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} = require('@stellar/stellar-sdk');

const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
const POLL_ATTEMPTS = 30;
const POLL_INTERVAL_MS = 2000;

const accounts = async () => {
  const sender = process.env.E2E_TESTNET_SENDER_SECRET
    ? Keypair.fromSecret(process.env.E2E_TESTNET_SENDER_SECRET)
    : Keypair.random();

  return {
    senderSecret: sender.secret(),
    senderAddress: sender.publicKey(),
    recipientAddress: process.env.E2E_TESTNET_RECIPIENT_PUBLIC || Keypair.random().publicKey(),
  };
};

const pay = async () => {
  const sender = Keypair.fromSecret(process.env.SENDER_SECRET);
  const server = new rpc.Server(RPC_URL);
  const contract = new Contract(process.env.PAYMENT_ROUTER_CONTRACT_ID);

  const transaction = new TransactionBuilder(await server.getAccount(sender.publicKey()), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      contract.call(
        'route_payment',
        new Address(sender.publicKey()).toScVal(),
        new Address(process.env.RECIPIENT_ADDRESS).toScVal(),
        new Address(Asset.native().contractId(Networks.TESTNET)).toScVal(),
        nativeToScVal(BigInt(process.env.AMOUNT_STROOPS), { type: 'i128' }),
      ),
    )
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(transaction);
  prepared.sign(sender);

  const { hash, status } = await server.sendTransaction(prepared);
  if (status !== 'PENDING') {
    throw new Error(`Payment ${hash} was not accepted by the network: ${status}`);
  }

  for (let i = 0; i < POLL_ATTEMPTS; i += 1) {
    const result = await server.getTransaction(hash);
    if (result.status !== 'NOT_FOUND') return { hash, status: result.status };
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out waiting for payment ${hash}`);
};

const commands = { accounts, pay };

commands[process.argv[2]]()
  .then((result) => process.stdout.write(JSON.stringify(result)))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
