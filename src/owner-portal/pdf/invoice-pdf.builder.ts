import type { OrderEntity } from '../../orders/entities/order.entity';
import { getBusinessTimeZone } from '../../common/time/business-time.util';

export interface InvoiceCompanyMetadata {
  businessName?: string;
  ruc?: string;
  address?: string;
  phone?: string;
  email?: string;
  ticketFooter?: string;
  currencyCode?: string;
  currencySymbol?: string;
  dgiResolutionNumber?: string;
  dgiStartNumber?: number;
  dgiEndNumber?: number;
}

export interface InvoicePdfInput {
  order: OrderEntity;
  company?: InvoiceCompanyMetadata;
  generatedAt?: Date;
}

const WIN_ANSI_SPECIAL_MAP: Record<number, number> = {
  0x20ac: 0x80, // €
  0x201a: 0x82, // ‚
  0x0192: 0x83, // ƒ
  0x201e: 0x84, // „
  0x2026: 0x85, // …
  0x2020: 0x86, // †
  0x2021: 0x87, // ‡
  0x02c6: 0x88, // ˆ
  0x2030: 0x89, // ‰
  0x0160: 0x8a, // Š
  0x2039: 0x8b, // ‹
  0x0152: 0x8c, // Œ
  0x017d: 0x8e, // Ž
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201c: 0x93, // “
  0x201d: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x02dc: 0x98, // ˜
  0x2122: 0x99, // ™
  0x0161: 0x9a, // š
  0x203a: 0x9b, // ›
  0x0153: 0x9c, // œ
  0x017e: 0x9e, // ž
  0x0178: 0x9f, // Ÿ
};

