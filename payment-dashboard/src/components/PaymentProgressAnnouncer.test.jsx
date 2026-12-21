// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import PaymentProgressAnnouncer, { PROGRESS_MESSAGES } from './PaymentProgressAnnouncer';

afterEach(cleanup);

describe('PaymentProgressAnnouncer', () => {
  it('is an always-mounted polite live region, empty at first', () => {
    render(<PaymentProgressAnnouncer isProcessing={false} />);
    const region = screen.getByTestId('payment-progress-announcer');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('');
  });

  it('announces start and finish', () => {
    const { rerender } = render(<PaymentProgressAnnouncer isProcessing={false} />);
    rerender(<PaymentProgressAnnouncer isProcessing={true} />);
    expect(screen.getByRole('status').textContent).toBe(PROGRESS_MESSAGES.started);
    rerender(<PaymentProgressAnnouncer isProcessing={false} />);
    expect(screen.getByRole('status').textContent).toBe(PROGRESS_MESSAGES.finished);
  });

  it('does not announce finish if processing never started', () => {
    const { rerender } = render(<PaymentProgressAnnouncer isProcessing={false} />);
    rerender(<PaymentProgressAnnouncer isProcessing={false} />);
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
