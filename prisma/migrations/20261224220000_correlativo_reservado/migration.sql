-- Rango de facturas apartado para contingencia: el servidor local nunca lo consume
-- y la nube sólo puede facturar con él.
ALTER TYPE "CorrelativoStatus" ADD VALUE IF NOT EXISTS 'RESERVADO';
