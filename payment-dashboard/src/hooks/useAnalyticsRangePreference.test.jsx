// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useAnalyticsRangePreference, rangeStorageKey } from './useAnalyticsRangePreference';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useAnalyticsRangePreference', () => {
  it('defaults to 1h', () => {
    const { result } = renderHook(() => useAnalyticsRangePreference('GA'));
    expect(result.current.rangeId).toBe('1h');
    expect(result.current.rangeMs).toBe(3600000);
  });

  it('persists the choice per address', () => {
    const { result, rerender } = renderHook(({ a }) => useAnalyticsRangePreference(a), {
      initialProps: { a: 'GA' },
    });
    act(() => result.current.setRange('24h'));
    expect(localStorage.getItem(rangeStorageKey('GA'))).toBe('24h');
    rerender({ a: 'GB' });
    expect(result.current.rangeId).toBe('1h');
    rerender({ a: 'GA' });
    expect(result.current.rangeId).toBe('24h');
  });

  it('ignores invalid stored and invalid set values', () => {
    localStorage.setItem(rangeStorageKey('GA'), 'bogus');
    const { result } = renderHook(() => useAnalyticsRangePreference('GA'));
    expect(result.current.rangeId).toBe('1h');
    act(() => result.current.setRange('nope'));
    expect(result.current.rangeId).toBe('1h');
  });

  it('survives storage throwing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const { result } = renderHook(() => useAnalyticsRangePreference('GA'));
    act(() => result.current.setRange('6h'));
    expect(result.current.rangeId).toBe('6h');
  });
});
