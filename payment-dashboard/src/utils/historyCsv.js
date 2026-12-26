const HEADERS = ['id', 'timestamp', 'direction', 'counterparty', 'amount', 'asset', 'status', 'type', 'transactionHash', 'memo'];

const PAYMENT_STATUSES = ['submitted', 'confirmed', 'failed'];

const STATUS_ALIASES = {
  submitted: 'submitted',
  pending: 'submitted',
  processing: 'submitted',
  in_progress: 'submitted',
  initiated: 'submitted',
  confirmed: 'confirmed',
  complete: 'confirmed',
  completed: 'confirmed',
  success: 'confirmed',
  succeeded: 'confirmed',
  settled: 'confirmed',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  rejected: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
  expired: 'failed',
};

/** Normalize a raw backend payment status to 'submitted', 'confirmed', or 'failed'. */
export function normalizePaymentStatus(status) {
  if (status === null || status === undefined) return '';
  const key = String(status).trim().toLowerCase();
  if (!key) return '';
  if (PAYMENT_STATUSES.includes(key)) return key;
  return STATUS_ALIASES[key] ?? key;
}

/** Quote a cell and neutralise spreadsheet formula injection. */
export function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text) || text.startsWith("'")) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Build CSV text from history rows. Timestamps and amounts stay machine readable. */
export function buildHistoryCsv(entries) {
  const lines = entries.map((e) =>
    [
      e.id,
      e.createdAt,
      e.direction,
      e.counterparty,
      e.amount,
      e.asset,
      normalizePaymentStatus(e.status),
      e.type,
      e.transactionHash,
      e.memo,
    ]
      .map(csvCell)
      .join(','),
  );
  return [HEADERS.join(','), ...lines].join('\r\n') + '\r\n';
}

export function downloadHistoryCsv(entries, filename = 'transaction-history.csv') {
  const blob = new Blob([buildHistoryCsv(entries)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}