// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import DashboardSkeleton from './DashboardSkeleton';

describe('DashboardSkeleton', () => {
  afterEach(cleanup);

  it('matches the snapshot', () => {
    const { container } = render(<DashboardSkeleton />);

    expect(container.firstChild).toMatchInlineSnapshot(`
      <div
        aria-busy="true"
        class="dashboard"
        role="status"
      >
        <span
          class="sr-only"
        >
          Loading dashboard...
        </span>
        <div
          aria-hidden="true"
          class="dashboard-header"
        >
          <span
            class="skeleton-block skeleton-pill"
          />
          <span
            class="skeleton-block skeleton-pill"
          />
          <span
            class="skeleton-block skeleton-control"
          />
        </div>
        <div
          aria-hidden="true"
          class="balance-panel"
        >
          <div
            class="balance-header"
          >
            <span
              class="skeleton-block skeleton-label"
            />
            <span
              class="skeleton-block skeleton-control"
            />
          </div>
          <span
            class="skeleton-block skeleton-value"
          />
          <span
            class="skeleton-block skeleton-control"
          />
        </div>
        <div
          aria-hidden="true"
          class="payment-form"
        >
          <span
            class="skeleton-block skeleton-label"
          />
          <span
            class="skeleton-block skeleton-control"
          />
          <span
            class="skeleton-block skeleton-label"
          />
          <span
            class="skeleton-block skeleton-control"
          />
          <span
            class="skeleton-block skeleton-control"
          />
        </div>
        <div
          aria-hidden="true"
          class="receive-panel"
        >
          <span
            class="skeleton-block skeleton-heading"
          />
          <span
            class="skeleton-block skeleton-line"
          />
          <span
            class="skeleton-block skeleton-line"
          />
        </div>
      </div>
    `);
  });
});
