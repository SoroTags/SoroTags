'use strict';

const http = require('node:http');

describe('Horizon request timeout configuration in stellarService (#268)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.useRealTimers();
  });

  function loadServiceWithMocks({ loadAccountImpl, txCallImpl, paymentsCallImpl } = {}) {
    const mockLoadAccount = jest.fn(loadAccountImpl || (async (id) => ({ id })));
    const mockTxCall = jest.fn(txCallImpl || (async () => ({ hash: 'tx1' })));
    const mockPaymentsCall = jest.fn(paymentsCallImpl || (async () => ({ records: [] })));

    const serverCtorSpy = jest.fn(function MockHorizonServer(url, opts) {
      this.serverURL = url;
      this.opts = opts;
      this.httpClient = { defaults: {} };
      this.loadAccount = mockLoadAccount;
      this.transactions = jest.fn(() => ({
        transaction: () => ({ call: mockTxCall }),
      }));
      this.payments = jest.fn(() => ({
        forTransaction: () => ({ call: mockPaymentsCall }),
        forAccount: () => ({
          order: () => ({
            limit: () => ({
              cursor: () => ({ call: mockPaymentsCall }),
              call: mockPaymentsCall,
            }),
          }),
        }),
      }));
    });

    const loggerInfoSpy = jest.fn();
    const loggerWarnSpy = jest.fn();

    jest.doMock('@stellar/stellar-sdk', () => ({
      Horizon: { Server: serverCtorSpy },
    }));
    jest.doMock('../src/logger', () => ({
      logger: {
        info: loggerInfoSpy,
        warn: loggerWarnSpy,
        error: jest.fn(),
        debug: jest.fn(),
      },
    }));

    const service = require('../src/services/stellarService');
    return {
      service,
      serverCtorSpy,
      loggerInfoSpy,
      loggerWarnSpy,
      mockLoadAccount,
      mockTxCall,
      mockPaymentsCall,
    };
  }

  test('defaults HORIZON_REQUEST_TIMEOUT_MS to 8000ms and wires Horizon httpClient.defaults.timeout', () => {
    delete process.env.HORIZON_REQUEST_TIMEOUT_MS;
    delete process.env.CB_TIMEOUT_MS;

    const { service, serverCtorSpy, loggerInfoSpy } = loadServiceWithMocks();

    expect(service.DEFAULT_HORIZON_REQUEST_TIMEOUT_MS).toBe(8000);
    expect(service.HORIZON_REQUEST_TIMEOUT_MS).toBe(8000);
    expect(service.BREAKER_TIMEOUT).toBe(10000);
    expect(serverCtorSpy).toHaveBeenCalledWith(
      service.HORIZON_BASE,
      expect.objectContaining({ timeout: 8000 }),
    );
    expect(service.horizon.httpClient.defaults.timeout).toBe(8000);
    expect(loggerInfoSpy).toHaveBeenCalledWith('Horizon request timeout: 8000ms');

    service.horizonHttpAgent.destroy();
    service.horizonHttpsAgent.destroy();
  });

  test('honors HORIZON_REQUEST_TIMEOUT_MS env override and scales default BREAKER_TIMEOUT when needed', () => {
    process.env.HORIZON_REQUEST_TIMEOUT_MS = '12000';
    delete process.env.CB_TIMEOUT_MS;

    const { service } = loadServiceWithMocks();

    expect(service.HORIZON_REQUEST_TIMEOUT_MS).toBe(12000);
    expect(service.horizon.httpClient.defaults.timeout).toBe(12000);
    expect(service.BREAKER_TIMEOUT).toBe(13000);

    service.horizonHttpAgent.destroy();
    service.horizonHttpsAgent.destroy();
  });

  test('respects explicit CB_TIMEOUT_MS even when HORIZON_REQUEST_TIMEOUT_MS is set', () => {
    process.env.HORIZON_REQUEST_TIMEOUT_MS = '4000';
    process.env.CB_TIMEOUT_MS = '6500';

    const { service } = loadServiceWithMocks();

    expect(service.HORIZON_REQUEST_TIMEOUT_MS).toBe(4000);
    expect(service.BREAKER_TIMEOUT).toBe(6500);

    service.horizonHttpAgent.destroy();
    service.horizonHttpsAgent.destroy();
  });

  test.each(['', '0', '-100', 'abc', '3.5', 'Infinity', null, undefined])(
    'falls back to default timeout for invalid HORIZON_REQUEST_TIMEOUT_MS (%p)',
    (invalidValue) => {
      if (invalidValue === undefined || invalidValue === null) {
        delete process.env.HORIZON_REQUEST_TIMEOUT_MS;
      } else {
        process.env.HORIZON_REQUEST_TIMEOUT_MS = invalidValue;
      }

      const { service } = loadServiceWithMocks();

      expect(service.resolveHorizonRequestTimeoutMs(invalidValue)).toBe(8000);
      expect(service.HORIZON_REQUEST_TIMEOUT_MS).toBe(8000);
      expect(service.horizon.httpClient.defaults.timeout).toBe(8000);

      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
    },
  );

  test('rejects hanging standard Horizon calls with HorizonTimeoutError and logs warning', async () => {
    process.env.HORIZON_REQUEST_TIMEOUT_MS = '30';
    process.env.CB_TIMEOUT_MS = '5000';

    const neverSettles = () => new Promise(() => {});
    const { service, loggerWarnSpy, mockLoadAccount, mockTxCall, mockPaymentsCall } =
      loadServiceWithMocks({
        loadAccountImpl: neverSettles,
        txCallImpl: neverSettles,
        paymentsCallImpl: neverSettles,
      });

    try {
      await expect(service.loadAccount('GABC')).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        isTimeout: true,
        operation: 'loadAccount',
        timeoutMs: 30,
      });
      expect(mockLoadAccount).toHaveBeenCalledTimes(1);

      await expect(service.fetchTransaction('tx123')).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        operation: 'fetchTransaction',
        timeoutMs: 30,
      });
      expect(mockTxCall).toHaveBeenCalledTimes(1);

      await expect(service.fetchPaymentsForTransaction('tx123')).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        operation: 'fetchPaymentsForTransaction',
      });

      await expect(
        service.fetchPaymentsForAccount({ address: 'GABC', limit: 10, order: 'desc' }),
      ).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        operation: 'fetchPaymentsForAccount',
      });

      await expect(
        service.fetchFirstPaymentsPage({ address: 'GABC', order: 'desc', pageSize: 50 }),
      ).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        operation: 'fetchFirstPaymentsPage',
      });

      expect(mockPaymentsCall).toHaveBeenCalledTimes(3);
      expect(loggerWarnSpy).toHaveBeenCalled();
    } finally {
      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
    }
  });

  test('enforces timeout on paginated page.next() via wrapPageWithBreaker and supports per-call override', async () => {
    process.env.HORIZON_REQUEST_TIMEOUT_MS = '5000';

    const { service } = loadServiceWithMocks();

    try {
      const hangingPage = {
        records: [{ id: '1' }],
        next: jest.fn(() => new Promise(() => {})),
      };
      const wrapped = service.wrapPageWithBreaker(hangingPage, { timeoutMs: 25 });

      await expect(wrapped.next()).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        operation: 'paymentsPage.next',
        timeoutMs: 25,
      });
      expect(hangingPage.next).toHaveBeenCalledTimes(1);
    } finally {
      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
    }
  });

  test('repeated Horizon timeouts trip the circuit breaker (EOPENBREAKER)', async () => {
    process.env.HORIZON_REQUEST_TIMEOUT_MS = '20';
    process.env.CB_THRESHOLD = '2';
    process.env.CB_TIMEOUT_MS = '5000';
    process.env.CB_RESET_TIMEOUT_MS = '60000';

    const { service, mockLoadAccount } = loadServiceWithMocks({
      loadAccountImpl: () => new Promise(() => {}),
    });

    try {
      for (let i = 0; i < 2; i += 1) {
        await expect(service.loadAccount('GABC')).rejects.toThrow(/timed out/i);
      }

      const callsBeforeOpen = mockLoadAccount.mock.calls.length;
      await expect(service.loadAccount('GABC')).rejects.toMatchObject({
        code: 'EOPENBREAKER',
      });
      expect(mockLoadAccount.mock.calls.length).toBe(callsBeforeOpen);
    } finally {
      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
    }
  });

  test('isHorizonTimeoutError classifies HorizonTimeoutError and Axios/Node timeout codes', () => {
    const { service } = loadServiceWithMocks();

    try {
      expect(service.isHorizonTimeoutError(new service.HorizonTimeoutError('loadAccount', 100))).toBe(true);
      expect(service.isHorizonTimeoutError({ code: 'ECONNABORTED' })).toBe(true);
      expect(service.isHorizonTimeoutError({ code: 'ETIMEDOUT' })).toBe(true);
      expect(service.isHorizonTimeoutError({ code: 'EHORIZONTIMEOUT' })).toBe(true);
      expect(service.isHorizonTimeoutError(new Error('other'))).toBe(false);
      expect(service.isHorizonTimeoutError(null)).toBe(false);
    } finally {
      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
    }
  });

  test('times out a slow local HTTP request using the configured HORIZON_REQUEST_TIMEOUT_MS', async () => {
    const pendingResponses = [];
    const server = http.createServer((req, res) => {
      pendingResponses.push(res);
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    process.env.HORIZON_REQUEST_TIMEOUT_MS = '60';
    process.env.CB_TIMEOUT_MS = '5000';

    let activeReq;
    const { service } = loadServiceWithMocks({
      loadAccountImpl: () =>
        new Promise((resolve, reject) => {
          activeReq = http.get(
            { hostname: '127.0.0.1', port, path: '/accounts/GABC', agent: service.horizonHttpAgent },
            (res) => {
              res.resume();
              res.on('end', () => resolve({ id: 'GABC' }));
            },
          );
          activeReq.on('error', reject);
        }),
    });

    try {
      expect(service.horizon.httpClient.defaults.timeout).toBe(60);
      const startedAt = Date.now();
      await expect(service.loadAccount('GABC')).rejects.toMatchObject({
        name: 'HorizonTimeoutError',
        code: 'EHORIZONTIMEOUT',
        timeoutMs: 60,
      });
      expect(Date.now() - startedAt).toBeLessThan(2000);
    } finally {
      if (activeReq) activeReq.destroy();
      service.horizonHttpAgent.destroy();
      service.horizonHttpsAgent.destroy();
      for (const res of pendingResponses) {
        res.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
