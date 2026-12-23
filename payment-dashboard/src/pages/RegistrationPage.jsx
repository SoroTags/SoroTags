import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { register } from '../api/client';
import CopyButton from '../components/CopyButton';
import StatusBadge from '../components/StatusBadge';

const STATUS = {
  IDLE: 'idle',
  SUBMITTED: 'submitted',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
};

function normalizeStatus(raw) {
  const value = String(raw || '').toLowerCase();
  if (value === 'confirmed' || value === 'success' || value === 'succeeded') {
    return STATUS.CONFIRMED;
  }
  if (value === 'failed' || value === 'error' || value === 'rejected') {
    return STATUS.FAILED;
  }
  if (value === 'submitted' || value === 'pending' || value === 'processing') {
    return STATUS.SUBMITTED;
  }
  return STATUS.IDLE;
}

export default function RegistrationPage() {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState(STATUS.IDLE);
  const [registeredAddress, setRegisteredAddress] = useState(null);

  async function handleSubmit(event) {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setError(null);
    setStatus(STATUS.SUBMITTED);
    setRegisteredAddress(null);
    try {
      const result = await register({ username });
      const address = result?.address || result?.username || username;
      setRegisteredAddress(address || null);
      setStatus(normalizeStatus(result?.status || STATUS.CONFIRMED));
      navigate('/dashboard');
    } catch (err) {
      setError(err?.message || 'Registration failed. Please try again.');
      setStatus(STATUS.FAILED);
      setSubmitting(false);
    }
  }

  return (
    <div className="registration-page">
      <h1>Register</h1>
      <form onSubmit={handleSubmit}>
        <label htmlFor="username">Username</label>
        <input
          id="username"
          name="username"
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          disabled={submitting}
          required
        />
        {username && (
          <CopyButton value={username} label="Copy username" />
        )}
        {status !== STATUS.IDLE && (
          <StatusBadge status={status} />
        )}
        {registeredAddress && (
          <div className="registered-address">
            <span>{registeredAddress}</span>
            <CopyButton value={registeredAddress} label="Copy address" />
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={submitting} aria-busy={submitting ? 'true' : 'false'}>
          {submitting ? 'Registering…' : 'Register'}
        </button>
      </form>
    </div>
  );
}