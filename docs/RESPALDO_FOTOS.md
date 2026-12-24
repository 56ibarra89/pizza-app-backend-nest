# Respaldo de fotografías (fase 2.4.1)

Las fotos del catálogo se guardan en `ProductPhoto.data`, junto a su versión y su huella `sha256`. Cada respaldo `.sql` incluye la base y las fotos de una misma instantánea.

## Puesta en marcha en el servidor local

1. Genera un respaldo y copia la carpeta de fotos actual (`PRODUCT_PHOTO_DIR` o `storage/product-photos`).
2. Detén la API. Ejecuta `npm run prisma:generate`, `npm run build` y `npm run prisma:migrate:deploy`.
3. Revisa la importación con `node scripts/import-product-photos.mjs`. Comprueba la base y la carpeta que muestra.
4. Importa con `node scripts/import-product-photos.mjs --apply`. Se puede repetir y nunca borra archivos.
5. Inicia la API y genera un respaldo. Si falta alguna imagen, el administrador recibe un aviso.

Conserva los WebP originales hasta aprobar un ensayo de restauración.

## Ensayo de restauración

```bash
node scripts/verify-isolated-restore.mjs <respaldo.sql> --db-url <URL> --report-out <acta.json>
```

Crea una base temporal, restaura, compara cada foto con su huella y elimina la base. El acta lista producto, versión, tamaño y huella. `COPIA PARCIAL` indica fotos sin imagen o alteradas.

Usa `pg_dump` y `psql` de la misma versión mayor que el servidor (`PG_DUMP_PATH` y `PSQL_PATH`). Un volcado hecho con `pg_dump` 17 o posterior no se restaura en PostgreSQL 16 porque incluye `transaction_timeout`. Por eso la aplicación descarta el respaldo y avisa si `pg_dump` es más nuevo que el servidor. Tampoco inicia una restauración, porque su copia de seguridad previa no serviría.

## Límites

- Un respaldo anterior al 23 de diciembre de 2026 no se restaura sobre la base actual: PostgreSQL lo rechaza sin cambios. Restáuralo en una base vacía y aplica después las migraciones.
- La base restaurada incluye las colas de fotos y catálogo de esa fecha. Antes de restaurar, usa `R2_PHOTO_MODE=off` y deja vacía `SYNC_CATALOG_REMOTE_URL`. La conciliación con R2 corresponde a la fase 2.4.2.
- La retención automática no borra copias de `BACKUP_EXTERNAL_DIR`.

## Reversión

Vuelve a la versión anterior del código. Las columnas nuevas pueden quedarse en la base. Las fotos subidas después del cambio solo existen en PostgreSQL y habrá que subirlas otra vez. Antes de volver a avanzar, vacía `data` y `sha256` y repite la importación.
