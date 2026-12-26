'use strict';

/**
 * Unit tests for src/cleanup-cron.js.
 */

jest.mock('node-cron', () => ({
  schedule: jest.fn(),
}));

jest.mock('../src/logger', () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

// Fake worker thread: an EventEmitter that records what the main thread sends.
jest.mock('worker_threads', () => {
  const { EventEmitter } = require('events');
  class FakeWorker extends EventEmitter {
    constructor(file) {
      super();
      this.file = file;
      this.terminate = jest.fn(() => {
        this.emit('exit', 1);
        return Promise.resolve(1);
      });
      FakeWorker.instances.push(this);
    }
  }
  FakeWorker.instances = [];
  return { Worker: FakeWorker };
});

const cron = require('node-cron');
const { Worker } = require('worker_threads');
const { logger } = require('../src/logger');
const {
  runCleanup,
  scheduleCleanupJob,
  stopCleanupWorker,
  STALE_THRESHOLD_DAYS,
} = require('../src/cleanup-cron');

describe('runCleanup', () => {
  it('prunes stale rows not in the active set and flags active rows', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 3 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };

    const previousMaxAgeDays = process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = '14';
    let result;
    try {
      result = await runCleanup(prisma);
    } finally {
      if (previousMaxAgeDays === undefined) {
        delete process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
      } else {
        process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = previousMaxAgeDays;
      }
    }

    expect(result).toEqual({ pruned: 3, flagged: 1, dlqPruned: 2 });

    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'deleteMany',
      count: 3,
    });
    expect(logger.info).toHaveBeenCalledWith('Purge completed', {
      table: 'User',
      operation: 'updateMany',
      count: 1,
    });
    expect(logger.info).toHaveBeenCalledWith('[cleanup-cron] Pruned old webhook DLQ entries', {
      count: 2,
    });

    const deleteWhere = prisma.user.deleteMany.mock.calls[0][0].where;
    expect(deleteWhere.address.notIn).toEqual([
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
    ]);
    expect(deleteWhere.createdAt.lt).toBeInstanceOf(Date);

    const dlqDeleteWhere = prisma.webhookDLQ.deleteMany.mock.calls[0][0].where;
    expect(dlqDeleteWhere.movedAt.lt).toBeInstanceOf(Date);
    const expectedDlqCutoff = new Date();
    expectedDlqCutoff.setDate(expectedDlqCutoff.getDate() - 14);
    expect(Math.abs(dlqDeleteWhere.movedAt.lt.getTime() - expectedDlqCutoff.getTime())).toBeLessThan(2000);

    const updateWhere = prisma.user.updateMany.mock.calls[0][0].where;
    expect(updateWhere.address.in).toEqual([
      'GAPUQZH3WZUXHEMUGZN5ZYU4D4GHCFEMOGUINU6MF345GBD2QXNYYIEQ',
    ]);
    expect(updateWhere.flaggedAt).toBeNull();
    expect(prisma.user.updateMany.mock.calls[0][0].data.flaggedAt).toBeInstanceOf(Date);
  });

  it('computes the cutoff from STALE_THRESHOLD_DAYS', async () => {
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await runCleanup(prisma);

    const cutoff = prisma.user.deleteMany.mock.calls[0][0].where.createdAt.lt;
    const expected = new Date();
    expected.setDate(expected.getDate() - STALE_THRESHOLD_DAYS);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });

  it('defaults DLQ retention to 30 days when unset', async () => {
    const previousMaxAgeDays = process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    delete process.env.WEBHOOK_DLQ_MAX_AGE_DAYS;
    const prisma = {
      user: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      webhookDLQ: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    try {
      await runCleanup(prisma);
    } finally {
      if (previousMaxAgeDays !== undefined) {
        process.env.WEBHOOK_DLQ_MAX_AGE_DAYS = previousMaxAgeDays;
      }
    }

    const cutoff = prisma.webhookDLQ.deleteMany.mock.calls[0][0].where.movedAt.lt;
    const expected = new Date();
    expected.setDate(expected.getDate() - 30);
    expect(Math.abs(cutoff.getTime() - expected.getTime())).toBeLessThan(2000);
  });
});

describe('scheduleCleanupJob', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registers a weekly Sunday-midnight cron job', () => {
    scheduleCleanupJob();
    expect(cron.schedule).toHaveBeenCalledWith('0 0 * * 0', expect.any(Function));
    expect(logger.info).toHaveBeenCalledWith(
      '[cleanup-cron] Weekly cleanup job scheduled (Sundays at midnight).',
    );
  });

  beforeEach(() => {
    Worker.instances.length = 0;
  });

  it('runs the sweep in a worker thread and logs the result when the worker reports', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    scheduleCleanupJob();
    const running = scheduledCallback();

    expect(Worker.instances).toHaveLength(1);
    const worker = Worker.instances[0];
    expect(worker.file).toMatch(/cleanup-worker\.js$/);

    worker.emit('message', { type: 'stats', pruned: 2, flagged: 1, dlqPruned: 4, total: 7 });
    worker.emit('exit', 0);
    await running;

    expect(logger.info).toHaveBeenCalledWith('cleanup:complete', { count: 7 });
    expect(logger.info).toHaveBeenCalledWith('[cleanup-cron] Sweep complete', {
      pruned: 2,
      flagged: 1,
      dlqPruned: 4,
      total: 7,
    });
  });

  it('logs an error when the worker reports a failed sweep', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    scheduleCleanupJob();
    const running = scheduledCallback();

    Worker.instances[0].emit('message', { type: 'error', message: 'db down' });
    Worker.instances[0].emit('exit', 1);
    await running;

    expect(logger.error).toHaveBeenCalledWith('[cleanup-cron] Sweep failed:', 'db down');
    expect(logger.info).not.toHaveBeenCalledWith('cleanup:complete', expect.anything());
  });

  it('logs an error when the worker exits without reporting', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });

    scheduleCleanupJob();
    const running = scheduledCallback();

    Worker.instances[0].emit('exit', 1);
    await running;

    expect(logger.error).toHaveBeenCalledWith(
      '[cleanup-cron] Sweep failed:',
      'cleanup worker exited with code 1',
    );
  });
});

describe('stopCleanupWorker', () => {
  beforeEach(() => {
    Worker.instances.length = 0;
    jest.clearAllMocks();
  });

  it('resolves immediately when no sweep is running', async () => {
    await expect(stopCleanupWorker()).resolves.toBeUndefined();
  });

  it('waits for an in-flight sweep to finish before resolving', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });
    scheduleCleanupJob();
    const running = scheduledCallback();
    const worker = Worker.instances[0];

    const stopped = stopCleanupWorker(1000);
    worker.emit('message', { type: 'stats', pruned: 0, flagged: 0, dlqPruned: 0, total: 0 });
    worker.emit('exit', 0);
    await stopped;
    await running;

    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it('terminates the worker when the sweep outlives the grace period', async () => {
    let scheduledCallback;
    cron.schedule.mockImplementation((expr, cb) => {
      scheduledCallback = cb;
    });
    scheduleCleanupJob();
    const running = scheduledCallback();
    const worker = Worker.instances[0];

    const started = Date.now();
    await stopCleanupWorker(20);
    await running;

    expect(Date.now() - started).toBeLessThan(1000);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});