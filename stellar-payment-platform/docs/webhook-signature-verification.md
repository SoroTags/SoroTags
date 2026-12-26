# Webhook Signature Verification

Every webhook delivery from the Stellar Tags payment platform is signed so that merchants can verify the payload originated from us and was not tampered with in transit.

## When `payment.received` Is Sent

A `payment.received` webhook is dispatched only after the payment is settled: the Stellar transaction must have succeeded on-ledger (Horizon reports `transaction_successful: false` for failed transactions). Payments from failed transactions never produce a webhook, so merchants will not be notified of funds that did not arrive.

## Signature Headers

Each delivery includes the signature in **two** HTTP headers:

| Header | Status | Description |
| --- | --- | --- |
| `X-Webhook-Signature` | **Canonical** | The primary header. Always present. Use this header for verification. |
| `X-Stellar-Tags-Signature` | **Deprecated** | Backward-compatible alias. Always present for now, but will be removed in a future release. |

Both headers carry the **same** HMAC signature value. You may read either one, but you should migrate to `X-Webhook-Signature` as soon as possible.

### Which header takes precedence?

If both headers are present (which is the case for every delivery today), they contain identical values, so verification will succeed regardless of which one you read. However:

- **`X-Webhook-Signature` is authoritative.** If the two headers ever disagree (for example, due to a proxy or middleware rewriting one of them), you **must** verify against `X-Webhook-Signature` and reject the request if it does not match.
- **`X-Stellar-Tags-Signature` is a fallback only.** Read it only if `X-Webhook-Signature` is absent, and treat a request that carries only the alias as a signal that you are running against a deprecated integration path.

> **Security note:** Do not disable signature verification because you are unsure which header to read. Both headers are always sent, and `X-Webhook-Signature` is always the correct one to check.

## Deprecation Notice for `X-Stellar-Tags-Signature`

The `X-Stellar-Tags-Signature` header is **deprecated** and is retained only for backward compatibility with older integrations.

- **Target removal version:** `v2.0.0`
- **Target removal date:** `2026-01-01`

After the removal date, deliveries will include only `X-Webhook-Signature`. Integrations that read only the alias header will stop verifying successfully at that point. Migrate to `X-Webhook-Signature` before the removal date.

When a merchant request is observed using only the alias header, the platform emits a deprecation warning in its logs to help identify integrations that still need to migrate.

## Payload Schema Version

Every webhook body includes a top-level `schema_version` string (currently `"1.0"`). It is part of the signed body, so it is covered by the signature and can be trusted once verification passes.

- Additive changes (new optional fields) keep the same version. Ignore fields you do not recognise.
- Breaking changes (renamed, removed, or re-typed fields) bump the major part. Receivers should reject or branch on versions they do not support.
- Payloads replayed from the dead-letter queue keep the version they were created with. Events created before versioning was introduced have no `schema_version`; treat a missing value as `"1.0"`.

## Rotating the Signing Secret

Call `POST /webhooks/:id/rotate-secret` (authenticated like `DELETE /webhooks/:id`) to issue a new signing secret. The new secret is returned once, along with `previous_secret_expires_at`.

For 24 hours after a rotation (until `previous_secret_expires_at`):

- `X-Webhook-Signature` is signed with the **new** secret.
- `X-Webhook-Previous-Signature` is also sent, signed with the **old** secret.

Update your verifier to the new secret and check `X-Webhook-Signature`. Merchants that have not switched yet can keep checking `X-Webhook-Previous-Signature` with the old secret, so no deliveries are missed. After the window closes the header is no longer sent.

Rotation is rejected with `409` while a previous secret is still in its overlap window. Delete and re-create the webhook if you need to invalidate the old secret immediately.

Retries of an in-flight delivery are signed with the webhook's current secret. Dead-letter replays use the secret captured when the entry was moved to the DLQ.

## Verifying a Signature

1. Read the raw request body **before** any JSON parsing or middleware that may mutate it.
2. Read the signature from `X-Webhook-Signature` (fall back to `X-Stellar-Tags-Signature` only if the canonical header is missing).
3. Compute the HMAC of the raw body using your webhook signing secret and the algorithm documented in the API reference.
4. Compare the computed value to the header value using a **constant-time** comparison.
5. Reject the request if the values do not match.