function encodePdfWinAnsiLiteral(text: string): string {
  let out = '(';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    let byte: number;
    if (cp >= 0x20 && cp <= 0x7e) {
      byte = cp;
    } else if (cp >= 0xa0 && cp <= 0xff) {
      byte = cp;
    } else if (WIN_ANSI_SPECIAL_MAP[cp] !== undefined) {
      byte = WIN_ANSI_SPECIAL_MAP[cp];
    } else if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      byte = 0x20;
    } else {
      byte = 0x3f; // '?'
    }

    if (byte === 0x28) {
      out += '\\(';
    } else if (byte === 0x29) {
      out += '\\)';
    } else if (byte === 0x5c) {
      out += '\\\\';
    } else if (byte >= 0x80) {
      out += `\\${byte.toString(8).padStart(3, '0')}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  out += ')';
  return out;
}

function formatManaguaDateTime(date: Date, timeZone = getBusinessTimeZone()): string {
  return new Intl.DateTimeFormat('es-NI', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatStatusLabel(status: OrderEntity['status']): string {
  switch (status) {
    case 'paid':
      return 'PAGADA';
    case 'cancelled':
      return 'ANULADA';
    case 'delivered':
      return 'ENTREGADA';
    case 'ready':
      return 'LISTA';
    case 'preparing':
      return 'EN PREPARACIÓN';
    case 'pending':
    default:
      return 'PENDIENTE';
  }
}

function formatChannelLabel(order: OrderEntity): string {
  if (order.orderType === 'delivery') return 'DELIVERY';
  if (order.orderType === 'local' || (order.linkedTables?.length ?? 0) > 0) {
    return order.linkedTables?.length
      ? `LOCAL — MESA ${order.linkedTables.join(', ')}`
      : 'LOCAL';
  }
  return 'PARA LLEVAR';
}

function formatPaymentMethodName(
  method: string,
  snapshotName?: string,
): string {
  if (snapshotName?.trim()) return snapshotName.trim();
  const normalized = method.toUpperCase();
  if (normalized === 'EFECTIVO' || normalized === 'CASH') return 'Efectivo';
  if (normalized === 'TARJETA' || normalized === 'CARD') return 'POS Tarjeta';
  return 'App / Transferencia';
}

function wrapFixedText(text: string, maxChars: number): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [''];
  if (cleaned.length <= maxChars) return [cleaned];

  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          lines.push(word.slice(i, i + maxChars));
        }
      }
      continue;
    }

    if (current.length + 1 + word.length <= maxChars) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      if (word.length <= maxChars) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxChars) {
          const chunk = word.slice(i, i + maxChars);
          if (chunk.length === maxChars || i + maxChars < word.length) {
            lines.push(chunk);
          } else {
            current = chunk;
          }
        }
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

interface PdfLineDirective {
  kind: 'text' | 'rule';
  font?: 'F1' | 'F2' | 'F3' | 'F4'; // F1=Helvetica, F2=Helvetica-Bold, F3=Courier, F4=Courier-Bold
  size?: number;
  x?: number;
  text?: string;
  lineGap?: number;
}

export function buildInvoicePdfDocumentLines(input: InvoicePdfInput): {
  directives: PdfLineDirective[];
  logicalTextLines: string[];
  filename: string;
} {
  const { order } = input;
  const company = input.company ?? {};
  const generatedAt = input.generatedAt ?? new Date();
  const currencyCode = (company.currencyCode || 'NIO').trim();
  const currencySymbol = (company.currencySymbol || 'C$').trim();
  const businessName = (company.businessName || 'Pizza To Go').trim();

  const invoiceNumber =
    order.invoice?.invoiceNumber?.trim() || `ORD-${order.id.slice(0, 8)}`;
  const isFiscalInvoice = Boolean(order.invoice?.invoiceNumber);
  const statusLabel = formatStatusLabel(order.status);
  const effectiveDate = order.paidAt ?? order.invoice?.issuedAt ?? order.timestamp;

  const subTotal =
    order.subTotal !== undefined
      ? Number(order.subTotal)
      : order.items.reduce(
          (sum, item) =>
            sum +
            Number(item.price) *
              Math.max(0, item.quantity - Number(item.giftQuantity ?? 0)),
          0,
        );
  const discountAmount = Number(order.discountAmount ?? 0);
  const taxAmount = Number(order.taxAmount ?? 0);
  const total = Number(order.total);

  const directives: PdfLineDirective[] = [];
  const logicalTextLines: string[] = [];

  const pushText = (
    text: string,
    opts: {
      font?: 'F1' | 'F2' | 'F3' | 'F4';
      size?: number;
      x?: number;
      lineGap?: number;
    } = {},
  ) => {
    logicalTextLines.push(text);
    directives.push({
      kind: 'text',
      font: opts.font ?? 'F1',
      size: opts.size ?? 10,
      x: opts.x ?? 48,
      text,
      lineGap: opts.lineGap ?? 14,
    });
  };

  const pushRule = (lineGap = 10) => {
    directives.push({ kind: 'rule', lineGap });
  };

  // Encabezado comercial
  pushText(businessName.toUpperCase(), { font: 'F2', size: 15, lineGap: 18 });
  if (company.ruc?.trim()) {
    pushText(`RUC: ${company.ruc.trim()}`, { font: 'F1', size: 9, lineGap: 12 });
  }
  if (company.address?.trim()) {
    pushText(company.address.trim(), { font: 'F1', size: 9, lineGap: 12 });
  }
  if (company.phone?.trim()) {
    pushText(`Tel: ${company.phone.trim()}`, { font: 'F1', size: 9, lineGap: 12 });
  }
  if (company.email?.trim()) {
    pushText(`Correo: ${company.email.trim()}`, { font: 'F1', size: 9, lineGap: 12 });
  }

  const resolutionNumber =
    order.invoice?.resolutionNumber?.trim() ||
    company.dgiResolutionNumber?.trim();
  if (isFiscalInvoice && resolutionNumber) {
    pushText(`Resolución DGI: ${resolutionNumber}`, {
      font: 'F1',
      size: 9,
      lineGap: 12,
    });
    if (
      company.dgiStartNumber !== undefined &&
      company.dgiEndNumber !== undefined
    ) {
      pushText(
        `Serie autorizada: ${company.dgiStartNumber} al ${company.dgiEndNumber}`,
        { font: 'F1', size: 9, lineGap: 12 },
      );
    }
  }

  pushRule(12);

  // Datos principales de la factura
  pushText(
    `${isFiscalInvoice ? 'FACTURA' : 'COMPROBANTE'}: ${invoiceNumber}   |   ESTADO: ${statusLabel}`,
    { font: 'F2', size: 11, lineGap: 16 },
  );
  pushText(
    `Fecha comercial (America/Managua): ${formatManaguaDateTime(effectiveDate)}`,
    { font: 'F1', size: 10, lineGap: 14 },
  );
  pushText(`ID Pedido: ${order.id}`, { font: 'F1', size: 9, lineGap: 13 });
  pushText(
    `Canal: ${formatChannelLabel(order)}   |   Moneda base: ${currencyCode} (${currencySymbol})`,
    { font: 'F1', size: 9, lineGap: 13 },
  );
  if (order.customerSnapshotName?.trim()) {
    const phoneSuffix = order.customerPhone?.trim()
      ? ` (${order.customerPhone.trim()})`
      : '';
    pushText(`Cliente: ${order.customerSnapshotName.trim()}${phoneSuffix}`, {
      font: 'F1',
      size: 9,
      lineGap: 13,
    });
  }
  if (order.customerRuc?.trim()) {
    pushText(`RUC del cliente: ${order.customerRuc.trim()}`, {
      font: 'F1',
      size: 9,
      lineGap: 13,
    });
  }
  if (order.customerAddress?.trim()) {
    for (const addrLine of wrapFixedText(
      `Dirección: ${order.customerAddress.trim()}`,
      85,
    )) {
      pushText(addrLine, { font: 'F1', size: 9, lineGap: 12 });
    }
  }
  const attendedBy =
    order.cashierSnapshotName?.trim() || order.waiterSnapshotName?.trim();
  if (attendedBy) {
    pushText(`Atendido por: ${attendedBy}`, {
      font: 'F1',
      size: 9,
      lineGap: 13,
    });
  }

  if (order.status === 'cancelled') {
    const reason =
      order.cancellationReasonLabel?.trim() ||
      order.cancelReason?.trim() ||
      'Sin motivo especificado';
    const cancelledAtText = order.cancelledAt
      ? ` (${formatManaguaDateTime(order.cancelledAt)})`
      : '';
    pushText(`DETALLE DE ANULACIÓN${cancelledAtText}: ${reason}`, {
      font: 'F2',
      size: 9,
      lineGap: 14,
    });
  }

  pushRule(12);

  // Tabla de partidas en fuente monoespaciada para alineación exacta
  const tableHeader = `${'CANT'.padEnd(6)}${'DESCRIPCIÓN'.padEnd(44)}${'P.UNIT'.padStart(12)}${'IMPORTE'.padStart(14)}`;
  pushText(tableHeader, { font: 'F4', size: 9, lineGap: 14 });
  pushRule(10);

  for (const item of order.items) {
    const giftQty = Number(item.giftQuantity ?? 0);
    const billableQty = Math.max(0, item.quantity - giftQty);
    const unitPrice = Number(item.price);
    const lineAmount = unitPrice * billableQty;
    const sizeLabel =
      item.size && item.size.toLowerCase() !== 'único' && item.size.toLowerCase() !== 'unico'
        ? ` (${item.size})`
        : '';
    const wrappedDesc = wrapFixedText(`${item.name}${sizeLabel}`, 42);

    wrappedDesc.forEach((descChunk, idx) => {
      if (idx === 0) {
        const row = `${String(item.quantity).padEnd(6)}${descChunk.padEnd(44)}${`${currencySymbol}${unitPrice.toFixed(2)}`.padStart(12)}${`${currencySymbol}${lineAmount.toFixed(2)}`.padStart(14)}`;
        pushText(row, { font: 'F3', size: 9, lineGap: 13 });
      } else {
        pushText(`${''.padEnd(6)}${descChunk}`, {
          font: 'F3',
          size: 9,
          lineGap: 12,
        });
      }
    });

    if (giftQty > 0) {
      const giftDiscount = unitPrice * giftQty;
      pushText(
        `${''.padEnd(6)}  Regalía / Promoción: ${giftQty} und (-${currencySymbol}${giftDiscount.toFixed(2)})`,
        { font: 'F3', size: 8, lineGap: 11 },
      );
    }

    if (Array.isArray(item.comboSelections)) {
      for (const sel of item.comboSelections) {
        const selSize =
          sel.size && sel.size.toLowerCase() !== 'único' ? ` (${sel.size})` : '';
        const selExtras = sel.extras?.length
          ? ` + ${sel.extras.map((e) => e.name).join(', ')}`
          : '';
        for (const subLine of wrapFixedText(
          `- ${sel.quantity}x ${sel.productName}${selSize}${selExtras}`,
          66,
        )) {
          pushText(`${''.padEnd(6)}  ${subLine}`, {
            font: 'F3',
            size: 8,
            lineGap: 11,
          });
        }
      }
    }

    for (const extra of item.extras ?? []) {
      const extraPrice = Number(extra.price);
      const extraRow = `${''.padEnd(6)}${`  + Extra: ${extra.name}`.slice(0, 44).padEnd(44)}${''.padStart(12)}${`${currencySymbol}${extraPrice.toFixed(2)}`.padStart(14)}`;
      pushText(extraRow, { font: 'F3', size: 8, lineGap: 11 });
    }

    if (item.note?.trim()) {
      for (const noteLine of wrapFixedText(`Nota: ${item.note.trim()}`, 66)) {
        pushText(`${''.padEnd(6)}  ${noteLine}`, {
          font: 'F3',
          size: 8,
          lineGap: 11,
        });
      }
    }
  }

  pushRule(12);

  // Totales, descuentos e impuestos
  const formatSummaryRow = (label: string, value: string) =>
    `${label.padStart(58)}${value.padStart(18)}`;

  pushText(
    formatSummaryRow('Subtotal:', `${currencySymbol}${subTotal.toFixed(2)}`),
    { font: 'F3', size: 9, lineGap: 13 },
  );
  pushText(
    formatSummaryRow(
      'Descuentos:',
      discountAmount > 0
        ? `-${currencySymbol}${discountAmount.toFixed(2)}`
        : `${currencySymbol}0.00`,
    ),
    { font: 'F3', size: 9, lineGap: 13 },
  );
  pushText(
    formatSummaryRow('Impuestos (IVA):', `${currencySymbol}${taxAmount.toFixed(2)}`),
    { font: 'F3', size: 9, lineGap: 13 },
  );
  pushText(
    formatSummaryRow(
      `TOTAL (${currencyCode}):`,
      `${currencySymbol}${total.toFixed(2)}`,
    ),
    { font: 'F4', size: 10, lineGap: 16 },
  );

  pushRule(12);

  // Desglose de formas de pago y monedas
  pushText('FORMAS DE PAGO Y MONEDAS:', { font: 'F2', size: 9, lineGap: 13 });
  if (order.payments.length === 0) {
    pushText(
      order.status === 'paid'
        ? `• Efectivo (${currencyCode}): ${currencySymbol}${total.toFixed(2)}`
        : '• Sin pagos registrados',
      { font: 'F1', size: 9, lineGap: 12 },
    );
  } else {
    for (const payment of order.payments) {
      const payCurrency = (payment.currency || currencyCode).toUpperCase();
      const methodLabel = formatPaymentMethodName(
        payment.method,
        payment.methodSnapshotName,
      );
      const baseText = `${currencySymbol}${Number(payment.amount).toFixed(2)}`;
      const foreignText =
        payCurrency !== currencyCode && payment.originalAmount !== undefined
          ? ` (Original: ${payCurrency} ${Number(payment.originalAmount).toFixed(2)}${payment.exchangeRate ? ` @ TC ${Number(payment.exchangeRate).toFixed(2)}` : ''})`
          : '';
      const refText = payment.reference?.trim()
        ? ` — Ref: ${payment.reference.trim()}`
        : '';
      pushText(
        `• ${methodLabel} [${payCurrency}]: ${baseText}${foreignText}${refText}`,
        { font: 'F1', size: 9, lineGap: 12 },
      );
    }
  }

  pushRule(14);
  if (company.ticketFooter?.trim()) {
    pushText(company.ticketFooter.trim(), { font: 'F1', size: 8, lineGap: 11 });
  }
  pushText(
    `PDF generado bajo demanda el ${formatManaguaDateTime(generatedAt)} (America/Managua).`,
    { font: 'F1', size: 8, lineGap: 11 },
  );

  const safeFileCode = invoiceNumber.replace(/[^a-zA-Z0-9_-]+/g, '-');
  return {
    directives,
    logicalTextLines,
    filename: `factura-${safeFileCode}.pdf`,
  };
}

export function buildInvoicePdf(input: InvoicePdfInput): {
  buffer: Buffer;
  filename: string;
  logicalTextLines: string[];
} {
  const { directives, logicalTextLines, filename } =
    buildInvoicePdfDocumentLines(input);

  // Tamaño Carta (US Letter): 612 x 792 pt
  const pageWidth = 612;
  const pageHeight = 792;
  const topMargin = 50;
  const bottomMargin = 52;
  const leftRuleX = 48;
  const rightRuleX = pageWidth - 48;

  const pageStreams: string[][] = [];
  let currentCommands: string[] = [];
  let cursorY = pageHeight - topMargin;

  const startNewPage = () => {
    if (currentCommands.length > 0) {
      pageStreams.push(currentCommands);
    }
    currentCommands = ['0.12 0.12 0.12 rg', '0.72 0.72 0.72 RG', '0.6 w'];
    cursorY = pageHeight - topMargin;
  };

  startNewPage();

  for (const directive of directives) {
    const gap = directive.lineGap ?? 14;
    if (cursorY - gap < bottomMargin) {
      startNewPage();
    }

    if (directive.kind === 'rule') {
      const ruleY = cursorY - 4;
      currentCommands.push(
        `${leftRuleX} ${ruleY.toFixed(2)} m ${rightRuleX} ${ruleY.toFixed(2)} l S`,
      );
      cursorY -= gap;
    } else {
      const font = directive.font ?? 'F1';
      const size = directive.size ?? 10;
      const x = directive.x ?? leftRuleX;
      const literal = encodePdfWinAnsiLiteral(directive.text ?? '');
      currentCommands.push(
        `BT /${font} ${size} Tf 1 0 0 1 ${x} ${cursorY.toFixed(2)} Tm ${literal} Tj ET`,
      );
      cursorY -= gap;
    }
  }

  if (currentCommands.length > 0) {
    pageStreams.push(currentCommands);
  }

  // Objetos PDF:
  // 1: Catalog
  // 2: Pages
  // 3..6: Fuentes estándar con WinAnsiEncoding
  // 7..: Pares (Page, ContentStream) + pie con numeración de página
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  // Reservamos objects[2] para llenarlo con los Kids
  objects[3] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[5] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
  objects[6] =
    '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>';

  const pageObjIds: number[] = [];
  const totalPages = pageStreams.length;

  pageStreams.forEach((cmds, idx) => {
    const pageObjId = 7 + idx * 2;
    const contentObjId = pageObjId + 1;
    pageObjIds.push(pageObjId);

    const footerLiteral = encodePdfWinAnsiLiteral(
      `Página ${idx + 1} de ${totalPages}`,
    );
    const streamBody = [
      ...cmds,
      `BT /F1 8 Tf 1 0 0 1 ${rightRuleX - 68} 28 Tm ${footerLiteral} Tj ET`,
    ].join('\n');
    const streamLength = Buffer.byteLength(streamBody, 'ascii');

    objects[pageObjId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> ` +
      `/Contents ${contentObjId} 0 R >>`;
    objects[contentObjId] =
      `<< /Length ${streamLength} >>\nstream\n${streamBody}\nendstream`;
  });

  objects[2] =
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] ` +
    `/Count ${totalPages} >>`;

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(chunks[0], 'ascii');

  for (let id = 1; id < objects.length; id++) {
    offsets[id] = byteOffset;
    const serialized = `${id} 0 obj\n${objects[id]}\nendobj\n`;
    chunks.push(serialized);
    byteOffset += Buffer.byteLength(serialized, 'ascii');
  }

  const xrefOffset = byteOffset;
  const xrefLines = [`xref\n0 ${objects.length}\n0000000000 65535 f \n`];
  for (let id = 1; id < objects.length; id++) {
    xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer =
    xrefLines.join('') +
    `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(trailer);

  return {
    buffer: Buffer.from(chunks.join(''), 'ascii'),
    filename,
    logicalTextLines,
  };
}

