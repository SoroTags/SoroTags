# Tag renewal lifecycle

Federation tags (`name*domain`) expire. Registration grants one term, set by
`TAG_TERM_DAYS` (default 365 days). The owner extends a tag with a signed
renewal request before or after it lapses.

## Lifecycle

| State | Federation lookup (`GET /federation`) | Owner can renew |
| --- | --- | --- |
| Active (`expires_at` in the future, or `NULL`) | Resolves | Yes, if `expires_at` is set |
| Expired (`expires_at` in the past) | 404 | Yes |
| Deleted (soft-deleted) | 404 | No |

- A tag with `expires_at = NULL` predates the lifecycle. It never expires, and
  renewing it returns `409 CONFLICT`, so it does not start a clock the owner
  did not ask for.
- An expired tag stays reserved for its owner. Another account cannot register
  the same name while it is expired.
- Renewing an active tag adds one term to the time remaining. Renewing early
  loses no days. Renewing an expired tag starts a new term from now.

## Renew a tag

`POST /users/:username/renew`

The owner signs the message `renew:<username>` (lowercased, normalized) with an
account key. Pass the signature in the `X-Stellar-Signature` header (or the
`signature` body field) and the signer in `X-Stellar-Signer` (or
`signerAddress`). Multisig accounts are supported through the same verifier
the other owner-authenticated routes use.

Responses:

- `200` `{ "ok": true, "username": "...", "renewed": true, "expires_at": "<ISO-8601>" }`
- `400` missing signature
- `401` signature invalid or not from an account signer
- `404` username not found or deleted
- `409` tag does not expire, or it changed during the request; retry

Send an `Idempotency-Key` header to make retries safe. A repeated request with
the same key returns the cached `200` response instead of adding a second term.

Each successful renewal writes a `user.renewed` entry to the tag's activity
trail (`GET /users/:username/activity`).

## Known limits

- Federation caches positive results for up to 5 minutes (`FEDERATION_TTL`).
  An expired tag can keep resolving from cache for up to that long after it
  lapses.
- The renewal signature has no nonce or timestamp, so a captured signature can
  be replayed to renew again. Each replay only extends the owner's own tag, but
  it can keep a tag alive that the owner meant to let lapse.
- Expired tags are not purged or released. Lifting the reservation needs a
  separate decision.
