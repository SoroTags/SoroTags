import { useEffect, useRef } from 'react';

/**
 * Confirmation step shown after the form is valid and before the wallet is
 * asked to authorize. Nothing is signed until the user presses Confirm.
 */
export default function PaymentReviewStep({ recipient, amount, asset, memo, onConfirm, onCancel }) {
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
        if (e.key === 'Escape') onCancel();
      }}
    >
      <h2>Review payment</h2>
      <dl>
        <dt>Recipient</dt>
        <dd data-testid="review-recipient">{recipient}</dd>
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
      <button type="button" onClick={onCancel}>Edit</button>
      <button type="button" ref={confirmRef} onClick={onConfirm}>
        Confirm and authorize
      </button>
    </div>
  );
}