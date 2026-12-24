import {
  validateContingencyCorrelativoSafety,
  type CorrelativoRangeCandidate,
} from './contingency-correlativo.validator';

const range = (
  changes: Partial<CorrelativoRangeCandidate>,
): CorrelativoRangeCandidate => ({
  id: 'emergencia',
  resolutionNumber: 'RES-EMG',
  prefix: 'EMG-',
  startNumber: 1,
  endNumber: 500,
  currentNumber: 1,
  expirationDate: new Date('2027-06-30T23:59:59.000Z'),
  status: 'RESERVADO',
  ...changes,
});

const local = range({ id: 'local', prefix: 'LOC-', status: 'ACTIVO' });
const now = new Date('2026-12-24T18:00:00.000Z');

describe('validateContingencyCorrelativoSafety', () => {
  const evaluate = (
    candidate: CorrelativoRangeCandidate,
    ...others: CorrelativoRangeCandidate[]
  ) =>
    validateContingencyCorrelativoSafety({
      candidate,
      existingCorrelativos: [candidate, ...others],
      now,
    });

  it('acepta un rango reservado con serie propia', () => {
    expect(evaluate(range({}), local).valid).toBe(true);
  });

  it('rechaza el rango activo del servidor local', () => {
    expect(evaluate(local, range({})).reasonCode).toBe(
      'CORRELATIVO_NOT_RESERVED',
    );
  });

  it('rechaza un rango vencido o sin números disponibles', () => {
    expect(
      evaluate(range({ expirationDate: new Date('2026-12-01T00:00:00.000Z') }))
        .reasonCode,
    ).toBe('CORRELATIVO_EXPIRED');
    expect(evaluate(range({ currentNumber: 501 })).reasonCode).toBe(
      'CORRELATIVO_EXHAUSTED',
    );
  });

  it('detecta el cruce aunque el prefijo guardado incluya el mes', () => {
    expect(
      evaluate(range({ prefix: 'DIC26-LOC-' }), local).reasonCode,
    ).toBe('CORRELATIVO_PREFIX_RANGE_OVERLAP');
  });
});
