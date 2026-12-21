'use strict';

/**
 * Unit tests for src/cleanup-worker.js (the worker-thread entry point).
 */

const mockPostMessage = jest.fn();
const mockDisconnect = jest.fn();
const mockRunCleanup = jest.fn();

jest.mock('worker_threads', () => ({
  parentPort: { postMessage: (...args) => mockPostMessage(...args) },
}));

jest.mock('../src/cleanup-cron', () => ({
  runCleanup: (...args) => mockRunCleanup(...args),
}));

jest.mock('../prismaClient', () => ({
  prisma: { $disconnect: (...args) => mockDisconnect(...args) },
}));

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

describe('cleanup-worker', () => {
  beforeEach(() => {
    jest.resetModules();
    mockPostMessage.mockReset();
    mockDisconnect.mockReset().mockResolvedValue(undefined);
    mockRunCleanup.mockReset();
  });

  it('reports purge statistics to the main thread and disconnects its Prisma client', async () => {
    mockRunCleanup.mockResolvedValue({ pruned: 3, flagged: 1, dlqPruned: 2 });

    require('../src/cleanup-worker');
    await flushPromises();

    expect(mockRunCleanup).toHaveBeenCalledTimes(1);
    expect(mockPostMessage).toHaveBeenCalledWith({
      type: 'stats',
      pruned: 3,
      flagged: 1,
      dlqPruned: 2,
      total: 6,
    });
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });

  it('reports a failed sweep as an error message and still disconnects', async () => {
    mockRunCleanup.mockRejectedValue(new Error('db down'));

    require('../src/cleanup-worker');
    await flushPromises();

    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'error', message: 'db down' });
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });
});
