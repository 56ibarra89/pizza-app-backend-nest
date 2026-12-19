import { isBusinessDateExpired } from '../../common/time/business-time.util';

export interface CorrelativoRangeCandidate {
  id: string;
  resolutionNumber: string;
  prefix: string;
  startNumber: number;
  endNumber: number;
  currentNumber: number;
  expirationDate: Date;
  status: 'ACTIVO' | 'AGOTADO' | 'VENCIDO';
}

export interface ContingencyCorrelativoValidationResult {
  valid: boolean;
  reasonCode?:
    | 'CORRELATIVO_NOT_ACTIVE'
    | 'CORRELATIVO_EXPIRED'
    | 'CORRELATIVO_EXHAUSTED'
    | 'CORRELATIVO_PREFIX_RANGE_OVERLAP'
    | 'CORRELATIVO_SAME_PREFIX_UNSEALED_LOCAL';
  message: string;
}

/**
 * Valida que el correlativo autorizado para facturar en contingencia no pueda solaparse
 * con ningún número emitido (o potencialmente emitido sin sincronizar) en el servidor local.
 */
export function validateContingencyCorrelativoSafety(params: {
  candidate: CorrelativoRangeCandidate;
  existingCorrelativos: CorrelativoRangeCandidate[];
  localFenceSealedWithZeroPendingGaps: boolean;
  now?: Date;
}): ContingencyCorrelativoValidationResult {
  const { candidate, existingCorrelativos } = params;
  const now = params.now ?? new Date();

  if (candidate.status !== 'ACTIVO') {
    return {
      valid: false,
      reasonCode: 'CORRELATIVO_NOT_ACTIVE',
      message: `El correlativo ${candidate.resolutionNumber} (${candidate.prefix}) no está ACTIVO.`,
    };
  }

  if (isBusinessDateExpired(candidate.expirationDate, now)) {
    return {
      valid: false,
      reasonCode: 'CORRELATIVO_EXPIRED',
      message: `El correlativo ${candidate.resolutionNumber} (${candidate.prefix}) se encuentra vencido en horario comercial America/Managua.`,
    };
  }

  if (candidate.currentNumber > candidate.endNumber) {
    return {
      valid: false,
      reasonCode: 'CORRELATIVO_EXHAUSTED',
      message: `El correlativo ${candidate.resolutionNumber} (${candidate.prefix}) no tiene folios disponibles.`,
    };
  }

  const normalizedPrefix = candidate.prefix.trim().toUpperCase();
  const peersSamePrefix = existingCorrelativos.filter(
    (item) =>
      item.id !== candidate.id &&
      item.prefix.trim().toUpperCase() === normalizedPrefix,
  );

  for (const peer of peersSamePrefix) {
    const rangesOverlap =
      candidate.startNumber <= peer.endNumber &&
      peer.startNumber <= candidate.endNumber;
    if (rangesOverlap) {
      return {
        valid: false,
        reasonCode: 'CORRELATIVO_PREFIX_RANGE_OVERLAP',
        message:
          `El rango ${candidate.prefix}${candidate.startNumber}..${candidate.endNumber} se solapa con el talonario ` +
          `${peer.resolutionNumber} (${peer.prefix}${peer.startNumber}..${peer.endNumber}). ` +
          `Usa una serie/prefijo exclusivo de contingencia o un rango estrictamente superior a ${peer.endNumber}.`,
      };
    }

    if (
      !params.localFenceSealedWithZeroPendingGaps &&
      candidate.startNumber <= peer.endNumber
    ) {
      return {
        valid: false,
        reasonCode: 'CORRELATIVO_SAME_PREFIX_UNSEALED_LOCAL',
        message:
          `No se confirmó el cierre completo de folios locales del prefijo "${candidate.prefix}". ` +
          `Usa un prefijo exclusivo de contingencia o un rango posterior a ${peer.endNumber}.`,
      };
    }
  }

  return {
    valid: true,
    message:
      peersSamePrefix.length === 0
        ? `Serie exclusiva "${candidate.prefix}" (${candidate.startNumber}..${candidate.endNumber}) verificada sin solapamiento.`
        : `Rango "${candidate.prefix}" (${candidate.startNumber}..${candidate.endNumber}) verificado por encima de los talonarios previos.`,
  };
}
