import { useMemo, useState } from 'react';

export const DEFAULT_HISTORY_FILTERS = { status: 'all', from: '', to: '', memo: '' };

const startOfDay = (value) => new Date(`${value}T00:00:00`);
const endOfDay = (value) => new Date(`${value}T23:59:59.999`);

export const PAYMENT_STATES = ['submitted', 'confirmed', 'failed'];

const STATE_ALIASES = {
  submitted: 'submitted',
  pending: 'submitted',
  confirmed: 'confirmed',
  success: 'confirmed',
  succeeded: 'confirmed',
  failed: 'failed',
  error: 'failed',
  rejected: 'failed',
};

/**
 * Normalizes a raw payment status (e.g. "Success", "pending", "FAILED")
 * into one of "submitted" | "confirmed" | "failed". Unknown or missing
 * values are returned as "submitted" so in-flight payments are never
 * reported as settled.
 */
export function normalizePaymentState(status) {
  if (typeof status !== 'string') return 'submitted';
  const key = status.trim().toLowerCase();
  return STATE_ALIASES[key] ?? 'submitted';
}

/**
 * Pure filter. Status is "all" | "submitted" | "confirmed" | "failed";
 * from/to are inclusive YYYY-MM-DD strings. Rows with an invalid date are
 * excluded whenever a date bound is set. Raw entry statuses are normalized
 * before comparison. Memo is a case-insensitive substring match against the
 * entry's memo; entries without a memo are excluded whenever a memo filter
 * is set.
 */
export function filterHistory(entries, filters = DEFAULT_HISTORY_FILTERS) {
  const { status = 'all', from = '', to = '', memo = '' } = filters;
  const fromDate = from ? startOfDay(from) : null;
  const toDate = to ? endOfDay(to) : null;
  const memoQuery = typeof memo === 'string' ? memo.trim().toLowerCase() : '';
  return entries.filter((entry) => {
    if (status !== 'all' && normalizePaymentState(entry.status) !== status) return false;
    if (memoQuery) {
      const entryMemo = typeof entry.memo === 'string' ? entry.memo.toLowerCase() : '';
      if (!entryMemo.includes(memoQuery)) return false;
    }
    if (fromDate || toDate) {
      const time = new Date(entry.createdAt);
      if (Number.isNaN(time.getTime())) return false;
      if (fromDate && time < fromDate) return false;
      if (toDate && time > toDate) return false;
    }
    return true;
  });
}

export function hasActiveFilters(filters) {
  const memo = typeof filters.memo === 'string' ? filters.memo.trim() : '';
  return (
    filters.status !== 'all' ||
    Boolean(filters.from) ||
    Boolean(filters.to) ||
    Boolean(memo)
  );
}

/** True when the from date is after the to date. */
export function isInvalidRange(filters) {
  return Boolean(filters.from && filters.to && filters.from > filters.to);
}

/** "firstUse" = nothing loaded at all, "filteredEmpty" = filters hid everything. */
export function getEmptyKind(allEntries, filteredEntries) {
  if (allEntries.length === 0) return 'firstUse';
  if (filteredEntries.length === 0) return 'filteredEmpty';
  return null;
}

export function useHistoryFilters(history) {
  const [filters, setFilters] = useState(DEFAULT_HISTORY_FILTERS);
  const rows = useMemo(
    () => (isInvalidRange(filters) ? [] : filterHistory(history, filters)),
    [history, filters],
  );
  return {
    filters,
    setFilters,
    rows,
    total: history.length,
    reset: () => setFilters(DEFAULT_HISTORY_FILTERS),
  };
}
