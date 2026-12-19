-- CreateTable: WriteAuthorityState (estado persistente de autoridad de escritura y bloqueo local)
CREATE TABLE "WriteAuthorityState" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "nodeOriginId" TEXT NOT NULL,
    "operationalMode" TEXT NOT NULL,
    "writeEnabled" BOOLEAN NOT NULL DEFAULT false,
    "activeOriginId" TEXT,
    "generation" INTEGER NOT NULL DEFAULT 1,
    "priorOriginId" TEXT,
    "priorGeneration" INTEGER,
    "priorContiguousSequence" BIGINT,
    "isolationConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "isolationMethod" TEXT,
    "authorizedBy" TEXT,
    "authorizedAt" TIMESTAMP(3),
    "incidentNotes" TEXT,
    "allowedOperations" JSONB,
    "contingencyCorrelativoId" TEXT,
    "uncertainTableIds" JSONB,
    "uncertainShiftIds" JSONB,
    "fenceToken" TEXT,
    "fencedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WriteAuthorityState_pkey" PRIMARY KEY ("id")
);

-- CreateTable: WriteAuthorityTransition (bitácora inmutable de cambios de período y aislamiento)
CREATE TABLE "WriteAuthorityTransition" (
    "id" TEXT NOT NULL,
    "fromMode" TEXT NOT NULL,
    "toMode" TEXT NOT NULL,
    "fromGeneration" INTEGER NOT NULL,
    "toGeneration" INTEGER NOT NULL,
    "activeOriginId" TEXT,
    "priorContiguousSequence" BIGINT,
    "isolationConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "isolationMethod" TEXT,
    "actorUsername" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WriteAuthorityTransition_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WriteAuthorityTransition_createdAt_idx" ON "WriteAuthorityTransition"("createdAt");
