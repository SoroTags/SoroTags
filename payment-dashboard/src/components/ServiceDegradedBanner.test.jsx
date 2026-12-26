// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import ServiceDegradedBanner from './ServiceDegradedBanner';
import { getDownComponents } from '../hooks/useServiceHealth';

vi.mock('../views/shared', () => ({ API_BASE: 'http://api.test' }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const stubFetch = (impl) => vi.stubGlobal('fetch', vi.fn(impl));

describe('getDownComponents', () => {
  it('lists only components reported down', () => {
    expect(getDownComponents({ database: 'up', redis: 'not configured', horizon: 'down' })).toEqual(['Horizon']);
    expect(getDownComponents(null)).toEqual([]);
  });
});

describe('ServiceDegradedBanner', () => {
  it('shows nothing when healthy', async () => {
    stubFetch(async () => ({ ok: true, json: async () => ({ database: 'up', redis: 'up', horizon: 'up' }) }));
    render(<ServiceDegradedBanner />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('names the unavailable component on a 503 body', async () => {
    stubFetch(async () => ({ ok: false, json: async () => ({ database: 'down', redis: 'up', horizon: 'up' }) }));
    render(<ServiceDegradedBanner />);
    expect((await screen.findByRole('status')).textContent).toContain('Database is currently unavailable');
  });

  it('reports unreachable service when fetch rejects while online', async () => {
    stubFetch(async () => {
      throw new TypeError('network');
    });
    render(<ServiceDegradedBanner />);
    expect((await screen.findByRole('status')).textContent).toContain('cannot be reached');
  });
});
