-- Enforce uniqueness for recorded Stellar transaction hashes (issue #240).
--
-- A given on-chain transaction must map to at most one payment row, so a
-- replayed or duplicated record cannot double-count a payment. Rows with a
-- NULL transaction_hash remain allowed: PostgreSQL treats NULLs as distinct
-- in unique indexes.
--
-- If duplicate non-NULL hashes already exist, this statement fails and the
-- migration must be resolved manually (dedupe the rows) before re-running.
CREATE UNIQUE INDEX IF NOT EXISTS "payments_transaction_hash_key" ON "payments"("transaction_hash");
