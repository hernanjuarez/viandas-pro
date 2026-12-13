# Viandas Pro

Sistema de gestión para un emprendimiento de viandas: ingredientes, inventario, compras, recetas, producción, ventas y resultados del negocio.

> Estado: **MVP 1.0 en desarrollo (E8.1 multi-tenancy y autenticación cerrada en local; commit local `e816571` sin pushear)**. Ingredientes, recetas, producción, descartes, ventas y dashboard funcionan con validación manual aprobada; la base D1 local tiene migraciones `0001`–`0007` aplicadas (E5, E6 y E7 no agregaron migración; E8.1 sumó la `0007` multi-tenant, verificada solo en local; durante E8.1 no se ejecutaron operaciones sobre la D1 remota ni despliegues, y su estado no fue verificado independientemente) y está vacía de datos comerciales de origen (las pruebas locales generan datos de desarrollo). El alcance y las reglas están en [`AGENTS.md`](./AGENTS.md) (fuente de verdad).

## Tecnologías

- **Frontend:** React 19 + TypeScript + Vite.
- **Backend:** Cloudflare Workers (un único Worker como API).
- **Base de datos:** Cloudflare D1.
- **Tests:** Vitest con `@cloudflare/vitest-plugin`.
- **Estilos:** CSS propio (`src/index.css`).

## Requisitos

- Node.js 20 o superior.
- Una cuenta de Cloudflare solo para desplegar (el desarrollo es local).
- `npm` o `pnpm`. Los ejemplos usan `npm`.

## Instalación

```bash
npm install
```

No se requieren variables de entorno ni secretos para desarrollo local: la base D1 se crea en `.wrangler/state`.

## Desarrollo local

```bash
npm run dev
```

Esto levanta Vite con el Worker y la base D1 local. La app queda disponible en la URL que imprime la terminal (habitualmente `http://localhost:5173`).

> `npm start` ejecuta `wrangler dev` directamente. Para el frontend React se recomienda `npm run dev`, que usa el plugin de Cloudflare para Vite.

### Migraciones locales

La primera vez, o después de agregar una migración:

```bash
npx wrangler d1 migrations apply viandas-pro-db --local
```

Para ver el estado:

```bash
npx wrangler d1 migrations list viandas-pro-db --local
```

> **Seguridad de datos:** antes de aplicar migraciones, hacé una copia de `.wrangler/state/v3/d1` (desarrollo local) o un backup de D1 (remoto). No edites migraciones ya aplicadas: agregá un archivo nuevo en `migrations/`.

### Base de datos remota

Solo cuando corresponda desplegar y con backup previo:

```bash
npx wrangler d1 migrations apply viandas-pro-db --remote
```

No ejecutes comandos `--remote` sin autorización explícita.

## Pruebas y verificación

```bash
# Tests (una sola corrida)
npm test -- --run

# Typecheck
npx tsc --noEmit

# Build de producción
npm run build
```

Los tests levantan el Worker en Miniflare y aplican las migraciones reales (`migrations/*.sql`):

- `test/index.spec.ts`: API de ingredientes, compras, recetas (incluye E3 y reactivación), producción (alta con FIFO, vencimiento/zona horaria, stock insuficiente y atomicidad, validaciones y listados), descartes E5 (alta de viandas e ingredientes por lote con descuento atómico y snapshots de costo, stock insuficiente sin escrituras, validaciones, `includeExpired`, historial con filtros por tipo/fecha y concurrencia) y ventas E6 (viandas y packs con asignación FIFO por variedad, snapshots y ganancia, descuento atómico con `RETURNING` en batch, packs divididos entre producciones sin redondear proporciones, rollback y concurrencia venta/venta y venta/descarte, validaciones e historial/detalle) y dashboard E7 (agregados por período desde snapshots sin doble conteo de packs, defecto de mes actual argentino, bordes de día argentino, rango máximo 366 días, serie diaria, compras separadas de la ganancia, stock actual y alertas de vencimiento a 7 días) y autenticación/aislamiento E8.1 (registro por invitación, login/logout/`me`, recupero y reset con consumo atómico del token, cuerpo acotado a 16 KiB, niveles de gating/CSRF y matriz de aislamiento entre dos negocios por módulo —ingredientes/compras, recetas, producción/viandas, descartes, ventas y dashboard— verificando `business_id` persistido y saldos intactos ante rechazos). Suite actual: **512 tests** en 9 archivos.
- `test/migrations.spec.ts`: esquema/migraciones, backfill, normalización de unidades y guardas.
- `test/shared/*.spec.ts`: módulos compartidos de dinero, unidades, FIFO, costos y fechas.

