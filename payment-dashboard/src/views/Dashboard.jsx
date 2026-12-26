import { useEffect, useMemo, useRef, useState } from 'react';
import freighterApi from '@stellar/freighter-api';
import toast from 'react-hot-toast';
import { Client as PaymentRouterClient, networks } from '@stellar-tags/payment-router';
import { useLatencyTracker } from '../useLatencyTracker';
import LatencyGauge from '../LatencyGauge';
import NetworkBadge from '../NetworkBadge';
import { useDebounce } from '../useDebounce';
import ScrollToTop from '../ScrollToTop';
import MobileNav from './MobileNav';
import RecentAddresses from '../components/RecentAddresses';
import WalletChangeConfirmDialog from '../components/WalletChangeConfirmDialog';
import { useWalletChangeGuard } from '../useWalletChangeGuard';
import { useRecentAddresses } from '../useRecentAddresses';
import { useSubmitLock } from '../hooks/useSubmitLock';
import PaymentReviewStep from '../components/PaymentReviewStep';
import FirstRunGuide from '../components/FirstRunGuide';
import TransactionReceipt from '../components/TransactionReceipt';
import { prefStore } from '../prefStore';
import PaymentProgressAnnouncer from '../components/PaymentProgressAnnouncer';
import CopyButton from '../components/CopyButton';
import StatusBadge from '../components/StatusBadge';
import {
  PAYMENT_STATUS,
  normalizePaymentStatus,
  isTerminalPaymentStatus,
} from '../paymentStatus';
import {
  API_BASE,
  NAV_STORAGE_KEY,
  TOKEN_ADDRESS,
  formatShortAddress,
  formatUsername,
  resolveRecipient,
  apiErrorMessage,
  useNavState,
  useWalletMenu,
} from './shared';

const DRAFT_STORAGE_KEY = 'stellar-tags:payment-draft';

/**
 * Read the persisted payment draft, tolerating corrupt or partial payloads.
 * @returns {{ recipient: string, amount: string, asset: string, memo: string }}
 */
function loadPaymentDraft() {
  const empty = { recipient: '', amount: '', asset: '', memo: '' };
  try {
    const raw = prefStore.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return empty;
    }
    return {
      recipient: typeof parsed.recipient === 'string' ? parsed.recipient : '',
      amount: typeof parsed.amount === 'string' ? parsed.amount : '',
      asset: typeof parsed.asset === 'string' ? parsed.asset : '',
      memo: typeof parsed.memo === 'string' ? parsed.memo : '',
    };
  } catch {
    return empty;
  }
}

/**
 * Persist the payment draft, or remove it when every field is empty.
 * @param {{ recipient: string, amount: string, asset: string, memo: string }} draft
 */
function savePaymentDraft(draft) {
  try {
    const hasContent = Boolean(
      draft.recipient.trim() || draft.amount.trim() || draft.asset.trim() || draft.memo.trim(),
    );
    if (!hasContent) {
      prefStore.removeItem(DRAFT_STORAGE_KEY);
      return;
    }
    prefStore.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // Storage may be unavailable (private mode, quota); drafts are best-effort.
  }
}

