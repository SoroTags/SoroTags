import { useServiceHealth } from '../hooks/useServiceHealth';
import './ServiceDegradedBanner.css';

/** Banner shown when the backend reports a required component as unavailable. */
function ServiceDegradedBanner() {
  const { down, unreachable, degraded } = useServiceHealth();
  if (!degraded) return null;
  const detail = unreachable
    ? 'The payment service cannot be reached.'
    : `${down.join(', ')} ${down.length > 1 ? 'are' : 'is'} currently unavailable.`;
  return (
    <div className="service-degraded-banner" role="status" aria-live="polite">
      <strong>Service degraded.</strong> {detail} Some features may not work until it recovers.
    </div>
  );
}

export default ServiceDegradedBanner;