## Despliegue

```bash
npm run deploy
```

Antes de desplegar, configurá los secretos del entorno (`AUTH_INVITE_CODE`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `APP_BASE_URL` HTTPS) y aplicá la migración `0007` en la D1 remota con backup verificado: el código actual espera las tablas de autenticación y el `business_id` por negocio. Todavía **no** hay rate limiting de intentos de login/recupero ni fallback SPA para `/reset-password` (deuda E8.1-R1/R3 en `AGENTS.md`): no habilites acceso público sin resolverlo, o protegé la URL con Cloudflare Access.

## Estructura

```text
.
├── migrations/            Migraciones SQL de D1 (append-only)
├── src/
│   ├── index.ts           API del Worker
│   ├── App.tsx            Interfaz React
│   ├── index.css          Estilos
│   ├── main.tsx           Punto de entrada
│   ├── components/        Secciones de UI extraídas (Ventas, Dashboard, Autenticación)
│   ├── shared/            Dinero, unidades, FIFO, costos y fechas (compartido y testeado)
│   └── server/            API del Worker dividida por recurso (ingredientes, recetas, producción, descartes, etc.)
├── test/                  Tests de la API, migraciones y módulos compartidos
├── wrangler.jsonc         Configuración del Worker y D1
├── vite.config.ts         Vite + plugin de Cloudflare
├── vitest.config.mts      Configuración de tests
└── AGENTS.md              Contexto, decisiones y reglas del proyecto
```

## Alcance del MVP 1.0

| Módulo | Estado |
|---|---|
| Ingredientes e inventario | Funcional (alta/edición/baja lógica/reactivación, stock físico/disponible/vencido y valorizado) |
| Compras y costos | Funcional (compra + historial; sin edición de compras) |
| Recetas (alta, listado, detalle, edición, baja lógica, reactivación y costo por porción) | Funcional (E3 cerrado + reactivación; validación manual aprobada) |
| Producción con descuento de stock | Funcional (E4 cerrado: alta, consumo FIFO, costo real, stock de viandas e historial) |
| Ventas individuales y packs personalizados | Funcional (E6 cerrado: venta de viandas y packs con asignación FIFO, snapshots de costo y ganancia, descuento atómico, historial/detalle y UI `SalesSection`) |
| Descartes y pérdidas | Funcional (E5 cerrado: descarte de viandas e ingredientes por lote con descuento atómico de stock, costo snapshot y pérdida, historial con filtros por tipo/fecha y UI) |
| Dashboard con ingresos, costos y ganancias | Funcional (E7 cerrado: indicadores del período desde snapshots —facturación, costo, ganancia bruta, margen, producción, descartes y resultado estimado tras descartes—, compras como inversión separada, serie diaria, top variedades/costos y bloque actual con stock/alalertas; sin gastos fijos/impuestos registrados, no es ganancia neta) |
| Autenticación y multi-tenancy | Funcional en local (E8.1 cerrado: registro cerrado por invitación, login/logout, recupero/reset por email, sesiones revocables y aislamiento completo por `business_id` desde la sesión en backend y frontend; pendiente el hardening pre-producción E8.1-R1–R5) |

El esquema del MVP está aplicado en local (migraciones `0001`–`0007`): ingredientes/nutrición, recetas, producción, ventas, componentes y descartes existen en la base; de negocio ya están implementados ingredientes, recetas, producción, descartes, ventas y dashboard, con autenticación y aislamiento por negocio (E8.1), y falta el cierre/refactor/deploy (E8). La ganancia por venta se calcula y guarda como snapshot (precios y costos históricos) y el Dashboard la expone agregada por período como ganancia bruta y resultado estimado tras descartes; no es ganancia neta porque no hay gastos fijos ni impuestos registrados.

El detalle de etapas, reglas de negocio y definición de terminado está en [`AGENTS.md`](./AGENTS.md).

## Notas de desarrollo

- Moneda ARS y textos en español (es-AR).
- No agregar dependencias sin justificarlo y aprobarlo.
- No commitear ni desplegar sin pedido explícito.
- Cualquier cambio de esquema debe ser una migración nueva.
- No exponer secretos en código, logs ni respuestas de API.

## Autor

Hernán Juárez.
