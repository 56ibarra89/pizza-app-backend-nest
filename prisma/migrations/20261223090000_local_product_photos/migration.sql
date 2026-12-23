CREATE TABLE "ProductPhoto" (
    "productId" TEXT NOT NULL,
    "version" UUID NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductPhoto_pkey" PRIMARY KEY ("productId"),
    CONSTRAINT "ProductPhoto_productId_fkey" FOREIGN KEY ("productId")
        REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProductPhoto_version_key" ON "ProductPhoto"("version");
