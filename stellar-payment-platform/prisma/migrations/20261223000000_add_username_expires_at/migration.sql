-- Renewal lifecycle for tags: add the nullable expires_at column.
-- Existing rows stay NULL, which means "never expires", so no current tag
-- stops resolving when this migration is applied.
ALTER TABLE "username_registry" ADD COLUMN "expires_at" TIMESTAMP(3);
