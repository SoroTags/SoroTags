// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import LatencyGauge from './LatencyGauge';

describe('LatencyGauge', () => {
  let observer;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    observer?.disconnect();
    cleanup();
    vi.useRealTimers();
  });

  const renderGauge = () => {
    const { container, rerender } = render(<LatencyGauge latency={50} status="healthy" />);
    const gauge = container.querySelector('.latency-gauge');

    observer = new MutationObserver(() => {});
    // Only the label text is observed, so each gauge update is one record.
    observer.observe(gauge, { characterData: true, childList: true, subtree: true });

    return {
      gauge,
      update: (latency, status = 'healthy') =>
        rerender(<LatencyGauge latency={latency} status={status} />),
      takeUpdates: () => observer.takeRecords().length,
    };
  };

  const advance = (ms) => act(() => {
    vi.advanceTimersByTime(ms);
  });

  it('updates once, with the latest value, after a burst of latency changes', () => {
    const { gauge, update, takeUpdates } = renderGauge();

    for (const latency of [120, 250, 380, 510]) {
      update(latency);
      advance(50);
    }
    // 50ms have passed since the last change; stop just short of 300ms.
    advance(249);
    expect(takeUpdates()).toBe(0);
    expect(gauge.textContent).toBe('50ms');

    advance(1);
    expect(takeUpdates()).toBe(1);
    expect(gauge.textContent).toBe('510ms');
    expect(gauge.classList.contains('poor')).toBe(true);

    advance(1000);
    expect(takeUpdates()).toBe(0);
  });

  it('applies a latency and status change together', () => {
    const { gauge, update, takeUpdates } = renderGauge();

    update(null, 'unhealthy');
    advance(300);

    expect(takeUpdates()).toBe(1);
    expect(gauge.textContent).toBe('Offline');
    expect(gauge.getAttribute('aria-label')).toBe('API connection offline');
  });
});
