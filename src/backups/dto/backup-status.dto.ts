import { ApiProperty } from '@nestjs/swagger';
import type { BackupType } from './backup-item.dto';

export type BackupExecutionResult = 'SUCCESS' | 'FAILED';

export class BackupStatusDto {
  @ApiProperty()
  externalDestinationConfigured!: boolean;

  @ApiProperty({
    description:
      'Indica si la base y los respaldos residen únicamente en el disco local sin segundo destino configurado',
  })
  singleDiskRisk!: boolean;

  @ApiProperty({ nullable: true })
  availableDiskBytes!: number | null;

  @ApiProperty({ nullable: true })
  availableDiskMb!: number | null;

  @ApiProperty({ nullable: true })
  totalDiskBytes!: number | null;

  @ApiProperty({ nullable: true })
  totalDiskMb!: number | null;

  @ApiProperty()
  minFreeDiskMb!: number;

  @ApiProperty()
  lowDiskAlert!: boolean;

  @ApiProperty()
  failureAlertThreshold!: number;

  @ApiProperty()
  consecutiveFailures!: number;

  @ApiProperty()
  repeatedFailureAlert!: boolean;

  @ApiProperty({ nullable: true })
  lastAttemptAt!: string | null;

  @ApiProperty({ enum: ['SUCCESS', 'FAILED'], nullable: true })
  lastResult!: BackupExecutionResult | null;

  @ApiProperty({ nullable: true })
  lastBackupFilename!: string | null;

  @ApiProperty({
    enum: ['AUTOMATIC', 'MANUAL', 'SHIFT_CLOSE', 'SAFETY_SNAPSHOT'],
    nullable: true,
  })
  lastBackupType!: BackupType | null;

  @ApiProperty({ nullable: true })
  lastSizeBytes!: number | null;

  @ApiProperty({ nullable: true })
  lastSizeMb!: number | null;

  @ApiProperty({ nullable: true })
  lastError!: string | null;
}
