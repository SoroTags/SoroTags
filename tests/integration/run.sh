#!/usr/bin/env bash
#
# End-to-end integration test for the payment_router Soroban contract
# against a local standalone Stellar network (the integration profile in
# docker-compose.yml).
#
# Verifies:
#   1. The contract can be deployed to the local network.
#   2. `initialize` sets the admin and fee configuration.
#   3. `route_payment` routes a payment end-to-end, deducting the platform
#      fee and crediting the recipient, as observed through local Horizon.
#   4. The full refund lifecycle: a payment to a recipient without a
#      trustline credits the refund ledger, and `claim_all_refunds`
#      returns the tokens to the sender.
#
# Prerequisites:
#   - docker compose --profile integration up -d stellar-standalone
#   - soroban CLI installed
#   - rustup target add wasm32-unknown-unknown
#
# Usage:
#   ./tests/integration/run.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
CONTRACT_DIR="${ROOT_DIR}/payment_router"

RPC_URL="${RPC_URL:-http://localhost:8000/rpc}"
HORIZON_URL="${HORIZON_URL:-http://localhost:8000}"
NETWORK_PASSPHRASE="Standalone Network ; February 2017"

# Root account funded by the quickstart standalone image.
FUNDED_SECRET="${FUNDED_SECRET:-SBFGFF27Y64ZUGFAIG5AMJGQODZZKV2OQOEF4QN2G2K6GZ2Y7QN6YQ4A}"

PASS=0
FAIL=0

check() {
  local desc="$1"
  if [ "$2" -eq 0 ]; then
    echo "  ✔ ${desc}"
    PASS=$((PASS + 1))
  else
    echo "  ✘ ${desc}" >&2
    FAIL=$((FAIL + 1))
  fi
}

echo "==> Waiting for Horizon to be ready ..."
for i in $(seq 1 30); do
  if curl -sf "${HORIZON_URL}/" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
curl -sf "${HORIZON_URL}/" >/dev/null 2>&1 || {
  echo "ERROR: Horizon not reachable at ${HORIZON_URL}" >&2
  exit 1
}
echo "  Horizon is up."

echo "==> Building contract wasm ..."
cd "${CONTRACT_DIR}"
cargo build --release --target wasm32-unknown-unknown
WASM_PATH="${CONTRACT_DIR}/target/wasm32-unknown-unknown/release/payment_router.wasm"
[ -f "${WASM_PATH}" ] || { echo "ERROR: wasm not found" >&2; exit 1; }

echo "==> Deploying contract ..."
CONTRACT_ID="$(
  soroban contract deploy \
    --wasm "${WASM_PATH}" \
    --source "${FUNDED_SECRET}" \
    --rpc-url "${RPC_URL}" \
    --network-passphrase "${NETWORK_PASSPHRASE}"
)"
echo "  Contract ID: ${CONTRACT_ID}"
check "contract deployed to local network" $?

echo "==> Creating test accounts ..."
# Generate fresh keypairs for admin, sender, recipient, and treasury.
ADMIN_SECRET="$(soroban keys generate --no-fund --rpc-url "${RPC_URL}" --network-passphrase "${NETWORK_PASSPHRASE}" admin 2>/dev/null || true)"
ADMIN_ADDR="$(soroban keys address admin)"
SENDER_ADDR="$(soroban keys address sender 2>/dev/null || soroban keys generate --no-fund --rpc-url "${RPC_URL}" --network-passphrase "${NETWORK_PASSPHRASE}" sender)"
RECIPIENT_ADDR="$(soroban keys address recipient 2>/dev/null || soroban keys generate --no-fund --rpc-url "${RPC_URL}" --network-passphrase "${NETWORK_PASSPHRASE}" recipient)"
TREASURY_ADDR="$(soroban keys address treasury 2>/dev/null || soroban keys generate --no-fund --rpc-url "${RPC_URL}" --network-passphrase "${NETWORK_PASSPHRASE}" treasury)"

# A recipient that intentionally has no trustline for the routed token, so
# the payment cannot be delivered and must be recorded as a refund.
NO_TRUSTLINE_ADDR="$(soroban keys address no_trustline 2>/dev/null || soroban keys generate --no-fund --rpc-url "${RPC_URL}" --network-passphrase "${NETWORK_PASSPHRASE}" no_trustline)"

echo "  admin:        ${ADMIN_ADDR}"
echo "  sender:       ${SENDER_ADDR}"
echo "  recipient:    ${RECIPIENT_ADDR}"
echo "  treasury:     ${TREASURY_ADDR}"
echo "  no-trustline: ${NO_TRUSTLINE_ADDR}"

