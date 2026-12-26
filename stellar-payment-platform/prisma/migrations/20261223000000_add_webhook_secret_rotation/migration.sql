-- Signing-secret rotation: the replaced secret keeps signing a second header
-- until previous_secret_expires_at, so merchants can switch without delivery gaps.
ALTER TABLE "webhooks" ADD COLUMN "previous_secret" TEXT;
ALTER TABLE "webhooks" ADD COLUMN "previous_secret_expires_at" TIMESTAMP(3);
