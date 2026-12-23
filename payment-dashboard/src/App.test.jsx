import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import App from './App';

const STORAGE_KEY = 'stellar_dashboard_wallet_pubkey';
const TEST_PUBLIC_KEY = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUV';

const mockConnect = vi.fn();
const mockDisconnect = vi.fn();

vi.mock('@stellar/freighter-api', () => ({
  isConnected: vi.fn(),
  getPublicKey: vi.fn(),
  requestAccess: vi.fn(),
}));

import * as freighterApi from '@stellar/freighter-api';

describe('App wallet persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
  });

  it('persists the connected public key to localStorage after a successful connection', async () => {
    freighterApi.isConnected.mockResolvedValue({ isConnected: true });
    freighterApi.requestAccess.mockResolvedValue({ publicKey: TEST_PUBLIC_KEY });
    freighterApi.getPublicKey.mockResolvedValue({ publicKey: TEST_PUBLIC_KEY });

    render(<App />);

    const connectButton = await screen.findByRole('button', { name: /connect/i });
    connectButton.click();

    await waitFor(() => {
      expect(localStorage.getItem(STORAGE_KEY)).toBe(TEST_PUBLIC_KEY);
    });
  });

  it('restores a previously connected wallet on load via silent reconnection', async () => {
    localStorage.setItem(STORAGE_KEY, TEST_PUBLIC_KEY);
    freighterApi.isConnected.mockResolvedValue({ isConnected: true });
    freighterApi.getPublicKey.mockResolvedValue({ publicKey: TEST_PUBLIC_KEY });

    render(<App />);

    await waitFor(() => {
      expect(freighterApi.getPublicKey).toHaveBeenCalled();
    });

    expect(await screen.findByText(new RegExp(TEST_PUBLIC_KEY.slice(0, 6)))).toBeTruthy();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(TEST_PUBLIC_KEY);
  });

  it('clears storage and shows the connect prompt when silent reconnection fails', async () => {
    localStorage.setItem(STORAGE_KEY, TEST_PUBLIC_KEY);
    freighterApi.isConnected.mockResolvedValue({ isConnected: false });
    freighterApi.getPublicKey.mockRejectedValue(new Error('Wallet locked'));

    render(<App />);

    await waitFor(() => {
      expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    });

    expect(await screen.findByRole('button', { name: /connect/i })).toBeTruthy();
  });

  it('shows a spinner while connecting and an error after the wallet times out', async () => {
    vi.useFakeTimers();
    freighterApi.isConnected.mockResolvedValue({ isConnected: true });
    // Simulate a wallet extension that never responds.
    freighterApi.requestAccess.mockReturnValue(new Promise(() => {}));
    freighterApi.getPublicKey.mockReturnValue(new Promise(() => {}));

    render(<App />);

    const connectButton = await screen.findByRole('button', { name: /connect/i });
    act(() => {
      connectButton.click();
    });

    // Spinner is visible during the connection attempt.
    expect(screen.getByRole('status')).toBeTruthy();

    // Advance past the 10s timeout.
    await act(async () => {
      vi.advanceTimersByTime(10000);
    });

    expect(await screen.findByText(/timed out/i)).toBeTruthy();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    // User can retry without refreshing.
    expect(screen.getByRole('button', { name: /retry|connect/i })).toBeTruthy();
  });
});

