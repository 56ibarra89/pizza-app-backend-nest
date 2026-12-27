-- Código del teléfono para entrar en la nube. Todas las cuentas empiezan sin él.
ALTER TABLE "User" ADD COLUMN "secondFactorSecret" TEXT,
ADD COLUMN "secondFactorLastStep" INTEGER,
ADD COLUMN "secondFactorRecovery" TEXT[] DEFAULT ARRAY[]::TEXT[];
