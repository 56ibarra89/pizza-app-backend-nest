import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { CertificadoStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SyncOutboxWriterService } from '../../sync/services/sync-outbox-writer.service';
import type {
  CertificateWithRelations,
  CreateCertificatePromotionData,
  ICertificatePromotionsRepository,
  UpdateCertificatePromotionData,
} from '../interfaces/certificate-promotions.repository';

@Injectable()
export class PrismaCertificatePromotionsRepository implements ICertificatePromotionsRepository {
  private readonly includeRelations = { items: true } as const;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  list(): Promise<CertificateWithRelations[]> {
    return this.prisma.certificado.findMany({
      where: { deletedAt: null },
      orderBy: { id: 'desc' },
      include: this.includeRelations,
    });
  }

  findById(id: number): Promise<CertificateWithRelations | null> {
    return this.prisma.certificado.findFirst({
      where: { id, deletedAt: null },
      include: this.includeRelations,
    });
  }

  findBySerial(serial: string): Promise<CertificateWithRelations | null> {
    return this.prisma.certificado.findFirst({
      where: { serial, deletedAt: null },
      include: this.includeRelations,
    });
  }

  async create(
    data: CreateCertificatePromotionData,
  ): Promise<CertificateWithRelations> {
    const { items, ...fields } = data;

    const created = await this.prisma.certificado.create({
      data: {
        ...fields,
        items: { create: items },
      },
      include: this.includeRelations,
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCertificateById(tx, created.id);
      });
    }
    return created;
  }

  async update(
    id: number,
    data: UpdateCertificatePromotionData,
  ): Promise<CertificateWithRelations> {
    const updated = await this.prisma.certificado.update({
      where: { id },
      data,
      include: this.includeRelations,
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCertificateById(tx, updated.id);
      });
    }
    return updated;
  }

  async markDeliveredIfAvailable(
    id: number,
    at: Date,
  ): Promise<CertificateWithRelations | null> {
    const changed = await this.prisma.certificado.updateMany({
      where: { id, deletedAt: null, status: CertificadoStatus.DISPONIBLE },
      data: { status: CertificadoStatus.ENTREGADO, redeemedAt: at },
    });
    if (
      changed.count === 1 &&
      this.syncOutbox?.isTransactionalOutboxActive(this.prisma)
    ) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCertificateById(tx, id);
      });
    }
    return changed.count === 1 ? this.findById(id) : null;
  }

  async cancelIfAvailable(
    id: number,
  ): Promise<CertificateWithRelations | null> {
    const changed = await this.prisma.certificado.updateMany({
      where: { id, deletedAt: null, status: CertificadoStatus.DISPONIBLE },
      data: { status: CertificadoStatus.ANULADO },
    });
    if (
      changed.count === 1 &&
      this.syncOutbox?.isTransactionalOutboxActive(this.prisma)
    ) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCertificateById(tx, id);
      });
    }
    return changed.count === 1 ? this.findById(id) : null;
  }

  async delete(id: number): Promise<void> {
    const existing = await this.prisma.certificado.findUnique({
      where: { id },
      select: { serial: true, status: true, redeemedOrderId: true },
    });
    if (!existing) return;
    if (
      existing.status === CertificadoStatus.ENTREGADO ||
      existing.redeemedOrderId
    ) {
      throw new BadRequestException(
        'No se puede eliminar un certificado que ya fue entregado o canjeado.',
      );
    }
    if (typeof this.prisma.order?.findMany === 'function') {
      const activeOrdersWithCerts = await this.prisma.order.findMany({
        where: {
          status: { notIn: ['PAID', 'CANCELLED'] },
          NOT: { pendingCertificateSerials: { equals: Prisma.DbNull } },
        },
        select: { pendingCertificateSerials: true },
      });
      const targetSerial = existing.serial.trim().toUpperCase();
      const isReserved = activeOrdersWithCerts.some(
        (order) =>
          Array.isArray(order.pendingCertificateSerials) &&
          order.pendingCertificateSerials.some(
            (serial) =>
              typeof serial === 'string' &&
              serial.trim().toUpperCase() === targetSerial,
          ),
      );
      if (isReserved) {
        throw new BadRequestException(
          'El certificado está reservado en una orden activa y no puede eliminarse.',
        );
      }
    }

    // `serial` es único a nivel de base. Conservamos el registro borrado para
    // auditoría, pero liberamos su serial comercial para una nueva emisión.
    await this.prisma.certificado.update({
      where: { id },
      data: {
        deletedAt: new Date(),
        serial: `${existing.serial}#deleted-${id}`,
      },
    });
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      await this.prisma.$transaction(async (tx) => {
        await this.syncOutbox?.recordCertificateById(tx, id);
      });
    }
  }
}
