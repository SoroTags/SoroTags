# #227 — Bind wallet authentication challenges to the configured Stellar network

## Problem

Wallet authentication challenges are not bound to the Stellar network the API is
configured for (`STELLAR_NETWORK` / `NETWORK_PASSPHRASE`). A challenge issued for
one network (e.g. testnet) can therefore be replayed against an API instance
configured for another network (e.g. mainnet), and the verification path does not
reject a signature produced for a different network passphrase.

## Approach

1. **Single source of truth for the passphrase.** Add a small helper
   (`stellar-payment-platform/src/utils/networkPassphrase.js`) that resolves the
   configured network from `STELLAR_NETWORK` (falling back to
   `NETWORK_PASSPHRASE`) and returns the canonical passphrase, reusing the
   `NETWORK_PASSPHRASES` map already present in
   `backend/src/services/horizonListener.js`. Unknown/missing configuration must
   throw at startup rather than silently defaulting to testnet.
2. **Challenge issuance.** Wherever a wallet auth challenge is generated, embed
   the resolved passphrase (or its network id) in the signed payload, e.g.
   `stellar-tags:auth:<networkPassphrase>:<address>:<nonce>:<issuedAt>`, and
   store the nonce together with the passphrase in Redis so verification can
   compare them.
3. **Challenge verification.** On verify, recompute the expected payload using
   the *currently configured* passphrase and reject with `401 UNAUTHORIZED`
   (`NETWORK_MISMATCH`) when the stored challenge passphrase differs from the
   configured one. Verification must be a single atomic consume of the nonce
   (Redis `GETDEL`/Lua) so a mismatched or replayed challenge can never produce a
   duplicate or partial financial action.
4. **Boundary paths.** Cover: missing network config, unknown network name,
   challenge issued on testnet verified on mainnet, expired nonce, and replayed
   nonce. All error paths must return before any DB write or payment intent
   mutation.

## Files

- `stellar-payment-platform/src/utils/networkPassphrase.js` (new helper)
- `stellar-payment-platform/src/routes/v1/authRoutes.js` (issue + verify)
- `stellar-payment-platform/src/services/ownershipService.js` (signature check
  uses the configured passphrase)
- `stellar-payment-platform/src/schemas/index.js` (challenge request/response)
- `docs/openapi.json` (document the challenge/verify endpoints and the
  `NETWORK_MISMATCH` error)

## Order

1. Helper + config validation.
2. Challenge issuance payload change.
3. Verification + atomic nonce consume.
4. OpenAPI/docs update.

## Done when

- Challenges are issued and verified against the configured Stellar network.
- A challenge from a different network is rejected with `NETWORK_MISMATCH` and
  no state is mutated.
- Existing module checks pass and the public behaviour is documented.
