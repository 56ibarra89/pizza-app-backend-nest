import { isBusinessDateExpired } from '../../common/time/business-time.util';
import { getConfiguredInvoicePrefix } from '../../correlativos/validators/invoice-number';

export interface CorrelativoRangeCandidate {
  id: string;
  resolutionNumber: string;
  prefix: string;
  startNumber: number;
  endNumber: number;
  currentNumber: number;
  expirationDate: Date;
  status: 'ACTIVO' | 'AGOTADO' | 'VENCIDO' | 'RESERVADO';
}

export interface ContingencyCorrelativoValidationResult {
  valid: boolean;
  reasonCode?:
    | 'CORRELATIVO_NOT_RESERVED'
    | 'CORRELATIVO_EXPIRED'
    | 'CORRELATIVO_EXHAUSTED'
    | 'CORRELATIVO_PREFIX_RANGE_OVERLAP';
  message: string;
}

/**
 * Valida que el correlativo autorizado para facturar en contingencia no pueda solaparse
 * con ningún número emitido (o potencialmente emitido sin sincronizar) en el servidor local.
 * Sólo sirve un rango RESERVADO: el local nunca lo consume, así que no importa si alcanzó
 * a enviar sus últimas ventas antes de caer.
 */
export function validateContingencyCorrelativoSafety(params: {
  candidate: CorrelativoRangeCandidate;
  existingCorrelativos: CorrelativoRangeCandidate[];
  now?: Date;
}): ContingencyCorrelativoValidationResult {
  const { candidate, existingCorrelativos } = params;
  const now = params.now ?? new Date();

  if (candidate.status !== 'RESERVADO') {
    return {
      valid: false,
      reasonCode: 'CORRELATIVO_NOT_RESERVED',
      message: `El correlativo ${candidate.resolutionNumber} (${candidate.prefix}) no está reservado para emergencias.`,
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

  const normalizedPrefix = getConfiguredInvoicePrefix(
    candidate.prefix,
  ).toUpperCase();
  const peersSamePrefix = existingCorrelativos.filter(
    (item) =>
      item.id !== candidate.id &&
      getConfiguredInvoicePrefix(item.prefix).toUpperCase() ===
        normalizedPrefix,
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
  }

  return {
    valid: true,
    message:
      peersSamePrefix.length === 0
        ? `Serie exclusiva "${candidate.prefix}" (${candidate.startNumber}..${candidate.endNumber}) verificada sin solapamiento.`
        : `Rango "${candidate.prefix}" (${candidate.startNumber}..${candidate.endNumber}) verificado sin solapamiento.`,
  };
}
