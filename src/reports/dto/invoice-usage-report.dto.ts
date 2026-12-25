import { Matches } from 'class-validator';

export class InvoiceUsageReportQueryDto {
  @Matches(/^20\d{2}-(0[1-9]|1[0-2])$/, {
    message: 'month debe tener el formato AAAA-MM',
  })
  month!: string;
}

/** Facturas consecutivas de una misma serie; un salto en la numeración abre otra fila. */
export interface UsedInvoiceRangeDto {
  resolutionNumber: string;
  series: string;
  firstNumber: number;
  lastNumber: number;
  firstInvoiceNumber: string;
  lastInvoiceNumber: string;
  count: number;
}

export interface VoidedInvoiceDto {
  resolutionNumber: string;
  series: string;
  number: number;
  invoiceNumber: string;
  issuedAt: string | null;
  voidedAt: string;
}

export interface InvoiceUsageReportDto {
  month: string;
  ranges: UsedInvoiceRangeDto[];
  voided: VoidedInvoiceDto[];
}
