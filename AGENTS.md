# Reglas de Arquitectura del Proyecto `pizza-app-backend-nest`

## Arquitectura: Monolito Modular en Capas con Inversión de Dependencias

Toda nueva funcionalidad, endpoint, regla de negocio o migración en este repositorio **DEBE** respetar la arquitectura modular de NestJS + Prisma establecida en el proyecto.

### Estructura Estándar de Cada Módulo (`src/<dominio>/`)

```text
src/<dominio>/
├── controllers/     # Endpoints REST (@Controller, @Roles, @Permissions)
├── gateways/        # WebSockets (Socket.IO) si el dominio emite en tiempo real
├── dto/             # Contratos de entrada/salida con class-validator y class-transformer
├── entities/        # Tipos y entidades limpias del dominio (desacopladas de Prisma)
├── interfaces/      # Contratos de repositorio e inyección por token (ej. ORDERS_REPOSITORY)
├── repositories/    # Implementaciones Prisma (ej. PrismaOrdersRepository)
├── services/        # Casos de uso y orquestación transaccional
├── validators/      # Reglas puras e invariantes de dominio (pagos, certificados, etc.)
├── mappers/         # Transformación Prisma <-> Entidad de Dominio <-> Response DTO
└── <dominio>.module.ts
```

---

## Reglas de Diseño e Invariantes Esenciales

### 1. Control de Acceso (RBAC + Permisos + Autorización por Recurso)
- Declara los roles y permisos de las rutas protegidas con `@Roles(...)` y `@Permissions(...)` de `src/common`, según el contrato de la ruta. Pueden declararse en el controlador o en el método.
- Marca con `@Public()` las rutas intencionalmente públicas, como login, recuperación de contraseña y salud del servicio.
- [`RolesGuard`](./src/common/guards/roles.guard.ts) exige todos los permisos declarados y, si hay roles declarados, pertenecer a uno de ellos. La configuración del método prevalece sobre la del controlador para cada decorador.
- **Autorización a nivel de recurso**:
  - Un usuario con rol `motorizado` sólo puede consultar o modificar órdenes de tipo `delivery` cuyo `driverId` coincida con su `user.id`.
  - Un usuario con rol `cocinero` sólo puede ver u operar ítems pertenecientes a su cocina asignada (`KitchensService.getAssignedKitchenIdForDate`).
- **Conexiones Persistentes (`Socket.IO` y `SSE`)**:
  - Deben revalidar periódicamente y antes de emitir eventos que el usuario siga activo (`isActive`), que su `tokenVersion` coincida con la base de datos y que el JWT no haya expirado.

### 2. Integridad Financiera, Facturación y Concurrencia
- **Permiso único de cobro**: Cualquier flujo que marque una orden como `PAID` o emita factura (`finalize`, `splitCheckout`, `create` con `status: 'paid'`, `updateStatus` con `status: 'paid'`) debe exigir siempre el permiso `orders.finalize`.
- **Inmutabilidad comercial**. Conserva las líneas, cantidades, precios y descuentos de las órdenes `PAID` y `CANCELLED`. Una orden pagada admite los hitos autorizados de cocina y entrega. Si corresponde anularla, usa el flujo autorizado de anulación y conserva su trazabilidad comercial.
- **Vales y promociones**. Para una regalía `giftQuantity > 0` fuera del 2×1 o cualquier nota con prefijo `Vale:`, exige un certificado válido y disponible, con serie no duplicada en el cobro y cantidad o monto exactos. Para `giftReason: 'happy-hour-2x1'`, exige una promoción 2×1 aplicable y valida la cantidad según sus reglas. [Validador de certificados](./src/orders/validators/order-certificate.validator.ts) · [Validación de precios y promociones](./src/orders/services/order-pricing.service.ts).
- **Precios Snapshot y Bloqueo en Cobro (`invoice-issuing.service.ts`)**:
  - Al finalizar una orden existente, utiliza `useSnapshotPrices: true` en `OrderPricingService`, verifica `expectedUpdatedAt` y bloquea la orden con `SELECT id, "updatedAt" FROM "Order" WHERE id = ... FOR UPDATE`.
  - Sincroniza los precios facturados en `OrderItem` dentro de la misma transacción.
