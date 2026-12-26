import { useEffect, useRef, useState } from 'react';
import './PaymentProgressAnnouncer.css';

export const PROGRESS_MESSAGES = {
  started: 'Payment in progress. Please wait.',
  finished: 'Payment processing finished.',
};

/**
 * Visually hidden polite live region that announces asynchronous payment
 * progress transitions (started / finished) to screen readers. The final
 * success or error text is still announced by the dashboard status region.
 * @param {{ isProcessing: boolean }} props
 */
function PaymentProgressAnnouncer({ isProcessing }) {
  const [message, setMessage] = useState('');
  const previous = useRef(false);

  useEffect(() => {
    if (isProcessing && !previous.current) {
      setMessage(PROGRESS_MESSAGES.started);
    } else if (!isProcessing && previous.current) {
      setMessage(PROGRESS_MESSAGES.finished);
    }
    previous.current = isProcessing;
  }, [isProcessing]);

  return (
    <div
      className="sr-only-announcer"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="payment-progress-announcer"
    >
      {message}
    </div>
  );
}

export default PaymentProgressAnnouncer;