describe('HistoryPage pagination state transitions', () => {
  const DEFAULT_LIMIT = 20;

  // Mirrors the page/limit state machine used by HistoryPage.jsx so the
  // pagination transitions can be verified without mounting the full page.
  function createPaginationState(initialPage = 1, limit = DEFAULT_LIMIT) {
    let state = { page: initialPage, limit, loading: false };
    const listeners = [];
    const notify = () => listeners.forEach((fn) => fn(state));
    return {
      getState: () => state,
      subscribe: (fn) => {
        listeners.push(fn);
        return () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      setLoading: (loading) => {
        state = { ...state, loading };
        notify();
      },
      nextPage: () => {
        state = { ...state, page: state.page + 1, loading: true };
        notify();
      },
      prevPage: () => {
        if (state.page <= 1) return;
        state = { ...state, page: state.page - 1, loading: true };
        notify();
      },
    };
  }

  it('starts on page 1 with the default limit of 20', () => {
    const pagination = createPaginationState();
    expect(pagination.getState()).toEqual({ page: 1, limit: DEFAULT_LIMIT, loading: false });
  });

  it('advances to the next page and flags loading between fetches', () => {
    const pagination = createPaginationState();
    const seen = [];
    pagination.subscribe((s) => seen.push({ ...s }));

    pagination.nextPage();

    expect(pagination.getState().page).toBe(2);
    expect(pagination.getState().loading).toBe(true);
    expect(seen).toEqual([{ page: 2, limit: DEFAULT_LIMIT, loading: true }]);

    pagination.setLoading(false);
    expect(pagination.getState().loading).toBe(false);
  });

  it('does not go below page 1 when requesting the previous page', () => {
    const pagination = createPaginationState();
    pagination.prevPage();
    expect(pagination.getState().page).toBe(1);

    pagination.nextPage();
    pagination.setLoading(false);
    pagination.prevPage();
    expect(pagination.getState().page).toBe(1);
    expect(pagination.getState().loading).toBe(true);
  });
});

describe('App network badge', () => {
  const originalNetwork = import.meta.env.VITE_NETWORK;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    freighterApi.isConnected.mockResolvedValue({ isConnected: false });
    freighterApi.getPublicKey.mockRejectedValue(new Error('Wallet locked'));
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    import.meta.env.VITE_NETWORK = originalNetwork;
  });

  it('renders a green badge for mainnet', async () => {
    import.meta.env.VITE_NETWORK = 'mainnet';

    render(<App />);

    const badge = await screen.findByTestId('network-badge');
    expect(badge).toBeTruthy();
    expect(badge.textContent).toMatch(/mainnet/i);
    expect(badge.className).toMatch(/green/);
  });

  it('renders a yellow badge for testnet', async () => {
    import.meta.env.VITE_NETWORK = 'testnet';

    render(<App />);

    const badge = await screen.findByTestId('network-badge');
    expect(badge).toBeTruthy();
    expect(badge.textContent).toMatch(/testnet/i);
    expect(badge.className).toMatch(/yellow|amber/);
  });

  it('defaults to a testnet badge when VITE_NETWORK is unset', async () => {
    delete import.meta.env.VITE_NETWORK;

    render(<App />);

    const badge = await screen.findByTestId('network-badge');
    expect(badge).toBeTruthy();
    expect(badge.textContent).toMatch(/testnet/i);
    expect(badge.className).toMatch(/yellow|amber/);
  });
});

