// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import AnalyticsDataTable, { buildAnalyticsRows } from './AnalyticsDataTable';

afterEach(cleanup);

describe('AnalyticsDataTable', () => {
  it('renders a row per metric with formatted values', () => {
    render(<AnalyticsDataTable metrics={{ routingVolume: 12.345, avgConfirmation: 5, successRate: 99.94 }} />);
    expect(screen.getByRole('table', { hidden: true })).toBeTruthy();
    expect(screen.getByText('12.35', { exact: true })).toBeTruthy();
    expect(screen.getByText('5.00')).toBeTruthy();
    expect(screen.getByText('99.9')).toBeTruthy();
  });

  it('uses -- for missing or non-finite values', () => {
    const rows = buildAnalyticsRows({ routingVolume: null, avgConfirmation: NaN, successRate: undefined });
    expect(rows.map((r) => r.value)).toEqual(['--', '--', '--']);
  });

  it('renders nothing when there was a load error', () => {
    const { container } = render(<AnalyticsDataTable metrics={{}} loadError="boom" />);
    expect(container.firstChild).toBeNull();
  });
});
