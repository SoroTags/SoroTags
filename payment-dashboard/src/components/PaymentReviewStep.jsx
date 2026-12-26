import { useEffect, useRef } from 'react';
import CopyButton from './CopyButton';

/**
 * Confirmation step shown after the form is valid and before the wallet is
 * asked to authorize. Nothing is signed until the user presses Confirm.
 *
 * The recipient address/tag can be copied with accessible feedback, and the
 * confirm action is disabled while a submission is in flight so the wallet is
 * never asked to authorize the same payment twice.
 */
export default function PaymentReviewStep({
  recipient,
  amount,
  asset,
  memo,
  onConfirm,
  onCancel,
  submitting = false,
}) {
  const confirmRef = useRef(null);
  useEffect(() => {
    confirmRef.current?.focus();
  }, []);

  const hasMemo = typeof memo === 'string' && memo.trim() !== '';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Review payment"
      className="payment-review"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !submitting) onCancel();
      }}
    >
      <h2>Review payment</h2>
      <dl>
        <dt>Recipient</dt>
        <dd data-testid="review-recipient">
          <span>{recipient}</span>
          <CopyButton value={recipient} label="Copy recipient address" />
        </dd>
        <dt>Asset</dt>
        <dd data-testid="review-asset">{asset}</dd>
        <dt>Amount</dt>
        <dd data-testid="review-amount">{amount}</dd>
        {hasMemo && (
          <>
            <dt>Memo</dt>
            <dd data-testid="review-memo">{memo}</dd>
          </>
        )}
      </dl>
      <p>Your wallet will ask you to authorize this payment next.</p>
      <button type="button" onClick={onCancel} disabled={submitting}>
        Edit
      </button>
      <button
        type="button"
        ref={confirmRef}
        onClick={onConfirm}
        disabled={submitting}
        aria-busy={submitting}
      >
        {submitting ? 'Submitting…' : 'Confirm and authorize'}
      </button>
    </div>
  );
}