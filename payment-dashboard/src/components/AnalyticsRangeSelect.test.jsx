// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import AnalyticsRangeSelect from './AnalyticsRangeSelect';

afterEach(cleanup);

describe('AnalyticsRangeSelect', () => {
  it('shows the value and reports changes', () => {
    const onChange = vi.fn();
    render(<AnalyticsRangeSelect value="1h" onChange={onChange} />);
    const select = screen.getByLabelText('Range');
    expect(select.value).toBe('1h');
    fireEvent.change(select, { target: { value: '6h' } });
    expect(onChange).toHaveBeenCalledWith('6h');
  });
});
