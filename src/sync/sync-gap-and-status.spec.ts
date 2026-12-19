import { advanceCheckpointWatermark } from './validators/sync-gap-detector';
import { computeExponentialBackoffMs } from './services/sync-sender.service';
import { evaluateCheckpointFreshness } from './services/sync-status.service';

describe('Sync Gap Detector, Backoff & Freshness State Machines', () => {
  it('avanza contiguousSequence sobre huecos legítimos de secuencias PostgreSQL abortadas', () => {
    // 101 y 102 se confirmaron; 103 hizo ROLLBACK en PostgreSQL; 104 se confirmó con previousCommittedSequence=102
    const result = advanceCheckpointWatermark({
      contiguousSequence: 0,
      highestSequenceSeen: 0,
      priorState: { buffered: [] },
      incomingEvents: [
        { sequenceNumber: 101, previousCommittedSequence: null },
        { sequenceNumber: 102, previousCommittedSequence: 101 },
        { sequenceNumber: 104, previousCommittedSequence: 102 },
      ],
      nowIso: '2026-12-07T18:00:00.000Z',
    });

    expect(result.contiguousSequence).toBe(104);
    expect(result.highestSequenceSeen).toBe(104);
    expect(result.visibleGaps).toEqual([]);
    expect(result.nextState.buffered).toEqual([]);
  });

  it('retiene contiguousSequence ante un cambio realmente faltante y lo destraba al recibirlo después', () => {
    // El receptor está en 102; llega 105 cuyo predecesor real es 104 (falta 104)
    const step1 = advanceCheckpointWatermark({
      contiguousSequence: 102,
      highestSequenceSeen: 102,
      priorState: { buffered: [] },
      incomingEvents: [{ sequenceNumber: 105, previousCommittedSequence: 104 }],
      nowIso: '2026-12-07T18:05:00.000Z',
    });

    expect(step1.contiguousSequence).toBe(102);
    expect(step1.highestSequenceSeen).toBe(105);
    expect(step1.visibleGaps).toEqual([
      {
        afterSequence: 102,
        missingThroughSequence: 104,
        detectedAt: '2026-12-07T18:05:00.000Z',
      },
    ]);

    // Ahora llega el evento atrasado 104 (cuyo predecesor fue 102, porque 103 fue un rollback legítimo)
    const step2 = advanceCheckpointWatermark({
      contiguousSequence: step1.contiguousSequence,
      highestSequenceSeen: step1.highestSequenceSeen,
      priorState: step1.nextState,
      incomingEvents: [{ sequenceNumber: 104, previousCommittedSequence: 102 }],
      nowIso: '2026-12-07T18:06:00.000Z',
    });

    expect(step2.contiguousSequence).toBe(105);
    expect(step2.highestSequenceSeen).toBe(105);
    expect(step2.visibleGaps).toEqual([]);
    expect(step2.nextState.buffered).toEqual([]);
  });

  it('evalúa frescura UP_TO_DATE, DELAYED y UNKNOWN según señales y huecos', () => {
    const now = new Date('2026-12-07T18:00:00.000Z');

    expect(
      evaluateCheckpointFreshness({
        lastBatchReceivedAt: null,
        hasPendingGaps: false,
        hasActiveError: false,
        staleSeconds: 120,
        unknownSeconds: 3600,
        now,
      }),
    ).toEqual({
      ageSinceLastBatchSeconds: null,
      freshnessStatus: 'UNKNOWN',
    });

    expect(
      evaluateCheckpointFreshness({
        lastBatchReceivedAt: new Date('2026-12-07T17:59:30.000Z'),
        hasPendingGaps: false,
        hasActiveError: false,
        staleSeconds: 120,
        unknownSeconds: 3600,
        now,
      }),
    ).toEqual({
      ageSinceLastBatchSeconds: 30,
      freshnessStatus: 'UP_TO_DATE',
    });

    expect(
      evaluateCheckpointFreshness({
        lastBatchReceivedAt: new Date('2026-12-07T17:59:30.000Z'),
        hasPendingGaps: true,
        hasActiveError: false,
        staleSeconds: 120,
        unknownSeconds: 3600,
        now,
      }).freshnessStatus,
    ).toBe('DELAYED');

    expect(
      evaluateCheckpointFreshness({
        lastBatchReceivedAt: new Date('2026-12-07T16:30:00.000Z'),
        hasPendingGaps: false,
        hasActiveError: false,
        staleSeconds: 120,
        unknownSeconds: 3600,
        now,
      }).freshnessStatus,
    ).toBe('UNKNOWN');
  });

  it('calcula espera exponencial acotada para reintentos', () => {
    expect(computeExponentialBackoffMs(1, 5000, 300_000)).toBe(5000);
    expect(computeExponentialBackoffMs(2, 5000, 300_000)).toBe(10_000);
    expect(computeExponentialBackoffMs(3, 5000, 300_000)).toBe(20_000);
    expect(computeExponentialBackoffMs(15, 5000, 300_000)).toBe(300_000);
  });
});