- **Serialización con el Turno de Caja (`Shift`)**:
  - Al emitir facturas, registrar gastos de caja (`CashExpense`) o cerrar turno (`Shift.close`), bloquea siempre la fila del turno (`SELECT id, status FROM "Shift" WHERE ... FOR UPDATE`) dentro de la transacción. La emisión de facturas usa `FOR NO KEY UPDATE`: la orden nueva ya comparte la fila del turno por su clave foránea y `FOR UPDATE` bloquearía entre sí las ventas simultáneas. El cierre usa `ReadCommitted` para sumar lo confirmado mientras esperaba el bloqueo; no lo cambies a `RepeatableRead` ni `Serializable`.
- **Correlativos (`Correlativo`)**:
  - Consumo secuencial bajo bloqueo `FOR UPDATE`.
  - El servicio nunca crea rangos: sin uno `ACTIVO` registrado, al agotarse el autorizado o si el activo es un `AUTO-*` de versiones anteriores, rechaza la factura con el código `INVOICE_RANGE_REQUIRED`. Un rango vencido lanza `BadRequestException('El correlativo está VENCIDO')`.
  - Un rango con facturas emitidas no se elimina; el que no tiene se elimina también en la réplica mediante un evento `DELETE`.

### 3. Zona Horaria de Negocio (`America/Managua`)
- **Nunca** utilices `new Date().toISOString().slice(0, 10)` ni `setHours(0, 0, 0, 0)` dependiente del servidor para calcular el inicio o fin del día comercial.
- Utiliza siempre [`src/common/time/business-time.util.ts`](./src/common/time/business-time.util.ts) (`getBusinessDayBounds`, `getBusinessDateParts`, `getBusinessMonthEnd`).

### 4. Rendimiento y Escalabilidad de Consultas
- Toda consulta de listado o historial debe estar acotada (`take` / paginación) y empujar los filtros (`driverId`, `kitchenId`, rangos de fecha) a SQL/Prisma en lugar de filtrar tablas completas en memoria.
- Para reportes de gran volumen (`ReportsService`), procesa en lotes (`cursor` / `take: REPORT_BATCH_SIZE`).
- Para métricas agregadas pesadas en lecturas frecuentes (como ingresos por categoría en catálogo), mantén ventana móvil acotada y caché con TTL invalidable.

### 5. Respaldos y Auditoría Durable
- **Auditoría (`AuditWriteQueueService`)**: Nunca descartes eventos de auditoría en memoria si falla la base de datos o la cola se llena; persístelos en el spool en disco (`.jsonl`) para reintento automático.
- **Restauración (`BackupsService`)**. Al cambiar el flujo de restauración, conserva la exclusión mutua y verifica las tablas esenciales dentro de la transacción, antes de confirmar los cambios en la base. Para restaurar con `psql`, utiliza `ON_ERROR_STOP=1` y `--single-transaction` con archivos compatibles con esa transacción. Prueba el flujo en una base aislada. Solo se restauran copias con firma válida y siempre con `\restrict` ([`backup-integrity.ts`](./src/backups/backup-integrity.ts)).

---

## Verificación de cambios

Cada vez que agregues o modifiques código en `pizza-app-backend-nest`, ejecuta:

```bash
npm run build
npm test
```

Si agregas o modificas un endpoint o regla de autorización/DTO, incluye o actualiza la prueba de integración HTTP correspondiente (usando `supertest` + `ValidationPipe` + `RolesGuard`, siguiendo el patrón de [`orders.contract.integration.spec.ts`](./src/orders/controllers/orders.contract.integration.spec.ts)).

Si cambia un contrato compartido, verifica también sus consumidores en App-Factura. Para un cambio documental, comprueba enlaces, comandos y coherencia con el código.