### Example (Node.js)

```js
const crypto = require('crypto');

function verifyWebhook(rawBody, headers, secret) {
  const signature =
    headers['x-webhook-signature'] ||
    headers['x-stellar-tags-signature']; // deprecated fallback

  if (!signature) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');

  if (a.length !== b.length) {
    return false;
  }

  return crypto.timingSafeEqual(a, b);
}
```

## Subscribed Events

`POST /webhooks` accepts an optional `events` array. Omitting it, or passing `"*"`, subscribes to every event. Any other name must be one of the following, otherwise the request is rejected with `400`:

| Event | Sent when |
|---|---|
| `payment.received` | A payment arrives at the merchant's address. |
| `payment_intent.processing` | A payment intent moves to `PROCESSING`. |
| `payment_intent.completed` | A payment intent moves to `COMPLETED`. |
| `payment_intent.failed` | A payment intent moves to `FAILED`. |
| `payment_intent.cancelled` | A payment intent moves to `CANCELLED`. |

Payment-state events are sent to the webhooks registered for the intent's `to` address. Each intent status produces one event with a stable `event_id`, and the delivery job is keyed on that id, so a re-applied transition does not enqueue a second delivery while the first job is still retained. Their `data` object contains `payment_intent_id`, `external_id`, `status`, `from`, `to`, `amount` and `asset`.

## Migration Checklist

- [ ] Update verification code to read `X-Webhook-Signature`.
- [ ] Keep the `X-Stellar-Tags-Signature` fallback only until the removal date (`2026-01-01`, `v2.0.0`).
- [ ] Ensure the raw request body is used for HMAC computation.
- [ ] Use constant-time comparison for signature checks.
- [ ] Remove any code paths that skip verification when the canonical header is missing.

## Signed Test Delivery (`POST /v1/webhooks/:id/test`)

Authenticated webhook owners can trigger an on-demand signed test delivery to verify endpoint reachability and HMAC verification without creating or mutating any payment records:

```http
POST /v1/webhooks/{id}/test
Content-Type: application/json
```

- The platform signs a synthetic `webhook.test` event (`test: true`) using the endpoint's stored signing secret and the same delivery pipeline (`X-Webhook-Signature`, `X-Stellar-Tags-Signature`, `X-Webhook-Timestamp`, SSRF validation, and timeout) as live payment webhooks.
- The signature is computed as `HMAC-SHA256(secret, "${X-Webhook-Timestamp}.${rawBody}")`.
- Responses:
  - `200 OK`: the endpoint acknowledged the signed test delivery with a 2xx status.
  - `400 Bad Request`: the webhook URL failed SSRF safety validation (`SSRF_BLOCKED`).
  - `404 Not Found`: the webhook does not exist or is not owned by the authenticated caller.
  - `502 Bad Gateway`: the remote endpoint returned a non-2xx status or could not be reached (`WEBHOOK_DELIVERY_FAILED`).
  - `504 Gateway Timeout`: the remote endpoint did not respond before the delivery timeout (`WEBHOOK_DELIVERY_TIMEOUT`).

## Delivery History

Endpoint owners can review recent delivery attempts for a webhook they registered:

```
GET /v1/webhooks/{id}/deliveries?limit=20&cursor=<id>
```

- Authenticated the same way as `GET /v1/webhooks` (API key owner or username signature).
- Results are newest first. `limit` defaults to 20 and is capped at 100; a non-positive or non-numeric `limit` returns `400 INVALID_INPUT`.
- Pass the returned `nextCursor` as `cursor` to fetch the next page. `hasMore` is `true` while more pages exist.
- A webhook the caller does not own (or that does not exist) returns `404`. Delivery rows for other users' endpoints are never returned.
- Each delivery includes `id`, `event_type`, `status` (`pending`, `delivered` or `dead_letter`), `attempt_count`, `last_error`, `delivered_at` and `created_at`. Event payloads are not returned.
