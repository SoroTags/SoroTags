import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import TransactionReceipt from './TransactionReceipt';

const baseTransaction = {
  id: 'tx-1234567890',
  hash: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
  status: 'completed',
  amount: '125.50',
  asset: 'XLM',
  fee: '0.0000100',
  memo: 'Payment for invoice #42',
  createdAt: '2024-01-15T10:30:00.000Z',
  completedAt: '2024-01-15T10:30:05.000Z',
  sourceAccount: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
  destinationAccount: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
  ledger: 12345678,
  explorerUrl: 'https://stellar.expert/explorer/public/tx/a1b2c3d4',
};

describe('TransactionReceipt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-15T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('successful rendering', () => {
    it('renders all receipt fields for a complete transaction', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      expect(screen.getByText('tx-1234567890')).toBeInTheDocument();
      expect(screen.getByText(baseTransaction.hash)).toBeInTheDocument();
      expect(screen.getByText(/completed/i)).toBeInTheDocument();
      expect(screen.getByText(/125\.50/)).toBeInTheDocument();
      expect(screen.getByText('XLM')).toBeInTheDocument();
      expect(screen.getByText(/0\.0000100/)).toBeInTheDocument();
      expect(screen.getByText('Payment for invoice #42')).toBeInTheDocument();
      expect(screen.getByText(baseTransaction.sourceAccount)).toBeInTheDocument();
      expect(screen.getByText(baseTransaction.destinationAccount)).toBeInTheDocument();
      expect(screen.getByText(/12,?345,?678/)).toBeInTheDocument();
    });

    it('renders a link to the block explorer when explorerUrl is provided', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      const link = screen.getByRole('link', { name: /explorer|view/i });
      expect(link).toHaveAttribute('href', baseTransaction.explorerUrl);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    });

    it('formats the created and completed timestamps', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      const created = screen.getByText(/2024-01-15/);
      expect(created).toBeInTheDocument();
      expect(screen.getAllByText(/2024-01-15/).length).toBeGreaterThanOrEqual(1);
    });

    it('renders a status badge with the correct status', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      const badge = screen.getByTestId('receipt-status');
      expect(badge).toHaveTextContent(/completed/i);
    });

    it('renders a heading identifying the receipt', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      expect(
        screen.getByRole('heading', { name: /transaction receipt/i })
      ).toBeInTheDocument();
    });

    it('renders a copy button for the transaction hash', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      const copyButton = screen.getByRole('button', { name: /copy.*hash/i });
      expect(copyButton).toBeInTheDocument();
    });
  });

  describe('missing or partial transaction data', () => {
    it('renders a graceful empty state when transaction is null', () => {
      render(<TransactionReceipt transaction={null} />);

      expect(screen.getByText(/no transaction/i)).toBeInTheDocument();
      expect(screen.queryByTestId('receipt-status')).not.toBeInTheDocument();
    });

    it('renders a graceful empty state when transaction is undefined', () => {
      render(<TransactionReceipt transaction={undefined} />);

      expect(screen.getByText(/no transaction/i)).toBeInTheDocument();
    });

    it('renders a graceful empty state when transaction is an empty object', () => {
      render(<TransactionReceipt transaction={{}} />);

      expect(screen.getByText(/no transaction/i)).toBeInTheDocument();
    });

    it('renders placeholders for missing optional fields', () => {
      const partial = {
        id: 'tx-partial',
        status: 'pending',
        amount: '10.00',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.getByText('tx-partial')).toBeInTheDocument();
      expect(screen.getByText(/10\.00/)).toBeInTheDocument();
      expect(screen.getByText('XLM')).toBeInTheDocument();

      const placeholders = screen.getAllByText('—');
      expect(placeholders.length).toBeGreaterThan(0);
    });

    it('does not render an explorer link when explorerUrl is missing', () => {
      const partial = {
        id: 'tx-no-explorer',
        status: 'completed',
        amount: '5.00',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });

    it('handles a missing memo without crashing', () => {
      const partial = {
        id: 'tx-no-memo',
        status: 'completed',
        amount: '5.00',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.getByText('tx-no-memo')).toBeInTheDocument();
      expect(screen.queryByText(/memo/i)).toBeInTheDocument();
    });

    it('handles a missing hash without crashing', () => {
      const partial = {
        id: 'tx-no-hash',
        status: 'completed',
        amount: '5.00',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.getByText('tx-no-hash')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /copy.*hash/i })).not.toBeInTheDocument();
    });

    it('handles a missing amount without rendering NaN', () => {
      const partial = {
        id: 'tx-no-amount',
        status: 'completed',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
      expect(screen.getByText('tx-no-amount')).toBeInTheDocument();
    });

    it('handles a missing status without crashing', () => {
      const partial = {
        id: 'tx-no-status',
        amount: '5.00',
        asset: 'XLM',
      };

      render(<TransactionReceipt transaction={partial} />);

      expect(screen.getByText('tx-no-status')).toBeInTheDocument();
      expect(screen.queryByTestId('receipt-status')).not.toBeInTheDocument();
    });

    it('handles a failed transaction status', () => {
      const failed = {
        ...baseTransaction,
        status: 'failed',
      };

      render(<TransactionReceipt transaction={failed} />);

      const badge = screen.getByTestId('receipt-status');
      expect(badge).toHaveTextContent(/failed/i);
    });

    it('handles a pending transaction without a completedAt timestamp', () => {
      const pending = {
        ...baseTransaction,
        status: 'pending',
        completedAt: undefined,
      };

      render(<TransactionReceipt transaction={pending} />);

      expect(screen.getByText('tx-1234567890')).toBeInTheDocument();
      expect(screen.getByTestId('receipt-status')).toHaveTextContent(/pending/i);
    });

    it('renders within a labelled region for accessibility', () => {
      render(<TransactionReceipt transaction={baseTransaction} />);

      const region = screen.getByRole('region', { name: /transaction receipt/i });
      expect(region).toBeInTheDocument();
      expect(within(region).getByText('tx-1234567890')).toBeInTheDocument();
    });
  });
});