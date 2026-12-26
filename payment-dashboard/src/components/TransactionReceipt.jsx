import React from 'react';

const STATUS_LABELS = {
  completed: 'Completed',
  pending: 'Pending',
  failed: 'Failed',
  cancelled: 'Cancelled',
  canceled: 'Cancelled',
};

function formatAmount(amount) {
  if (amount === null || amount === undefined || amount === '') {
    return '—';
  }
  const numeric = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(numeric)) {
    return String(amount);
  }
  return numeric.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 7,
  });
}

function formatTimestamp(timestamp) {
  if (timestamp === null || timestamp === undefined || timestamp === '') {
    return '—';
  }
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return String(timestamp);
  }
  return date.toLocaleString();
}

function truncateHash(hash) {
  if (typeof hash !== 'string' || hash.length === 0) {
    return '—';
  }
  if (hash.length <= 16) {
    return hash;
  }
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

function getCounterparty(transaction) {
  if (!transaction || typeof transaction !== 'object') {
    return '—';
  }
  const candidate =
    transaction.recipient ??
    transaction.counterparty ??
    transaction.to ??
    transaction.destination ??
    transaction.address;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate;
  }
  if (candidate && typeof candidate === 'object') {
    const nested = candidate.address ?? candidate.name ?? candidate.label;
    if (typeof nested === 'string' && nested.trim().length > 0) {
      return nested;
    }
  }
  return '—';
}

function getStatus(transaction) {
  if (!transaction || typeof transaction !== 'object') {
    return 'unknown';
  }
  const raw = transaction.status;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return 'unknown';
  }
  return raw.trim().toLowerCase();
}

export default function TransactionReceipt({ transaction, className = '' }) {
  const tx = transaction && typeof transaction === 'object' ? transaction : {};

  const hash = typeof tx.hash === 'string' && tx.hash.trim().length > 0 ? tx.hash : null;
  const amount = tx.amount;
  const asset = typeof tx.asset === 'string' && tx.asset.trim().length > 0 ? tx.asset : null;
  const counterparty = getCounterparty(tx);
  const timestamp = tx.timestamp ?? tx.createdAt ?? tx.date ?? null;
  const status = getStatus(tx);
  const statusLabel = STATUS_LABELS[status] ?? (status === 'unknown' ? 'Unknown' : status);

  return (
    <section
      className={`transaction-receipt ${className}`.trim()}
      aria-label="Transaction receipt"
      data-testid="transaction-receipt"
    >
      <header className="transaction-receipt__header">
        <h2 className="transaction-receipt__title">Transaction Receipt</h2>
        <span
          className={`transaction-receipt__status transaction-receipt__status--${status}`}
          aria-label="Transaction status"
          data-testid="transaction-receipt-status"
        >
          {statusLabel}
        </span>
      </header>

      <dl className="transaction-receipt__details">
        <div className="transaction-receipt__row">
          <dt>Transaction Hash</dt>
          <dd
            aria-label="Transaction hash"
            data-testid="transaction-receipt-hash"
            title={hash ?? undefined}
          >
            {hash ? truncateHash(hash) : '—'}
          </dd>
        </div>

        <div className="transaction-receipt__row">
          <dt>Amount</dt>
          <dd aria-label="Transaction amount" data-testid="transaction-receipt-amount">
            {formatAmount(amount)}
            {asset ? ` ${asset}` : ''}
          </dd>
        </div>

        <div className="transaction-receipt__row">
          <dt>Asset</dt>
          <dd aria-label="Transaction asset" data-testid="transaction-receipt-asset">
            {asset ?? '—'}
          </dd>
        </div>

        <div className="transaction-receipt__row">
          <dt>Recipient</dt>
          <dd
            aria-label="Transaction recipient"
            data-testid="transaction-receipt-recipient"
          >
            {counterparty}
          </dd>
        </div>

        <div className="transaction-receipt__row">
          <dt>Timestamp</dt>
          <dd
            aria-label="Transaction timestamp"
            data-testid="transaction-receipt-timestamp"
          >
            {formatTimestamp(timestamp)}
          </dd>
        </div>
      </dl>
    </section>
  );
}