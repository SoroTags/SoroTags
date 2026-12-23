import { 
  StellarWalletsKit, 
  WalletNetwork,
  FreighterModule, 
  xBullModule,
  AlbedoModule,
  LobstrModule
} from '@creit.tech/stellar-wallets-kit';
import { useEffect, useRef, useState } from 'react';

export const CONTRACT_ID = 'CDNQ7OMHIFOLZHOKWQLOGDW7CF3DRMKXJC6OULNGNBWF4O4NO2NEIGER';
export const TREASURY_ADDRESS = 'GAAFWEZKDYPXLTQGKQ3F23TXWYQUDAYTDW7P7VUQSVJFW2GWC4Y6LWST';
export const TOKEN_ADDRESS = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const API_BASE =
  import.meta.env.VITE_API_BASE || 'https://stellar-tags.onrender.com';
export const DEFAULT_FEDERATION_DOMAIN = 'localhost';
export const HORIZON_BASE = 'https://horizon-testnet.stellar.org';
export const ANALYTICS_WINDOW_MS = 60 * 60 * 1000;

/**
 * Explorer base URLs keyed by the network name the dashboard can be pointed at.
 * Unknown networks deliberately have no entry so callers can fall back to
 * plain text instead of linking to the wrong explorer.
 */
export const EXPLORER_BASES = {
  testnet: 'https://stellar.expert/explorer/testnet',
  mainnet: 'https://stellar.expert/explorer/public',
  public: 'https://stellar.expert/explorer/public',
  futurenet: 'https://stellar.expert/explorer/futurenet',
};

const TX_HASH_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * Builds a Stellar explorer link for a completed transaction.
 *
 * Returns `null` when the network is unknown or the hash is missing/invalid so
 * callers can render the hash as plain text rather than a broken link.
 *
 * @param {string | null | undefined} hash
 * @param {string | null | undefined} [network]
 * @returns {string | null}
 */
export const buildExplorerTxUrl = (hash, network = 'testnet') => {
  if (typeof hash !== 'string') {
    return null;
  }

  const normalizedHash = hash.trim();
  if (!TX_HASH_PATTERN.test(normalizedHash)) {
    return null;
  }

  const key = typeof network === 'string' ? network.trim().toLowerCase() : '';
  const base = EXPLORER_BASES[key];
  if (!base) {
    return null;
  }

  return `${base}/tx/${normalizedHash}`;
};

/**
 * Canonical payment states surfaced by the dashboard.
 *
 * @typedef {'submitted' | 'confirmed' | 'failed'} PaymentStatus
 */

const PAYMENT_STATUS_ALIASES = {
  submitted: 'submitted',
  pending: 'submitted',
  processing: 'submitted',
  in_progress: 'submitted',
  inprogress: 'submitted',
  confirming: 'submitted',
  sent: 'submitted',
  broadcast: 'submitted',
  confirmed: 'confirmed',
  success: 'confirmed',
  succeeded: 'confirmed',
  complete: 'confirmed',
  completed: 'confirmed',
  settled: 'confirmed',
  failed: 'failed',
  failure: 'failed',
  error: 'failed',
  rejected: 'failed',
  declined: 'failed',
  cancelled: 'failed',
  canceled: 'failed',
  expired: 'failed',
};

/**
 * Normalizes backend/API statuses and local submission state into one of
 * `submitted`, `confirmed`, or `failed`.
 *
 * Unknown or missing values fall back to `submitted`, which is the safest
 * state to show: it never claims a payment settled and never tells the user a
 * payment failed when it may still be in flight.
 *
 * @param {unknown} status
 * @returns {PaymentStatus}
 */
export const normalizePaymentStatus = (status) => {
  if (typeof status !== 'string') {
    return 'submitted';
  }

  const key = status.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return PAYMENT_STATUS_ALIASES[key] || 'submitted';
};

/**
 * Copies text to the clipboard, using the async Clipboard API when available
 * and falling back to a hidden textarea + `execCommand('copy')` otherwise.
 *
 * Resolves with `true` on success and rejects with an `Error` when no copy
 * mechanism is available or the copy is refused, so callers can show a
 * failure message instead of silently doing nothing.
 *
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export const copyToClipboard = async (text) => {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (!value) {
    throw new Error('Nothing to copy.');
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to the legacy path below.
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    throw new Error('Clipboard is not available in this environment.');
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-1000px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const copied =
      typeof document.execCommand === 'function' &&
      document.execCommand('copy');
    if (!copied) {
      throw new Error('Copy command was rejected.');
    }
    return true;
  } finally {
    document.body.removeChild(textarea);
  }
};
export const ANALYTICS_PAGE_LIMIT = 200;
export const ANALYTICS_MAX_PAGES = 5;
export const ANALYTICS_REFRESH_MS = 60 * 1000;
export const NAV_STORAGE_KEY = 'stellar-nav-open';

let stellarSdkPromise;
export const loadStellarSdk = () => {
  if (!stellarSdkPromise) {
    stellarSdkPromise = import('@stellar/stellar-sdk');
  }
  return stellarSdkPromise;
};

export const normalizeNameTag = (value) => {
  const trimmed = value.trim();
  if (!trimmed) {
    return '';
  }

  return trimmed.includes('*')
    ? trimmed
    : `${trimmed}*${DEFAULT_FEDERATION_DOMAIN}`;
};

/**
 * @typedef {{ address?: string, tag?: string, error?: string }} ResolveRecipientResult
 */

