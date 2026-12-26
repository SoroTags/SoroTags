import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  API_BASE,
  apiErrorDetails,
  apiErrorMessage,
  explorerTxUrl,
  mapSubmissionStatus,
  walletKit,
} from './shared'; // <-- 1. Import walletKit instead of Freighter
import CopyButton from '../components/CopyButton';
import StatusBadge from '../components/StatusBadge';

const USERNAME_REGEX = /^[a-zA-Z0-9]/;
const registrationSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, 'Username must be at least 3 characters.')
    .regex(/^[a-zA-Z0-9_-]+$/, 'Username may only contain letters, numbers, hyphens, and underscores.')
    .transform((value) => value.toLowerCase()),
});

/**
 * Supported payment assets and their maximum decimal precision.
 * `precision` is the number of digits allowed after the decimal separator.
 * @type {ReadonlyArray<{code: string, issuer: string, precision: number}>}
 */
const PAYMENT_ASSETS = Object.freeze([
  { code: 'XLM', issuer: 'native', precision: 7 },
  { code: 'USDC', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', precision: 7 },
  { code: 'EURC', issuer: 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2', precision: 7 },
]);

const DEFAULT_ASSET_CODE = 'XLM';

/**
 * Generates a random idempotency key for a payment submission.
 * Uses the Web Crypto API when available and falls back to a timestamp-based key.
 * @returns {string}
 */
function generateIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pay-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Validates a payment amount string against the selected asset's precision.
 * @param {string} rawAmount
 * @param {{code: string, precision: number} | undefined} asset
 * @returns {{valid: boolean, error: string, normalized: string}}
 */
function validatePaymentAmount(rawAmount, asset) {
  const trimmed = typeof rawAmount === 'string' ? rawAmount.trim() : '';

  if (!asset) {
    return { valid: false, error: 'Select an asset before entering an amount.', normalized: '' };
  }

  if (!trimmed) {
    return { valid: false, error: 'Enter a payment amount.', normalized: '' };
  }

  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return {
      valid: false,
      error: 'Amount must be a positive number (digits and at most one decimal point).',
      normalized: '',
    };
  }

  const [whole, fraction = ''] = trimmed.split('.');
  const numericValue = Number(trimmed);

  if (!Number.isFinite(numericValue) || numericValue <= 0) {
    return { valid: false, error: 'Amount must be greater than zero.', normalized: '' };
  }

  if (fraction.length > asset.precision) {
    return {
      valid: false,
      error: `${asset.code} supports at most ${asset.precision} decimal places.`,
      normalized: '',
    };
  }

  const normalizedFraction = fraction.replace(/0+$/, '');
  const normalizedWhole = whole.replace(/^0+(?=\d)/, '');
  const normalized = normalizedFraction
    ? `${normalizedWhole}.${normalizedFraction}`
    : normalizedWhole;

  return { valid: true, error: '', normalized };
}

/**
 * @typedef {Object} RegistrationPageProps
 * @property {string} userPublicKey
 * @property {(publicKey: string) => void} setUserPublicKey
 * @property {() => void} onBack
 * @property {() => void} onRegistered
 */

/**
 * @typedef {Object} Status
 * @property {string} text
 * @property {string} tone
 */

/**
 * @param {RegistrationPageProps} props
 */
function RegistrationPage({
  userPublicKey,
  setUserPublicKey,
  onBack,
  onRegistered,
}) {
  const [usernameError, setUsernameError] = useState("");
  const [addressError, setAddressError] = useState("");
  const [memoType, setMemoType] = useState("");
  const [memo, setMemo] = useState("");
  const [memoError, setMemoError] = useState("");
  /** @type {[Status, (status: Status) => void]} */
  const [status, setStatus] = useState({
    text: "Connect a wallet to begin your registration.",
    tone: "neutral",
  });
  const [isConnecting, setIsConnecting] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const {
    register,
    handleSubmit: handleFormSubmit,
    setError,
    clearErrors,
    formState: { errors: formErrors },
  } = useForm({
    resolver: zodResolver(registrationSchema),
    mode: 'onSubmit',
  });
  const [assetCode, setAssetCode] = useState(DEFAULT_ASSET_CODE);
  const [assetError, setAssetError] = useState("");
  const [amount, setAmount] = useState("");
  const [amountError, setAmountError] = useState("");
  // Stable idempotency key reused across retries of the same payment submission.
  const idempotencyKeyRef = useRef(generateIdempotencyKey());

  const selectedAsset = PAYMENT_ASSETS.find((asset) => asset.code === assetCode);
  const amountValidation = validatePaymentAmount(amount, selectedAsset);
  const canSubmitPayment = Boolean(selectedAsset) && amountValidation.valid;
  /** @type {[string, (hash: string) => void]} */
  const [txHash, setTxHash] = useState("");
  /** @type {[string, (state: string) => void]} */
  const [submissionState, setSubmissionState] = useState("idle");

  const walletLabel = userPublicKey
    ? `Connected: ${userPublicKey.substring(0, 5)}...${userPublicKey.substring(51)}`
    : "No wallet connected";

  /**
   * @param {string} text
   * @param {string} [tone]
   */
  const setStatusMessage = (text, tone = "neutral") => {
    setStatus({ text, tone });
  };

  useEffect(() => {
    if (!userPublicKey) {
      return;
    }

    const checkExisting = async () => {
      try {
        const response = await fetch(
          `${API_BASE}/lookup?address=${encodeURIComponent(userPublicKey)}`,
        );
        const rawBody = await response.text();
        const data = rawBody ? JSON.parse(rawBody) : null;

        if (response.ok && data?.username) {
          onRegistered();
        }
      } catch {
        // Ignore lookup errors in registration view.
      }
    };

    checkExisting();
  }, [userPublicKey, onRegistered]);

  // 2. Updated to use the universal walletKit modal instead of Freighter specifically
  const handleConnect = async () => {
    setIsConnecting(true);
    try {
      await walletKit.openModal({
        onWalletSelected: async (option) => {
          walletKit.setWallet(option.id);
          const addressResponse = await walletKit.getAddress();

          const publicKey = typeof addressResponse === 'string'
            ? addressResponse
            : addressResponse.address;

          setUserPublicKey(publicKey);
          setStatusMessage(`Wallet connected. Pick your username.`, "success");
        }
      });
    } catch {
      setStatusMessage("Wallet connection cancelled or failed.", "error");
    } finally {
      setIsConnecting(false);
    }
  };

  /**
   * @param {import('react').FormEvent<HTMLFormElement>} event
   */
  const handleSubmit = async (values) => {
    if (isSubmitting) return;

    const cleaned = values.username.trim();

    if (!userPublicKey) {
      setStatusMessage("Connect a wallet before registering.", "error");
      return;
    }

    if (cleaned.length < 3) {
      setUsernameError("Username must be at least 3 characters.");
      return;
    }

    if (!USERNAME_REGEX.test(cleaned)) {
      setUsernameError(
        "Username may only contain letters, numbers, hyphens, and underscores.",
      );
      return;
    }

    // Validate memo fields before signing
    if (memoType && !memo) {
      setMemoError("Memo value is required when a memo type is selected.");
      return;
    }
    if (!memoType && memo) {
      setMemoError("Please select a memo type.");
      return;
    }
    if (memoType === "text" && memo.length > 28) {
      setMemoError("Text memo must not exceed 28 characters.");
      return;
    }
    setMemoError("");

    // Validate asset selection and amount precision before signing.
    if (!selectedAsset) {
      setAssetError("Select a supported asset.");
      setStatusMessage("Select a supported asset before submitting.", "error");
      return;
    }
    setAssetError("");

    if (!amountValidation.valid) {
      setAmountError(amountValidation.error);
      setStatusMessage(amountValidation.error, "error");
      return;
    }
    setAmountError("");

    setIsSubmitting(true);
    setTxHash("");
    setSubmissionState("submitted");
    // 3. Removed the hardcoded Freighter text
    setStatusMessage(
      "Approve the signature request in your wallet...",
      "neutral",
    );

    /** @type {string | undefined} */
    let signature;
    /** @type {string | undefined} */
    let signerAddress;
    try {
      const message = `register:${cleaned.toLowerCase()}:${userPublicKey}`;

      // 4. Use walletKit to sign the data dynamically based on the selected wallet
      // Note: Some wallet kit versions wrap this differently. If signBlob is unavailable,
      // check your specific @creit.tech/stellar-wallets-kit version docs for message signing.
      const result = walletKit.signBlob
        ? await walletKit.signBlob(message)
        : await walletKit.signMessage(message, { address: userPublicKey });

      if (result && result.error) throw new Error(result.error);

      let rawSignature = typeof result === 'string' ? result : (result.signedMessage || result.signature);

      // walletKit might return a Uint8Array or Buffer object. Convert to base64 string.
      if (typeof rawSignature === 'object' && rawSignature !== null) {
        /** @type {Uint8Array} */
        let uint8;
        if (rawSignature.type === 'Buffer' && Array.isArray(rawSignature.data)) {
          uint8 = new Uint8Array(rawSignature.data);
        } else if (rawSignature instanceof Uint8Array) {
          uint8 = rawSignature;
        } else if (rawSignature.buffer instanceof ArrayBuffer) {
          uint8 = new Uint8Array(rawSignature.buffer);
        } else {
          uint8 = new Uint8Array(Object.values(rawSignature));
        }
        let binary = '';
        for (let i = 0; i < uint8.length; i++) {
          binary += String.fromCharCode(uint8[i]);
        }
        // If the walletKit accidentally returned the ASCII bytes of the base64 string,
        // 'binary' will just be the base64 string itself. We shouldn't double-encode it.
        if (binary.length >= 80 && binary.length <= 90 && /^[a-zA-Z0-9+/]+={0,2}$/.test(binary)) {
          signature = binary;
        } else {
          signature = btoa(binary);
        }
      } else {
        signature = rawSignature;
      }

      if (!signature) {
        throw new Error("Failed to capture signature from wallet.");
      }

      signerAddress = userPublicKey;

    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Check if it's the specific LOBSTR unsupported error
      if (message.includes("signMessage")) {
        setStatusMessage(
          "LOBSTR does not support registration signatures. Please click 'Back to dashboard' to skip this step, or connect with Freighter.",
          "error"
        );
      } else if (
        /reject|cancel|timed out/i.test(message)
      ) {
        setStatusMessage(
          "Transaction signing was cancelled or failed — no transaction was submitted.",
          "error",
        );
      } else {
        // Handle all other normal errors
        setStatusMessage(message || "Signature request cancelled.", "error");
      }
      setSubmissionState("failed");
      setIsSubmitting(false);
      return;
    }

    setStatusMessage("Submitting your registration...", "neutral");

    // Reuse the same idempotency key across retries of this submission.
    const idempotencyKey = idempotencyKeyRef.current;

    try {
      fetch(`${API_BASE}/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          username: cleaned.toLowerCase(),
          address: userPublicKey,
          signature,
          signerAddress,
          asset: selectedAsset.code,
          assetIssuer: selectedAsset.issuer,
          amount: amountValidation.normalized,
          idempotencyKey,
          ...(memoType && memo && { memo_type: memoType, memo }),
        }),
      })
        .then(async (response) => {
          const data = await response.json().catch(() => null);
          if (!response.ok) {
            if (response.status === 422) {
              const fieldErrors = { username: "", address: "" };
              // The API sends `error.details: [{ field, message }]` on 422.
              const errors = apiErrorDetails(data);
              errors.forEach((entry) => {
                const field = entry?.field || entry?.param;
                const message = entry?.message || entry?.msg || "Invalid value.";
                if (field === "username" || field === "address") {
                  fieldErrors[field] = fieldErrors[field]
                    ? `${fieldErrors[field]} ${message}`
                    : message;
                }
              });
              if (fieldErrors.username || fieldErrors.address) {
                setUsernameError(fieldErrors.username);
                if (fieldErrors.username) {
                  setError('username', { type: 'server', message: fieldErrors.username });
                }
                setAddressError(fieldErrors.address);
                setStatusMessage("", "neutral");
                setSubmissionState("failed");
                return null;
              }
            }

            if (response.status === 409) {
              const message = apiErrorMessage(data, "Username already taken");
              setUsernameError(message);
              setError('username', { type: 'server', message });
              setStatusMessage("", "neutral");
              setSubmissionState("failed");
              return null;
            }

            throw new Error(
              apiErrorMessage(data, "Registration failed."),
            );
          }
          return data;
        })
        .then((data) => {
          if (data === null) {
            return;
          }
          // Confirmed success: rotate the idempotency key for any future submission.
          idempotencyKeyRef.current = generateIdempotencyKey();
          setSubmissionState("confirmed");
          if (typeof data?.txHash === "string" && data.txHash) {
            setTxHash(data.txHash);
          }
          setStatusMessage("Username reserved and saved.", "success");

          setTimeout(() => {
            if (typeof onRegistered === 'function') {
              onRegistered();
            }
          }, 1500);
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          // Keep the same idempotency key so the user can safely retry.
          setSubmissionState("failed");
          setStatusMessage(
            `${message || "Registration failed."} You can retry safely; the same idempotency key will be reused.`,
            "error",
          );
        })
        .finally(() => {
          setIsSubmitting(false);
        });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSubmissionState("failed");
      setStatusMessage(message || "Registration failed.", "error");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResetPayment = () => {
    idempotencyKeyRef.current = generateIdempotencyKey();
    setAmount("");
    setAmountError("");
    setStatusMessage("Payment form reset. A new idempotency key will be used.", "neutral");
  };

  return (
    <div className="registration">
      <section className="hero-panel">
        <div className="brand">
          <div className="brand-mark">S</div>
          <div>
            <p className="brand-eyebrow">Stellar Pay</p>
            <h1>Claim your on-chain identity.</h1>
          </div>
        </div>
        <p className="hero-copy">
          Register a username that follows your wallet across apps, tips, and
          payments. Your identity is secured by your Stellar keypair.
        </p>
        <div className="wallet-card">
          <div>
            <p className="wallet-label">Wallet</p>
            <p className="wallet-value">{walletLabel}</p>
          </div>
          <button
            type="button"
            className="ghost-button"
            onClick={handleConnect}
            disabled={isConnecting}
          >
            {isConnecting ? "Connecting..." : userPublicKey ? "Reconnect" : "Connect Wallet"}
          </button>
        </div>
      </section>

      <section className="form-panel">
        <form onSubmit={handleFormSubmit(handleSubmit)}>
          <label className="field">
            <span>Username</span>
            <input
              type="text"
              {...register('username', {
                onChange: () => {
                  setUsernameError("");
                  clearErrors('username');
                },
              })}
              placeholder="stellar-fan"
              autoComplete="off"
              aria-invalid={Boolean(formErrors.username || usernameError)}
              aria-describedby={formErrors.username || usernameError ? 'username-error' : undefined}
            />
            {(formErrors.username || usernameError) && (
              <small id="username-error" className="field-error">
                {formErrors.username?.message || usernameError}
              </small>
            )}
          </label>

          <label className="field">
            <span>Address</span>
            <input
              type="text"
              value={userPublicKey || ""}
              readOnly
              placeholder="Connect a wallet"
              aria-invalid={Boolean(addressError)}
              aria-describedby={addressError ? 'address-error' : undefined}
            />
            {userPublicKey && (
              <CopyButton
                value={userPublicKey}
                label="Copy address"
                copiedLabel="Address copied"
              />
            )}
            {addressError && <small id="address-error" className="field-error">{addressError}</small>}
          </label>

          {username.trim() && (
            <div className="field">
              <span>Tag</span>
              <CopyButton
                value={username.trim().toLowerCase()}
                label="Copy tag"
                copiedLabel="Tag copied"
              />
            </div>
          )}

          <label className="field">
            <span>Memo type (optional)</span>
            <select
              value={memoType}
              onChange={(event) => {
                setMemoType(event.target.value);
                if (memoError) setMemoError("");
              }}
            >
              <option value="">None</option>
              <option value="text">Text</option>
              <option value="id">ID</option>
            </select>
          </label>

          {memoType && (
            <label className="field">
              <span>Memo value</span>
              <input
                type="text"
                value={memo}
                onChange={(event) => {
                  setMemo(event.target.value);
                  if (memoError) setMemoError("");
                }}
                placeholder={memoType === "text" ? "Up to 28 characters" : "Numeric ID"}
              />
              {memoError && <small className="field-error">{memoError}</small>}
            </label>
          )}

          <label className="field">
            <span>Asset</span>
            <select
              value={assetCode}
              onChange={(event) => {
                setAssetCode(event.target.value);
                if (assetError) setAssetError("");
                // Re-validate the amount against the newly selected asset's precision.
                const nextAsset = PAYMENT_ASSETS.find(
                  (asset) => asset.code === event.target.value,
                );
                const nextValidation = validatePaymentAmount(amount, nextAsset);
                setAmountError(nextValidation.valid ? "" : nextValidation.error);
              }}
            >
              <option value="">Select an asset</option>
              {PAYMENT_ASSETS.map((asset) => (
                <option key={asset.code} value={asset.code}>
                  {asset.code}
                </option>
              ))}
            </select>
            {assetError && <small className="field-error">{assetError}</small>}
          </label>

          <label className="field">
            <span>Amount{selectedAsset ? ` (${selectedAsset.code})` : ""}</span>
            <input
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(event) => {
                const nextAmount = event.target.value;
                setAmount(nextAmount);
                const nextValidation = validatePaymentAmount(nextAmount, selectedAsset);
                setAmountError(nextValidation.valid ? "" : nextValidation.error);
              }}
              placeholder={
                selectedAsset
                  ? `Up to ${selectedAsset.precision} decimal places`
                  : "Select an asset first"
              }
              disabled={!selectedAsset}
            />
            {amountError && <small className="field-error">{amountError}</small>}
          </label>

          <button
            type="submit"
            className="primary-button"
            disabled={isSubmitting || !canSubmitPayment}
            aria-busy={isSubmitting ? "true" : "false"}
          >
            {isSubmitting ? "Registering..." : "Register username"}
          </button>

          <button
            type="button"
            className="link-button"
            onClick={handleResetPayment}
            disabled={isSubmitting}
          >
            Reset payment
          </button>

          {submissionState !== "idle" && (
            <StatusBadge state={mapSubmissionStatus(submissionState)} />
          )}

          {txHash && (
            <p className="status status-success">
              <a
                href={explorerTxUrl(txHash)}
                target="_blank"
                rel="noopener noreferrer"
              >
                View transaction on Stellar explorer
              </a>
            </p>
          )}

          {status.text && (
            <p className={`status status-${status.tone}`}>{status.text}</p>
          )}

          <button type="button" className="link-button" onClick={onBack}>
            Back to dashboard
          </button>
        </form>
      </section>
    </div>
  );
}

export default RegistrationPage;