import { getBusinessDateParts } from '../../common/time/business-time.util';

const MONTHS = [
  'ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN',
  'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC',
];

export function getInvoiceMonthlyPrefix(date: Date): string {
  const { year, month } = getBusinessDateParts(date);
  return `${MONTHS[month - 1]}${String(year).slice(-2)}-`;
}

/** Prefijo tal como aparece en la factura, sin el mes que se antepone al emitir. */
export function getConfiguredInvoicePrefix(prefix: string | null): string {
  return (prefix ?? '').trim().replace(/^[a-z]{3}\d{2}-/i, '');
}

export function formatInvoiceNumber(
  date: Date,
  prefix: string | null,
  issuedNumber: number,
  endNumber: number,
): string {
  const configuredPrefix = getConfiguredInvoicePrefix(prefix);
  const paddedNumber = String(issuedNumber).padStart(String(endNumber).length, '0');
  return `${getInvoiceMonthlyPrefix(date)}${configuredPrefix}${paddedNumber}`;
}
