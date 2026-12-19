# `payment_router` contract events

Every event published by the `payment_router` Soroban contract, for indexers
that rebuild contract state off-chain. The first topic is always a `Symbol` with
the event name. The names are defined as constants at the top of
`payment_router/src/lib.rs`.

Amounts are `i128` values in the token's smallest unit. Timestamps are `u64`
ledger times in Unix seconds.

## Payments

| Event | Topics after the name | Data | Emitted when |
| --- | --- | --- | --- |
| `payment_initiated` | `sender: Address` | `amount: i128` | Processing of a payment starts. |
| `routed` | `sender: Address`, `recipient: Address` | `amount: i128` (including the fee) | A payment finishes, **including** when the recipient could not be paid. |
| `routing_failed` | `sender: Address`, `recipient: Address` | `(token: Address, amount: i128)` | The token transfer to the recipient failed, for example because of a missing trustline. `amount` excludes the fee. |

## Refunds

| Event | Topics after the name | Data | Emitted when |
| --- | --- | --- | --- |
| `refunded` | `user: Address`, `token: Address` | `amount: i128` | An undelivered amount is credited to the sender's refund balance. |
| `refund_claimed` | `payer: Address`, `token: Address` | `(amount: i128, timestamp: u64)` | `withdraw_refund` or `claim_all_refunds` pays out a refund. |
| `withdrawn` | `user: Address`, `token: Address` | `amount: i128` | Together with `refund_claimed`, for existing consumers. Count only one of the two. |

## Administration

| Event | Topics after the name | Data | Emitted when |
| --- | --- | --- | --- |
| `ownership_transferred` | `old_owner: Address`, `new_owner: Address` | `timestamp: u64` | The admin changes through `transfer_admin`, `set_admin`, or a timelocked `TransferAdmin` action. Not emitted when the first admin is set. |
| `pause` | none | `(paused: bool,)` | `set_pause` or `set_paused` is called. |
| `action_queued` | `admin: Address` | `(nonce: u64, queued_at: u64)` | A timelocked action is queued. |
| `action_executed` | `admin: Address` | `nonce: u64` | A timelocked action is executed. `admin` is the one who executed it. |
| `action_cancelled` | `admin: Address` | `nonce: u64` | A timelocked action is cancelled. |
| `emergency_freeze` | `admin: Address` | `timestamp: u64` | The contract is frozen. |
| `unfreeze` | `admin: Address` | `timestamp: u64` | The contract is unfrozen. |

## Failed payments

There are two kinds of failure, and only the first one produces events:

1. **The recipient cannot receive the token.** The call succeeds and the
   undelivered amount becomes a refund. The contract emits `routing_failed`,
   `refunded` and `routed`, in that order. Treat a payment as delivered only if
   `routed` is not preceded by `routing_failed` for the same payment.
2. **The call returns an error**, such as `Paused`, `Blacklisted` or
   `LimitExceeded`. Soroban rolls back the whole invocation, including its
   events, so nothing is recorded on the ledger. Read the error code from the
   transaction result instead.
