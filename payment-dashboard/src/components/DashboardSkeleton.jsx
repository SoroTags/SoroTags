import './DashboardSkeleton.css';

/**
 * Placeholder shown while the dashboard's initial data is loading. Its blocks
 * mirror the sections rendered by views/Dashboard.jsx (header, balance,
 * payment form, receive), so keep the two in step.
 */
export default function DashboardSkeleton() {
  return (
    <div className="dashboard" role="status" aria-busy="true">
      <span className="sr-only">Loading dashboard...</span>
      <div className="dashboard-header" aria-hidden="true">
        <span className="skeleton-block skeleton-pill" />
        <span className="skeleton-block skeleton-pill" />
        <span className="skeleton-block skeleton-control" />
      </div>
      <div className="balance-panel" aria-hidden="true">
        <div className="balance-header">
          <span className="skeleton-block skeleton-label" />
          <span className="skeleton-block skeleton-control" />
        </div>
        <span className="skeleton-block skeleton-value" />
        <span className="skeleton-block skeleton-control" />
      </div>
      <div className="payment-form" aria-hidden="true">
        <span className="skeleton-block skeleton-label" />
        <span className="skeleton-block skeleton-control" />
        <span className="skeleton-block skeleton-label" />
        <span className="skeleton-block skeleton-control" />
        <span className="skeleton-block skeleton-control" />
      </div>
      <div className="receive-panel" aria-hidden="true">
        <span className="skeleton-block skeleton-heading" />
        <span className="skeleton-block skeleton-line" />
        <span className="skeleton-block skeleton-line" />
      </div>
    </div>
  );
}
