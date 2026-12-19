import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  Max,
  Min,
} from 'class-validator';
import type { SalesReportDto } from '../../reports/dto/sales-report.dto';
import type { PosOperationalMode } from '../../sync/services/sync-config.service';
import type { SyncFreshnessStatus } from '../../sync/dto/sync-status.dto';

export interface OwnerCurrencyTotalDto {
  currency: string;
  originalAmount: number | null;
  baseAmountNio: number;
  transactionCount: number;
}

export interface OwnerOrderStatusCountsDto {
  pending: number;
  preparing: number;
  ready: number;
  delivered: number;
  paid: number;
  cancelled: number;
  total: number;
}

export interface OwnerFreshnessSummaryDto {
  operationalMode: PosOperationalMode;
  targetVisibilitySeconds: number;
  staleThresholdSeconds: number;
  unknownThresholdSeconds: number;
  lastConfirmedBatchAt: string | null;
  lastReplicatedEventAt: string | null;
  ageSinceLastBatchSeconds: number | null;
  freshnessStatus: SyncFreshnessStatus;
  meetsSixtySecondTarget: boolean;
  hasPendingGaps: boolean;
  hasActiveSyncError: boolean;
  lastSyncError: string | null;
  serverTimestamp: string;
  notice: string;
}

export interface OwnerOverviewResponseDto {
  salesReport: SalesReportDto;
  currencyTotals: OwnerCurrencyTotalDto[];
  orderStatusCounts: OwnerOrderStatusCountsDto;
  freshness: OwnerFreshnessSummaryDto;
}

export class ReplicaRetentionPruneDto {
  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'false' || value === false) return false;
    if (value === 'true' || value === true) return true;
    return value;
  })
  @IsBoolean()
  dryRun: boolean = true;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(120)
  retentionMonths?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(10)
  @Max(1000)
  batchSize: number = 200;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  maxBatches: number = 10;
}
