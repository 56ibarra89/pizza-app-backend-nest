export interface BufferedOutOfOrderSequence {
  sequenceNumber: number;
  previousCommittedSequence: number | null;
  detectedAt: string;
}

export interface PendingSequenceGapState {
  buffered: BufferedOutOfOrderSequence[];
}

export interface VisibleSequenceGap {
  afterSequence: number;
  missingThroughSequence: number;
  detectedAt: string;
}

export function parsePendingGapState(raw: unknown): PendingSequenceGapState {
  if (
    raw &&
    typeof raw === 'object' &&
    'buffered' in raw &&
    Array.isArray((raw as { buffered?: unknown }).buffered)
  ) {
    return {
      buffered: (raw as { buffered: BufferedOutOfOrderSequence[] }).buffered
        .filter(
          (entry) =>
            entry &&
            Number.isInteger(entry.sequenceNumber) &&
            entry.sequenceNumber > 0,
        )
        .sort((a, b) => a.sequenceNumber - b.sequenceNumber),
    };
  }
  return { buffered: [] };
}

/**
 * Avanza el punto seguro sin huecos (contiguousSequence) distinguiendo:
 * 1) Huecos legítimos de secuencias PostgreSQL por transacciones abortadas
 *    (donde previousCommittedSequence === contiguousSequence aunque sequenceNumber salte).
 * 2) Cambios confirmados en origen que aún no llegan al receptor
 *    (donde previousCommittedSequence > contiguousSequence).
 */
export function advanceCheckpointWatermark(params: {
  contiguousSequence: number;
  highestSequenceSeen: number;
  priorState: PendingSequenceGapState;
  incomingEvents: ReadonlyArray<{
    sequenceNumber: number;
    previousCommittedSequence?: number | null;
  }>;
  nowIso: string;
}): {
  contiguousSequence: number;
  highestSequenceSeen: number;
  nextState: PendingSequenceGapState;
  visibleGaps: VisibleSequenceGap[];
} {
  let contiguous = Math.max(0, Math.trunc(params.contiguousSequence));
  let highest = Math.max(contiguous, Math.trunc(params.highestSequenceSeen));

  const bySeq = new Map<number, BufferedOutOfOrderSequence>();
  for (const existing of params.priorState.buffered) {
    if (existing.sequenceNumber > contiguous) {
      bySeq.set(existing.sequenceNumber, existing);
    }
  }

  for (const incoming of params.incomingEvents) {
    const seq = Math.trunc(incoming.sequenceNumber);
    if (seq > highest) highest = seq;
    if (seq <= contiguous) continue;

    const prev =
      incoming.previousCommittedSequence === undefined ||
      incoming.previousCommittedSequence === null
        ? null
        : Math.trunc(incoming.previousCommittedSequence);

    const existing = bySeq.get(seq);
    bySeq.set(seq, {
      sequenceNumber: seq,
      previousCommittedSequence: prev,
      detectedAt: existing?.detectedAt ?? params.nowIso,
    });
  }

  // Intentar encadenar hacia adelante todos los eventos contiguos disponibles
  let progressed = true;
  while (progressed) {
    progressed = false;
    const candidates = [...bySeq.values()].sort(
      (a, b) => a.sequenceNumber - b.sequenceNumber,
    );
    for (const candidate of candidates) {
      if (candidate.sequenceNumber <= contiguous) {
        bySeq.delete(candidate.sequenceNumber);
        continue;
      }
      const prev = candidate.previousCommittedSequence;
      const connectsWithoutMissingCommit =
        (prev === null && contiguous === 0) ||
        (prev !== null && prev <= contiguous) ||
        (prev === undefined && candidate.sequenceNumber === contiguous + 1);

      if (connectsWithoutMissingCommit) {
        contiguous = candidate.sequenceNumber;
        bySeq.delete(candidate.sequenceNumber);
        progressed = true;
        break;
      }
    }
  }

  const remaining = [...bySeq.values()].sort(
    (a, b) => a.sequenceNumber - b.sequenceNumber,
  );

  // Construir tramos faltantes visibles para diagnóstico operativo
  const visibleGaps: VisibleSequenceGap[] = [];
  let cursor = contiguous;
  for (const item of remaining) {
    const prev = item.previousCommittedSequence;
    if (prev !== null && prev > cursor) {
      visibleGaps.push({
        afterSequence: cursor,
        missingThroughSequence: prev,
        detectedAt: item.detectedAt,
      });
    } else if (prev === null && item.sequenceNumber > cursor + 1) {
      visibleGaps.push({
        afterSequence: cursor,
        missingThroughSequence: item.sequenceNumber - 1,
        detectedAt: item.detectedAt,
      });
    }
    cursor = Math.max(cursor, item.sequenceNumber);
  }

  return {
    contiguousSequence: contiguous,
    highestSequenceSeen: highest,
    nextState: { buffered: remaining },
    visibleGaps,
  };
}
