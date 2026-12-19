-- Stores `routed` events from the payment_router contract, including the
-- optional memo merchants use for off-chain reconciliation.
CREATE TABLE "payment_events" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "transaction_hash" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "from_address" TEXT NOT NULL,
    "to_address" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "memo" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_events_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payment_events_event_id_key" ON "payment_events"("event_id");
CREATE INDEX "payment_events_to_address_memo_idx" ON "payment_events"("to_address", "memo");
CREATE INDEX "payment_events_transaction_hash_idx" ON "payment_events"("transaction_hash");
