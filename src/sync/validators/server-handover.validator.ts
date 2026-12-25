import { ConflictException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';

/** Cambiar de servidor con la caja abierta partiría un turno entre dos equipos. */
export async function assertNoOpenWork(
  prisma: PrismaService,
  place: string,
): Promise<void> {
  const [shifts, orders] = await Promise.all([
    prisma.shift.count({ where: { status: 'OPEN' } }),
    prisma.order.count({ where: { status: { notIn: ['PAID', 'CANCELLED'] } } }),
  ]);
  if (shifts === 0 && orders === 0) return;
  const parts = [
    ...(shifts
      ? [shifts === 1 ? '1 turno de caja abierto' : `${shifts} turnos abiertos`]
      : []),
    ...(orders
      ? [orders === 1 ? '1 pedido sin cobrar' : `${orders} pedidos sin cobrar`]
      : []),
  ];
  throw new ConflictException({
    statusCode: 409,
    code: 'OPEN_WORK',
    message: `Cierra la caja y termina los pedidos ${place} antes de cambiar: hay ${parts.join(' y ')}.`,
  });
}

export interface EssentialCounts {
  products: number;
  users: number;
  customers: number;
  tables: number;
  invoiceRanges: number;
  recentOrders: number;
  recentShifts: number;
}

/** Cantidades que deben existir en el servidor que va a recibir la venta. */
export async function countEssentialData(
  prisma: PrismaService,
  since: Date,
): Promise<EssentialCounts> {
  const [
    products,
    users,
    customers,
    tables,
    invoiceRanges,
    recentOrders,
    recentShifts,
  ] = await Promise.all([
    prisma.product.count(),
    prisma.user.count(),
    prisma.customer.count(),
    prisma.mesa.count(),
    prisma.correlativo.count(),
    prisma.order.count({ where: { timestamp: { gte: since } } }),
    prisma.shift.count({ where: { startTime: { gte: since } } }),
  ]);
  return {
    products,
    users,
    customers,
    tables,
    invoiceRanges,
    recentOrders,
    recentShifts,
  };
}

/** El destino puede conservar algo anterior, pero nunca tener menos que el origen. */
export function findMissingData(
  source: EssentialCounts,
  target: EssentialCounts,
): string[] {
  return (Object.keys(source) as Array<keyof EssentialCounts>).filter(
    (key) => target[key] < source[key],
  );
}
