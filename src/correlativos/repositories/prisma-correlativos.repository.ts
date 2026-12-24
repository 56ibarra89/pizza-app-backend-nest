import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CorrelativoStatus, DocumentType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isBusinessDateExpired } from '../../common/time/business-time.util';
import { acquireCorrelativoLock } from '../../common/database/correlativo-lock.util';
import type { ICorrelativosRepository } from '../interfaces/correlativos.repository';
import type { CorrelativoEntity } from '../entities/correlativo.entity';
import {
  formatInvoiceNumber,
  getConfiguredInvoicePrefix,
} from '../validators/invoice-number';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';

@Injectable()
export class PrismaCorrelativosRepository implements ICorrelativosRepository {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  async getAll(): Promise<CorrelativoEntity[]> {
    const rows = await this.prisma.correlativo.findMany({
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((r) => this.map(r));
  }

  async findActiveByDocumentType(
    documentType: DocumentType,
  ): Promise<CorrelativoEntity | null> {
    const row = await this.prisma.correlativo.findFirst({
      where: { documentType, status: CorrelativoStatus.ACTIVO },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return row ? this.map(row) : null;
  }

  async markActiveAsVencido(documentType: DocumentType): Promise<void> {
    await this.prisma.correlativo.updateMany({
      where: { documentType, status: CorrelativoStatus.ACTIVO },
      data: { status: CorrelativoStatus.VENCIDO },
    });
  }

  async create(params: {
    documentType: DocumentType;
    resolutionNumber: string;
    prefix: string;
    startNumber: number;
    endNumber: number;
    currentNumber: number;
    issueDate: Date;
    expirationDate: Date;
    status: CorrelativoStatus;
  }): Promise<CorrelativoEntity> {
    const executeCreate = async (tx: typeof this.prisma) => {
      await acquireCorrelativoLock(tx, params.documentType);
      if (
        params.currentNumber < params.startNumber ||
        params.currentNumber > params.endNumber + 1
      ) {
        throw new BadRequestException('currentNumber fuera de rango');
      }
      if (params.documentType === DocumentType.FACTURA) {
        await this.assertInvoiceRangeAvailable(
          tx,
          params.prefix,
          params.currentNumber,
          params.endNumber,
          params.issueDate,
        );
      }
      await this.assertReservedRangeIsExclusive(tx, params);
      if (params.status === CorrelativoStatus.ACTIVO) {
        await tx.correlativo.updateMany({
          where: {
            documentType: params.documentType,
            status: CorrelativoStatus.ACTIVO,
          },
          data: { status: CorrelativoStatus.VENCIDO },
        });
      }
      const created = await tx.correlativo.create({
        data: params,
      });
      await this.syncOutbox?.recordCorrelativoById(
        tx as never,
        created.id,
        created.createdAt,
      );
      return this.map(created);
    };

    if (typeof this.prisma.$transaction === 'function') {
      return this.prisma.$transaction((tx) =>
        executeCreate(tx as unknown as typeof this.prisma),
      );
    }
    return executeCreate(this.prisma);
  }

  async update(
    id: string,
    params: {
      documentType?: DocumentType;
      resolutionNumber?: string;
      prefix?: string;
      startNumber?: number;
      endNumber?: number;
      currentNumber?: number;
      issueDate?: Date;
      expirationDate?: Date;
      status?: CorrelativoStatus;
    },
  ): Promise<CorrelativoEntity> {
    const executeUpdate = async (tx: typeof this.prisma) => {
      const initialExisting = tx.correlativo.findUnique
        ? await tx.correlativo.findUnique({ where: { id } })
        : null;
      const lockDocType =
        params.documentType ??
        initialExisting?.documentType ??
        DocumentType.FACTURA;
      await acquireCorrelativoLock(tx, lockDocType);
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`
          SELECT id FROM "Correlativo" WHERE id = ${id} FOR UPDATE
        `;
      }
      const existing = tx.correlativo.findUnique
        ? await tx.correlativo.findUnique({ where: { id } })
        : initialExisting;
      if (existing) {
        const nextStart = params.startNumber ?? existing.startNumber;
        const nextEnd = params.endNumber ?? existing.endNumber;
        const nextCurrent = params.currentNumber ?? existing.currentNumber;
        if (nextEnd < nextStart) {
          throw new BadRequestException(
            'endNumber no puede ser menor que startNumber',
          );
        }
        if (nextCurrent < nextStart || nextCurrent > nextEnd + 1) {
          throw new BadRequestException('currentNumber fuera de rango');
        }
        if (
          params.currentNumber !== undefined &&
          params.currentNumber < existing.currentNumber
        ) {
          throw new BadRequestException(
            'El número actual del correlativo no puede retroceder respecto al consecutivo actual.',
          );
        }
        const nextIssueDate = params.issueDate ?? existing.issueDate;
        const nextExpirationDate =
          params.expirationDate ?? existing.expirationDate;
        if (
          nextIssueDate instanceof Date &&
          nextExpirationDate instanceof Date &&
          nextExpirationDate < nextIssueDate
        ) {
          throw new BadRequestException(
            'expirationDate no puede ser anterior a issueDate',
          );
        }
        if (
          (params.documentType ?? existing.documentType) === DocumentType.FACTURA &&
          (params.currentNumber !== undefined ||
            params.prefix !== undefined ||
            params.endNumber !== undefined ||
            params.issueDate !== undefined ||
            params.documentType !== undefined ||
            params.status === CorrelativoStatus.ACTIVO)
        ) {
          await this.assertInvoiceRangeAvailable(
            tx,
            params.prefix ?? existing.prefix,
            nextCurrent,
            nextEnd,
            nextIssueDate,
          );
        }
      }
      if (existing) {
        if (
          existing.status === CorrelativoStatus.RESERVADO &&
          params.status === CorrelativoStatus.ACTIVO
        ) {
          throw new BadRequestException(
            'Un rango reservado para emergencias no puede usarse en el día a día. Registra otro rango.',
          );
        }
        await this.assertReservedRangeIsExclusive(tx, {
          id,
          documentType: params.documentType ?? existing.documentType,
          prefix: params.prefix ?? existing.prefix,
          startNumber: params.startNumber ?? existing.startNumber,
          endNumber: params.endNumber ?? existing.endNumber,
          status: params.status ?? existing.status,
        });
      }
      const touchesActive =
        params.status === CorrelativoStatus.ACTIVO ||
        existing?.status === CorrelativoStatus.ACTIVO;
      if (touchesActive) {
        const docType =
          params.documentType ?? existing?.documentType ?? lockDocType;
        if (docType && docType !== lockDocType) {
          await acquireCorrelativoLock(tx, docType);
        }
        if (docType && params.status === CorrelativoStatus.ACTIVO) {
          await tx.correlativo.updateMany({
            where: {
              documentType: docType,
              status: CorrelativoStatus.ACTIVO,
              id: { not: id },
            },
            data: { status: CorrelativoStatus.VENCIDO },
          });
        }
      }
      const updated = await tx.correlativo.update({
        where: { id },
        data: params,
      });
      await this.syncOutbox?.recordCorrelativoById(
        tx as never,
        updated.id,
        new Date(),
      );
      return this.map(updated);
    };

    if (typeof this.prisma.$transaction === 'function') {
      return this.prisma.$transaction((tx) =>
        executeUpdate(tx as unknown as typeof this.prisma),
      );
    }
    return executeUpdate(this.prisma);
  }

  /**
   * El rango de emergencia debe tener una serie propia: así la nube puede facturar aunque
   * no haya recibido las últimas ventas del servidor local.
   */
  private async assertReservedRangeIsExclusive(
    tx: PrismaService,
    range: {
      id?: string;
      documentType: DocumentType;
      prefix: string | null;
      startNumber: number;
      endNumber: number;
      status: CorrelativoStatus;
    },
  ): Promise<void> {
    const isReserved = range.status === CorrelativoStatus.RESERVADO;
    if (!isReserved && range.status !== CorrelativoStatus.ACTIVO) return;

    const prefix = getConfiguredInvoicePrefix(range.prefix).toUpperCase();
    if (isReserved && !prefix) {
      throw new BadRequestException(
        'El rango para emergencias necesita un prefijo propio, por ejemplo EMG-.',
      );
    }
    const others = await tx.correlativo.findMany({
      where: {
        documentType: range.documentType,
        ...(range.id && { id: { not: range.id } }),
        ...(!isReserved && { status: CorrelativoStatus.RESERVADO }),
      },
      select: {
        resolutionNumber: true,
        prefix: true,
        startNumber: true,
        endNumber: true,
      },
    });
    const overlapping = others.find(
      (other) =>
        getConfiguredInvoicePrefix(other.prefix).toUpperCase() === prefix &&
        range.startNumber <= other.endNumber &&
        other.startNumber <= range.endNumber,
    );
    if (overlapping) {
      throw new BadRequestException(
        `El rango se cruza con el de la resolución ${overlapping.resolutionNumber}. El rango para emergencias debe ser exclusivo.`,
      );
    }
  }

  private async assertInvoiceRangeAvailable(
    tx: PrismaService,
    prefix: string | null,
    currentNumber: number,
    endNumber: number,
    issueDate: Date,
  ): Promise<void> {
    if (currentNumber > endNumber || typeof tx.order?.findMany !== 'function') {
      return;
    }
    const now = new Date();
    const month = issueDate > now ? issueDate : now;
    const first = formatInvoiceNumber(month, prefix, currentNumber, endNumber);
    const last = formatInvoiceNumber(month, prefix, endNumber, endNumber);
    const width = String(endNumber).length;
    const numberPrefix = first.slice(0, -width);
    const rows = await tx.order.findMany({
      where: { invoiceNumber: { startsWith: numberPrefix, gte: first, lte: last } },
      select: { invoiceNumber: true },
    });
    const collision = rows.some(({ invoiceNumber }) => {
      const sequence = invoiceNumber?.slice(numberPrefix.length) ?? '';
      return sequence.length === width && /^\d+$/.test(sequence);
    });
    if (collision) {
      throw new BadRequestException(
        'El rango del correlativo colisiona con una factura ya emitida.',
      );
    }
  }

  async consumeNext(documentType: DocumentType): Promise<{
    correlativoId: string;
    resolutionNumber: string;
    prefix: string;
    issuedNumber: number;
    nextNumber: number;
    status: CorrelativoStatus;
  }> {
    const txResult = await this.prisma.$transaction(async (tx) => {
      await acquireCorrelativoLock(tx, documentType);
      let active: Awaited<ReturnType<typeof tx.correlativo.findFirst>> = null;
      if (typeof tx.$queryRaw === 'function') {
        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM "Correlativo"
          WHERE "documentType" = ${documentType}::"DocumentType"
            AND "status" = 'ACTIVO'::"CorrelativoStatus"
          ORDER BY "createdAt" DESC, id DESC
          LIMIT 1
          FOR UPDATE
        `;
        if (lockedRows[0]?.id && tx.correlativo.findUnique) {
          active = await tx.correlativo.findUnique({
            where: { id: lockedRows[0].id },
          });
        } else if (lockedRows[0]?.id) {
          active = await tx.correlativo.findFirst({
            where: { id: lockedRows[0].id },
          });
        }
      } else {
        active = await tx.correlativo.findFirst({
          where: { documentType, status: CorrelativoStatus.ACTIVO },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
      }

      if (!active) {
        throw new NotFoundException(
          'No hay correlativo ACTIVO para ese tipo de documento',
        );
      }

      const now = new Date();
      if (isBusinessDateExpired(active.expirationDate, now)) {
        await tx.correlativo.update({
          where: { id: active.id },
          data: { status: CorrelativoStatus.VENCIDO },
        });
        return { __failure: 'El correlativo está VENCIDO' as const };
      }

      const issuedNumber = active.currentNumber;
      if (
        typeof active.startNumber === 'number' &&
        issuedNumber < active.startNumber
      ) {
        throw new BadRequestException(
          'El número actual del correlativo es menor al rango autorizado.',
        );
      }
      if (issuedNumber > active.endNumber) {
        await tx.correlativo.update({
          where: { id: active.id },
          data: { status: CorrelativoStatus.AGOTADO },
        });
        return { __failure: 'El correlativo está AGOTADO' as const };
      }

      const nextNumber = issuedNumber + 1;
      const newStatus =
        nextNumber > active.endNumber
          ? CorrelativoStatus.AGOTADO
          : active.status;

      await tx.correlativo.update({
        where: { id: active.id },
        data: {
          currentNumber: nextNumber,
          status: newStatus,
        },
      });
      await this.syncOutbox?.recordCorrelativoById(tx, active.id, now);

      return {
        correlativoId: active.id,
        resolutionNumber: active.resolutionNumber,
        prefix: active.prefix,
        issuedNumber,
        nextNumber,
        status: newStatus,
      };
    });

    if ('__failure' in txResult) {
      throw new BadRequestException(txResult.__failure);
    }
    return txResult;
  }

  async deleteById(id: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const range = await tx.correlativo.findUnique({ where: { id } });
      if (!range) throw new NotFoundException('Correlativo no encontrado');

      // El mismo bloqueo que usa la facturación: nadie emite mientras se cuenta.
      await acquireCorrelativoLock(tx, range.documentType);
      const issued = await tx.order.count({
        where: { invoiceCorrelativoId: id },
      });
      if (issued > 0) {
        throw new BadRequestException(
          `No se puede eliminar: la resolución ${range.resolutionNumber} ya tiene facturas emitidas (${issued}). Si ya no se usa, edítalo y cambia su estado a Vencido.`,
        );
      }
      await this.syncOutbox?.recordCorrelativoById(tx, id, new Date(), 'DELETE');
      await tx.correlativo.deleteMany({ where: { id } });
    });
  }

  private map(row: {
    id: string;
    documentType: DocumentType;
    resolutionNumber: string;
    prefix: string;
    startNumber: number;
    endNumber: number;
    currentNumber: number;
    issueDate: Date;
    expirationDate: Date;
    status: CorrelativoStatus;
    createdAt: Date;
  }): CorrelativoEntity {
    return {
      id: row.id,
      documentType: row.documentType,
      resolutionNumber: row.resolutionNumber,
      prefix: row.prefix,
      startNumber: row.startNumber,
      endNumber: row.endNumber,
      currentNumber: row.currentNumber,
      issueDate: row.issueDate,
      expirationDate: row.expirationDate,
      status: row.status,
      createdAt: row.createdAt,
    };
  }
}
