import { useCallback, useEffect, useRef, useState } from 'react';

const DEFAULT_RESET_MS = 2000;

/**
 * Accessible copy-to-clipboard button.
 *
 * - Copies `value` to the clipboard when activated.
 * - Shows a transient visible "Copied" confirmation.
 * - Announces success/failure through a polite aria-live status region.
 * - Keeps a stable accessible name via `aria-label` (defaults to "Copy address").
 * - Handles clipboard rejection with an error message.
 * - Resets state after a timeout without moving or breaking keyboard focus.
 */
export default function CopyButton({
  value,
  label = 'Copy address',
  copiedLabel = 'Copied',
  errorLabel = 'Copy failed',
  resetMs = DEFAULT_RESET_MS,
  className = '',
  disabled = false,
  onCopy,
  onError,
}) {
  const [status, setStatus] = useState('idle'); // 'idle' | 'copied' | 'error'
  const timeoutRef = useRef(null);
  const mountedRef = useRef(true);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const scheduleReset = useCallback(() => {
    clearTimer();
    timeoutRef.current = setTimeout(() => {
      timeoutRef.current = null;
      if (mountedRef.current) {
        setStatus('idle');
      }
    }, resetMs);
  }, [clearTimer, resetMs]);

  const handleCopy = useCallback(async () => {
    if (disabled) return;

    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        throw new Error('Clipboard API unavailable');
      }

      await navigator.clipboard.writeText(String(value ?? ''));

      if (!mountedRef.current) return;
      setStatus('copied');
      scheduleReset();
      if (typeof onCopy === 'function') {
        onCopy(value);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setStatus('error');
      scheduleReset();
      if (typeof onError === 'function') {
        onError(err);
      }
    }
  }, [disabled, value, scheduleReset, onCopy, onError]);

  const visibleText =
    status === 'copied' ? copiedLabel : status === 'error' ? errorLabel : null;

  const announcement =
    status === 'copied'
      ? `${copiedLabel}: ${label}`
      : status === 'error'
        ? errorLabel
        : '';

  return (
    <span className={`copy-button ${className}`.trim()}>
      <button
        type="button"
        className="copy-button__control"
        aria-label={label}
        disabled={disabled}
        onClick={handleCopy}
      >
        {visibleText ?? label}
      </button>
      <span
        className="copy-button__status"
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {announcement}
      </span>
    </span>
  );
}