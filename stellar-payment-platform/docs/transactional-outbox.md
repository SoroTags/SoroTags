# Transactional outbox for payment-state notifications

Payment intent status changes (for example `PENDING → CANCELLED` via
`POST /v1/payments/:id/cancel`) notify merchant webhooks. Notifications are
not sent inline from the request. Instead, each change writes an `outbox_events`
row in the same database transaction as the status update, so the change and
its notification commit or roll back together.

## Flow

1. The API updates the payment intent and inserts an outbox row
   (`event_type = payment_intent.status_changed`, `status = pending`) in one
   transaction. If either write fails, neither is committed.
2. The Horizon listener process runs the outbox relay every
   `OUTBOX_RELAY_INTERVAL_MS` (default `5000`). It publishes pending rows,
   oldest first, to the merchant's webhooks (the `to` address of the intent).
3. After every matching webhook job is enqueued, the row is marked
   `status = published`.

## Webhook payload

```json
{
  "event": "payment_intent.status_changed",
  "event_id": "outbox-<outbox_event_id>",
  "timestamp": "2026-12-23T10:00:00.000Z",
  "network": "testnet",
  "data": {
    "id": "<payment_intent_id>",
    "external_id": null,
    "from": "G...",
    "to": "G...",
    "amount": "10",
    "asset": "native",
    "previous_status": "PENDING",
    "status": "CANCELLED"
  }
}
```

Webhooks that subscribe through `events` receive this event only when
`payment_intent.status_changed` is in the subscription list (or the list is `*`).

## Delivery guarantees

- **At-least-once.** A row is marked published only after its webhook jobs are
  enqueued. A crash in between re-publishes the row on the next tick.
- **Deduplicated per webhook.** `event_id` is derived from the outbox row id, and
  the BullMQ job id is derived from `webhook id + event_id`. A re-publish does
  not create a second job while the first job is still retained.
  Completed jobs are kept only for the last 1000, so a re-publish after that
  window can deliver again. Consumers should treat `event_id` as an idempotency key.
- **Bounded retries.** A row that fails to publish `OUTBOX_MAX_ATTEMPTS` times
  (default `10`) stops being retried. It stays `pending`, and `last_error` is
  set so an operator can find it.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `OUTBOX_RELAY_INTERVAL_MS` | `5000` | Relay tick interval (listener process) |
| `OUTBOX_RELAY_BATCH_SIZE` | `50` | Max rows drained per tick |
| `OUTBOX_MAX_ATTEMPTS` | `10` | Publish attempts before a row is parked |

## Operational notes

- The relay requires Redis (`REDIS_URL`), the same as the webhook worker.
- Rows are never deleted by this change. `published` rows accumulate. A
  retention job is a follow-up.
- Run `npx prisma migrate deploy` and `npx prisma generate` before starting the
  API or listener. The `outbox_events` table and the `prisma.outboxEvent` client
  are required.
