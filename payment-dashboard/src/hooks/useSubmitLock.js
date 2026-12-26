import { useCallback, useRef } from 'react';

/**
 * Generate a new idempotency key for a payment submission attempt.
 * Uses the platform crypto API when available and falls back to a
 * time + random based identifier otherwise.
 * @returns {string}
 */
function createIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const random = Math.random().toString(36).slice(2, 10);
  return `idem-${Date.now().toString(36)}-${random}`;
}

/**
 * Synchronous in-flight lock with idempotency-key lifecycle management.
 *
 * State flags update asynchronously, so a fast double click can fire two
 * submits before `isProcessing` renders; a ref closes that window.
 *
 * The hook also exposes a stable idempotency key for the current submission
 * attempt. The key is created lazily on first access, reused across retries
 * of the same attempt, and rotated only after a confirmed success or an
 * explicit reset. This lets a retried request be deduplicated by the server
 * while still allowing a genuinely new payment to use a fresh key.
 *
 * @returns {{
 *   run: (fn: () => any) => Promise<any>,
 *   isLocked: () => boolean,
 *   getKey: () => string,
 *   resetKey: () => string,
 *   rotateKey: () => string,
 * }}
 */
export function useSubmitLock() {
  const lockedRef = useRef(false);
  const keyRef = useRef(null);

  const run = useCallback(async (fn) => {
    if (lockedRef.current) return undefined;
    lockedRef.current = true;
    try {
      return await fn();
    } finally {
      lockedRef.current = false;
    }
  }, []);

  const isLocked = useCallback(() => lockedRef.current, []);

  /**
   * Return the idempotency key for the current attempt, creating one if
   * none exists yet. Repeated calls within the same attempt return the
   * same key so retries are deduplicated.
   * @returns {string}
   */
  const getKey = useCallback(() => {
    if (keyRef.current === null) {
      keyRef.current = createIdempotencyKey();
    }
    return keyRef.current;
  }, []);

  /**
   * Clear the current key so the next attempt generates a fresh one.
   * Call after a confirmed success or when the user explicitly starts over.
   * @returns {string} the newly generated key
   */
  const resetKey = useCallback(() => {
    keyRef.current = createIdempotencyKey();
    return keyRef.current;
  }, []);

  /**
   * Alias for {@link resetKey}: rotate to a new key after a confirmed
   * success so a subsequent payment cannot reuse the previous key.
   * @returns {string} the newly generated key
   */
  const rotateKey = resetKey;

  return { run, isLocked, getKey, resetKey, rotateKey };
}