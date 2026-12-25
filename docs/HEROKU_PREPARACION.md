# Preparación de Pizza To Go para Heroku

Estado: preparación local. No habilitar para producción hasta completar las pruebas
de recuperación y de operación indicadas abajo.

## Arquitectura

El backend NestJS y PostgreSQL se ejecutan en Heroku; Electron permanece instalado en
las terminales. Usar una aplicación y una base separadas para pruebas. No copiar
órdenes, pagos, usuarios ni datos personales de desarrollo sin decisión explícita.

## Compilación y migraciones

- El buildpack debe detectar este repositorio como raíz de la aplicación Node.
- `heroku-postbuild` genera únicamente el cliente Prisma y compila NestJS.
  El diagrama ERD se genera por separado en desarrollo.
- El `Procfile` inicia `npm run start:prod` y ejecuta `prisma migrate deploy` en
  release. Prisma se declara como dependencia de ejecución para que esté disponible
  después de la poda de dependencias de desarrollo.
- Aplicar las migraciones primero a una base de pruebas vacía y verificar su estado.
  No utilizar `prisma db push` como sustituto de las migraciones en producción.
- La migración `20261119000000_reconcile_missing_schema` corrige componentes del
  esquema que faltaban en instalaciones creadas únicamente con las migraciones
  anteriores. Se probó en una base aislada con datos sintéticos y sobre un clon del
  esquema de desarrollo; no se aplicó a la base original. Los tipos de tamaño se
  convierten a texto conservando sus valores. El tipo antiguo `ProductSize` se deja
  sin borrar deliberadamente: Prisma lo informa como diferencia residual.
- Una migración completada no se revierte automáticamente si una publicación posterior
  falla. Preparar respaldo, compatibilidad entre versiones y plan de recuperación.

## Variables de entorno

Configurar en Heroku, sin guardar secretos en Git:

- `DATABASE_URL`: conexión a la base de pruebas con TLS, proporcionada por el
  servicio de PostgreSQL. Verificar la configuración de SSL del cliente en el entorno.
- `NODE_ENV=production` y `API_HOST=0.0.0.0`; `PORT` lo proporciona Heroku.
- `JWT_SECRET` y `PIN_PEPPER`: valores aleatorios independientes de al menos 32 bytes.
  Conservar el mismo `PIN_PEPPER` para que los PIN existentes sigan funcionando.
- `CORS_ORIGINS`: orígenes exactos verificados en Electron y, si aplica, web. El
  origen `null` puede corresponder a múltiples documentos y no identifica una
  instalación confiable; evaluar el riesgo antes de permitirlo.
- `TRUST_PROXY_HOPS`: definir según la topología de proxy observada y probar la
  identificación del cliente y los límites de solicitudes.
- Si se usará recuperación de contraseñas: configurar proveedor `SMTP_HOST`,
  `SMTP_PORT`, `SMTP_USER` y `SMTP_PASS`, y configurar `FRONTEND_URL` con una URL
  HTTPS pública donde esté desplegada la aplicación web App-Factura. Electron
  instalado en una terminal no proporciona por sí solo una página web pública.
  Configurar en esa compilación `VITE_API_BASE_URL` con la API HTTPS y autorizar
  su origen en `CORS_ORIGINS`. Verificar correo, enlace, cambio y revocación de
  sesiones usando una cuenta y base de pruebas antes de producción.

Las credenciales iniciales del administrador se configuran únicamente para el
bootstrap controlado. Heroku aplica las migraciones mediante el comando
`release` del `Procfile`. Ejecutar el seed por separado y comprobar que las
dependencias de TypeScript estén disponibles. Si se configura
`SEED_ADMIN_FORCE_OVERWRITE=true`, el seed puede reemplazar credenciales existentes.

## Conexión desde App-Factura

En la terminal Windows de pruebas, guardar `VITE_API_BASE_URL` con la URL HTTPS
de la API en el archivo local `.env.heroku.local` de App-Factura. Agregar
`http://localhost:5173` y `http://127.0.0.1:5173` a `CORS_ORIGINS` en el backend
de pruebas y comprobar `/health/ready` antes de abrir la caja.

```powershell
npm run dev -- --mode heroku --strictPort
```

Para pruebas con suspensión automática, usar un solo dyno web Eco y PostgreSQL
Essential-0. Eco duerme tras 30 minutos sin tráfico y despierta cuando llega una
solicitud. Cerrar App-Factura al terminar la prueba para detener sus consultas
en segundo plano. PostgreSQL permanece disponible y se factura mientras esté
aprovisionado. No configurar monitores que consulten periódicamente la API.

## Solo nube

En **Administración > Servidor y contingencia** un administrador puede dejar la nube como único servidor que vende. No se crea nada en Heroku desde el programa: la aplicación, su base y sus variables (`SYNC_ROLE=receiver`, `SYNC_SHARED_TOKEN`, `PIN_PEPPER`) deben existir antes.

- **De local a nube:** exige la caja cerrada y sin pedidos abiertos. El local se bloquea primero y la nube sólo acepta si recibió todos los cambios. Si no responde, el local queda bloqueado hasta que se confirme o se cancele.
- **De nube a local:** se inicia desde el servidor local. La nube sigue vendiendo mientras se copian los datos; al terminar deja de vender, entrega lo último y el local abre sólo si comprobó que lo recibió todo. Un servidor local nuevo debe estar sin ventas.
- **Generación:** cada traspaso la aumenta; una solicitud atrasada con una generación anterior se rechaza. El modo se guarda en `WriteAuthorityState` y sobrevive a los reinicios.
- **No incluye:** fotografías de productos, historial de actividad, notificaciones ni configuración de respaldos.
- **Respaldos:** los archivos que genera el programa en Heroku se pierden al reiniciar. Programa las copias de Heroku Postgres.
- **Volver a una versión anterior** del servidor con «Solo nube» activo deja la nube en consulta y nadie puede vender; regresa antes al servidor local.

## Bloqueos para producción

1. Los archivos bajo `storage/backups` son temporales en los dynos. El proveedor
   `LocalFirstCloudBackupProvider` no implementa almacenamiento externo. Definir
   almacenamiento persistente o integrar un servicio de respaldos real, con prueba
   de restauración; no presentar copias locales como copias duraderas.
2. El spool de auditoría es un archivo local y puede perderse ante reinicios. Diseñar
   y probar un destino durable para los eventos que no se pudieron escribir.
3. La compatibilidad de `pg_dump` y `psql` depende del método de despliegue. El
   Dockerfile instala `postgresql-client`, pero el buildpack Node no lo garantiza.
   La restauración SQL de la aplicación y el formato de Heroku PGBackups requieren
   procedimientos de prueba propios.
4. Mantener inicialmente un solo dyno web. Con varias instancias, Socket.IO, eventos
   y cron en memoria requieren coordinación compartida y pruebas adicionales.
5. Terminar y validar las reglas acordadas de entrega, autorización y cocina.
   El cálculo del umbral en frontend no sustituye la validación en el servidor.

## Validación de extremo a extremo

- Confirmar migraciones y datos iniciales; comprobar que la API arranca con HTTPS.
- Probar acceso, permisos, Socket.IO, caja, órdenes, pagos, promociones y entregas.
- Instalar o ejecutar Electron en una terminal de prueba y verificar impresoras,
  gaveta y reconexión ante pérdida de red, sin suponer operación offline.
- Generar una copia, recuperarla en una base aislada y comprobar datos críticos.
- Probar fallos del proveedor de auditoría y reinicio del proceso sin perder eventos.
- Registrar el plan de vuelta atrás y los resultados antes de cualquier despliegue
  de producción.
