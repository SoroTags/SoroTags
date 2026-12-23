import { useState } from 'react';
import { API_BASE } from '../views/shared';
import CopyButton from './CopyButton';

/**
 * Default promote call. Assumes the authenticated endpoint added by upstream
 * PR #349: POST /aliases/:username/primary with { signature, signerAddress }.
 */
export async function promoteAliasToPrimary(username, auth = {}, fetchImpl = fetch) {
  const response = await fetchImpl(`${API_BASE}/aliases/${encodeURIComponent(username)}/primary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(auth),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error || data?.message || `Request failed (${response.status}).`);
  }
  return data;
}

/**
 * @param {{ tags: Array<{username: string, isPrimary?: boolean}>,
 *   onPromote?: (username: string) => Promise<any>,
 *   onChanged?: (username: string) => void }} props
 */
export default function PrimaryTagSelector({ tags, onPromote = promoteAliasToPrimary, onChanged }) {
  const current = tags.find((t) => t.isPrimary)?.username ?? '';
  const [selected, setSelected] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!tags || tags.length < 2) return null;

  const handleSave = async () => {
    if (busy || !selected || selected === current) return;
    setBusy(true);
    setError('');
    try {
      await onPromote(selected);
      onChanged?.(selected);
    } catch (err) {
      setError(err?.message || 'Could not change primary tag.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Primary tag">
      <label htmlFor="primary-tag-select">Primary tag</label>
      <select id="primary-tag-select" value={selected} onChange={(e) => setSelected(e.target.value)}>
        {tags.map((t) => (
          <option key={t.username} value={t.username}>{t.username}</option>
        ))}
      </select>
      <button type="button" onClick={handleSave} aria-disabled={busy || selected === current}>
        {busy ? 'Saving...' : 'Set as primary'}
      </button>
      {selected && (
        <CopyButton
          value={selected}
          label={`Copy ${selected}`}
          copiedLabel="Copied"
          aria-label={`Copy tag ${selected}`}
        />
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
