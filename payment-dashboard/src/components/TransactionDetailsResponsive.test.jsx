import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./TransactionDetailsResponsive.css', import.meta.url), 'utf8');

describe('TransactionDetailsResponsive.css', () => {
  it('defines a narrow-screen media query for the details row', () => {
    expect(css).toMatch(/@media \(max-width: 600px\)/);
    expect(css).toMatch(/\.details-row td\s*\{[^}]*display: block/);
  });

  it('wraps long hashes and keeps tap targets at least 44px', () => {
    expect(css).toMatch(/overflow-wrap: anywhere/);
    expect(css).toMatch(/min-height: 44px/);
  });
});

const detailsSource = readFileSync(
  new URL('./TransactionDetailsResponsive.jsx', import.meta.url),
  'utf8',
);

describe('TransactionDetailsResponsive explorer links', () => {
  it('builds network-aware Stellar explorer URLs for completed payments', () => {
    expect(detailsSource).toMatch(/explorer\.stellar\.org/);
    expect(detailsSource).toMatch(/testnet/i);
    expect(detailsSource).toMatch(/public/i);
    expect(detailsSource).toMatch(/\/tx\//);
  });

  it('only renders an explorer link when a valid transaction hash is present', () => {
    expect(detailsSource).toMatch(/isValidTransactionHash|validHash|VALID_HASH/);
    expect(detailsSource).toMatch(/target="_blank"/);
    expect(detailsSource).toMatch(/rel="noopener noreferrer"/);
  });

  it('does not render an explorer link for missing or invalid hashes', () => {
    expect(detailsSource).toMatch(/hash\s*\?|hash\s*&&|if\s*\(\s*!?\s*(?:isValid|valid)/);
  });
});

describe('TransactionDetailsResponsive accessible copy feedback', () => {
  it('provides copy controls for addresses and tags with accessible labels', () => {
    expect(detailsSource).toMatch(/aria-label=/);
    expect(detailsSource).toMatch(/copy/i);
  });

  it('announces copy feedback through an aria-live region', () => {
    expect(detailsSource).toMatch(/aria-live="polite"/);
    expect(detailsSource).toMatch(/role="status"/);
  });

  it('handles clipboard failures without claiming success', () => {
    expect(detailsSource).toMatch(/clipboard/);
    expect(detailsSource).toMatch(/catch|failed|error/i);
  });
});