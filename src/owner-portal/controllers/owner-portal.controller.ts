import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  AllowInReadOnlyQueryMode,
  Permissions,
  Roles,
  UserRoleDto,
} from '../../common';
import { parseBusinessDateInput } from '../../common/time/business-time.util';
import { ListOrderHistoryQueryDto } from '../../orders/dto/list-order-history-query.dto';
import type { OrderStatusDto } from '../../orders/dto/order-status.dto';
import { SalesReportQueryDto } from '../../reports/dto/sales-report-query.dto';
import { ReplicaRetentionPruneDto } from '../dto/owner-portal.dto';
import { CapacityTelemetryService } from '../services/capacity-telemetry.service';
import { OwnerPortalService } from '../services/owner-portal.service';
import { ReplicaRetentionService } from '../services/replica-retention.service';

@ApiTags('owner-portal')
@Controller('owner')
@Roles(UserRoleDto.admin)
@Permissions('owner.read')
export class OwnerPortalController {
  constructor(
    private readonly ownerPortal: OwnerPortalService,
    private readonly capacity: CapacityTelemetryService,
    private readonly retention: ReplicaRetentionService,
  ) {}

  @Get('overview')
  getOverview(@Query() query: SalesReportQueryDto) {
    let startDate: Date;
    let endDate: Date;
    try {
      startDate = parseBusinessDateInput(query.startDate, 'start');
      endDate = parseBusinessDateInput(query.endDate, 'end');
    } catch {
      throw new BadRequestException('El rango de fechas no es válido.');
    }
    return this.ownerPortal.getOverview({
      startDate,
      endDate,
      timezoneOffsetMinutes: query.timezoneOffsetMinutes,
    });
  }

  @Get('orders')
  listOrders(@Query() query: ListOrderHistoryQueryDto) {
    let startDate: Date;
    let endDate: Date;
    try {
      startDate = parseBusinessDateInput(query.startDate, 'start');
      endDate = parseBusinessDateInput(query.endDate, 'end');
    } catch {
      throw new BadRequestException('El rango de fechas no es válido.');
    }
    return this.ownerPortal.listOrders({
      startDate,
      endDate,
      page: query.page,
      pageSize: query.pageSize,
      search: query.search,
      paymentMethodId: query.paymentMethodId,
      view: query.view,
      statuses: query.statuses as OrderStatusDto[] | undefined,
    });
  }

  @Get('orders/:id')
  getOrderDetail(@Param('id') id: string) {
    return this.ownerPortal.getOrderDetail(id);
  }

  @Get('orders/:id/invoice.pdf')
  async downloadOwnerInvoicePdf(
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { buffer, filename } =
      await this.ownerPortal.generateOrderInvoicePdf(id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
    });
    res.status(HttpStatus.OK).end(buffer);
  }

  @Get('capacity')
  getCapacity() {
    return this.capacity.getCapacityReport();
  }

  @Get('retention/preview')
  @Permissions('settings.read')
  previewRetention(@Query('retentionMonths') retentionMonths?: string) {
    const parsed = retentionMonths
      ? Number.parseInt(retentionMonths, 10)
      : undefined;
    return this.retention.runRetention({
      dryRun: true,
      retentionMonths:
        parsed !== undefined && Number.isInteger(parsed) && parsed >= 1
          ? parsed
          : undefined,
    });
  }

  @Post('retention/prune')
  @AllowInReadOnlyQueryMode()
  @Permissions('settings.manage')
  @HttpCode(HttpStatus.OK)
  pruneReplicaRetention(@Body() dto: ReplicaRetentionPruneDto) {
    return this.retention.runRetention({
      dryRun: dto.dryRun,
      retentionMonths: dto.retentionMonths,
      batchSize: dto.batchSize,
      maxBatches: dto.maxBatches,
    });
  }
}

@ApiTags('orders')
@Controller('orders')
export class OrderInvoicePdfController {
  constructor(private readonly ownerPortal: OwnerPortalService) {}

  @Get(':id/invoice.pdf')
  @Roles(
    UserRoleDto.admin,
    UserRoleDto.cajero,
    UserRoleDto.cajero_principal,
    UserRoleDto.despachador,
  )
  @Permissions('orders.read', 'invoices.read')
  async downloadInvoicePdf(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename } =
      await this.ownerPortal.generateOrderInvoicePdf(id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
    });
    res.status(HttpStatus.OK).end(buffer);
  }
}