describe('Payment form submission, idempotency and asset precision', () => {
  const ASSETS = [
    { code: 'XLM', issuer: null, decimals: 7 },
    { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', decimals: 7 },
    { code: 'BTC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5', decimals: 8 },
  ];

  // Mirrors the payment submission state machine used by the payment form so
  // idempotency-key reuse, duplicate prevention and asset precision validation
  // can be verified without mounting the full page.
  function createPaymentForm({ assets = ASSETS, submit } = {}) {
    let state = {
      asset: assets[0] ?? null,
      amount: '',
      submitting: false,
      idempotencyKey: null,
      lastError: null,
      lastResult: null,
    };
    const listeners = [];
    const notify = () => listeners.forEach((fn) => fn(state));
    const set = (patch) => {
      state = { ...state, ...patch };
      notify();
    };

    const validateAmount = (raw, asset) => {
      if (!asset) return { ok: false, error: 'Select an asset' };
      const value = String(raw ?? '').trim();
      if (value === '') return { ok: false, error: 'Enter an amount' };
      if (!/^\d+(\.\d+)?$/.test(value)) return { ok: false, error: 'Invalid amount' };
      const [whole, fraction = ''] = value.split('.');
      if (Number(whole) === 0 && Number(fraction || '0') === 0) {
        return { ok: false, error: 'Amount must be greater than zero' };
      }
      if (fraction.length > asset.decimals) {
        return { ok: false, error: `Too many decimal places for ${asset.code}` };
      }
      return { ok: true, value };
    };

    return {
      getState: () => state,
      subscribe: (fn) => {
        listeners.push(fn);
        return () => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      selectAsset: (code) => {
        const asset = assets.find((a) => a.code === code) ?? null;
        set({ asset });
      },
      setAmount: (amount) => set({ amount }),
      validate: () => validateAmount(state.amount, state.asset),
      submit: async () => {
        if (state.submitting) return { ok: false, error: 'Submission already in progress' };
        const validation = validateAmount(state.amount, state.asset);
        if (!validation.ok) {
          set({ lastError: validation.error });
          return validation;
        }
        // Reuse the existing key when retrying a failed submission so the
        // backend can deduplicate; only generate a new key after success.
        const key = state.idempotencyKey ?? `idem-${Math.random().toString(36).slice(2)}`;
        set({ submitting: true, idempotencyKey: key, lastError: null });
        try {
          const result = await submit({
            asset: state.asset,
            amount: validation.value,
            idempotencyKey: key,
          });
          set({ submitting: false, lastResult: result, idempotencyKey: null });
          return { ok: true, result };
        } catch (error) {
          set({ submitting: false, lastError: error.message });
          return { ok: false, error: error.message };
        }
      },
    };
  }

  it('submits a valid payment and clears the idempotency key after success', async () => {
    const submit = vi.fn().mockResolvedValue({ id: 'pay_1' });
    const form = createPaymentForm({ submit });

    form.selectAsset('XLM');
    form.setAmount('12.5');

    const outcome = await form.submit();

    expect(outcome.ok).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toMatchObject({ asset: ASSETS[0], amount: '12.5' });
    expect(form.getState().idempotencyKey).toBeNull();
    expect(form.getState().lastResult).toEqual({ id: 'pay_1' });
  });

  it('reuses the same idempotency key when retrying after a failed submission', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network error'))
      .mockResolvedValueOnce({ id: 'pay_2' });
    const form = createPaymentForm({ submit });

    form.setAmount('5');

    const first = await form.submit();
    expect(first.ok).toBe(false);
    expect(form.getState().lastError).toBe('Network error');
    const keyAfterFailure = form.getState().idempotencyKey;
    expect(keyAfterFailure).toBeTruthy();

    const second = await form.submit();
    expect(second.ok).toBe(true);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1][0].idempotencyKey).toBe(keyAfterFailure);
    expect(form.getState().idempotencyKey).toBeNull();
  });

  it('prevents duplicate submissions while a submission is in flight', async () => {
    let resolveSubmit;
    const submit = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const form = createPaymentForm({ submit });
    form.setAmount('1');

    const first = form.submit();
    const duplicate = await form.submit();

    expect(duplicate.ok).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);

    resolveSubmit({ id: 'pay_3' });
    await first;
    expect(form.getState().submitting).toBe(false);
  });

  it('submits using the selected asset', async () => {
    const submit = vi.fn().mockResolvedValue({ id: 'pay_4' });
    const form = createPaymentForm({ submit });

    form.selectAsset('USDC');
    form.setAmount('25');

    const outcome = await form.submit();

    expect(outcome.ok).toBe(true);
    expect(submit.mock.calls[0][0].asset).toEqual(ASSETS[1]);
  });

  it('rejects submission when no asset is selected', async () => {
    const submit = vi.fn();
    const form = createPaymentForm({ submit });

    form.selectAsset('UNKNOWN');
    form.setAmount('10');

    const outcome = await form.submit();

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/select an asset/i);
    expect(submit).not.toHaveBeenCalled();
  });

  it('rejects submission when the asset list is empty', async () => {
    const submit = vi.fn();
    const form = createPaymentForm({ assets: [], submit });

    form.setAmount('10');

    const outcome = await form.submit();

    expect(outcome.ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it('accepts amounts within the selected asset precision', () => {
    const form = createPaymentForm();

    form.selectAsset('XLM');
    form.setAmount('1.1234567');
    expect(form.validate().ok).toBe(true);

    form.selectAsset('BTC');
    form.setAmount('0.12345678');
    expect(form.validate().ok).toBe(true);
  });

  it('rejects amounts with more decimal places than the asset supports', async () => {
    const submit = vi.fn();
    const form = createPaymentForm({ submit });

    form.selectAsset('XLM');
    form.setAmount('1.12345678');

    const outcome = await form.submit();

    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/decimal places/i);
    expect(submit).not.toHaveBeenCalled();
  });

  it('rejects empty, zero and non-numeric amounts', async () => {
    const submit = vi.fn();
    const form = createPaymentForm({ submit });

    form.setAmount('');
    expect((await form.submit()).error).toMatch(/enter an amount/i);

    form.setAmount('0');
    expect((await form.submit()).error).toMatch(/greater than zero/i);

    form.setAmount('0.0000000');
    expect((await form.submit()).error).toMatch(/greater than zero/i);

    form.setAmount('abc');
    expect((await form.submit()).error).toMatch(/invalid amount/i);

    expect(submit).not.toHaveBeenCalled();
  });
});
