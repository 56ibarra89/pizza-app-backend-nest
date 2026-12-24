import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CreateKitchenDto } from './dto/create-kitchen.dto';
import { UpdateKitchenDto } from './dto/update-kitchen.dto';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma, WeekDay } from '@prisma/client';
import { getBusinessDateParts } from '../common/time/business-time.util';
import { SECURITY_SOCKETS_REVALIDATE_EVENT } from '../common';
import { SyncOutboxWriterService } from '../sync/services/sync-outbox-writer.service';

@Injectable()
export class KitchensService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    @Optional() private readonly syncOutbox?: SyncOutboxWriterService,
  ) {}

  async create(createKitchenDto: CreateKitchenDto) {
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      return this.prisma.$transaction(async (tx) => {
        const created = await tx.kitchen.create({ data: createKitchenDto });
        await this.syncOutbox?.recordKitchenById(tx, created.id);
        return created;
      });
    }
    return this.prisma.kitchen.create({
      data: createKitchenDto,
    });
  }

  async findAll() {
    return this.prisma.kitchen.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const kitchen = await this.prisma.kitchen.findUnique({
      where: { id },
    });
    if (!kitchen) {
      throw new NotFoundException(`Kitchen with ID ${id} not found`);
    }
    return kitchen;
  }

  async update(id: string, updateKitchenDto: UpdateKitchenDto) {
    await this.findOne(id); // Check existence
    const updated = this.syncOutbox?.isTransactionalOutboxActive(this.prisma)
      ? await this.prisma.$transaction(async (tx) => {
          const row = await tx.kitchen.update({
            where: { id },
            data: updateKitchenDto,
          });
          await this.syncOutbox?.recordKitchenById(tx, row.id);
          return row;
        })
      : await this.prisma.kitchen.update({
          where: { id },
          data: updateKitchenDto,
        });
    this.eventEmitter?.emit(SECURITY_SOCKETS_REVALIDATE_EVENT, {
      kitchenId: id,
    });
    return updated;
  }

  async remove(id: string) {
    await this.findOne(id);
    if (this.syncOutbox?.isTransactionalOutboxActive(this.prisma)) {
      return this.prisma.$transaction(async (tx) => {
        const removed = await tx.kitchen.delete({ where: { id } });
        await this.syncOutbox?.recordKitchenDeletion(tx, id);
        return removed;
      });
    }
    return this.prisma.kitchen.delete({
      where: { id },
    });
  }

  async getCooksWithAssignments() {
    return this.prisma.user.findMany({
      where: { role: 'COCINERO' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        workDays: true,
        kitchenAssignments: true,
      },
      orderBy: { firstName: 'asc' },
    });
  }

  async getUserAssignments(userId: string) {
    return this.prisma.cookKitchenAssignment.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getAssignedKitchenIdForDate(userId: string, date = new Date()) {
    const { weekday } = getBusinessDateParts(date);
    const assignment = await this.prisma.cookKitchenAssignment.findUnique({
      where: {
        userId_dayOfWeek: {
          userId,
          dayOfWeek: weekday,
        },
      },
      select: {
        kitchenId: true,
        kitchen: { select: { isActive: true } },
      },
    });

    return assignment?.kitchen.isActive ? assignment.kitchenId : null;
  }

  async updateCookAssignments(
    userId: string,
    assignments: { dayOfWeek: WeekDay; kitchenId: string | null }[],
  ) {
    if (!Array.isArray(assignments)) {
      throw new BadRequestException(
        'El listado de asignaciones de cocina no es válido.',
      );
    }

    const deduplicatedByDay = new Map<WeekDay, string>();
    for (const assignment of assignments) {
      if (!assignment?.dayOfWeek) continue;
      if (assignment.kitchenId) {
        deduplicatedByDay.set(assignment.dayOfWeek, assignment.kitchenId);
      } else {
        deduplicatedByDay.delete(assignment.dayOfWeek);
      }
    }

    const validAssignments = Array.from(deduplicatedByDay.entries()).map(
      ([dayOfWeek, kitchenId]) => ({
        userId,
        dayOfWeek,
        kitchenId,
      }),
    );

    const runUpdate = async (tx: Prisma.TransactionClient) => {
      await tx.cookKitchenAssignment.deleteMany({
        where: { userId },
      });

      if (validAssignments.length > 0) {
        await tx.cookKitchenAssignment.createMany({
          data: validAssignments,
        });
      }
      await this.syncOutbox?.recordUserById(tx, userId);

      return { success: true };
    };

    const result =
      typeof this.prisma.$transaction === 'function'
        ? await this.prisma.$transaction(runUpdate)
        : await runUpdate(this.prisma);
    this.eventEmitter?.emit(SECURITY_SOCKETS_REVALIDATE_EVENT, { userId });
    return result;
  }
}
