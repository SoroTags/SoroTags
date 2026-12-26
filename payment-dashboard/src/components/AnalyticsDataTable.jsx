/**
 * Builds the accessible table rows for the analytics metrics.
 * @param {{routingVolume: number|null, avgConfirmation: number|null, successRate: number|null}} metrics
 * @returns {{label: string, value: string, unit: string, window: string}[]}
 */
export function buildAnalyticsRows(metrics) {
  const fmt = (v, digits) => (v === null || v === undefined || !Number.isFinite(v) ? '--' : v.toFixed(digits));
  return [
    { label: 'Flow volume', value: fmt(metrics?.routingVolume, 2), unit: 'XLM', window: 'Last 1h' },
    { label: 'Avg confirmation', value: fmt(metrics?.avgConfirmation, 2), unit: 'sec', window: 'Network' },
    { label: 'Routing reliability', value: fmt(metrics?.successRate, 1), unit: 'percent', window: 'Last 1h' },
  ];
}

/**
 * Text alternative to the analytics metric cards, as a collapsible data table
 * so screen reader and keyboard users can read exact values.
 * @param {{ metrics: object, loadError?: string|null }} props
 */
function AnalyticsDataTable({ metrics, loadError }) {
  if (loadError) return null;
  const rows = buildAnalyticsRows(metrics);
  return (
    <details className="card reveal analytics-data-table">
      <summary>View analytics as a table</summary>
      <table>
        <caption>Analytics metrics</caption>
        <thead>
          <tr>
            <th scope="col">Metric</th>
            <th scope="col">Value</th>
            <th scope="col">Unit</th>
            <th scope="col">Period</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td>{row.value}</td>
              <td>{row.unit}</td>
              <td>{row.window}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

export default AnalyticsDataTable;
