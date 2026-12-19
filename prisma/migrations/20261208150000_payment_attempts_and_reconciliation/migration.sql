-- CreateTable: PaymentAttempt (idempotencia persistente de intentos de pago y emisión de factura)
CREATE TABLE "PaymentAttempt" (
    "attemptId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "targetOrderId" TEXT NOT NULL,
    "resultOrderId" TEXT NOT NULL,
    "parentOrderId" TEXT,
    "invoiceNumber" TEXT,
    "actorUserId" TEXT,
    "requestFingerprint" TEXT NOT NULL,
    "externalReferences" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAttempt_pkey" PRIMARY KEY ("attemptId")
);

-- CreateTable: ReconciliationItem (bandeja de conciliación para operaciones locales previas no replicadas)
CREATE TABLE "ReconciliationItem" (
    "id" TEXT NOT NULL,
    "outboxEventId" TEXT,
    "originId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "sequenceNumber" BIGINT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "conflictCode" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'BLOCKING',
    "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
    "businessDate" TEXT NOT NULL,
    "tableIds" JSONB,
    "shiftId" TEXT,
    "invoiceNumber" TEXT,
    "paymentReferences" JSONB,
    "summary" TEXT NOT NULL,
    "localPayload" JSONB NOT NULL,
    "cloudSnapshot" JSONB,
    "resolutionAction" TEXT,
    "resolutionNotes" TEXT,
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReconciliationItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentAttempt_targetOrderId_idx" ON "PaymentAttempt"("targetOrderId");

-- CreateIndex
CREATE INDEX "PaymentAttempt_resultOrderId_idx" ON "PaymentAttempt"("resultOrderId");

-- CreateIndex
CREATE INDEX "PaymentAttempt_createdAt_idx" ON "PaymentAttempt"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationItem_outboxEventId_key" ON "ReconciliationItem"("outboxEventId");

-- CreateIndex
CREATE INDEX "ReconciliationItem_status_createdAt_idx" ON "ReconciliationItem"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ReconciliationItem_entityType_entityId_idx" ON "ReconciliationItem"("entityType", "entityId");
