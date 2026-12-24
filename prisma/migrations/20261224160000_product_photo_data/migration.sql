-- La imagen viaja en la misma instantánea que sus metadatos.
-- Quedan nulas hasta importar los WebP previos con scripts/import-product-photos.mjs.
ALTER TABLE "ProductPhoto"
    ADD COLUMN "data" BYTEA,
    ADD COLUMN "sha256" TEXT;
