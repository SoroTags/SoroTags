'use strict';

const CONTRACT_ID = 'CROUTER';
const mockPollTransaction = jest.fn();

// Events below hold native values, so the SDK's XDR decoding is an identity.
jest.mock('@stellar/stellar-sdk', () => ({
  rpc: {
    Server: jest.fn(() => ({ pollTransaction: mockPollTransaction })),
    Api: { GetTransactionStatus: { SUCCESS: 'SUCCESS' } },
  },
  scValToNative: (value) => value,
  StrKey: { encodeContract: (id) => id },
}));

const { storePaymentEvents } = require('../src/services/paymentEventService');

const contractEvent = (topics, data, contractId = CONTRACT_ID) => ({
  contractId: () => contractId,
  body: () => ({ v0: () => ({ topics: () => topics, data: () => data }) }),
});

const routedEvent = (data, contractId) =>
  contractEvent(['routed', 'GSENDER', 'GRECIPIENT'], data, contractId);

const operation = {
  type: 'invoke_host_function',
  transaction_hash: 'abc123',
  created_at: '2026-12-19T10:00:00Z',
};

describe('storePaymentEvents', () => {
  let prisma;

  const mockEvents = (...events) =>
    mockPollTransaction.mockResolvedValue({
      status: 'SUCCESS',
      events: { contractEventsXdr: [events] },
    });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONTRACT_ID = CONTRACT_ID;
    prisma = {
      paymentEvent: { createMany: jest.fn(async ({ data }) => ({ count: data.length })) },
    };
  });

  afterEach(() => {
    delete process.env.CONTRACT_ID;
  });

  it('stores the memo of a payment routed with one', async () => {
    mockEvents(
      contractEvent(['payment_initiated', 'GSENDER'], 2000n),
      routedEvent([2000n, Buffer.from('INV-2026-0042')]),
    );

    await expect(storePaymentEvents({ prisma, operation })).resolves.toBe(1);

    expect(prisma.paymentEvent.createMany).toHaveBeenCalledWith({
      data: [
        {
          eventId: 'abc123-0-1',
          transactionHash: 'abc123',
          contractId: CONTRACT_ID,
          fromAddress: 'GSENDER',
          toAddress: 'GRECIPIENT',
          amount: '2000',
          memo: 'INV-2026-0042',
          createdAt: new Date('2026-12-19T10:00:00Z'),
        },
      ],
      skipDuplicates: true,
    });
  });

  it('stores a null memo for a payment routed without one', async () => {
    mockEvents(routedEvent([2000n, null]));

    await storePaymentEvents({ prisma, operation });

    const [row] = prisma.paymentEvent.createMany.mock.calls[0][0].data;
    expect(row).toMatchObject({ amount: '2000', memo: null });
  });

  it('ignores routed events emitted by another contract', async () => {
    mockEvents(routedEvent([2000n, null], 'CIMPOSTOR'));

    await expect(storePaymentEvents({ prisma, operation })).resolves.toBe(0);

    expect(prisma.paymentEvent.createMany).not.toHaveBeenCalled();
  });
});
