import { Module } from '@nestjs/common';
import { InvoiceUsageReportService } from './invoice-usage-report.service';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

@Module({
  controllers: [ReportsController],
  providers: [ReportsService, InvoiceUsageReportService],
  exports: [ReportsService],
})
export class ReportsModule {}
