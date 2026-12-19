import { Injectable } from '@nestjs/common';
import { OWNER_READONLY_ROLE_CODE } from '../../access-control/permission-catalog';
import { PrismaService } from '../../prisma/prisma.service';
import {
  validateContingencyCorrelativoSafety,
  type CorrelativoRangeCandidate,
} from '../validators/contingency-correlativo.validator';
import { WriteAuthorityService } from './write-authority.service';

const ESSENTIAL_CONTINGENCY_APP_CONFIG_IDS = [
  'general_config',
  'tax_config',
  'empresa_config',
  'payment_methods',
] as const;

export interface ContingencyReadinessReportDto {
  checkedAt: string;
  readyForContingencyOrders: boolean;
  readyForContingencyInvoicing: boolean;
  authority: ReturnType<WriteAuthorityService['getSnapshot']>;
  catalogAndRouting: {
    activeKitchensCount: number;
    activeCategoriesCount: number;
    activeProductsCount: number;
    activeCombosCount: number;
    activeMesasCount: number;
    unresolvedCategoriesRequiringKitchen: Array<{
      id: string;
      label: string;
      kitchenId: string | null;
    }>;
  };
  activeOperationsDependencies: {
    openOrdersCount: number;
    openShiftId: string | null;
    openShiftCashierName: string | null;
    ordersWithUnresolvedKitchen: string[];
    ordersWithUnresolvedShift: string[];
    ordersWithUnresolvedTables: string[];
  };
  billingAndConfig: {
    presentConfigIds: string[];
    missingEssentialConfigIds: string[];
    safeContingencyCorrelativos: Array<{
      id: string;
      resolutionNumber: string;
      prefix: string;
      startNumber: number;
      endNumber: number;
      currentNumber: number;
      validationMessage: string;
    }>;
  };
  accountsReadiness: {
    activeOperationalUsersCount: number;
    disabledOperationalUsersCount: number;
    cooksWithKitchenAssignmentCount: number;
    ownerReadOnlyUsersCount: number;
  };
  blockingIssues: string[];
  warnings: string[];
}

