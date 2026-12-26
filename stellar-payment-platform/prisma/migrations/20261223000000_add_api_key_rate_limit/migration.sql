-- AlterTable
-- Optional per-key requests-per-minute quota. NULL means the key uses the
-- global RATE_LIMIT_AUTHENTICATED default.
ALTER TABLE "api_keys" ADD COLUMN "rate_limit_per_minute" INTEGER;
