import { useSyncExternalStore } from 'react';

/**
 * Tiny localStorage-backed preference store usable from React.
 * Storage access is guarded so private mode or blocked storage never throws.
 *
 * @param {string} key
 * @param {(raw: string | null) => string} normalize Maps a raw stored value to a valid value.
 */
export function createPrefStore(key, normalize) {
  const listeners = new Set();
  let value = normalize(read());

  function read() {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  return {
    get: () => value,
    set(next) {
      value = normalize(next);
      try {
        window.localStorage.setItem(key, value);
      } catch {
        /* keep the in-memory value */
      }
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    useValue() {
      return useSyncExternalStore(this.subscribe, this.get);
    },
  };
}

/**
 * Safely read and parse a JSON value from localStorage.
 * Returns `fallback` when storage is unavailable, the key is missing,
 * or the stored value is corrupt / not valid JSON.
 *
 * @param {string} key
 * @param {*} fallback
 */
export function readJson(key, fallback = null) {
  let raw;
  try {
    raw = window.localStorage.getItem(key);
  } catch {
    return fallback;
  }
  if (raw == null) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

/**
 * Safely serialize and write a JSON value to localStorage.
 * Returns true when the write succeeded, false otherwise (e.g. blocked storage
 * or a value that cannot be serialized). Never throws.
 *
 * @param {string} key
 * @param {*} value
 */
export function writeJson(key, value) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (serialized === undefined) return false;
  try {
    window.localStorage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely remove a key from localStorage. Never throws.
 *
 * @param {string} key
 */
export function removeStored(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * Create a localStorage-backed store for structured JSON values, usable from React.
 * Reads are guarded and corrupt or partial JSON falls back to `normalize(fallback)`.
 * Writes are guarded; the in-memory value is always updated even if persistence fails.
 *
 * @param {string} key
 * @param {*} fallback Value used when nothing valid is stored.
 * @param {(value: *) => *} [normalize] Maps a parsed value to a valid value.
 */
export function createJsonStore(key, fallback = null, normalize = (value) => value) {
  const listeners = new Set();
  let value = normalize(readJson(key, fallback));

  return {
    get: () => value,
    set(next) {
      value = normalize(next);
      writeJson(key, value);
      listeners.forEach((listener) => listener());
    },
    clear() {
      value = normalize(fallback);
      removeStored(key);
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    useValue() {
      return useSyncExternalStore(this.subscribe, this.get);
    },
  };
}