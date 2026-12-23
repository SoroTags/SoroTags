import { useMemo, useState } from 'react';

export const DEFAULT_HISTORY_FILTERS = { status: 'all', from: '', to: '' };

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
 * before comparison.
 */
export function filterHistory(entries, filters = DEFAULT_HISTORY_FILTERS) {
  const { status = 'all', from = '', to = '' } = filters;
  const fromDate = from ? startOfDay(from) : null;
  const toDate = to ? endOfDay(to) : null;
  return entries.filter((entry) => {
    if (status !== 'all' && normalizePaymentState(entry.status) !== status) return false;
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
  return filters.status !== 'all' || Boolean(filters.from) || Boolean(filters.to);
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
