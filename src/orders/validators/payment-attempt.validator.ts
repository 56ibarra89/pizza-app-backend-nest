import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { OrderPaymentDto } from '../dto/order-payment.dto';

export type PaymentAttemptOperation =
  | 'FINALIZE'
  | 'SPLIT_CHECKOUT'
  | 'CREATE_PAID';

export interface ExternalPaymentReferenceEntry {
  method: string;
  reference: string;
  normalizedKey: string;
}

export interface PaymentAttemptRecordLike {
  attemptId: string;
  operation: string;
  targetOrderId: string;
  resultOrderId: string;
  parentOrderId: string | null;
  invoiceNumber: string | null;
  actorUserId: string | null;
  requestFingerprint: string;
}

type PaymentAttemptDbLike = {
  $queryRaw?: Prisma.TransactionClient['$queryRaw'];
  paymentAttempt?: {
    findUnique?: (args: {
      where: { attemptId: string };
    }) => Promise<PaymentAttemptRecordLike | null>;
    create?: (args: {
      data: {
        attemptId: string;
        operation: string;
        targetOrderId: string;
        resultOrderId: string;
        parentOrderId?: string | null;
        invoiceNumber?: string | null;
        actorUserId?: string | null;
        requestFingerprint: string;
        externalReferences?: Prisma.InputJsonValue;
      };
    }) => Promise<PaymentAttemptRecordLike>;
  };
  payment?: {
    findFirst?: (args: unknown) => Promise<{
      id: number;
      method: string;
      reference: string | null;
      orderId: string;
      order?: { id: string; invoiceNumber: string | null; status: string };
    } | null>;
  };
};

