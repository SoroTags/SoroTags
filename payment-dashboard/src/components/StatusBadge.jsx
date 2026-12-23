import React from 'react';

/**
 * Normalized payment states supported by StatusBadge.
 * Each state has distinct text, color, and icon so status is never
 * communicated by color alone (WCAG 1.4.1 Use of Color).
 */
export const PAYMENT_STATES = {
  submitted: {
    label: 'Submitted',
    description: 'Payment submitted, awaiting confirmation',
    color: '#b45309',
    background: '#fef3c7',
    icon: '⏳',
  },
  confirmed: {
    label: 'Confirmed',
    description: 'Payment confirmed on the network',
    color: '#15803d',
    background: '#dcfce7',
    icon: '✓',
  },
  failed: {
    label: 'Failed',
    description: 'Payment failed',
    color: '#b91c1c',
    background: '#fee2e2',
    icon: '✕',
  },
};

export const UNKNOWN_STATE = {
  label: 'Unknown',
  description: 'Payment status is unknown',
  color: '#374151',
  background: '#f3f4f6',
  icon: '?',
};

/**
 * Normalize a raw status value into one of the supported payment states.
 * Accepts common aliases and is case/whitespace tolerant.
 *
 * @param {string} status
 * @returns {'submitted' | 'confirmed' | 'failed' | null}
 */
export function normalizePaymentState(status) {
  if (typeof status !== 'string') {
    return null;
  }

  const normalized = status.trim().toLowerCase();

  switch (normalized) {
    case 'submitted':
    case 'pending':
    case 'processing':
      return 'submitted';
    case 'confirmed':
    case 'success':
    case 'succeeded':
    case 'complete':
    case 'completed':
      return 'confirmed';
    case 'failed':
    case 'failure':
    case 'error':
    case 'rejected':
      return 'failed';
    default:
      return null;
  }
}

/**
 * StatusBadge renders a payment status with distinct text, color, and icon.
 * Unknown or missing values fall back to a neutral "Unknown" badge.
 *
 * @param {object} props
 * @param {string} props.status - Raw or normalized payment status.
 * @param {string} [props.className] - Optional additional class names.
 */
export function StatusBadge({ status, className = '' }) {
  const normalized = normalizePaymentState(status);
  const config = normalized ? PAYMENT_STATES[normalized] : UNKNOWN_STATE;
  const stateKey = normalized || 'unknown';

  return (
    <span
      className={`status-badge status-badge--${stateKey}${className ? ` ${className}` : ''}`}
      data-status={stateKey}
      role="status"
      aria-label={`Payment status: ${config.label}. ${config.description}`}
      title={config.description}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '0.375rem',
        padding: '0.125rem 0.5rem',
        borderRadius: '9999px',
        fontSize: '0.75rem',
        fontWeight: 600,
        lineHeight: 1.5,
        color: config.color,
        backgroundColor: config.background,
        border: `1px solid ${config.color}`,
      }}
    >
      <span aria-hidden="true" className="status-badge__icon">
        {config.icon}
      </span>
      <span className="status-badge__label">{config.label}</span>
    </span>
  );
}

export default StatusBadge;