/**
 * Decodifica literales de texto de un PDF generado por `buildInvoicePdf`
 * para verificación automatizada contra facturas de referencia en pruebas.
 */
export function decodePdfWinAnsiTextLines(pdfBuffer: Buffer): string[] {
  const raw = pdfBuffer.toString('ascii');
  const reverseSpecial = new Map<number, string>(
    Object.entries(WIN_ANSI_SPECIAL_MAP).map(([cp, byte]) => [
      byte,
      String.fromCodePoint(Number(cp)),
    ]),
  );

  const lines: string[] = [];
  const regex = /Tm \((?:\\.|[^\\)])*\) Tj/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const token = match[0];
    const start = token.indexOf('(') + 1;
    const end = token.lastIndexOf(')');
    const inner = token.slice(start, end);
    let decoded = '';
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\') {
        const next = inner[i + 1];
        if (next === '(' || next === ')' || next === '\\') {
          decoded += next;
          i += 1;
        } else if (/[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
          const byte = Number.parseInt(inner.slice(i + 1, i + 4), 8);
          decoded +=
            reverseSpecial.get(byte) ?? String.fromCodePoint(byte);
          i += 3;
        }
      } else {
        decoded += inner[i];
      }
    }
    lines.push(decoded);
  }
  return lines;
}