/** Remove any persisted payment draft. */
function clearPaymentDraft() {
  try {
    prefStore.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * @typedef {Object} DashboardProps
 * @property {string | null | undefined} [userPublicKey]
 * @property {() => Promise<{ ok: boolean, error?: string }>} onConnectWallet
 * @property {() => void} onDisconnectWallet
 * @property {string | number | null | undefined} [balance]
 * @property {boolean} [isRefreshing]
 * @property {string | null | undefined} [balanceError]
 * @property {() => void} onRefreshBalance
 * @property {() => void} onRegisterClick
 * @property {() => void} onAnalyticsClick
 * @property {() => void} onHistoryClick
 * @property {() => void} onHelpClick
 * @property {(state: string) => void} onRegistrationStateChange
 * @property {boolean} [canRegister]
 */

/**
 * @param {DashboardProps} props
 */
function Dashboard({
  userPublicKey,
  onConnectWallet,
  onDisconnectWallet,
  balance,
  isRefreshing,
  balanceError,
  onRefreshBalance,
  onRegisterClick,
  onAnalyticsClick,
  onHistoryClick,
  onHelpClick,
  onRegistrationStateChange,
  canRegister,
}) {
  const [isNavOpen, setIsNavOpen] = useNavState();
  const {
    menuRef,
    triggerRef: walletMenuTriggerRef,
    isOpen: isWalletMenuOpen,
    setIsOpen: setIsWalletMenuOpen,
  } = useWalletMenu();
  const closeNav = () => {
    sessionStorage.setItem(NAV_STORAGE_KEY, "false");
    setIsNavOpen(false);
  };
  const handleNav = (action) => {
    sessionStorage.setItem(NAV_STORAGE_KEY, 'false')
    setIsNavOpen(false)
    action()
  }
  const [initialDraft] = useState(loadPaymentDraft);
  const [nameTag, setNameTag] = useState(initialDraft.recipient)
  const [showRecent, setShowRecent] = useState(false);
  const { recentAddresses, saveAddress, clearAddresses } = useRecentAddresses();
  /** @type {import('react').RefObject<HTMLInputElement>} */
  const recipientRef = useRef(null);
  const debouncedNameTag = useDebounce(nameTag, 300)
  const [amount, setAmount] = useState(initialDraft.amount)
  const [asset, setAsset] = useState(initialDraft.asset)
  const [memo, setMemo] = useState(initialDraft.memo)
  const [receipt, setReceipt] = useState(null)
  const [isProcessing, setIsProcessing] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isReceiving, setIsReceiving] = useState(false)
  const [activeBalancePanel, setActiveBalancePanel] = useState('')
  const [showBalance, setShowBalance] = useState(true)
  const [receiveAddress, setReceiveAddress] = useState('')
  const [receiveTag, setReceiveTag] = useState('')
  const [receiveStatus, setReceiveStatus] = useState({
    text: '',
    color: '#1F2937',
    bgColor: '#F3F4F6',
  })
  const [status, setStatus] = useState({
    text: "",
    color: "#1F2937",
    bgColor: "#F3F4F6",
  });
  // Normalized payment lifecycle state: idle | submitted | confirmed | failed.
  const [paymentStatus, setPaymentStatus] = useState(PAYMENT_STATUS.IDLE);
  const [paymentStatusMessage, setPaymentStatusMessage] = useState('');
  const paymentStatusRef = useRef(PAYMENT_STATUS.IDLE);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  /**
   * Transition the payment lifecycle state. Terminal states (confirmed /
   * failed) are never overwritten by a stale in-flight update, which keeps
   * retries from producing duplicate or partial financial actions.
   * @param {string} nextStatus
   * @param {string} [message]
   */
  const updatePaymentStatus = (nextStatus, message = '') => {
    const normalized = normalizePaymentStatus(nextStatus);
    if (isTerminalPaymentStatus(paymentStatusRef.current) && !isTerminalPaymentStatus(normalized)) {
      return;
    }
    paymentStatusRef.current = normalized;
    if (isMountedRef.current) {
      setPaymentStatus(normalized);
      setPaymentStatusMessage(message);
    }
  };

  // Initialize latency tracker for real-time API monitoring
  const latencyTracker = useLatencyTracker(API_BASE);
  const submitLock = useSubmitLock();
  const [reviewOpen, setReviewOpen] = useState(false);

  // Derived state: recompute only when the wallet key changes.
  const walletLabel = useMemo(
    () =>
      userPublicKey
        ? `Connected: ${userPublicKey.substring(0, 5)}...${userPublicKey.substring(51)}`
        : "",
    [userPublicKey],
  );

  // Derived state: formatted balance display, recomputed only when the
  // underlying balance value changes.
  const formattedBalance = useMemo(() => {
    if (balance === null || balance === undefined || balance === '') {
      return '--';
    }
    const numericBalance = Number(balance);
    if (Number.isNaN(numericBalance)) {
      return String(balance);
    }
    return numericBalance.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 7,
    });
  }, [balance]);

  // Derived state: whether the wallet is currently connected.
  const isWalletConnected = useMemo(() => Boolean(userPublicKey), [userPublicKey]);

  // Derived state: short display form of the connected wallet address.
  const shortWalletAddress = useMemo(
    () => (userPublicKey ? formatShortAddress(userPublicKey) : ''),
    [userPublicKey],
  );

  // Derived state: whether the recipient input is a valid, non-empty value.
  const hasValidRecipient = useMemo(
    () => nameTag.trim().length > 0,
    [nameTag],
  );

  // Derived state: parsed numeric amount, recomputed only when amount changes.
  const parsedAmount = useMemo(() => {
    const value = parseFloat(amount);
    return Number.isNaN(value) ? 0 : value;
  }, [amount]);

  // Derived state: whether the entered amount is valid for submission.
  const hasValidAmount = useMemo(
    () => parsedAmount > 0,
    [parsedAmount],
  );

  // Derived state: whether the payment form can be submitted.
  const canSubmitPayment = useMemo(
    () => hasValidRecipient && hasValidAmount && !isSubmitting && !isProcessing,
    [hasValidRecipient, hasValidAmount, isSubmitting, isProcessing],
  );

  // Derived state: recent addresses list, recomputed only when it changes.
  const hasRecentAddresses = useMemo(
    () => recentAddresses.length > 0,
    [recentAddresses],
  );

  /**
   * @param {string} text
   * @param {string} color
   * @param {string} bgColor
   */
  const displayMessage = (text, color, bgColor) => {
    setStatus({ text, color, bgColor });
  };

  /**
   * @param {string} text
   * @param {string} color
   * @param {string} bgColor
   */
  const displayReceiveMessage = (text, color, bgColor) => {
    setReceiveStatus({ text, color, bgColor });
  };

  useEffect(() => {
    if (!userPublicKey) {
      Promise.resolve().then(() => onRegistrationStateChange("unknown"));
      return;
    }

    const loadReceiveDetails = async () => {
      setIsReceiving(true);
      displayReceiveMessage(
        "Loading your receive details...",
        "#1F2937",
        "#F3F4F6",
      );

      try {
        const response = await fetch(
          `${API_BASE}/lookup?address=${encodeURIComponent(userPublicKey)}`,
        );
        const rawBody = await response.text();
        const data = rawBody ? JSON.parse(rawBody) : null;

        if (response.ok && data) {
          setReceiveAddress(data.address);
          setReceiveTag(data.username);
          displayReceiveMessage(
            "Share your username or wallet address.",
            "#059669",
            "#D1FAE5",
          );
          onRegistrationStateChange("existing");
          return;
        }

        if (response.status === 404) {
          setReceiveAddress(userPublicKey);
          setReceiveTag("");
          displayReceiveMessage(
            "No username found. Register to claim one.",
            "#D97706",
            "#FEF3C7",
          );
          // Change "new" to "skipped" to break the infinite redirect loop
          onRegistrationStateChange("skipped"); 
          return;
        }

        throw new Error(apiErrorMessage(data, `Backend error (${response.status}).`))
      } catch (error){
        setReceiveAddress(userPublicKey)
        setReceiveTag('')
        displayReceiveMessage(
          error instanceof Error ? error.message : 'Unable to load receive details.',
          '#DC2626',
          '#FEE2E2',
        )
        onRegistrationStateChange('unknown')
      } finally {
        setIsReceiving(false);
      }
    };

    loadReceiveDetails();
  }, [userPublicKey, onRegistrationStateChange]);

  useEffect(() => {
    recipientRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!debouncedNameTag || !userPublicKey) {
      return;
    }

    const searchRecipient = async () => {
      try {
        const resolved = await resolveRecipient(debouncedNameTag);
        if (resolved.error) {
          return;
        }

        if (resolved.address) {
          return;
        }

        if (resolved.tag) {
          const response = await fetch(
            `${API_BASE}/federation?q=${encodeURIComponent(resolved.tag)}&type=name`,
          );
          const data = response.ok ? await response.json() : null;
          if (!data?.account_id) {
            return;
          }
        }
      } catch  {
        // Silently fail on search errors during typing
      }
    };

    searchRecipient();
  }, [debouncedNameTag, userPublicKey]);

  const hasPaymentDraft = useMemo(
    () => Boolean(nameTag.trim() || amount.trim() || asset.trim() || memo.trim()),
    [nameTag, amount, asset, memo],
  );

  // Persist the in-progress payment draft so it survives a reload.
  useEffect(() => {
    savePaymentDraft({ recipient: nameTag, amount, asset, memo });
  }, [nameTag, amount, asset, memo]);

  const walletGuard = useWalletChangeGuard({ hasDraft: hasPaymentDraft });

  const handleDisconnect = async () => {
    setIsWalletMenuOpen(false);
    walletMenuTriggerRef.current?.focus();
    const result = (await walletGuard.request('disconnect', onDisconnectWallet)) || { ok: true, held: true };
    if (result.held) return;
    displayMessage("Wallet disconnected.", "#1F2937", "#F3F4F6");
  };

  const handleDiscardDraft = () => {
    setNameTag('');
    setAmount('');
    setAsset('');
    setMemo('');
    clearPaymentDraft();
    displayMessage("Payment draft discarded.", "#1F2937", "#F3F4F6");
  };

  const handleConnect = async () => {
    // Close the menu and park focus on its trigger first, so the wallet
    // dialog returns focus there when it closes.
    setIsWalletMenuOpen(false);
    walletMenuTriggerRef.current?.focus();
    const result = (await walletGuard.request('connect', onConnectWallet)) || { ok: true, held: true };
    if (result.held) return;
    if (!result.ok) {
      displayMessage(
        result.error || "Wallet connection failed.",
        "#DC2626",
        "#FEE2E2",
      );
      return;
    }

    displayMessage("Wallet connected.", "#059669", "#D1FAE5");
  };

  const handleLookup = async () => {
    if (isSubmitting || isProcessing) return;
    if (!submitLock.tryAcquire()) return;
    setIsSubmitting(true);
    updatePaymentStatus(PAYMENT_STATUS.SUBMITTED, 'Payment submitted. Awaiting confirmation...');

    const recipientInput = nameTag.trim();
    const amountValue = parseFloat(amount);

    if (!amountValue || Number.isNaN(amountValue) || amountValue <= 0) {
      toast.error("Please enter a valid amount greater than zero.");
      setIsSubmitting(false);
      return;
    }

    setIsProcessing(true);
    const toastId = toast.loading("Verifying recipient...");

    try {
      const resolved = await resolveRecipient(recipientInput);
      if (resolved.error)
        throw new Error(`Resolution error: ${resolved.error}`);

      let recipientAddress = resolved.address;
      if (!recipientAddress && resolved.tag) {
        const response = await fetch(
          `${API_BASE}/federation?q=${encodeURIComponent(resolved.tag)}&type=name`,
        );
        const data = response.ok ? await response.json() : null;
        if (!data?.account_id)
          throw new Error(
            "Recipient address could not be resolved from backend.",
          );
        recipientAddress = data.account_id;
      }

      toast.loading("Simulating smart contract execution...", { id: toastId });
      const amountStroops = BigInt(Math.floor(amountValue * 10000000));

      // Build and simulate the payment through the type-safe client generated
      // from the contract ABI (packages/types).
      const client = new PaymentRouterClient({
        ...networks.testnet,
        rpcUrl: "https://soroban-testnet.stellar.org",
      });

      let assembledTransaction;
      try {
        assembledTransaction = await client.route_payment({
          sender: userPublicKey,
          recipient: recipientAddress,
          token_address: TOKEN_ADDRESS,
          amount: amountStroops,
          memo: undefined, // optional; the form has no memo field yet
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Simulation failed: ${message}`, { cause: err });
      }

      toast.loading("Approve the transaction in your wallet...", { id: toastId });
      let signedXdrResponse;
      try {
        signedXdrResponse = await freighterApi.signTransaction(
          assembledTransaction.toXDR(),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Wallet signing failed: ${message}`, { cause: err });
      }

      const txHash =
        signedXdrResponse?.hash ||
        signedXdrResponse?.signedTxXdr?.hash ||
        assembledTransaction?.hash?.().toString?.() ||
        '';
      setReceipt({
        hash: txHash,
        amount: amountValue,
        asset: asset.trim() || 'XLM',
        recipient: recipientAddress || recipientInput,
        timestamp: new Date().toISOString(),
        status: 'submitted',
      });
      clearPaymentDraft();
      setNameTag('');
      setAmount('');
      setAsset('');
      setMemo('');
      updatePaymentStatus(PAYMENT_STATUS.SUBMITTED, 'Payment submitted. Awaiting confirmation...');
      toast.success("Payment submitted.", { id: toastId });
      displayMessage("Payment submitted successfully.", "#059669", "#D1FAE5");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Payment failed.";
      updatePaymentStatus(PAYMENT_STATUS.FAILED, message);
      toast.error(message, { id: toastId });
      displayMessage(message, "#DC2626", "#FEE2E2");
    } finally {
      submitLock.release();
      setIsProcessing(false);
      setIsSubmitting(false);
    }
  };

  /**
   * Native form submission, so Enter in either field sends the payment.
   * @param {import('react').FormEvent<HTMLFormElement>} event
   */
  const handleSubmit = (event) => {
    event.preventDefault();
    if (isSubmitting || isProcessing) return;
    if (!canSubmitPayment) {
      displayMessage(
        "Enter a recipient and an amount greater than zero.",
        "#DC2626",
        "#FEE2E2",
      );
      return;
    }
    setReviewOpen(true);
  };

  return (
    <div className="dashboard">
      {walletGuard.pending && (
        <WalletChangeConfirmDialog kind={walletGuard.pending} onConfirm={walletGuard.confirm} onCancel={walletGuard.cancel} />
      )}
      <MobileNav
        isOpen={isNavOpen}
        onClose={closeNav}
        onNavigate={handleNav}
        onRegisterClick={onRegisterClick}
        onAnalyticsClick={onAnalyticsClick}
        onHistoryClick={onHistoryClick}
        onHelpClick={onHelpClick}
      />
      <header className="dashboard-header">
        <NetworkBadge />
        <LatencyGauge latency={latencyTracker.latency} status={latencyTracker.status} />
        <div className="wallet-menu" ref={menuRef}>
          <button
            type="button"
            ref={walletMenuTriggerRef}
            className="wallet-menu-trigger"
            aria-expanded={isWalletMenuOpen}
            aria-controls="wallet-menu-dropdown"
            onClick={() => setIsWalletMenuOpen(!isWalletMenuOpen)}
          >
            {isWalletConnected ? shortWalletAddress : "Connect Wallet"}
          </button>
          {isWalletMenuOpen && (
            <div id="wallet-menu-dropdown" className="wallet-menu-dropdown">
              {isWalletConnected ? (
                <button type="button" onClick={handleDisconnect}>
                  Disconnect Wallet
                </button>
              ) : (
                <button type="button" onClick={handleConnect}>
                  Connect
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      <section className="balance-panel">
        <div className="balance-header">
          <span className="balance-label">Balance</span>
          <button
            type="button"
            aria-label={showBalance ? "Hide balance" : "Show balance"}
            onClick={() => setShowBalance((prev) => !prev)}
          >
            {showBalance ? "Hide" : "Show"}
          </button>
        </div>
        <div className="balance-value">
          {showBalance ? (
            formattedBalance
          ) : (
            <>
              <span aria-hidden="true">••••••</span>
              <span className="sr-only">Balance hidden</span>
            </>
          )}
        </div>
        {balanceError && <p className="balance-error">{balanceError}</p>}
        <button
          type="button"
          onClick={onRefreshBalance}
          disabled={isRefreshing}
        >
          {isRefreshing ? "Refreshing..." : "Refresh"}
        </button>
      </section>

      {/* Tab order follows DOM order (recipient, amount, send); positive
          tabIndex values are avoided because they override the natural order
          and are reported by axe. */}
      <FirstRunGuide />
      <form
        className="payment-form"
        aria-label="Send payment"
        onSubmit={handleSubmit}
        noValidate
      >
        <label htmlFor="recipient">Recipient</label>
        <input
          id="recipient"
          ref={recipientRef}
          value={nameTag}
          onChange={(event) => setNameTag(event.target.value)}
          onFocus={() => setShowRecent(true)}
          placeholder="username or wallet address"
        />
        {showRecent && hasRecentAddresses && (
          <RecentAddresses
            addresses={recentAddresses}
            onSelect={(address) => {
              setNameTag(address);
              saveAddress(address);
              setShowRecent(false);
            }}
            onClear={clearAddresses}
          />
        )}

        <label htmlFor="amount">Amount</label>
        <input
          id="amount"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          placeholder="0.00"
          inputMode="decimal"
        />

        <label htmlFor="asset">Asset</label>
        <input
          id="asset"
          value={asset}
          onChange={(event) => setAsset(event.target.value)}
          placeholder="XLM"
        />

        <label htmlFor="memo">Memo (optional)</label>
        <input
          id="memo"
          value={memo}
          onChange={(event) => setMemo(event.target.value)}
          placeholder="Note for the recipient"
        />

        {hasPaymentDraft && (
          <button type="button" onClick={handleDiscardDraft}>
            Discard Draft
          </button>
        )}

        {/* aria-disabled instead of disabled keeps the button in the Tab
            order; handleSubmit refuses incomplete input with a message. */}
        <button
          type="submit"
          aria-disabled={!canSubmitPayment}
        >
          {isProcessing ? "Processing..." : "Send Payment"}
        </button>

        <PaymentProgressAnnouncer isProcessing={isProcessing} />

        {/* The live region is always mounted so screen readers announce the
            result when the message inside it changes. */}
        <div role="status" aria-live="polite" aria-atomic="true">
          {paymentStatus !== PAYMENT_STATUS.IDLE && (
            <StatusBadge status={paymentStatus} message={paymentStatusMessage} />
          )}
          {status.text && (
            <p
              className="status-message"
              style={{ color: status.color, backgroundColor: status.bgColor }}
            >
              {status.text}
            </p>
          )}
        </div>
      </form>
      {reviewOpen && <PaymentReviewStep recipient={nameTag} amount={amount} onCancel={() => setReviewOpen(false)} onConfirm={() => { setReviewOpen(false); submitLock.run(handleLookup); }} />}

      {receipt && (
        <TransactionReceipt receipt={receipt} onDismiss={() => setReceipt(null)} />
      )}

      <section className="receive-panel">
        <h2>Receive</h2>
        {isReceiving ? (
          <p>Loading...</p>
        ) : (
          <>
            <p>{receiveTag ? formatUsername(receiveTag) : receiveAddress}</p>
            {(receiveTag || receiveAddress) && (
              <CopyButton
                value={receiveTag ? formatUsername(receiveTag) : receiveAddress}
                label={receiveTag ? 'Copy username' : 'Copy address'}
              />
            )}
            {receiveStatus.text && (
              <p
                className="status-message"
                style={{
                  color: receiveStatus.color,
                  backgroundColor: receiveStatus.bgColor,
                }}
              >
                {receiveStatus.text}
              </p>
            )}
          </>
        )}
      </section>

      <ScrollToTop />
    </div>
  );
}

export default Dashboard;
