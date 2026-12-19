-- Identificadores estables de sincronización (compatibles con filas existentes e inserciones previas)
ALTER TABLE "Payment" ADD COLUMN IF NOT EXISTS "syncId" TEXT;
UPDATE "Payment" SET "syncId" = gen_random_uuid()::text WHERE "syncId" IS NULL;
ALTER TABLE "Payment" ALTER COLUMN "syncId" SET DEFAULT gen_random_uuid()::text;
ALTER TABLE "Payment" ALTER COLUMN "syncId" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "Payment_syncId_key" ON "Payment"("syncId");

ALTER TABLE "OrderItem" ADD COLUMN IF NOT EXISTS "syncId" TEXT;
UPDATE "OrderItem" SET "syncId" = gen_random_uuid()::text WHERE "syncId" IS NULL;
ALTER TABLE "OrderItem" ALTER COLUMN "syncId" SET DEFAULT gen_random_uuid()::text;
ALTER TABLE "OrderItem" ALTER COLUMN "syncId" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "OrderItem_syncId_key" ON "OrderItem"("syncId");

ALTER TABLE "OrderItemExtra" ADD COLUMN IF NOT EXISTS "syncId" TEXT;
UPDATE "OrderItemExtra" SET "syncId" = gen_random_uuid()::text WHERE "syncId" IS NULL;
ALTER TABLE "OrderItemExtra" ALTER COLUMN "syncId" SET DEFAULT gen_random_uuid()::text;
ALTER TABLE "OrderItemExtra" ALTER COLUMN "syncId" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "OrderItemExtra_syncId_key" ON "OrderItemExtra"("syncId");

ALTER TABLE "HappyHourPromotion" ADD COLUMN IF NOT EXISTS "syncId" TEXT;
UPDATE "HappyHourPromotion" SET "syncId" = gen_random_uuid()::text WHERE "syncId" IS NULL;
ALTER TABLE "HappyHourPromotion" ALTER COLUMN "syncId" SET DEFAULT gen_random_uuid()::text;
ALTER TABLE "HappyHourPromotion" ALTER COLUMN "syncId" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "HappyHourPromotion_syncId_key" ON "HappyHourPromotion"("syncId");

ALTER TABLE "DiscountPromotion" ADD COLUMN IF NOT EXISTS "syncId" TEXT;
UPDATE "DiscountPromotion" SET "syncId" = gen_random_uuid()::text WHERE "syncId" IS NULL;
ALTER TABLE "DiscountPromotion" ALTER COLUMN "syncId" SET DEFAULT gen_random_uuid()::text;
ALTER TABLE "DiscountPromotion" ALTER COLUMN "syncId" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "DiscountPromotion_syncId_key" ON "DiscountPromotion"("syncId");

-- Enums de sincronización
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SyncOutboxStatus') THEN
    CREATE TYPE "SyncOutboxStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SyncReceiptOutcome') THEN
    CREATE TYPE "SyncReceiptOutcome" AS ENUM ('APPLIED', 'SUPERSEDED');
  END IF;
END $$;

-- Cola transaccional de envíos pendientes (outbox)
CREATE TABLE IF NOT EXISTS "SyncOutboxEvent" (
  "id" TEXT NOT NULL,
  "sequenceNumber" BIGSERIAL NOT NULL,
  "originId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 1,
  "schemaVersion" INTEGER NOT NULL DEFAULT 1,
  "entityType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "entityVersionAt" TIMESTAMP(3) NOT NULL,
  "businessDate" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" "SyncOutboxStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextRetryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastAttemptAt" TIMESTAMP(3),
  "lastError" TEXT,
  "confirmedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "SyncOutboxEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SyncOutboxEvent_sequenceNumber_key" ON "SyncOutboxEvent"("sequenceNumber");
CREATE INDEX IF NOT EXISTS "SyncOutboxEvent_status_nextRetryAt_sequenceNumber_idx" ON "SyncOutboxEvent"("status", "nextRetryAt", "sequenceNumber");
CREATE INDEX IF NOT EXISTS "SyncOutboxEvent_originId_generation_sequenceNumber_idx" ON "SyncOutboxEvent"("originId", "generation", "sequenceNumber");
CREATE INDEX IF NOT EXISTS "SyncOutboxEvent_status_confirmedAt_idx" ON "SyncOutboxEvent"("status", "confirmedAt");
CREATE INDEX IF NOT EXISTS "SyncOutboxEvent_entityType_entityId_idx" ON "SyncOutboxEvent"("entityType", "entityId");

-- Recibos idempotentes en el receptor
CREATE TABLE IF NOT EXISTS "SyncReceipt" (
  "eventId" TEXT NOT NULL,
  "originId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "sequenceNumber" BIGINT NOT NULL,
  "entityType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "entityVersionAt" TIMESTAMP(3) NOT NULL,
  "outcome" "SyncReceiptOutcome" NOT NULL DEFAULT 'APPLIED',
  "appliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "SyncReceipt_pkey" PRIMARY KEY ("eventId")
);

CREATE INDEX IF NOT EXISTS "SyncReceipt_originId_generation_sequenceNumber_idx" ON "SyncReceipt"("originId", "generation", "sequenceNumber");
CREATE INDEX IF NOT EXISTS "SyncReceipt_appliedAt_idx" ON "SyncReceipt"("appliedAt");

-- Punto de avance por origen y generación
CREATE TABLE IF NOT EXISTS "SyncOriginCheckpoint" (
  "originId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "contiguousSequence" BIGINT NOT NULL DEFAULT 0,
  "highestSequenceSeen" BIGINT NOT NULL DEFAULT 0,
  "appliedEventsCount" INTEGER NOT NULL DEFAULT 0,
  "supersededEventsCount" INTEGER NOT NULL DEFAULT 0,
  "lastEventTimestamp" TIMESTAMP(3),
  "lastBatchReceivedAt" TIMESTAMP(3),
  "lastHeartbeatAt" TIMESTAMP(3),
  "pendingGaps" JSONB,
  "lastError" TEXT,
  "lastErrorAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "SyncOriginCheckpoint_pkey" PRIMARY KEY ("originId", "generation")
);

-- Control de versión monotónico por entidad aplicada
CREATE TABLE IF NOT EXISTS "SyncEntityVersion" (
  "entityType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "versionAt" TIMESTAMP(3) NOT NULL,
  "originId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL,
  "sequenceNumber" BIGINT NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "SyncEntityVersion_pkey" PRIMARY KEY ("entityType", "entityId")
);
