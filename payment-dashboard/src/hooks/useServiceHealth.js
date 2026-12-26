import { useCallback, useEffect, useState } from 'react';
import { API_BASE } from '../views/shared';

export const HEALTH_POLL_MS = 60 * 1000;
const COMPONENT_LABELS = { database: 'Database', redis: 'Redis', horizon: 'Horizon' };

/**
 * Derives which backend components are down from the /health payload
 * ({ database, redis, horizon }: 'up' | 'down' | 'not configured').
 * @param {object | null} body
 * @returns {string[]} labels of components reported "down"
 */
export function getDownComponents(body) {
  if (!body || typeof body !== 'object') return [];
  return Object.keys(COMPONENT_LABELS)
    .filter((key) => body[key] === 'down')
    .map((key) => COMPONENT_LABELS[key]);
}

/**
 * Polls the backend /health endpoint. The endpoint answers 503 with the same
 * JSON body when a component is down. Network failures while the browser is
 * offline are left to the offline banner and are not reported as degraded.
 */
export function useServiceHealth(intervalMs = HEALTH_POLL_MS) {
  const [down, setDown] = useState([]);
  const [unreachable, setUnreachable] = useState(false);

  const check = useCallback(async (signal) => {
    try {
      const response = await fetch(`${API_BASE}/health`, { signal, cache: 'no-store' });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      setUnreachable(false);
      setDown(getDownComponents(body));
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      setUnreachable(true);
      setDown([]);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    check(controller.signal);
    const id = setInterval(() => check(controller.signal), intervalMs);
    return () => {
      controller.abort();
      clearInterval(id);
    };
  }, [check, intervalMs]);

  return { down, unreachable, degraded: down.length > 0 || unreachable };
}
