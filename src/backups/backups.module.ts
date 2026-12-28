import { Module } from '@nestjs/common';
import { AppConfigModule } from '../app-config/app-config.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { NotificationsService } from '../notifications/services/notifications.service';
import { BackupsController } from './backups.controller';
import { BackupsService } from './backups.service';
import { CloudBackupCopyService } from './cloud-backup-copy.service';
import { ProductsModule } from '../products/products.module';
import { SystemLogsModule } from '../system-logs/system-logs.module';
import {
  CLOUD_BACKUP_PROVIDER,
  LocalFirstCloudBackupProvider,
} from './interfaces/cloud-backup-provider.interface';
import { BACKUP_ALERT_NOTIFIER } from './interfaces/backup-alert-notifier.interface';

@Module({
  imports: [
    AppConfigModule,
    SystemLogsModule,
    NotificationsModule,
    ProductsModule,
  ],
  controllers: [BackupsController],
  providers: [
    BackupsService,
    CloudBackupCopyService,
    {
      provide: CLOUD_BACKUP_PROVIDER,
      useClass: LocalFirstCloudBackupProvider,
    },
    {
      provide: BACKUP_ALERT_NOTIFIER,
      useExisting: NotificationsService,
    },
  ],
  exports: [BackupsService],
})
export class BackupsModule {}
