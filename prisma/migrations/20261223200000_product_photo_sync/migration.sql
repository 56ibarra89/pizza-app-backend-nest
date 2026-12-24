CREATE TABLE "ProductPhotoSync" (
    "productId" TEXT NOT NULL PRIMARY KEY,
    "revision" UUID NOT NULL,
    "version" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMP(3)
);

CREATE INDEX "ProductPhotoSync_nextAttemptAt_idx" ON "ProductPhotoSync" ("nextAttemptAt");

-- Las fotos guardadas antes de activar R2 también deben publicarse.
INSERT INTO "ProductPhotoSync" ("productId", "revision", "version")
SELECT "productId", "version", "version" FROM "ProductPhoto";