export function normalizePaymentAttemptId(
  raw?: string | null,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

export function extractExternalPaymentReferences(
  payments?: readonly OrderPaymentDto[],
): ExternalPaymentReferenceEntry[] {
  if (!Array.isArray(payments) || payments.length === 0) return [];
  const seen = new Set<string>();
  const result: ExternalPaymentReferenceEntry[] = [];

  for (const payment of payments) {
    const method = String(payment?.method ?? '')
      .trim()
      .toUpperCase();
    const reference =
      typeof payment?.reference === 'string' ? payment.reference.trim() : '';
    if (!method || method === 'EFECTIVO' || reference.length < 3) {
      continue;
    }
    const normalizedKey = `${method}:${reference.toUpperCase()}`;
    if (seen.has(normalizedKey)) continue;
    seen.add(normalizedKey);
    result.push({ method, reference, normalizedKey });
  }
  return result;
}

export function computePaymentAttemptFingerprint(params: {
  operation: PaymentAttemptOperation;
  targetOrderId: string;
  payments?: readonly OrderPaymentDto[];
  mode?: string;
  accountName?: string;
  subAccountAmount?: number;
  items?: ReadonlyArray<{
    id?: number;
    productId?: string;
    name: string;
    size?: string;
    quantity: number;
    price?: number;
  }>;
  promotionSource?: string;
  promotionCode?: string;
  cuponId?: number;
  discountId?: number;
  happyHourId?: number;
}): string {
  const normalizedPayments = (params.payments ?? []).map((p) => ({
    method: String(p.method ?? '')
      .trim()
      .toUpperCase(),
    amount: Number(Number(p.amount ?? 0).toFixed(2)),
    currency: (p.currency ?? 'NIO').trim().toUpperCase(),
    methodConfigId: p.methodConfigId ?? null,
    reference: typeof p.reference === 'string' ? p.reference.trim() : null,
  }));

  const normalizedItems = params.items
    ? params.items.map((item) => ({
        id: typeof item.id === 'number' ? item.id : null,
        productId: item.productId ?? null,
        name: item.name,
        size: (item.size ?? '').toLowerCase(),
        quantity: item.quantity,
        price:
          typeof item.price === 'number'
            ? Number(item.price.toFixed(2))
            : null,
      }))
    : null;

  const canonicalPayload = JSON.stringify({
    operation: params.operation,
    targetOrderId: params.targetOrderId,
    mode: params.mode ?? null,
    accountName: params.accountName?.trim() ?? null,
    subAccountAmount:
      typeof params.subAccountAmount === 'number'
        ? Number(params.subAccountAmount.toFixed(2))
        : null,
    payments: normalizedPayments,
    items: normalizedItems,
    promotionSource: params.promotionSource ?? null,
    promotionCode: params.promotionCode?.trim() ?? null,
    cuponId: params.cuponId ?? null,
    discountId: params.discountId ?? null,
    happyHourId: params.happyHourId ?? null,
  });

  return createHash('sha256').update(canonicalPayload).digest('hex');
}

export async function acquirePaymentAttemptLockIfSupported(
  tx: unknown,
  attemptId?: string,
): Promise<void> {
  if (!attemptId) return;
  const db = tx as PaymentAttemptDbLike | undefined;
  if (typeof db?.$queryRaw !== 'function') return;
  await db.$queryRaw`
    SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${attemptId}, 0))
  `;
}

export async function lookupAndValidatePaymentAttempt(
  dbInput: unknown,
  params: {
    attemptId?: string;
    expectedOperation: PaymentAttemptOperation;
    targetOrderId: string;
    requestFingerprint: string;
  },
): Promise<PaymentAttemptRecordLike | null> {
  if (!params.attemptId) return null;
  const db = dbInput as PaymentAttemptDbLike | undefined;
  if (typeof db?.paymentAttempt?.findUnique !== 'function') return null;

  const existing = await db.paymentAttempt.findUnique({
    where: { attemptId: params.attemptId },
  });
  if (!existing) return null;

  if (
    existing.operation !== params.expectedOperation ||
    existing.targetOrderId !== params.targetOrderId ||
    existing.requestFingerprint !== params.requestFingerprint
  ) {
    throw new ConflictException({
      statusCode: 409,
      code: 'PAYMENT_ATTEMPT_CONFLICT',
      attemptId: params.attemptId,
      existingOrderId: existing.resultOrderId,
      existingInvoiceNumber: existing.invoiceNumber,
      message:
        'El identificador del intento de pago ya fue utilizado para otra operación o con montos distintos. Verifica el estado de la cuenta antes de reintentar.',
    });
  }

  return existing;
}

export async function assertExternalPaymentReferencesNotDuplicated(
  dbInput: unknown,
  params: {
    payments?: readonly OrderPaymentDto[];
    allowedOrderIds: string[];
  },
): Promise<void> {
  const externalRefs = extractExternalPaymentReferences(params.payments);
  if (externalRefs.length === 0) return;

  const db = dbInput as PaymentAttemptDbLike | undefined;
  if (typeof db?.payment?.findFirst !== 'function') return;

  for (const entry of externalRefs) {
    const duplicate = await db.payment.findFirst({
      where: {
        method: entry.method,
        reference: { equals: entry.reference, mode: 'insensitive' },
        order: {
          status: 'PAID',
          ...(params.allowedOrderIds.length > 0
            ? { id: { notIn: params.allowedOrderIds } }
            : {}),
        },
      },
      select: {
        id: true,
        method: true,
        reference: true,
        orderId: true,
        order: {
          select: {
            id: true,
            invoiceNumber: true,
            status: true,
          },
        },
      },
    });

    if (duplicate) {
      const existingInvoice = duplicate.order?.invoiceNumber ?? null;
      const docLabel = existingInvoice
        ? `factura ${existingInvoice}`
        : `orden ${duplicate.orderId}`;
      throw new ConflictException({
        statusCode: 409,
        code: 'DUPLICATE_EXTERNAL_PAYMENT_REFERENCE',
        reference: entry.reference,
        method: entry.method,
        existingOrderId: duplicate.orderId,
        existingInvoiceNumber: existingInvoice,
        message: `La referencia externa "${entry.reference}" (${entry.method}) ya está registrada en la ${docLabel}. Comprueba el cobro antes de repetir la operación.`,
      });
    }
  }
}

export async function recordPaymentAttemptIfSupported(
  dbInput: unknown,
  params: {
    attemptId?: string;
    operation: PaymentAttemptOperation;
    targetOrderId: string;
    resultOrderId: string;
    parentOrderId?: string | null;
    invoiceNumber?: string | null;
    actorUserId?: string | null;
    requestFingerprint: string;
    payments?: readonly OrderPaymentDto[];
  },
): Promise<void> {
  if (!params.attemptId) return;
  const db = dbInput as PaymentAttemptDbLike | undefined;
  if (typeof db?.paymentAttempt?.create !== 'function') return;

  const externalRefs = extractExternalPaymentReferences(params.payments);

  await db.paymentAttempt.create({
    data: {
      attemptId: params.attemptId,
      operation: params.operation,
      targetOrderId: params.targetOrderId,
      resultOrderId: params.resultOrderId,
      parentOrderId: params.parentOrderId ?? null,
      invoiceNumber: params.invoiceNumber ?? null,
      actorUserId: params.actorUserId ?? null,
      requestFingerprint: params.requestFingerprint,
      externalReferences: externalRefs.map((entry) => ({
        method: entry.method,
        reference: entry.reference,
      })) as unknown as Prisma.InputJsonValue,
    },
  });
}
