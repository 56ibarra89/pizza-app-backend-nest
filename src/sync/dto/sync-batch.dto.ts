import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import type {
  SyncEntityType,
  SyncOperationType,
} from '../entities/sync-payload.types';

export const MAX_SYNC_BATCH_EVENTS = 200;

export class SyncEventEnvelopeDto {
  @IsString()
  @IsNotEmpty()
  eventId!: string;

  @IsInt()
  @Min(1)
  sequenceNumber!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  previousCommittedSequence?: number | null;

  @IsInt()
  @Min(1)
  @Max(1)
  schemaVersion!: number;

  @IsIn([
    'ORDER',
    'SHIFT',
    'CASH_EXPENSE',
    'CORRELATIVO',
    'KITCHEN',
    'CATEGORY',
    'PRODUCT',
    'MESA',
    'APP_CONFIG',
    'PROMOTION',
    'ACCESS_ROLE',
    'USER',
    'CUSTOMER',
  ])
  entityType!: SyncEntityType;

  @IsString()
  @IsNotEmpty()
  entityId!: string;

  @IsIn(['UPSERT', 'FINALIZE', 'CANCEL', 'CLOSE', 'DELETE'])
  operation!: SyncOperationType;

  @IsDateString()
  entityVersionAt!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  businessDate!: string;

  @IsObject()
  payload!: Record<string, unknown>;
}

export class ReceiveSyncBatchDto {
  @IsInt()
  @Min(1)
  @Max(1)
  contractVersion!: number;

  @IsString()
  @IsNotEmpty()
  originId!: string;

  @IsInt()
  @Min(1)
  generation!: number;

  @IsDateString()
  sentAt!: string;

  @IsArray()
  @ArrayMaxSize(MAX_SYNC_BATCH_EVENTS)
  @ValidateNested({ each: true })
  @Type(() => SyncEventEnvelopeDto)
  events!: SyncEventEnvelopeDto[];
}

export class ReceiveSyncBatchResponseDto {
  contractVersion!: number;
  originId!: string;
  generation!: number;
  confirmedEventIds!: string[];
  alreadyConfirmedIds!: string[];
  supersededEventIds!: string[];
  rejectedEvents!: Array<{
    eventId: string;
    sequenceNumber: number;
    error: string;
  }>;
  contiguousSequence!: number;
  highestSequenceSeen!: number;
  pendingGaps!: Array<{
    afterSequence: number;
    missingThroughSequence: number;
    detectedAt: string;
  }>;
  serverTimestamp!: string;
}
