import { Module } from '@nestjs/common';
import { AppConfigModule } from '../app-config/app-config.module';
import { OrdersModule } from '../orders/orders.module';
import { ReportsModule } from '../reports/reports.module';
import {
  OrderInvoicePdfController,
  OwnerPortalController,
} from './controllers/owner-portal.controller';
import { CapacityTelemetryService } from './services/capacity-telemetry.service';
import { OwnerPortalService } from './services/owner-portal.service';
import { ReplicaRetentionService } from './services/replica-retention.service';

@Module({
  imports: [ReportsModule, OrdersModule, AppConfigModule],
  controllers: [OwnerPortalController, OrderInvoicePdfController],
  providers: [
    OwnerPortalService,
    CapacityTelemetryService,
    ReplicaRetentionService,
  ],
  exports: [
    OwnerPortalService,
    CapacityTelemetryService,
    ReplicaRetentionService,
  ],
})
export class OwnerPortalModule {}
