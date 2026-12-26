import { useCallback, useEffect, useState } from 'react';

export const RANGE_OPTIONS = [
  { id: '15m', label: 'Last 15 minutes', ms: 15 * 60 * 1000 },
  { id: '1h', label: 'Last 1 hour', ms: 60 * 60 * 1000 },
  { id: '6h', label: 'Last 6 hours', ms: 6 * 60 * 60 * 1000 },
  { id: '24h', label: 'Last 24 hours', ms: 24 * 60 * 60 * 1000 },
];
export const DEFAULT_RANGE_ID = '1h';

/** localStorage key scoped to the connected wallet address ("anonymous" when none). */
export const rangeStorageKey = (address) => `stellar.analytics.range.${address || 'anonymous'}`;

const isValidId = (id) => RANGE_OPTIONS.some((o) => o.id === id);

function readRange(address) {
  try {
    const stored = localStorage.getItem(rangeStorageKey(address));
    return isValidId(stored) ? stored : DEFAULT_RANGE_ID;
  } catch {
    return DEFAULT_RANGE_ID;
  }
}

/**
 * Remembers the selected analytics range per wallet address. Invalid stored
 * values and unavailable storage fall back to the default range.
 * @param {string | null | undefined} address
 */
export function useAnalyticsRangePreference(address) {
  const [rangeId, setRangeId] = useState(() => readRange(address));

  useEffect(() => {
    setRangeId(readRange(address));
  }, [address]);

  const setRange = useCallback(
    (id) => {
      if (!isValidId(id)) return;
      setRangeId(id);
      try {
        localStorage.setItem(rangeStorageKey(address), id);
      } catch {
        // storage unavailable: preference lasts for this session only
      }
    },
    [address],
  );

  const rangeMs = RANGE_OPTIONS.find((o) => o.id === rangeId).ms;
  return { rangeId, rangeMs, setRange };
}