@Injectable()
export class ContingencyReadinessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writeAuthority: WriteAuthorityService,
  ) {}

  async getReadinessReport(
    now = new Date(),
  ): Promise<ContingencyReadinessReportDto> {
    const [
      kitchens,
      categories,
      productsCount,
      combosCount,
      mesas,
      openShifts,
      openOrders,
      appConfigs,
      correlativos,
      users,
      latestCheckpoint,
    ] = await Promise.all([
      this.prisma.kitchen.findMany({ where: { isActive: true } }),
      this.prisma.category.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          label: true,
          kitchenId: true,
          requiresPreparation: true,
        },
      }),
      this.prisma.product.count({
        where: { deletedAt: null, isActive: true },
      }),
      this.prisma.product.count({
        where: { deletedAt: null, isActive: true, isCombo: true },
      }),
      this.prisma.mesa.findMany({
        where: { isActive: true },
        select: { id: true },
      }),
      this.prisma.shift.findMany({
        where: { status: 'OPEN' },
        select: { id: true, cashierSnapshotName: true },
        orderBy: { startTime: 'desc' },
      }),
      this.prisma.order.findMany({
        where: { status: { notIn: ['PAID', 'CANCELLED'] } },
        select: {
          id: true,
          shiftId: true,
          linkedTables: { select: { tableId: true } },
          items: {
            select: {
              requiresPreparation: true,
              kitchenId: true,
              isCombo: true,
              comboSelections: true,
            },
          },
        },
      }),
      this.prisma.appConfig.findMany({
        where: { id: { in: [...ESSENTIAL_CONTINGENCY_APP_CONFIG_IDS] } },
        select: { id: true },
      }),
      this.prisma.correlativo.findMany(),
      this.prisma.user.findMany({
        select: {
          id: true,
          role: true,
          isActive: true,
          accessRole: { select: { code: true } },
          kitchenAssignments: { select: { id: true }, take: 1 },
        },
      }),
      this.prisma.syncOriginCheckpoint.findFirst({
        orderBy: [{ updatedAt: 'desc' }, { generation: 'desc' }],
      }),
    ]);

    const activeKitchenIds = new Set(kitchens.map((k) => k.id));
    const activeMesaIds = new Set(mesas.map((m) => m.id));
    const openShift = openShifts[0] ?? null;

    // Verificar resolución de cocinas en categorías que requieren preparación
    const unresolvedCategoriesRequiringKitchen = categories.filter(
      (cat) =>
        cat.requiresPreparation &&
        (!cat.kitchenId || !activeKitchenIds.has(cat.kitchenId)),
    );

    // Verificar de qué cocina, mesa y turno depende cada pedido activo
    const ordersWithUnresolvedKitchen: string[] = [];
    const ordersWithUnresolvedShift: string[] = [];
    const ordersWithUnresolvedTables: string[] = [];

    const existingShiftIds = new Set<string>();
    const shiftRefs = [
      ...new Set(
        openOrders.map((o) => o.shiftId).filter((s): s is string => Boolean(s)),
      ),
    ];
    if (shiftRefs.length > 0) {
      const foundShifts = await this.prisma.shift.findMany({
        where: { id: { in: shiftRefs } },
        select: { id: true },
      });
      foundShifts.forEach((s) => existingShiftIds.add(s.id));
    }

    for (const order of openOrders) {
      if (order.shiftId && !existingShiftIds.has(order.shiftId)) {
        ordersWithUnresolvedShift.push(order.id);
      }
      if (
        order.linkedTables.some((lt) => !activeMesaIds.has(lt.tableId))
      ) {
        ordersWithUnresolvedTables.push(order.id);
      }

      let badKitchen = false;
      for (const item of order.items) {
        if (!item.requiresPreparation) continue;
        if (item.isCombo && Array.isArray(item.comboSelections)) {
          for (const rawSel of item.comboSelections as Array<
            Record<string, unknown>
          >) {
            if (rawSel?.requiresPreparation === false) continue;
            const kId =
              typeof rawSel?.kitchenId === 'string' ? rawSel.kitchenId : null;
            if (!kId || !activeKitchenIds.has(kId)) {
              badKitchen = true;
            }
          }
        } else if (!item.kitchenId || !activeKitchenIds.has(item.kitchenId)) {
          badKitchen = true;
        }
      }
      if (badKitchen) {
        ordersWithUnresolvedKitchen.push(order.id);
      }
    }

    const presentConfigIds = appConfigs.map((c) => c.id);
    const presentConfigSet = new Set(presentConfigIds);
    const missingEssentialConfigIds =
      ESSENTIAL_CONTINGENCY_APP_CONFIG_IDS.filter(
        (id) => !presentConfigSet.has(id),
      );

    const hasPendingGaps =
      Array.isArray(latestCheckpoint?.pendingGaps) &&
      (latestCheckpoint.pendingGaps as unknown[]).length > 0;
    const authority = this.writeAuthority.getSnapshot();
    const localSealedCleanly =
      authority.isolationConfirmed &&
      authority.isolationMethod === 'API_FENCED_VERIFIED' &&
      !hasPendingGaps;

    const safeContingencyCorrelativos = correlativos
      .filter((c) => c.status === 'ACTIVO')
      .flatMap((candidate) => {
        const evalResult = validateContingencyCorrelativoSafety({
          candidate: candidate as CorrelativoRangeCandidate,
          existingCorrelativos: correlativos as CorrelativoRangeCandidate[],
          localFenceSealedWithZeroPendingGaps: localSealedCleanly,
          now,
        });
        if (!evalResult.valid) return [];
        return [
          {
            id: candidate.id,
            resolutionNumber: candidate.resolutionNumber,
            prefix: candidate.prefix,
            startNumber: candidate.startNumber,
            endNumber: candidate.endNumber,
            currentNumber: candidate.currentNumber,
            validationMessage: evalResult.message,
          },
        ];
      });

    let activeOperationalUsersCount = 0;
    let disabledOperationalUsersCount = 0;
    let cooksWithKitchenAssignmentCount = 0;
    let ownerReadOnlyUsersCount = 0;

    for (const u of users) {
      if (u.accessRole?.code === OWNER_READONLY_ROLE_CODE) {
        if (u.isActive) ownerReadOnlyUsersCount += 1;
        continue;
      }
      if (u.isActive) {
        activeOperationalUsersCount += 1;
        if (u.role === 'COCINERO' && u.kitchenAssignments.length > 0) {
          cooksWithKitchenAssignmentCount += 1;
        }
      } else {
        disabledOperationalUsersCount += 1;
      }
    }

    const blockingIssues: string[] = [];
    const warnings: string[] = [];

    if (kitchens.length === 0) {
      blockingIssues.push(
        'No existen cocinas activas replicadas (ej. Cocina 1).',
      );
    }
    if (categories.length === 0 || productsCount === 0) {
      blockingIssues.push(
        'El catálogo activo (categorías/productos) no está cargado en este servidor.',
      );
    }
    if (unresolvedCategoriesRequiringKitchen.length > 0) {
      blockingIssues.push(
        `Categorías con preparación sin cocina activa resoluble: ${unresolvedCategoriesRequiringKitchen.map((c) => c.label).join(', ')}.`,
      );
    }
    if (ordersWithUnresolvedKitchen.length > 0) {
      blockingIssues.push(
        `Pedidos abiertos con cocina no resoluble: ${ordersWithUnresolvedKitchen.length}.`,
      );
    }
    if (ordersWithUnresolvedShift.length > 0) {
      blockingIssues.push(
        `Pedidos abiertos con turno referenciado inexistente: ${ordersWithUnresolvedShift.length}.`,
      );
    }
    if (activeOperationalUsersCount === 0) {
      warnings.push(
        'No hay cuentas operativas habilitadas todavía (usa scripts/provision-contingency-accounts.mjs --enable-operational al abrir contingencia).',
      );
    }
    if (!openShift) {
      warnings.push(
        'No hay un turno de caja OPEN replicado; el cajero deberá abrir turno en contingencia si se habilitan cobros/caja.',
      );
    }
    if (missingEssentialConfigIds.length > 0) {
      warnings.push(
        `Configuraciones operativas ausentes (usarán valores por defecto si no se sincronizan): ${missingEssentialConfigIds.join(', ')}.`,
      );
    }
    if (safeContingencyCorrelativos.length === 0) {
      warnings.push(
        'No hay un correlativo de contingencia libre de solapamiento; la facturación permanecerá bloqueada aunque se habilite toma de pedidos.',
      );
    }

    const readyForContingencyOrders =
      blockingIssues.length === 0 && activeOperationalUsersCount > 0;
    const readyForContingencyInvoicing =
      readyForContingencyOrders && safeContingencyCorrelativos.length > 0;

    return {
      checkedAt: now.toISOString(),
      readyForContingencyOrders,
      readyForContingencyInvoicing,
      authority,
      catalogAndRouting: {
        activeKitchensCount: kitchens.length,
        activeCategoriesCount: categories.length,
        activeProductsCount: productsCount,
        activeCombosCount: combosCount,
        activeMesasCount: mesas.length,
        unresolvedCategoriesRequiringKitchen,
      },
      activeOperationsDependencies: {
        openOrdersCount: openOrders.length,
        openShiftId: openShift?.id ?? null,
        openShiftCashierName: openShift?.cashierSnapshotName ?? null,
        ordersWithUnresolvedKitchen,
        ordersWithUnresolvedShift,
        ordersWithUnresolvedTables,
      },
      billingAndConfig: {
        presentConfigIds,
        missingEssentialConfigIds,
        safeContingencyCorrelativos,
      },
      accountsReadiness: {
        activeOperationalUsersCount,
        disabledOperationalUsersCount,
        cooksWithKitchenAssignmentCount,
        ownerReadOnlyUsersCount,
      },
      blockingIssues,
      warnings,
    };
  }
}