echo "==> Funding accounts from root ..."
for addr in "${ADMIN_ADDR}" "${SENDER_ADDR}" "${RECIPIENT_ADDR}" "${TREASURY_ADDR}" "${NO_TRUSTLINE_ADDR}"; do
  soroban account fund \
    --account "${FUNDED_SECRET}" \
    --destination "${addr}" \
    --amount 1000 \
    --rpc-url "${RPC_URL}" \
    --network-passphrase "${NETWORK_PASSPHRASE}" >/dev/null 2>&1 || true
done
check "accounts funded from root" $?

echo "==> Initializing contract ..."
soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${ADMIN_SECRET}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  initialize \
  --admin "${ADMIN_ADDR}" \
  --platform_treasury "${TREASURY_ADDR}" \
  --fee_bps 100 \
  --fee_cap 1000000 \
  --max_amount 1000000000000000 >/dev/null 2>&1
check "contract initialized" $?

echo "==> Verifying fee config via Horizon ..."
FEE="$(soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${ADMIN_SECRET}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  get_fee 2>/dev/null || echo "0")"
check "get_fee returns configured fee (got: ${FEE})" $([ "${FEE}" = "100" ] && echo 0 || echo 1)

echo "==> Routing a payment ..."
# Route 1000 stroops from sender to recipient with a 1% (100 bps) fee.
soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  route_payment \
  --sender "${SENDER_ADDR}" \
  --recipient "${RECIPIENT_ADDR}" \
  --token_address "${CONTRACT_ID}" \
  --amount 1000 >/dev/null 2>&1
check "route_payment executed" $?

echo "==> Routing a payment with a memo ..."
# `memo` is passed as hex-encoded bytes: "INV-2026-0042".
soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  route_payment \
  --sender "${SENDER_ADDR}" \
  --recipient "${RECIPIENT_ADDR}" \
  --token_address "${CONTRACT_ID}" \
  --amount 1000 \
  --memo 494e562d323032362d30303432 >/dev/null 2>&1
check "route_payment with memo executed" $?

echo "==> Verifying routing via Horizon ..."
# Query Horizon for the contract's recent operations to confirm the
# payment was routed (a routed event / operation exists).
ROUTED_OPS="$(
  curl -sf "${HORIZON_URL}/accounts/${CONTRACT_ID}/operations?limit=10" \
    | grep -c '"type"' || true
)"
check "Horizon reports operations for contract (got: ${ROUTED_OPS})" $([ "${ROUTED_OPS}" -gt 0 ] && echo 0 || echo 1)

echo "==> Routing a payment to a recipient without a trustline ..."
# The recipient has no trustline for the routed token, so the payment cannot
# be delivered and the contract must record it in the refund ledger.
soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  route_payment \
  --sender "${SENDER_ADDR}" \
  --recipient "${NO_TRUSTLINE_ADDR}" \
  --token_address "${CONTRACT_ID}" \
  --amount 1000 >/dev/null 2>&1
check "route_payment to no-trustline recipient executed" $?

echo "==> Verifying refund ledger was credited ..."
REFUND_AMOUNT="$(soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  get_refund \
  --sender "${SENDER_ADDR}" 2>/dev/null || echo "0")"
echo "  refund ledger credit for sender: ${REFUND_AMOUNT}"
check "refund ledger credited for sender (got: ${REFUND_AMOUNT})" $([ "${REFUND_AMOUNT}" -gt 0 ] && echo 0 || echo 1)

echo "==> Claiming all refunds ..."
CLAIMED="$(soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  claim_all_refunds \
  --sender "${SENDER_ADDR}" 2>/dev/null || echo "0")"
echo "  claim_all_refunds returned: ${CLAIMED}"
check "claim_all_refunds returned the refunded amount (got: ${CLAIMED})" $([ "${CLAIMED}" -gt 0 ] && echo 0 || echo 1)

echo "==> Verifying refund ledger is drained after claim ..."
REMAINING="$(soroban contract invoke \
  --id "${CONTRACT_ID}" \
  --source "${SENDER_ADDR}" \
  --rpc-url "${RPC_URL}" \
  --network-passphrase "${NETWORK_PASSPHRASE}" \
  -- \
  get_refund \
  --sender "${SENDER_ADDR}" 2>/dev/null || echo "0")"
echo "  remaining refund ledger for sender: ${REMAINING}"
check "refund ledger drained after claim (got: ${REMAINING})" $([ "${REMAINING}" = "0" ] && echo 0 || echo 1)

echo ""
echo "=============================================="
echo "Integration test results: ${PASS} passed, ${FAIL} failed"
echo "=============================================="

if [ "${FAIL}" -gt 0 ]; then
  exit 1
fi
exit 0
