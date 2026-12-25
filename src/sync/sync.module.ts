import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { CloudConnectionController } from './controllers/cloud-connection.controller';
import { ContingencyController } from './controllers/contingency.controller';
import { SyncController } from './controllers/sync.controller';
import { SyncAuthGuard } from './guards/sync-auth.guard';
import { CloudConnectionService } from './services/cloud-connection.service';
import { CloudConnectionStore } from './services/cloud-connection.store';
import { CloudFullSendService } from './services/cloud-full-send.service';
import { ContingencyReadinessService } from './services/contingency-readiness.service';
import { ContingencyRecoveryService } from './services/contingency-recovery.service';
import { SyncConfigService } from './services/sync-config.service';
import { SyncOutboxWriterService } from './services/sync-outbox-writer.service';
import { SyncReceiverService } from './services/sync-receiver.service';
import { SyncSenderService } from './services/sync-sender.service';
import { SyncStatusService } from './services/sync-status.service';
import { WriteAuthorityService } from './services/write-authority.service';

@Global()
@Module({
  imports: [PrismaModule],
  controllers: [
    CloudConnectionController,
    SyncController,
    ContingencyController,
  ],
  providers: [
    CloudConnectionStore,
    CloudConnectionService,
    CloudFullSendService,
    SyncConfigService,
    SyncAuthGuard,
    WriteAuthorityService,
    ContingencyReadinessService,
    ContingencyRecoveryService,
    SyncOutboxWriterService,
    SyncReceiverService,
    SyncSenderService,
    SyncStatusService,
  ],
  exports: [
    SyncConfigService,
    WriteAuthorityService,
    ContingencyReadinessService,
    ContingencyRecoveryService,
    SyncOutboxWriterService,
    SyncReceiverService,
    SyncSenderService,
    SyncStatusService,
  ],
})
export class SyncModule {}