/**
 * @param {string} inputValue
 * @returns {Promise<ResolveRecipientResult>}
 */
export const resolveRecipient = async (inputValue) => {
  const trimmed = inputValue.trim();
  if (!trimmed) {
    return { error: 'Please enter a username or wallet address.' };
  }

  const { StrKey } = await loadStellarSdk();
  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    return { address: trimmed };
  }

  const normalizedTag = normalizeNameTag(trimmed);
  return { tag: normalizedTag };
};

/**
 * Pulls a displayable message out of an API error body.
 *
 * The API answers `{ success: false, error: { code, message, details } }`. The
 * flat `error`/`detail`/`message` fallbacks cover responses that do not come
 * from the platform's error handler, such as a proxy or CDN error page.
 *
 * @param {unknown} data
 * @param {string} fallback
 * @returns {string}
 */
export const apiErrorMessage = (data, fallback) => {
  if (data && typeof data === 'object') {
    const { error } = data;
    if (error && typeof error === 'object' && error.message) {
      return error.message;
    }
    if (typeof error === 'string' && error) {
      return error;
    }
    if (typeof data.detail === 'string' && data.detail) {
      return data.detail;
    }
    if (typeof data.message === 'string' && data.message) {
      return data.message;
    }
  }
  return fallback;
};

/**
 * Field-level validation issues, when the error carries them.
 *
 * @param {unknown} data
 * @returns {unknown[]}
 */
export const apiErrorDetails = (data) => {
  const details =
    data && typeof data === 'object' && 'error' in data
      ? /** @type {{ error?: { details?: unknown } }} */ (data).error?.details
      : undefined;
  return Array.isArray(details) ? details : [];
};

export const formatUsername = (value) => {
  if (!value) {
    return '';
  }

  return value.split('*')[0];
};

export const formatShortAddress = (value) => {
  if (!value) {
    return '';
  }

  if (value.length < 10) {
    return value;
  }

  return `${value.substring(0, 4)}...${value.substring(52)}`;
};

/**
 * @returns {[boolean, import('react').Dispatch<import('react').SetStateAction<boolean>>]}
 */
export const useNavState = () => {
  const [isNavOpen, setIsNavOpen] = useState(() => {
    const stored = sessionStorage.getItem(NAV_STORAGE_KEY);
    if (stored === 'true' || stored === 'false') {
      return stored === 'true';
    }

    return window.matchMedia('(min-width: 769px)').matches;
  });

  useEffect(() => {
    const mediaQuery = window.matchMedia('(max-width: 768px)');
    /** @param {MediaQueryListEvent} event */
    const syncNav = (event) => {
      if (event.matches) {
        setIsNavOpen(false);
      }
    };

    if (mediaQuery.addEventListener) {
      mediaQuery.addEventListener('change', syncNav);
      return () => mediaQuery.removeEventListener('change', syncNav);
    }

    // @ts-expect-error - legacy MediaQueryList API for older browsers
    mediaQuery.addListener(syncNav);
    // @ts-expect-error - legacy MediaQueryList API for older browsers
    return () => mediaQuery.removeListener(syncNav);
  }, []);

  useEffect(() => {
    sessionStorage.setItem(NAV_STORAGE_KEY, String(isNavOpen));
  }, [isNavOpen]);

  return [isNavOpen, setIsNavOpen];
};

/**
 * @typedef {{
 *   menuRef: import('react').RefObject<HTMLDivElement | null>,
 *   triggerRef: import('react').RefObject<HTMLButtonElement | null>,
 *   isOpen: boolean,
 *   setIsOpen: import('react').Dispatch<import('react').SetStateAction<boolean>>
 * }} WalletMenuState
 */

/**
 * @returns {WalletMenuState}
 */
export const useWalletMenu = () => {
  const menuRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const triggerRef = useRef(/** @type {HTMLButtonElement | null} */ (null));
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    /** @param {MouseEvent} event */
    const handleClickOutside = (event) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Escape closes the open menu and hands focus back to its trigger so
  // keyboard users are not left on a button that has just been removed.
  useEffect(() => {
    if (!isOpen) return;

    /** @param {KeyboardEvent} event */
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen]);

  return { menuRef, triggerRef, isOpen, setIsOpen };
};

// Initialize the multi-wallet kit with strictly V1 syntax
/** @type {import('@creit.tech/stellar-wallets-kit').StellarWalletsKit} */
export const walletKit = new StellarWalletsKit({
  network: WalletNetwork.TESTNET, 
  selectedWalletId: 'freighter',
  modules: [
    new FreighterModule(),
    new xBullModule(),
    new AlbedoModule(),
    new LobstrModule()
  ],
});