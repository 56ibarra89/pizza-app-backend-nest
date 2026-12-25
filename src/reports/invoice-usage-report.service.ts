import { Injectable } from '@nestjs/common';
import {
  getBusinessDayBounds,
  getBusinessMonthEnd,
} from '../common/time/business-time.util';
import { getConfiguredInvoicePrefix } from '../correlativos/validators/invoice-number';
import { PrismaService } from '../prisma/prisma.service';
import type {
  InvoiceUsageReportDto,
  UsedInvoiceRangeDto,
  VoidedInvoiceDto,
} from './dto/invoice-usage-report.dto';

const BATCH_SIZE = 2_500;

const INVOICE_SELECT = {
  id: true,
  invoiceCorrelativoId: true,
  invoiceResolutionNumber: true,
  invoicePrefix: true,
  invoiceIssuedNumber: true,
  invoiceNumber: true,
  invoiceIssuedAt: true,
  cancelledAt: true,
} as const;

/**
 * Facturas usadas y anuladas de un mes, con los datos que pide la guía DMI V2.1 de la DGI.
 * Las usadas se ubican por su fecha de emisión e incluyen las anuladas; las anuladas, por su
 * fecha de anulación, aunque se hayan emitido en un mes anterior.
 */
@Injectable()
export class InvoiceUsageReportService {
  constructor(private readonly prisma: PrismaService) {}

  async getReport(month: string): Promise<InvoiceUsageReportDto> {
    const { startOfDay: start } = getBusinessDayBounds(`${month}-01`);
    const period = { gte: start, lte: getBusinessMonthEnd(start) };
    const ranges: UsedInvoiceRangeDto[] = [];
    const voided: VoidedInvoiceDto[] = [];

    await this.prisma.$transaction(
      async (tx) => {
        let lastId: string | undefined;
        let rangeId: string | null = null;
        while (true) {
          const issued = await tx.order.findMany({
            where: {
              invoiceIssuedAt: period,
              invoiceIssuedNumber: { not: null },
            },
            select: INVOICE_SELECT,
            orderBy: [
              { invoiceCorrelativoId: 'asc' },
              { invoicePrefix: 'asc' },
              { invoiceIssuedNumber: 'asc' },
              { id: 'asc' },
            ],
            take: BATCH_SIZE,
            ...(lastId ? { cursor: { id: lastId }, skip: 1 } : {}),
          });
          for (const invoice of issued) {
            const number = invoice.invoiceIssuedNumber!;
            const series = getConfiguredInvoicePrefix(invoice.invoicePrefix);
            const current = ranges.at(-1);
            if (
              current &&
              rangeId === invoice.invoiceCorrelativoId &&
              current.series === series &&
              current.lastNumber + 1 === number
            ) {
              current.lastNumber = number;
              current.lastInvoiceNumber = invoice.invoiceNumber ?? '';
              current.count += 1;
              continue;
            }
            rangeId = invoice.invoiceCorrelativoId;
            ranges.push({
              resolutionNumber: invoice.invoiceResolutionNumber ?? '',
              series,
              firstNumber: number,
              lastNumber: number,
              firstInvoiceNumber: invoice.invoiceNumber ?? '',
              lastInvoiceNumber: invoice.invoiceNumber ?? '',
              count: 1,
            });
          }
          if (issued.length < BATCH_SIZE) break;
          lastId = issued.at(-1)!.id;
        }

        lastId = undefined;
        while (true) {
          const cancelled = await tx.order.findMany({
            where: {
              status: 'CANCELLED',
              cancelledAt: period,
              invoiceIssuedNumber: { not: null },
            },
            select: INVOICE_SELECT,
            orderBy: [{ cancelledAt: 'asc' }, { id: 'asc' }],
            take: BATCH_SIZE,
            ...(lastId ? { cursor: { id: lastId }, skip: 1 } : {}),
          });
          for (const invoice of cancelled) {
            voided.push({
              resolutionNumber: invoice.invoiceResolutionNumber ?? '',
              series: getConfiguredInvoicePrefix(invoice.invoicePrefix),
              number: invoice.invoiceIssuedNumber!,
              invoiceNumber: invoice.invoiceNumber ?? '',
              issuedAt: invoice.invoiceIssuedAt?.toISOString() ?? null,
              voidedAt: invoice.cancelledAt!.toISOString(),
            });
          }
          if (cancelled.length < BATCH_SIZE) break;
          lastId = cancelled.at(-1)!.id;
        }
      },
      { isolationLevel: 'RepeatableRead', timeout: 60_000 },
    );

    ranges.sort(
      (a, b) =>
        a.series.localeCompare(b.series) || a.firstNumber - b.firstNumber,
    );
    return { month, ranges, voided };
  }
}
