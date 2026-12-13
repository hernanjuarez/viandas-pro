# Viandas Pro — Contexto del proyecto y reglas de desarrollo

> Fuente de verdad para cualquier agente o desarrollador que trabaje en este repositorio.
> Última actualización: 2026-12-12 (E8.1.1–E8.1.4 multi-tenant y autenticación cerradas en local, commit local `e816571` sin pushear; migración `0007` aplicada y verificada solo en local).
> Si una decisión de producto cambia, actualizar este archivo antes de programar.

---

## 1. Qué es Viandas Pro

Aplicación web para administrar un emprendimiento de viandas. Debe ser **simple e intuitiva para una persona sin conocimientos técnicos**: pocos pasos, textos claros en español (es-AR), errores explicados en lenguaje cotidiano y sin acciones peligrosas sin confirmación.

Stack:

- Frontend: React 19 + Vite + TypeScript (sin router; navegación por estado).
- Backend: un único Cloudflare Worker (`src/index.ts`) como API.
- Base de datos: Cloudflare D1 (`viandas_pro_db`).
- Tests: Vitest + `@cloudflare/vitest-plugin`.
- Moneda: ARS. Idioma: español rioplatense.

Alcance del MVP 1.0: ingredientes e inventario, compras y costos, recetas con costo por porción, producción con descuento automático, stock de viandas, ventas individuales y packs personalizados, descartes, ingresos/costos/ganancias y dashboard básico.

---

## 2. Estado actual verificado

> Actualizado el **2026-12-12** al cerrar **E8.1** (multi-tenant y autenticación). Validación manual en navegador de E8.1.4 aprobada por el usuario (registro por invitación, login, contraseña incorrecta rechazada, persistencia con F5, logout y Dashboard vacío de la cuenta nueva). Verificación técnica: `tsc --noEmit` OK (app y tests), Vitest **512/512** OK (9 archivos; E8.1 sumó 66 tests: auth/recupero + aislamiento por módulo), `vite build` OK (worker y cliente), code reviews independientes aprobados sin críticos/altos/medios (deuda E8.1-R1–R5 en §2.3). Migración **`0007_multi_tenant_foundation.sql`** (fundación multi-tenant aditiva: `users`/`businesses`/`sessions`/`password_resets` + `business_id` nullable en las 11 tablas operativas + negocio legacy backfilleado sin asumir ID) aplicada y verificada **solo en local** (base del proyecto y bases aisladas); durante estas etapas no se ejecutaron operaciones sobre D1 remoto ni despliegues (su estado no fue verificado independientemente). Autenticación propia con PBKDF2/WebCrypto y sesiones opacas revocables (cookie `HttpOnly`), registro cerrado por invitación, recupero por email vía Resend (configuración pendiente en producción) y aislamiento completo por `business_id` resuelto desde la sesión en todos los módulos de negocio backend + gating del frontend (`AuthSection`). Los cambios de E8.1 están commiteados localmente en `e816571` (sin pushear al momento de esta actualización); durante estas etapas no se ejecutaron operaciones sobre la aplicación remota ni D1 remota (su estado no fue verificado independientemente).

### 2.1 Lo que funciona hoy

| Módulo | Estado | Evidencia |
|---|---|---|
| Ingredientes e inventario | API y UI funcionales | `GET/POST/PUT/DELETE /api/ingredients` (`src/server/ingredients.ts`, `ingredient.ts`, `ingredients-data.ts`); edición, baja lógica, reactivación (`active: true`) y cambio de unidad solo sin compras ni recetas; stock físico/disponible/vencido, costo promedio ponderado por `remaining_quantity`, valor de inventario y detalle de lotes (`src/App.tsx`). La UI permite editar y reactivar desde el detalle, muestra badges Activo/Inactivo y excluye inactivos de los selectores de compra y receta (N4). Las compras y las recetas nuevas ya rechazan ingredientes inactivos (N3) |
| Compras | Funcional | Cada compra crea un lote con `remaining_quantity = quantity` y `unit_cost = total / cantidad` redondeado a 6 decimales; modal con confirmación; historial `GET /api/purchases` |
| Recetas | Funcional (E3) | `GET/POST/PUT/DELETE /api/recipes` y `GET /api/recipes/:id` (`src/server/recipes.ts`, `src/index.ts`); listado con costo total y costo por porción, detalle con ingredientes/cantidades/equivalencias/costos, edición completa, baja lógica (`active = 0`) idempotente. Validaciones: nombre de receta duplicado (API), ingrediente repetido en receta, ingrediente inexistente/inactivo, cantidades/porciones inválidas, receta sin ingredientes. Reactivación vía `PUT` con `{ "active": true }` (idempotente). Escrituras con `batch()` |
| Producción | Funcional (E4) | `GET/POST /api/productions` y `GET /api/viandas` (`src/server/productions.ts`, `src/index.ts`); valida stock disponible (`409` con `details`), consume FIFO excluyendo vencidos, y escribe cabecera + descuentos + items en un único `batch()` atómico con guarda de carrera. Guarda `totalCost`/`costPerPortion` como snapshot y `expirationDate` (vida útil 5 por defecto / de la receta / elegida). `produced_at` se normaliza a UTC (ISO con zona o datetime local interpretado como hora argentina). UI: selector de recetas activas, vista previa (necesario/stock/costo/vencimiento), bloqueo por faltantes o ingredientes desactivados, confirmación, anti-doble-envío, estados de carga/vacío/error con reintento, y tablas de viandas disponibles e historial |
| Descartes | Funcional (E5) | `POST/GET /api/discards` (`src/server/discards.ts`, `stock.ts`, `src/index.ts`); descarte de **viandas** (cantidad entera > 0 contra una producción, costo snapshot = `cost_per_portion`) y de **ingredientes por lote** (cantidad a 3 decimales, costo snapshot = `unit_cost` del lote a 6 decimales), con descuento de `remaining_portions`/`remaining_quantity` en un único `batch()` atómico con guarda anti-stock-negativo (`409` con `details` si no alcanza; sin escritura parcial). Motivo libre (UI sugiere: vencido, roto/dañado, error de producción, sobrante, otro), fecha/hora normalizada a UTC con `normalizeArgentinaDateTime` (extraída de producción a `src/shared/dates.ts`), inmutables. Se permite descartar viandas vencidas y de recetas inactivas, y lotes vencidos y de ingredientes inactivos. `GET /api/discards` con filtros `itemType`/`from`/`to` (día argentino inclusivo), orden `discarded_at DESC, id DESC`. `GET /api/viandas?includeExpired=true` (aditivo) lista también vencidas con `expired` para poder descartarlas; sin flag la respuesta es idéntica a E4. UI: sección Descartes habilitada en el menú, selector de producción (vencidas primero) o ingrediente→lote, vista previa de pérdida y stock restante con el costo histórico, bloqueo por exceso de stock, confirmación, anti-doble-envío, refresco de stock tras guardar, historial con filtros por tipo/fecha y resumen de pérdidas, estados de carga/vacío/error con reintento |
| Ventas y packs | Funcional (E6) | `POST /api/sales`, `GET /api/sales`, `GET /api/sales/:id` (`src/server/sales.ts`, `src/index.ts`); líneas `vianda` y `pack` mezclables en una misma venta, con el servidor asignando producciones FIFO por variedad (el usuario elige variedades, no lotes) y **sin vender vencidas**. Descuento atómico de `remaining_portions` en un único `batch()` (cabecera + líneas intercaladas con componentes vía subselects intra-batch + SELECT final de respaldo + UPDATEs con guarda; `409` con `details` por variedad y cero escrituras si no alcanza, rollback total ante carrera venta/venta y venta/descarte). Costos snapshot: `unit_cost` = `cost_per_portion` de cada producción consumida, `total_cost` de componente con `multiplyMoney` sobre el consumo entero, totales por `sumMoney`; `quantity` de componente = consumida por unidad vendida **sin redondeo previo** (se reconstruye con tolerancia; el redondeo es solo de montos y de visualización). Descripción opcional del pack (≤200); precio por pack ingresado por el usuario ($0 permitido); cliente/pago/canal opcionales como texto libre con límites (120/60/60, notas 500); `soldAt` normalizada a UTC como en producción; ganancia = precio cobrado − costo snapshot, congelada al leer desde lo guardado (puede ser negativa). IDs recuperados con `INSERT … RETURNING id` dentro del batch (respaldo: SELECT intra-batch → `meta.last_row_id`; nunca `500` por ID tras commitear). UI: `SalesSection` extraída a `src/components/SalesSection.tsx` (D-E6-9) montada desde `App.tsx` con callback de refresco de stock; constructor de líneas vianda/pack con disponibilidad agrupada por variedad desde `GET /api/viandas`, estimación FIFO de costo/ganancia en vivo con `allocateFifo`, validación cliente espejo (sin variedades repetidas entre líneas), confirmación, anti-doble-envío, historial con filtros `from/to` (día argentino) y detalle por venta |
| Dashboard | Funcional (E7) | `GET /api/dashboard?from=&to=` (`src/server/dashboard.ts`, `src/index.ts`); período histórico inclusivo por día argentino (defecto: mes actual completo hasta hoy si falta cualquier extremo; máximo 366 días) con facturación, costo de ventas, ganancia bruta, margen % (`null` sin facturación), unidades vendidas reconstruidas desde componentes, producción y descartes del período, compras como inversión separada (nunca restadas), `afterDiscards` (resultado estimado tras descartes, nunca “neta”), serie diaria completa con ceros, top 5 variedades por unidades y por costo (sin ingreso/margen atribuido a variedades de packs), y bloque **actual** separado (stock vendible y valuación snapshot, valor de inventario vigente, conteos, stock bajo y vencimientos a 7 días con vencidas con stock). Todo desde snapshots históricos; consultas agregadas parametrizadas sin N+1. UI extraída a `src/components/DashboardSection.tsx` con filtros Hoy/7 días/Mes actual/Personalizado, tarjetas, gráfico de barras CSS, tablas y panel de alertas; conserva los 4 indicadores previos (ingredientes, stock bajo, recetas, valor del inventario) |
| Autenticación y multi-tenancy | Funcional en local (E8.1) | Migración `0007` (fundación aditiva aplicada y verificada **solo en local**) + `POST /api/auth/register` (cerrado por invitación), `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `POST /api/auth/password/request`, `POST /api/auth/password/reset` (`src/server/auth.ts`, `mailer.ts`); PBKDF2/WebCrypto, sesiones opacas revocables (hash SHA-256 en DB, cookie `HttpOnly; Secure; SameSite=Lax; Path=/`, 30 días renovables con reemisión al renovar), consumo atómico del token de reset, lector de body acotado a 16 KiB y link de recupero por fragmento `#token=`. Aislamiento por `business_id` resuelto **solo desde la sesión** en todos los módulos de negocio backend (agrupados como ingredientes/compras, recetas, producción/viandas, descartes, ventas y dashboard): ajeno = `404` indistinguible, sesión sin negocio = `403`, INSERTs con el tenant de la sesión e ignorando cualquier id del cliente. Frontend: gate `AuthSection` (sin renderizar nada privado antes de confirmar sesión), login/registro/recupero/reset y logout; cero tokens/credenciales en almacenamiento del navegador. **Pendiente antes de producción:** rate limiting, secretos Resend/`APP_BASE_URL`, adopción del negocio legacy, backup/restore remoto y aplicación remota de `0007` (§2.3 E8.1-R1–R5) |
| Módulos compartidos | Funcional y testeado | `src/shared/money.ts`, `units.ts`, `fifo.ts`, `costs.ts`, `dates.ts` |
| Esquema del MVP | `0001`–`0007` aplicadas en local | Migraciones aplicadas en D1 local; base inicializada y vacía de datos comerciales. Durante E8.1 no se ejecutaron operaciones sobre D1 remoto ni despliegues (su estado no fue verificado independientemente) |
| Estados de carga / error | Funcional | Banner de carga, vacío y error con reintento (`src/App.tsx`) |
| Navegación / diseño | Shell visual | Menú 1.0; secciones fuera de alcance deshabilitadas |

### 2.2 Resuelto desde la auditoría

| # | Problema original | Cómo quedó | Etapa |
|---|---|---|---|
| E1 | `0003` duplicaba el `ALTER TABLE ... grams_per_unit` de `0001` | Se quitó de `0001` (única excepción append-only documentada); una base nueva migra 0001→0004 sin errores | E0 |
| E2 | Costo por porción sin conversión de unidades | El cálculo usa `computeRecipeCost` y la conversión de `src/shared/units.ts` | E1 |
| E3 | Las recetas no se listaban | Se listan nombre, rinde y cantidad de ingredientes; falta detalle y edición (E3 del roadmap) | E0 |
| E4 | Ingrediente en `unidades` sin `gramsPerUnit` daba costo 0 en silencio | La UI muestra el motivo y la API rechaza la cantidad que redondea a 0 | E1 |
| E5 | Secciones inertes en el menú | Menú 1.0; Proveedores, Estadísticas, Configuración, Buscar y Notificaciones ya no se muestran | E0 |
| E6 | Dashboard con valores hardcodeados | 4 indicadores reales: ingredientes, stock bajo, recetas y valor de inventario | E0 |
| E8 | Faltaban estilos del formulario de recetas | Estilos de formulario, resumen de costos, errores, filas clicables y botones deshabilitados | E1 |
| E9 | Tests del template que daban 404 | Reemplazados por tests reales de la API, migraciones y módulos compartidos | E0 |
| E10 | Errores solo en consola | Estados de carga, vacío y error visibles, con reintento | E0 |
| E11 | Vencidos en el costo promedio y el valor | Es el comportamiento correcto según §4.2 (siguen siendo stock físico): se valorizan, no se venden y se informan por separado | E1 |
| E2-a | No se podía reactivar un ingrediente dado de baja | `PUT /api/ingredients/:id` con `{ "active": true }` reactiva de forma idempotente y conserva lotes, nutrición, nombre, unidad y costos; `active: false` se rechaza y la baja sigue siendo `DELETE` | E2 |
| E2-b | La unidad solo se bloqueaba por compras | El cambio de unidad se rechaza si hay compras **o** filas en `recipe_ingredients`; si la unidad no cambia, la edición se permite | E2 |
| E2-c (N3) | Se podía comprar y crear recetas con ingredientes inactivos | `POST /api/ingredients` (compra sobre existente) y `POST /api/recipes` responden `409` si el ingrediente está inactivo, sin crear lote, cabecera ni líneas; los ingredientes inexistentes conservan `404`/`400` | E2 |
| E2-d (N4) | La UI no permitía editar ni reactivar ingredientes | El detalle ofrece Editar y Reactivar; la edición reutiliza `PUT` con datos maestros, `gramsPerMl` y nutrición (sin `active`) y la reactivación envía solo `{ "active": true }`. Listado y detalle muestran badge Activo/Inactivo; los selectores de compra y receta solo muestran activos y los inactivos quedan fuera de la alerta de stock bajo | E2 |
| E3-a | Recetas sin detalle/edición/baja | `GET/PUT/DELETE /api/recipes/:id`; detalle con ingredientes/cantidades/equivalencias/costos; edición completa; baja lógica (`active=0`) idempotente | E3 |
| E3-b | Recetas sin validaciones de duplicado/inactivos/atomicidad | Nombre duplicado en API (409), ingrediente repetido en receta (400), inexistente/inactivo/ cantidades validadas; escritura atómica con `batch()` en POST/PUT | E3 |
| N2 | `getExpirationStatus` usaba hora local del navegador | La UI calcula “hoy” con `todayInArgentina()` (`America/Argentina/Buenos_Aires`) | E3 |
| E4-a | Producción sin backend operativo | `POST/GET /api/productions` y `GET /api/viandas` con validación de stock, consumo FIFO (excluye vencidos), `batch()` atómico con guarda de carrera, costos snapshot, vencimiento en zona Argentina y tests E4.2 | E4 |
| E4-b | Producción sin interfaz | Sección Producción con selección de receta activa, vista previa, bloqueo por faltantes/desactivados, confirmación, anti-doble-envío, estados de carga/vacío/error con reintento, stock de viandas e historial; tests de huecos E4.4 | E4 |
| E5-a | Descartes sin backend ni forma de sacar stock/pérdidas | `POST/GET /api/discards` para viandas e ingredientes por lote sobre la tabla `discards` de `0004` (sin migración nueva): descuento atómico con guarda, costo snapshot y `total_loss`, validaciones 400/404/405/409, historial con filtros por tipo y fecha (día argentino) y `GET /api/viandas?includeExpired=true`; extracción de `normalizeArgentinaDateTime` a `shared/dates.ts` y de `isStockGuardError` a `server/stock.ts` sin cambio de comportamiento en producción | E5 |
| E5-b | Descartes sin interfaz ni posibilidad de descartar vencidas | Sección Descartes en el menú con formulario completo (tipo, producción o ingrediente→lote, cantidad, motivo sugerido + libre, fecha, notas), vista previa de pérdida/stock restante con costo histórico, bloqueo por exceso, confirmación, anti-doble-envío, refresco de stock tras guardar, historial filtrado con resumen de pérdidas y estados carga/vacío/error; tests E5.2 (20) y E5.4 (12) | E5 |
| E6-a | Ventas sin backend: no había forma de vender viandas ni registrar precio/costo/ganancia | `POST /api/sales` (líneas vianda y pack, mixtas), `GET /api/sales` con filtros `from/to` por día argentino y `GET /api/sales/:id` sobre las tablas de `0004` (sin migración nueva): asignación FIFO por variedad con snapshots de costo por componente, descuento atómico con guardas, validaciones 400/404/405/409, IDs con `INSERT … RETURNING id` en batch y respaldos intra-batch sin `500` tras commitear | E6 |
| E6-b | Packs sin soporte y ventas individuales sin composición | Líneas `kind:"pack"` con composición por pack (variedades y cantidades), agrupación de repetidas dentro del pack y rechazo de repetidas entre líneas de la misma venta; demanda agregada por variedad con `409` único y rollback total; componente con cantidad por unidad vendida sin redondeo previo y coherencia Σ componentes = línea = venta verificada contra DB (tests E6.4, incl. pack dividido entre producciones con costos distintos) | E6 |
| E6-c | Ventas sin interfaz (sección deshabilitada en el menú) | `SalesSection` extraída (`src/components/SalesSection.tsx`) e integrada con cambios mínimos en `App.tsx`: constructor de líneas vianda/pack, disponibilidad por variedad, estimación FIFO en vivo, confirmación y anti-doble-envío, errores 400/404/409 legibles con faltantes, historial filtrado y detalle por venta; estilos aditivos `.sales-*` en `index.css` | E6 |
| E7-a | Dashboard con indicadores parciales calculados en el cliente (sin ingresos/costos/ganancia/producción del período) y sin endpoint agregado | `GET /api/dashboard` desde las tablas existentes (sin migración nueva): agregaciones históricas por período desde snapshots (ventas sin doble conteo de packs, producción, descartes, compras como inversión separada), `afterDiscards` rotulado estimado, serie diaria por día argentino, top variedades por unidades/costo sin atribuir ingreso de packs, y bloque actual separado (stock/valuación, inventario, stock bajo, vencimientos a 7 días y vencidas con stock); UI extraída a `DashboardSection` con filtros Hoy/7 días/Mes actual/Personalizado que conserva los 4 indicadores vigentes | E7 |
| E8.1-a | Sin autenticación ni aislamiento: una sola base global sin usuarios, sesiones ni tenant | Migración `0007` aditiva (fundación multi-tenant aplicada y verificada **solo en local**; durante esta etapa no se ejecutaron operaciones sobre D1 remoto ni despliegues) + auth propia: registro cerrado por invitación, login/logout/`me`, recupero y reset por email vía Resend con consumo atómico del token, sesiones opacas revocables (PBKDF2, cookie `HttpOnly`) y gating `401`/`403` en el router | E8.1 |
| E8.1-b | Cualquier usuario autenticado podía ver y tocar datos de cualquier negocio (endpoints sin tenant) | Aislamiento por `business_id` resuelto solo desde la sesión en todos los módulos de negocio backend (agrupados como ingredientes/compras, recetas, producción/viandas, descartes, ventas y dashboard): lecturas/escrituras/FIFO/agregaciones scopeadas, ajeno = `404` indistinguible, INSERTs con el tenant de la sesión y tests de aislamiento entre dos negocios contra DB por módulo | E8.1 |
| E8.1-c | Sin interfaz de acceso: la app servía todo el negocio sin sesión | Frontend `AuthSection` con gate fail-closed (nada privado antes de confirmar sesión), login/registro/recupero/reset (token solo desde el fragmento `#token=`, nunca persistido) y logout; cero credenciales/tokens en almacenamiento del navegador | E8.1 |

### 2.3 Pendientes conocidos

| # | Severidad | Problema | Etapa |
|---|---|---|---|
| E7 | Media | `POST /api/ingredients` (alta de ingrediente nuevo) todavía inserta cabecera y lote en `batch()` pero el vínculo usa subselect por `name_key` (seguro con índice único); revisar si se quiere simplificar. `POST/PUT` de recetas ya usan `batch()` | E2 / deuda |
| E12 | Baja | El aviso de duplicado de ingrediente ya existe en la API (`name_key` + 409) y la UI lo muestra; la garantía de esquema depende de 0005 aplicada (en local ya aplicada) | E2 |
| N1 | Baja | UX de recetas: se puede mejorar la prevención de duplicados en el formulario antes de enviar y mostrar más contexto de costo en listado (el costo total/por porción ya se muestra) | E3 |
| N6 | Baja | `POST /api/recipes` vincula líneas con `SELECT id FROM recipes ORDER BY id DESC LIMIT 1` dentro del `batch()` (bajo riesgo en D1 serializado/uso actual; menos robusto que `RETURNING`/identidad inequívoca) | E3 |
| N7 | Resuelto | Test explícito de `PUT /api/recipes/:id` con JSON malformado → 400 agregado en `test/index.spec.ts` (describe de reactivación); verifica que la receta queda intacta. NOTA: N6 sigue pendiente | E3 |
| N8 | Baja | Vista previa de Producción: con una receta que tuviera **dos líneas del mismo ingrediente** (solo posible en datos históricos/SQL, la API lo prohíbe), la preview puede mostrar “Alcanza” y sobrecostear; el backend igual rechaza con `409 STOCK_CHANGED`. Mejora opcional: detectar ingredientes repetidos en la preview y marcarlos | E4 |
| N9 | Baja | `POST /api/productions` responde `500` si el `batch()` ya se confirmó pero no se pudo leer `meta.last_row_id` (riesgo muy bajo en D1); un reintento del usuario podría duplicar la producción. Mejora opcional: resolver el id por subconsulta y devolver `201` | E4 |
| N10 | Resuelto | Comentario obsoleto en `src/index.ts` sobre `/api/productions` (“solo lectura en E4.1 / 405”) actualizado a la realidad (GET + POST E4.2) durante E5.3; solo comentario, sin cambios de código | E5 |
| E5-B1 | Baja | Análogo de N9 en `POST /api/discards`: si el `batch()` se confirmó pero no se pudo leer `meta.last_row_id`, responde `500` con la escritura ya persistida (documentado en `saveDiscardBatch`); un reintento del usuario podría duplicar la pérdida. Riesgo muy bajo en D1; mejora opcional: resolver el id por subconsulta y devolver `201` | E5 / deuda |
| E5-B2 | Baja | UI de Descartes: un lote/producción con costo genuinamente `0` se muestra como “sin costo registrado”, mezclando “costo cero” con “sin dato”. Mejora opcional: distinguir costo 0 (mostrar `$0,00`) de sin dato | E5 / deuda |
| E5-B3 | Baja | `POST /api/discards` coerciona ids/cantidad con `Number(...)`: acepta valores como `"1e2"`, `" 2 "` o `true` antes de validar existencia/pertenencia/stock. Sin agujero de seguridad (se valida después), pero es validación laxa; mejora opcional: exigir `typeof === "number"` o parseo estricto, igual que en el resto de la API | E5 / deuda |
| E5-B4 | Baja | Hueco teórico de invariante: un `UPDATE` de descuento que afectara 0 filas (desaparición/cambio de pertenencia entre el SELECT previo y el `batch()`) no abortaría el `INSERT` del descarte. Inalcanzable en el uso 1.0 (no se borran producciones ni lotes y la pertenencia se valida antes); mejora opcional: guarda de filas afectadas | E5 / deuda |
| E5-N1 | Nit | `DECREMENT_LOT_STOCK` duplicado literal entre `src/server/discards.ts` y `src/server/productions.ts`. DRY menor del servidor, no obligatorio | E5 / deuda |
| E5-N2 | Nit | `src/server/discards.ts` tiene ~760 líneas (viandas + ingredientes + historial en un módulo). No incumple §8.10 (que apunta a `index.ts`), pero si crece conviene partir por tipo | E5 / deuda |
| E5-N3 | Nit | Ids vacíos/`null` en descartes coercionan a 0 y se rechazan correctamente; sin acción (queda registrado por el code review) | E5 |
| E5-N4 | Nit | Filtro `to=9999-12-31` en `GET /api/discards` produciría `10000-01-01` vía `addDaysToDate`, que no matchea `\d{4}` y devuelve `400`. Comportamiento inofensivo | E5 |
| E5-N5 | Baja | Ningún test de descarte envía `discardedAt` en formato `datetime-local` sin zona (la UI sí lo envía); la extracción quedó cubierta indirectamente por los tests de producción de `normalizeArgentinaDateTime`. Mejora opcional: un test explícito en descartes | E5 / deuda |
| E6-B1 | Baja | El rollback de la guarda `json_extract` **tras** insertar cabecera/líneas/componentes no está aislado de forma determinística en tests: la planificación previo al batch ya rechaza el faltante principal, y la guarda transaccional solo se ejercita de forma no determinística vía concurrencia (Miniflare puede serializar). Los tests verifican el invariante observable (0 filas, stock intacto), no la ruta interna | E6 / deuda |
| E6-B2 | Baja | La cadena de recuperación de IDs de ventas no distingue qué eslabón rindió en cada caso (los tests verifican el resultado contra DB); el camino `201` con `id: null` (si fallan `RETURNING`, SELECT intra-batch y `meta.last_row_id`) queda sin test por irreproducible sin mockear D1. Riesgo muy bajo, análogo a E5-B1/N9 | E6 / deuda |
| E6-B3 | Baja | `parseOptionalText` en ventas reutiliza el mensaje de “supera N caracteres” también para valores no-string (fijado a propósito por los tests E6.2) | E6 / deuda |
| E6-B4 | Baja | Ventas valida números con `typeof === "number"` estricto en vez de la coerción `Number(...)` histórica del resto de la API (E5-B3): es más segura y la UI/tests ya envían números, pero es una inconsistencia a unificar cuando se toque E5-B3 | E6 / deuda |
| E6-N1 | Nit | `expectSaleCoherent` (tests) no asserta explícitamente `components.length ≥ 1` por línea (invariante §5.3 n.º 4); los tests de alta sí fijan el número exacto de componentes por línea | E6 / deuda |
| E7-B1 | Baja | `marginPct` se calcula inline en `dashboard.ts` en vez de reutilizar `marginPercent` de `shared/costs.ts` (§8.8): el helper compartido devuelve `0` con ingreso ≤ 0 y el contrato exige `null` sin facturación, por eso no es reutilizable tal cual; los montos no se ven afectados (tests fijan 66,67 / −300) | E7 / deuda |
| E7-B2 | Baja | `moneyLabel` en `DashboardSection.tsx` reimplementa el formato con signo (`-$1.234,56`, sin espacio) en vez de unificar con `formatMoneyWithSymbol` / el patrón `$${formatMoney(...)}` de `App.tsx`. Cosmético | E7 / deuda |
| E7-B3 | Baja | El gráfico diario muestra “No hay ventas en este período para graficar” cuando `maxAmount === 0` aunque existan ventas a precio $0 (permitidas por D-E6-1). Solo afecta el mensaje, no los datos | E7 / deuda |
| E7-B4 | Baja | Comentario impreciso en `dashboard.ts` sobre el valor de inventario (“promedio ponderado”): `inventoryValue` es suma de `remaining × unit_cost` por lote; el comportamiento es correcto y espeja la pantalla. Solo corregir la redacción | E7 / deuda |
| E7-N1 | Nit | Las alertas de vencimiento (ingredientes y viandas) no filtran por activo: incluyen stock de ingredientes/recetas inactivos. Coherente con informar stock físico accionable (descartable), pero queda como decisión explícita | E7 |
| E7-N2 | Nit | Borde `to=9999-12-31` en el dashboard: `addDaysToDate` produce `10000-01-01`, la normalización lo rechaza y responde `400` (sin `500`). Inofensivo, misma clase que E5-N4 | E7 |
| E7-N3 | Nit | `today` fijo al montar `DashboardSection`: si la pestaña cruza medianoche AR, los presets quedan desactualizados hasta recargar (mismo patrón que el resto de la app) | E7 / deuda |
| E8.1-R1 | **Alta (pre-producción)** | **Rate limiting obligatorio antes de habilitar acceso público**: hoy login, registro y `password/request` no tienen límite de intentos (login amplifica PBKDF2, recupero permite email-bombing y un oráculo temporal por el envío awaited). Debe implementarse (borde/D1/contador) antes de cualquier despliegue accesible | E8.1 / pre-prod |
| E8.1-R2 | **Alta (pre-producción)** | **Adopción del negocio legacy**: el backfill de `0007` creó el negocio existente con `owner_user_id NULL`; sin asignarle la cuenta de la dueña, esa cuenta no verá los datos históricos (y las filas con `business_id NULL` quedan invisibles para todos los tenants). Debe hacerse de forma controlada junto con la aplicación remota de `0007` | E8.1 / pre-prod |
| E8.1-R3 | Media (pre-producción) | **Fallback SPA para `/reset-password`**: el link de recupero apunta a `/reset-password#token=…`, pero fuera de `/api/*` el Worker responde `404` JSON y `wrangler.jsonc` no declara `assets` ni `not_found_handling: "single-page-application"`. En producción el hosting debe servir `index.html` en esa ruta (o el link debe apuntar a la raíz con fragmento) | E8.1 / pre-prod |
| E8.1-R4 | Media (pre-producción) | **Secretos de producción sin configurar**: `AUTH_INVITE_CODE`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL` y `APP_BASE_URL` (HTTPS obligatoria con Resend activo, fail-closed sin ella) deben definirse como secrets/vars del entorno desplegado; hoy solo existen valores locales/de test (`.dev.vars` gitignored y binding de Vitest) | E8.1 / pre-prod |
| E8.1-R5 | Media (pre-producción) | **Backup/restore remoto y aplicación remota de `0007` pendientes**: existe respaldo local previo a `0007` (`.wrangler/backup-pre-0007`), pero no hay export de la D1 remota verificado por hash ni restore ensayado contra ella; la migración solo se aplicó/verificó en local (base del proyecto y aisladas). Procedimiento obligatorio: backup remoto → aplicar `0007` → adoptar legacy (E8.1-R2) → deploy del Worker → smoke test con la dueña | E8.1 / pre-prod |

### 2.4 Cobertura del MVP

| Requisito | Cobertura |
|---|---|
| Ingredientes e inventario | ~95 % (API y UI de edición, baja, reactivación, cambio de unidad condicionado, badges y filtrado de selectores) |
| Compras y costos | ~60 % (sin edición de compras; historial disponible) |
| Recetas y costo por porción | ~90 % (alta, listado, detalle, edición, baja lógica, validaciones y costos; queda pulido menor de UX) |
| Esquema de datos | Migraciones `0001`–`0007` aplicadas en local (base inicializada, vacía de datos comerciales) |
| Producción y descuento de stock | ~90 % (alta, validación de stock, FIFO, costo real, lote de viandas, stock vendible y UI; E4 cerrado; falta pulido menor N8/N9) |
| Descartes y pérdidas | ~90 % (alta de viandas e ingredientes por lote con descuento atómico, costo snapshot y pérdida, historial con filtros y UI; E5 cerrado; falta pulido menor E5-B2 y deuda E5-B1/B3/B4) |
| Ventas individuales y packs | ~90 % (venta de viandas y packs con FIFO, snapshots, ganancia, historial/detalle y UI `SalesSection`; E6 cerrado; la ganancia ya se calcula por venta y se expone agregada en el Dashboard E7) |
| Ingresos, costos y ganancias | ~80 % estimado, no medido (facturación, costo de ventas, ganancia bruta, margen y resultado estimado tras descartes por período desde snapshots; sin gastos fijos/impuestos registrados, **no** es ganancia neta) |
| Dashboard básico | ~90 % (indicadores del período + estado actual, serie diaria, top variedades/costos y alertas vía endpoint; E7 cerrado; sin comparación contra período anterior por decisión D-E7-6) |
| Autenticación y multi-tenancy | ~90 % estimado, no medido, en local (registro por invitación, login/logout/`me`, recupero/reset por email, sesiones revocables y aislamiento completo por `business_id` con tests entre dos negocios; falta el hardening pre-producción E8.1-R1–R5: rate limiting, adopción del legacy, fallback SPA, secretos y backup/aplicación remota de `0007`) |

**Conclusión:** el inventario, las recetas, la producción, los descartes, las ventas y el dashboard son operables en local. Falta el cierre/refactor/deploy (E8).

---

## 3. Decisiones de producto confirmadas (obligatorias)

### 3.1 Usuarios

- Cada cuenta administra **un único negocio propio** en v1 (1 usuario ↔ 1 negocio vía `businesses.owner_user_id` único); sin colaboradores, empleados ni roles todavía.
- Autenticación propia (E8.1.2): registro **cerrado por invitación** (`AUTH_INVITE_CODE`), login con PBKDF2/WebCrypto, sesiones opacas revocables de 30 días renovables (cookie `HttpOnly; Secure; SameSite=Lax`), recupero de contraseña por email con token de un solo uso (1 h, Resend pendiente de configurar en producción).
- El `business_id` se resuelve **solo desde la sesión autenticada**; ningún endpoint confía en un tenant enviado por el cliente, y todo `/api/*` de negocio exige sesión (`401`) y negocio asociado (`403` si falta).

**Regla (actualiza la versión single-user):** la API ya no es pública. Nunca confiar en identificadores de negocio del cliente; todo recurso ajeno responde `404` indistinguible de inexistente. Roles/empleados y membresías quedan para etapas futuras. Antes de habilitar acceso público son obligatorios: rate limiting (E8.1-R1), secretos de producción configurados (E8.1-R4) y la adopción del negocio legacy (E8.1-R2).

### 3.2 Producción

- Toda vianda se prepara a partir de una receta.
- Primero se registra la producción.
- Al registrar la producción se descuentan automáticamente los ingredientes utilizados.
- La cantidad producida se suma al stock de viandas disponibles para vender.
- Cada receta tiene una vida útil predeterminada de **5 días**, modificable al momento de producir.

**Regla:** no se puede vender una vianda que no tenga una producción registrada. No existe venta de stock “suelto”. El vencimiento de la vianda se calcula desde la fecha de producción usando la vida útil de la receta, salvo que el usuario la modifique en esa producción.

### 3.3 Packs

- Los packs son personalizados.
- El cliente elige libremente variedades y cantidades de viandas.
- No se usan packs predefinidos ni catálogo de packs.

**Regla:** no crear tablas de packs ni de productos. La composición del pack se guarda en la venta, como líneas de detalle con las viandas elegidas.

### 3.4 Vencimientos y descartes

- Los ingredientes vencidos generan alertas visibles.
- Las viandas vencidas se marcan como no disponibles para la venta.
- Debe existir registro de descartes con cantidad y motivo, conservando historial y reflejando la pérdida.
- Los ingredientes vencidos no se usan silenciosamente en una producción.

**Regla:** los lotes vencidos quedan excluidos del stock disponible y del consumo FIFO. La producción se bloquea si no alcanza stock no vencido. Para sacar un lote vencido del stock hay que registrar un descarte. Nunca consumir vencidos sin acción explícita del usuario.

### 3.5 Costos e inventario

- Promedio ponderado para valorizar el inventario.
- FIFO para consumir primero los lotes más antiguos durante la producción.
- Cada producción guarda su costo real.

**Regla:** el costo de una vianda sale del costo real de su producción (FIFO), no del promedio actual. Los cambios futuros de precios no deben modificar ganancias históricas: precios y costos se guardan como snapshot en la venta.

### 3.6 Ventas

Cada venta registra:

- Nombre del cliente (opcional).
- Fecha y hora.
- Viandas, variedades y cantidades.
- Packs personalizados y su composición.
- Precio cobrado.
- Costo y ganancia.
- Forma de pago.
- Canal de venta.

**Regla:** toda venta descuenta stock de viandas. El costo se toma de las producciones consumidas al momento de la venta y queda guardado en la venta; la ganancia es `precio cobrado - costo` y no se recalcula después.

**Cancelación de ventas:** queda **fuera de la versión 1.0**. No se implementa anulación, devolución ni restauración automática de stock.

### 3.7 Edición, duplicados y bajas

- Se pueden editar ingredientes y recetas.
- Se evitan duplicados mediante avisos al usuario (nombre repetido).
- Se pueden borrar registros **sin historial asociado**.
- Los registros con movimientos se conservan para proteger el historial y se desactivan (baja lógica) para que no se usen en nuevas operaciones.
- **Reactivación:** un ingrediente inactivo se reactiva con `PUT /api/ingredients/:id` y `{ "active": true }`. El body mínimo es válido, la operación es idempotente y conserva lotes, nutrición, nombre, unidad y costos.
- `active: false` **no** se acepta en `PUT`: la baja se sigue realizando con `DELETE`.
- Una **edición completa** que no envía `active: true` conserva el estado actual del ingrediente (no reactiva por accidente).
- **Cambio de unidad:** la unidad de un ingrediente solo se puede cambiar si no tiene compras ni filas en `recipe_ingredients`. Si tiene cualquiera de las dos relaciones, la API responde `409` con un mensaje específico y **no modifica ningún otro campo** del mismo `PUT`.
- **Uso de inactivos (N3):** un ingrediente desactivado no se puede comprar ni asociar a una receta nueva. Ambos casos responden `409` sin escribir: la compra no crea lote y la receta no crea cabecera ni líneas. Los datos y las cantidades se validan antes que el estado, y el mensaje de receta incluye el nombre del ingrediente. `GET` y las recetas históricas no se bloquean.
- **UI de administración (N4):** el listado y el detalle muestran un badge Activo/Inactivo; los inactivos siguen visibles y clicables. Desde el detalle se puede editar (PUT con datos maestros, `gramsPerMl` y nutrición, sin `active`) y reactivar (`PUT { "active": true }`). Los selectores de compra y receta solo ofrecen activos y explican cuando no hay ninguno. Los inactivos quedan fuera de la alerta de stock bajo pero siguen en el total registrado.
- **Reactivación de recetas:** una receta inactiva se reactiva con `PUT /api/recipes/:id` y `{ "active": true }`. El body mínimo es válido, la operación es idempotente y conserva ingredientes, porciones, vida útil e historial. `active: false` se rechaza con `400` (la baja sigue siendo `DELETE`) y una edición completa sin `active` conserva el estado actual; una edición completa con `active: true` también reactiva. En la UI, el botón «Reactivar receta» aparece en el detalle solo cuando la receta está inactiva; el listado muestra todas las recetas con badge Activa/Inactiva.

**Regla:** nunca borrar físicamente un ingrediente o una receta que tenga compras, producciones o ventas asociadas. La UI debe explicar por qué no se puede borrar y ofrecer desactivarlo.

### 3.8 Menú de la versión 1.0

El menú tendrá únicamente:

1. Dashboard
2. Ingredientes
3. Recetas
4. Producción
5. Ventas
6. Descartes

**Regla:** Proveedores, Estadísticas y Configuración quedan ocultos en 1.0. No mostrar accesos, botones ni pantallas para esos módulos.

### 3.9 Decisiones técnicas confirmadas (E0–E4)

| # | Decisión |
|---|---|
| D1 | Ninguna etapa se cierra solo porque pasan los tests: hace falta verificación visual en el navegador con el usuario. |
| D2 | La pantalla de recetas se corrige en E1 (no se espera a E3): unidad de carga, conversión y costo por porción. |
| D3 | Importes a 2 decimales; costos unitarios (ratios $/kg, $/unidad) a 6 decimales. |
| D4 | Un lote vence al finalizar su fecha: si vence hoy, todavía sirve. “Hoy” se calcula siempre en `America/Argentina/Buenos_Aires`. |
| D5 | Los ingredientes medidos en `unidades` se cargan y se piden en unidades; `gramsPerUnit` queda para interpretar datos viejos. |
| D6 | Una migración se aplica a la base local solo con copia aislada validada y respaldo verificado por hash; después se comparan los datos antes/después. |
| D7 | Sin `ROUND` dentro de las migraciones y sin triggers: el redondeo vive en `src/shared/` y en la API. |
| D8 | El residuo de redondeo del FIFO se asigna al último lote consumido, para que la suma de consumos sea exacta. |
| D9 | Los códigos de error internos van en inglés (`INSUFFICIENT_STOCK`, `QUANTITY_TOO_SMALL`); los mensajes al usuario, en español rioplatense. |
| D10 | La UI avisa “por vencer” con 7 días de anticipación; el módulo compartido usa 3 por defecto y la UI pasa su propio umbral. |
| D11 | La reactivación se hace con `PUT /api/ingredients/:id` y `active: true`; el body mínimo `{ "active": true }` es válido e idempotente. |
| D12 | `active: false` se rechaza en `PUT` (400); la baja lógica se sigue realizando con `DELETE`. |
| D13 | Una edición completa sin `active: true` conserva el estado actual del ingrediente. |
| D14 | La unidad es inmutable si el ingrediente tiene compras o filas en `recipe_ingredients`; sin esas relaciones, se puede cambiar. |
| D15 | Bloquear compras y recetas nuevas con ingredientes inactivos se implementó como N3: `409`, sin escrituras, validando datos y cantidades antes del estado; el mensaje de receta incluye el nombre. |
| D16 | N4: badge Activo/Inactivo junto al nombre; Editar y Reactivar viven en el detalle, no por fila; no se agrega botón de baja; la edición no envía `active` y la reactivación usa solo `{ "active": true }`; los inactivos se excluyen de selectores y de la alerta de stock bajo, pero se mantienen en el total registrado. |
| D17 | Reactivación de recetas simétrica a D11–D13: `PUT /api/recipes/:id` con `{ "active": true }` mínimo e idempotente que conserva ingredientes/porciones/vida útil; `active: false` se rechaza con `400` (baja por `DELETE`); edición completa sin `active` conserva el estado. La acción vive en el detalle de la receta, no por fila. |
| D18 | Producción (E4): `POST /api/productions` valida forma → receta existe (404) → receta inactiva (409) → porciones → receta vacía → ingrediente inexistente (400) → ingrediente inactivo (409 con nombre) → cantidades → stock (409 con `details`); consume FIFO excluyendo vencidos (D4: vence hoy sirve) y escribe cabecera + descuentos + items en un único `batch()` atómico con guarda de carrera (`STOCK_CHANGED`). `produced_at` se normaliza a UTC (ISO con zona o datetime local = hora argentina) y `expiration_date` = fecha local AR + vida útil (5 por defecto / de la receta / elegida). `totalCost`/`costPerPortion` son snapshot y no se recalculan. `GET /api/viandas` lista solo `remaining_portions > 0` y no vencidas, FIFO `produced_at ASC, id ASC`. |
| D19 | Descartes (E5): sin migración nueva (reutiliza `discards` de `0004`, D8). `POST /api/discards` admite `vianda` (cantidad entera > 0, `unit_cost` snapshot = `cost_per_portion` a 2 decimales) e `ingredient` (cantidad a 3 decimales ya redondeada, `unit_cost` = `unit_cost` del lote a 6 decimales; cantidad que redondea a 0 → `400 QUANTITY_TOO_SMALL`); `total_loss` = `multiplyMoney(cantidad, unitCost)`. Orden de validación vianda: forma → tipo → `productionId` y ausencia de campos de ingrediente → motivo (≤200) → fecha → notas (≤500) → producción (404) → cantidad → stock (`409` con `details`). Ingrediente: ids → `productionId` ausente → motivo/fecha/notas → ingrediente (404) → lote (404) → pertenencia lote↔ingrediente (400) → cantidad finita/redondeo → stock del lote (`409` con `details`). Escritura en un único `batch()` (INSERT + UPDATE condicional con `json_extract`, `409 STOCK_CHANGED` ante carrera; `saveDiscardBatch` común). Se permite descartar viandas vencidas/de recetas inactivas y lotes vencidos/de ingredientes inactivos (movimiento histórico, §3.4). `reason` texto libre (UI sugiere motivos y “Otro” con texto). `discardedAt` opcional → ahora UTC; se normaliza con `normalizeArgentinaDateTime` (extraída a `shared/dates.ts`, reutilizada por producción). `GET /api/discards` ordena `discarded_at DESC, id DESC`, filtros `itemType` y `from`/`to` inclusivos por día argentino, sin paginación en 1.0. `GET /api/viandas?includeExpired=true` es aditivo (incluye vencidas con `expired`); sin flag, forma y orden idénticos a E4. Los descartes son inmutables (sin edición ni borrado en 1.0). UI en `App.tsx` sin refactor (D9) y sin CSS nuevo. |
| D20 | Ventas y packs (E6): sin migración nueva (reutiliza `sales`/`sale_lines`/`sale_line_components` de `0004`). `POST /api/sales` admite líneas `vianda` y `pack` mezclables; el servidor asigna producciones FIFO por variedad (`produced_at ASC, id ASC`, no vencidas, incluye recetas inactivas: D-E6-3), excluye vencidas, y descuenta en un único `batch()` atómico (cabecera `RETURNING id` → líneas intercaladas con componentes vía subselects `MAX(id)` intra-batch → SELECT final intra-batch → UPDATEs con guarda `json_extract`; `409` con `details` por variedad ante faltante o carrera, sin escrituras parciales). Precisión: la cantidad de componente es la consumida por unidad vendida **sin redondeo previo** (REAL tal cual; reconstrucción con tolerancia), los montos se calculan desde el consumo entero real por producción (`multiplyMoney` por componente, `sumMoney` en línea y venta), de modo que Σ componentes = línea = venta en centavos exactos y el detalle histórico nunca contradice los totales. Precio 0 permitido (D-E6-1); precio del pack = monto por pack ingresado por el usuario (D-E6-7), sin lista de precios. Variedad repetida entre líneas → `400`; dentro de un pack se agrupa sumando por pack (D-E6-6). Cliente/pago/canal opcionales como texto libre con límites 120/60/60 (notas 500, descripción de pack 200) (D-E6-4); `soldAt` opcional → ahora UTC vía `normalizeArgentinaDateTime`. Ganancia = `total_amount − total_cost` desde snapshots guardados (puede ser negativa; nunca se recalcula desde costos actuales). IDs: cadena `RETURNING` por índice de statement → SELECT final intra-batch → `meta.last_row_id`; nunca `500` por ID tras commitear (último recurso `201` con `id: null` + log, deuda E6-B2). `GET /api/sales` filtra `from/to` por día argentino inclusivo (D-E6-8); `GET /api/sales/:id` devuelve la venta completa; sin edición/anulación en 1.0 (`405`). Validación numérica estricta (`typeof === "number"`) en ventas, más dura que la coerción histórica del resto de la API (deuda E6-B4/E5-B3). UI extraída a `SalesSection` sin refactor general (D-E6-9), con estimación FIFO en cliente solo como preview. |
| D21 | Dashboard (E7): sin migración nueva; `GET /api/dashboard?from=&to=` único endpoint agregado. Período inclusivo por día argentino (`sold_at`/`produced_at`/`discarded_at` como timestamps UTC normalizados a medianoche AR; `purchase_date` como fecha local inclusiva), defecto = mes actual argentino (día 01..hoy) si falta cualquier extremo, máximo 366 días inclusivos (`daysBetween > 365` → `400`), serie diaria completa con ceros bucketizada por `todayInArgentina` (sin hardcodear −3). Históricos solo desde snapshots: facturación/costo/ganancia bruta/margen % (`null` sin facturación, redondeo 2 dec.) desde `sales` (sin doble conteo de packs: los totales no se re-suman desde componentes); unidades vendidas y costo por variedad reconstruidos desde componentes (`quantity × line.quantity`, `Σ total_cost` por `productions.recipe_id`, top 5) **sin** ingreso ni margen atribuido a variedades de packs; `afterDiscards` = ganancia bruta − pérdidas del período, rotulado resultado estimado tras descartes (nunca neta: no contempla gastos fijos, impuestos, compras ni otros gastos no registrados); compras del período como inversión separada (Σ `quantity × unit_cost` por lote con `multiplyMoney`+`sumMoney`, nunca restadas). Bloque actual separado e independiente del filtro: stock vendible y su valuación por fila (`multiplyMoney(remaining, cost_per_portion)`), `inventoryValue` vigente, conteos totales, stock bajo con la definición de pantalla (activos, disponible no vencido ≤ `min_stock`) y vencimientos en `[hoy, hoy+7]` (vence hoy = vendible y por vencer, D4; las alertas de vencimiento incluyen inactivos porque informan stock físico accionable). Consultas agregadas parametrizadas sin N+1 (9 fijas); dinero solo vía helpers compartidos. Sin comparación contra período anterior (D-E7-6). UI extraída a `DashboardSection` (patrón D-E6-9) con filtros Hoy/7 días/Mes actual/Personalizado, conservando los 4 indicadores previos desde `counts`/`stock`. |
| D22 | Multi-tenancy y autenticación (E8.1): D1 **compartida** con aislamiento por `business_id` (no una base por cliente), 1 usuario ↔ 1 negocio en v1 (sin roles/empleados/membresías todavía), negocio resuelto **solo desde la sesión** (nunca del cliente) y recurso ajeno = `404` indistinguible; sesión sin negocio = `403` en rutas de negocio. Migración `0007` aditiva (tablas de auth + `business_id` nullable en las 11 operativas + negocio legacy backfilleado sin asumir ID + únicos compuestos por negocio), aplicada y verificada **solo en local**; NOT NULL y FKs compuestas quedan para un endurecimiento posterior. Registro cerrado por invitación (`AUTH_INVITE_CODE`); contraseñas con PBKDF2/WebCrypto (100k iteraciones, sal por usuario); sesiones opacas revocables con hash SHA-256 en DB y cookie `HttpOnly; Secure; SameSite=Lax; Path=/` de 30 días renovables (con reemisión al renovar); recupero por email vía Resend con token hasheado de un solo uso y 1 h de TTL consumido atómicamente (`UPDATE` condicionado + `changes===1`, fail-closed), link por fragmento `#token=` (nunca query) y respuesta pública anti-enumeración; lector de body acotado a 16 KiB en auth y login acotado antes de PBKDF2. CORS por origen reflejado con credenciales y CSRF básico (mutaciones con cookie exigen JSON). Frontend con gate `AuthSection` (nada privado antes de confirmar sesión, cero tokens/credenciales en almacenamiento del navegador). **Antes de producción es obligatorio**: rate limiting (E8.1-R1), adopción del negocio legacy (E8.1-R2), fallback SPA de `/reset-password` (E8.1-R3), secretos de producción (E8.1-R4) y backup/restore remoto verificado con aplicación remota de `0007` (E8.1-R5). |

---

## 4. Reglas de dominio

### 4.1 Unidades y conversión

- `ingredients.unit` es la unidad de inventario: `kg`, `g`, `l`, `ml`, `unidades`.
- **Las cantidades de `recipe_ingredients` se guardan en la unidad del ingrediente.** La UI puede pedir gramos, mililitros o unidades y convierte antes de enviar.
- La unidad de inventario es **inmutable** si el ingrediente tiene compras o aparece en `recipe_ingredients`: cambiarla dejaría cantidades históricas en otra unidad. Sin esas relaciones, la API permite el cambio; con ellas, responde `409` sin modificar otros campos.
- `grams_per_unit` solo aplica a ingredientes en `unidades` y se usa para mostrar equivalencias y para migrar datos viejos; no debe ser obligatorio para calcular costos de recetas nuevas.
- Toda conversión vive en una única función compartida y testeada. Prohibido duplicar la lógica de conversión en componentes.
- Redondeo: cantidades hasta 3 decimales; dinero a 2 decimales.

### 4.2 Valuación y consumo

- **Stock físico** = suma de `ingredient_lots.remaining_quantity` (incluye vencidos).
- **Stock disponible** = stock físico de lotes no vencidos.
- **Valor de inventario** = promedio ponderado de los lotes con `remaining_quantity > 0` por su `unit_cost`.
- **Consumo FIFO** = ordenar lotes por `purchase_date ASC, id ASC`, excluyendo vencidos.
- El costo de producción es la suma de `remaining_quantity consumida × unit_cost` de cada lote consumido. No se usa el promedio para el costo de producción.
- Un lote vencido sigue siendo stock físico hasta que se registre su descarte; se informa por separado.

### 4.3 Producción

- Entrada: receta, cantidad de porciones/viandas, fecha de producción y vida útil (5 días por defecto, editable en esa producción).
- El vencimiento de la vianda se calcula como `fecha de producción + vida útil`.
- Cantidad necesaria por ingrediente = `recipe_ingredients.quantity × (porciones producidas / recipe.portions)`.
- Validar stock disponible de todos los ingredientes antes de escribir.
- Descontar en una sola operación atómica (`batch()`): lotes consumidos + cabecera de producción + detalle de consumo.
- Guardar `total_cost` y `cost_per_portion` en la producción.
- La producción genera un lote de viandas con `remaining_portions` y `expiration_date`.

### 4.4 Stock de viandas

- El stock vendible son las porciones restantes de producciones no vencidas.
- Consumo de viandas también FIFO: `produced_at ASC, id ASC`, excluyendo vencidas.
- Una vianda vencida no se puede vender; debe registrarse como descarte para reflejar la pérdida.

### 4.5 Descartes

- Tipos: ingrediente o vianda.
- Campos: cantidad, motivo, fecha, costo unitario y pérdida total.
- Descuenta stock físico y disponible.
- Historial visible y suma a las pérdidas del período.
- Motivos sugeridos: vencido, roto/dañado, error de producción, sobrante, otro.

### 4.6 Ventas y packs

- La venta guarda: cliente opcional, fecha/hora, forma de pago, canal, notas, total y costo total.
- Cada línea de venta es `vianda` o `pack`.
- Composición: referencias a producciones concretas con cantidad y costo unitario snapshot.
- Para una vianda individual: cantidad de viandas y precio unitario.
- Para un pack: cantidad de packs, precio total del pack y composición por pack (variedades y cantidades).
- El servidor asigna las producciones por FIFO; el usuario elige variedades, no lotes.
- Si no hay stock suficiente, la venta se rechaza con detalle.
- Formas de pago sugeridas: efectivo, transferencia, Mercado Pago, tarjeta, otro.
- Canales sugeridos: WhatsApp, mostrador, delivery, otro.

### 4.7 Dinero, fechas y zona horaria

- Moneda ARS, formato `es-AR`.
- Valores monetarios en `REAL` con redondeo a 2 decimales al escribir y al mostrar. No migrar a centavos en el MVP; dejar la mejora anotada.
- Fechas de compra/vencimiento: `YYYY-MM-DD` (fecha local).
- Fecha/hora de venta y producción: timestamp ISO 8601 UTC; mostrar en `America/Argentina/Buenos_Aires`.
- “Hoy” se calcula siempre en zona horaria de Argentina, nunca con la hora del servidor sin convertir.

### 4.8 Fuera de alcance de 1.0

- Usuarios, roles, permisos y auditoría por usuario.
- Proveedores como entidad (sigue siendo texto libre en el lote).
- Órdenes de compra, facturación, impuestos y exportaciones.
- Listas de precios, descuentos automáticos y promociones.
- Notificaciones push, email o WhatsApp automatizado.
- App móvil nativa, códigos de barras, lectores.
- Multi-sucursal y multi-moneda.
- Cancelación, anulación o devolución de ventas (fuera de 1.0).
- Restauración automática de stock por ventas anuladas.

---

## 5. Modelo de datos objetivo (MVP 1.0)

### 5.1 Cambios a tablas existentes

| Tabla | Cambio |
|---|---|
| `ingredient_lots` | Agregar `remaining_quantity REAL NOT NULL` con backfill `= quantity`. El stock pasa a calcularse con este campo. |
| `recipes` | Agregar `default_shelf_life_days INTEGER NOT NULL DEFAULT 5` y `active INTEGER NOT NULL DEFAULT 1`. |
| `recipe_ingredients` | `quantity` pasa a expresarse en la unidad del ingrediente (ver 5.4). |
| `ingredients` | Sin cambios de esquema; agregar validación de nombre único a nivel app (o índice único `lower(name)` si no hay duplicados). |

### 5.2 Tablas nuevas

**`productions`** — lote de viandas producido.

- `id`, `recipe_id`, `portions`, `remaining_portions`, `produced_at`, `expiration_date`, `total_cost`, `cost_per_portion`, `notes`, `created_at`.

**`production_items`** — consumo real de ingredientes.

- `id`, `production_id`, `ingredient_id`, `lot_id`, `quantity`, `unit_cost`, `total_cost`.

**`sales`** — cabecera de venta.

- `id`, `sold_at`, `customer_name`, `payment_method`, `channel`, `notes`, `total_amount`, `total_cost`, `created_at`.

**`sale_lines`** — vianda individual o pack.

- `id`, `sale_id`, `kind` (`vianda` | `pack`), `description`, `quantity`, `unit_price`, `total_price`, `total_cost`.

**`sale_line_components`** — composición y costo snapshot.

- `id`, `sale_line_id`, `production_id`, `quantity` (por unidad vendida), `unit_cost`, `total_cost`.

**`discards`** — pérdidas.

- `id`, `item_type` (`ingredient` | `vianda`), `ingredient_id`, `lot_id`, `production_id`, `quantity`, `unit_cost`, `total_loss`, `reason`, `discarded_at`, `notes`.

Índices mínimos: `production_items(production_id)`, `sale_lines(sale_id)`, `sale_line_components(sale_line_id)`, `discards(discarded_at)`, `productions(produced_at)`, `sales(sold_at)`.

### 5.3 Invariantes

1. `remaining_quantity` nunca negativo.
2. `remaining_portions` nunca negativo.
3. Toda producción tiene al menos un `production_item`.
4. Toda venta tiene al menos una `sale_line` y cada línea al menos un componente.
5. `total_cost` y `cost_per_portion` de una producción no se recalculan nunca.
6. `total_amount` y `total_cost` de una venta son la suma de sus líneas.
7. No se consume un lote vencido en producción.
8. No se vende una producción vencida.

### 5.4 Remediación de migraciones (E1) y normalización

- Restaurar `0001_initial_schema.sql` a su contenido original **sin** el `ALTER TABLE` final, y dejar el `ALTER` únicamente en `0003`. Las bases ya migradas no se ven afectadas porque Wrangler registra el nombre del archivo; las bases nuevas dejan de fallar.
- Antes de aplicar migraciones, revisar el estado con `wrangler d1 migrations list --local` / `--remote`.
- `0004_mvp_core.sql` ya está **creada y aplicada en local** (2026-12-01). Hace:
  - agrega `remaining_quantity` con backfill `= quantity`;
  - agrega `default_shelf_life_days` (5) y `active` (1) a `recipes`;
  - normaliza `recipe_ingredients.quantity` a unidad de ingrediente: `kg`/`l` dividir por 1000; `g`/`ml` sin cambios; `unidades` dividir por `grams_per_unit` (si falta el dato, aborta);
  - crea las tablas e índices de 5.2.
- Guardas de `0004` (abortan antes de cualquier DDL, con un `CHECK constraint failed: ok = 1`): columna `remaining_quantity` ya existente, unidad de ingrediente desconocida, ingrediente en `unidades` sin `grams_per_unit`, y cantidad de receta nula o ≤ 0.
- Registro de la aplicación local: respaldo verificado por SHA-256, 30 comandos ejecutados, comparación antes/después con 19 comprobaciones sin inconsistencias y esquema idéntico al de una base nueva migrada 0001→0004.
- En bases ya migradas no hay que tocar nada más: Wrangler registra el nombre del archivo y solo aplica lo pendiente.
- A partir de ahora las migraciones son **append-only**: nunca editar una migración ya aplicada. Única excepción documentada: la corrección de `0001`.

---

## 6. API objetivo

| Método y ruta | Uso |
|---|---|
| `GET /api/ingredients` | Listado con lotes, stock físico/disponible y alertas |
| `POST /api/ingredients` | Alta de ingrediente con primera compra |
| `PUT /api/ingredients/:id` | Edición de datos maestros |
| `DELETE /api/ingredients/:id` | Baja lógica (solo sin movimientos) |
| `POST /api/purchases` | Registrar compra sobre ingrediente existente |
| `GET /api/purchases` | Historial de compras con filtros |
| `GET /api/recipes` | Listado con costo por porción y disponibilidad |
| `GET /api/recipes/:id` | Detalle: ingredientes, costo, producciones |
| `POST /api/recipes` | Alta |
| `PUT /api/recipes/:id` | Edición y reactivación (`{ "active": true }`, idempotente) |
| `DELETE /api/recipes/:id` | Baja lógica |
| `GET /api/productions` | Historial de producciones |
| `POST /api/productions` | Producir: valida stock, consume FIFO, crea lote de viandas |
| `GET /api/viandas` | Stock vendible por variedad y vencimiento |
| `GET /api/sales` | Historial con filtros |
| `POST /api/sales` | Registrar venta individual o pack personalizado |
| `GET /api/sales/:id` | Detalle con composición y ganancia |
| `GET /api/discards` | Historial de descartes |
| `POST /api/discards` | Registrar descarte de ingrediente o vianda |
| `GET /api/dashboard?from=&to=` | Ingresos, costos, ganancia, producción, stock y pérdidas |
| `POST /api/auth/register` | Registro cerrado por invitación (crea usuario + negocio) |
| `POST /api/auth/login` | Login con email/contraseña (sesión opaca por cookie) |
| `POST /api/auth/logout` | Revoca la sesión actual |
| `GET /api/auth/me` | Usuario, negocio y expiración de la sesión actual |
| `POST /api/auth/password/request` | Solicitud de recupero (respuesta genérica anti-enumeración) |
| `POST /api/auth/password/reset` | Restablecimiento con token de un solo uso (revoca todas las sesiones) |

Reglas de API:

- Validación completa en el servidor; nunca confiar en el cliente.
- Errores en español, con `400/404/409` según corresponda y mensaje accionable.
- Operaciones multi-tabla con `env.viandas_pro_db.batch()`.
- CORS: mantener para desarrollo; revisar antes de publicar.
- No devolver datos sensibles ni stack traces.

---

## 7. UI objetivo

| Sección | Contenido |
|---|---|
| Dashboard | Ingresos, costos, ganancia, margen, viandas producidas/vendidas, stock de viandas, stock bajo, vencimientos y pérdidas del período |
| Ingredientes | Inventario, alertas, alta/edición, detalle de lotes y compras |
| Compras | Historial y alta de compra (puede vivir dentro de Ingredientes) |
| Recetas | Listado, detalle con ingredientes y costo por porción, alta/edición |
| Producción | Elegir receta y cantidad, ver faltantes, confirmar, historial |
| Ventas | Venta rápida de viandas y armado de pack personalizado, historial y detalle |
| Descartes | Alta y historial de pérdidas |
| Proveedores | **Oculto en 1.0** (el proveedor es texto libre en la compra) |
| Estadísticas | **Oculto en 1.0** (el Dashboard cubre lo básico) |
| Configuración | **Oculto en 1.0** |

Reglas de UI:

- Todo botón visible debe funcionar o no mostrarse. Sin secciones vacías ni placeholders.
- Estados de carga, vacío y error visibles y en lenguaje simple.
- Confirmación antes de acciones destructivas o que descuentan stock.
- Formularios con etiquetas asociadas, unidades explícitas y valores sugeridos.
- Responsive; usable desde celular.
- Textos y moneda en es-AR.

---

## 8. Reglas de ingeniería

1. **No programar sin autorización explícita.** Cada etapa del roadmap se aprueba antes de empezar.
2. **No modificar migraciones aplicadas** (excepto la corrección documentada de `0001`). Todo cambio de esquema es una migración nueva.
3. **No ejecutar migraciones ni tocar la base remota** sin pedido explícito. Para probar, usar base local.
4. **No instalar dependencias** sin justificarlo y aprobarlo.
5. **No commitear ni pushear** sin pedido explícito.
6. **No exponer secretos** en código, logs, reportes ni respuestas de API.
7. TypeScript estricto; `tsc --noEmit` debe pasar. Sin `any` innecesario.
8. Toda lógica de dinero, unidades y FIFO debe estar en módulos compartidos y testeada.
9. Toda escritura multi-tabla usa `batch()`. Nada de estados intermedios inconsistentes.
10. Mantener el backend en un solo Worker, pero separar rutas y acceso a datos en módulos cuando `index.ts` supere ~400 líneas.
11. Refactorizar `App.tsx` en componentes por sección antes de sumar Producción y Ventas.
12. Tests obligatorios para: conversión de unidades, consumo FIFO, costo de producción, venta con pack, descarte, dashboard.
13. Actualizar `README.md` y este archivo cuando cambie el alcance o el esquema.
14. Ante duda de producto, preguntar antes de asumir. No inventar reglas de negocio.
15. Avisar duplicados por nombre y nunca borrar físicamente registros con historial; usar baja lógica.
16. No implementar cancelación, anulación ni devolución de ventas en 1.0.

---

## 9. Roadmap MVP 1.0

| Etapa | Objetivo | Depende de | Estado |
|---|---|---|---|
| E0 | Estabilización: migraciones, tests, errores visibles, ocultar secciones inertes | — | ✅ Cerrada |
| E1 | Esquema y migración `0004`, normalización de unidades, módulos compartidos de costos/FIFO | E0 | ✅ Cerrada |
| E2 | Cierre de ingredientes y compras: edición, baja lógica, reactivación, cambio de unidad, historial y consistencia de vencidos | E1 | ✅ Cerrada (código + migraciones 0005/0006 aplicadas en local + validación manual) |
| E3 | Cierre de recetas: listado, detalle, costo por porción correcto, edición | E2 | ✅ Cerrada (validación manual y técnica aprobada) |
| E4 | Producción: validación de stock, consumo FIFO, costo real, lote de viandas | E3 | ✅ Cerrada (QA E4.4: `tsc` OK, Vitest 353/353, build OK, code review aprobado; validación manual del usuario) |
| E5 | Stock de viandas y descartes con historial y pérdidas | E4 | ✅ Cerrada (E5.1–E5.3 backend sin migración nueva, E5.2/E5.4 tests, E5.5 UI; QA: `tsc` OK, Vitest 385/385, build OK, code review aprobado con deuda baja; validación manual del usuario) |
| E6 | Ventas individuales y packs personalizados con costo snapshot y ganancia | E5 | ✅ Cerrada (E6.1/E6.3 backend sin migración nueva, E6.2/E6.4 tests, E6.5 UI `SalesSection`; QA integral: `tsc` OK, Vitest 430/430, build OK, code review aprobado con deuda baja; validación manual del usuario) |
| E7 | Dashboard real y estadísticas básicas del período | E6 | ✅ Cerrada (E7.1 backend `GET /api/dashboard` sin migración nueva, E7.2 tests, E7.3 UI `DashboardSection`; QA integral: `tsc` OK, Vitest 446/446, build OK, code review aprobado con deuda baja; validación manual del usuario) |
| E8 | Refactor de UI, QA integral, datos demo, documentación y deploy | E7 | 🔄 En curso (E8.1.1–E8.1.4 multi-tenancy/auth completadas en local; commit local `e816571` sin pushear al momento de esta actualización; falta hardening pre-producción E8.1-R1–R5 y el resto de E8) |

> **Estado de E2/E3/E4/E5/E6/E7/E8.1 (2026-12-12):** E2, E3, E4, E5, E6 y E7 cerradas con validación manual aprobada; **E8.1.1–E8.1.4 (multi-tenancy y autenticación) completadas en local** con validación manual del frontend aprobada. Migraciones `0001`–`0007` aplicadas en local y **`0007` multi-tenant aplicada y verificada solo en local** (base del proyecto y aisladas); durante estas etapas no se ejecutaron operaciones sobre D1 remoto ni despliegues y su estado no fue verificado independientemente); E5, E6 y E7 no agregaron migración y E8.1 cerró con Vitest **512/512**, QA integral en verde y code reviews aprobados con observaciones menores (deuda baja documentada). Los cambios de E8.1 están en el commit local `e816571` (sin pushear al momento de esta actualización); durante estas etapas no se ejecutaron operaciones sobre la aplicación remota ni D1 remota (su estado no fue verificado independientemente). La base local quedó vacía de datos comerciales de origen (las pruebas manuales/dev generan datos locales de desarrollo); no se recuperaron datos anteriores. Pendientes no bloqueantes: N1 (pulido UX recetas), N6 (robustez de vínculo de líneas en POST receta), N8/N9 (pulido menor de Producción), E5-B1/B2/B3/B4 y E5-N1–N5 (deuda de Descartes), E6-B1/B2/B3/B4 y E6-N1 (deuda de Ventas), E7-B1/B2/B3/B4 y E7-N1–N3 (deuda del Dashboard) y **E8.1-R1–R5 (obligatorios antes de producción: rate limiting, adopción del legacy, fallback SPA, secretos y backup/aplicación remota de `0007`)**; N10 quedó resuelto en E5.3. No avanzar a E8.1.5 sin autorización explícita.

---

## 10. Definición de terminado (por funcionalidad)

- Flujo completo probado de punta a punta con datos reales de ejemplo.
- Validaciones de servidor y mensajes de error claros.
- Sin botones muertos ni placeholders.
- Tests que cubren el camino feliz y al menos un caso borde.
- `tsc --noEmit` limpio y tests en verde.
- Funciona en desktop y celular.
- Documentación actualizada.
- Sin cambios de esquema fuera de migraciones nuevas.

---

## 11. Plataforma: Cloudflare Workers

STOP. Your knowledge of Cloudflare Workers APIs and limits may be outdated. Always retrieve current documentation before any Workers, KV, R2, D1, Durable Objects, Queues, Vectorize, AI, or Agents SDK task.

### Docs

- https://developers.cloudflare.com/workers/
- MCP: `https://docs.mcp.cloudflare.com/mcp`

For all limits and quotas, retrieve from the product's `/platform/limits/` page. eg. `/workers/platform/limits`

### Commands

| Command | Purpose |
|---------|---------|
| `npx wrangler dev` | Local development |
| `npx wrangler deploy` | Deploy to Cloudflare |
| `npx wrangler types` | Generate TypeScript types |

Run `wrangler types` after changing bindings in wrangler.jsonc.

### Local Explorer (Debugging & Inspection)

When running `npx wrangler dev`, a Local Explorer API is available for inspecting and debugging local Workers, bindings, and storage state. The API base URL is printed in the terminal when the dev server starts.

Key endpoints (relative to the dev server URL):

| Endpoint | Description |
|----------|-------------|
| `GET /cdn-cgi/local/explorer/api/local/workers` | List local Workers and their bindings |
| `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces` | List KV namespaces |
| `GET /cdn-cgi/local/explorer/api/d1/database` | List D1 databases |
| `GET /cdn-cgi/local/explorer/api/r2/buckets` | List R2 buckets |
| `GET /cdn-cgi/local/explorer/api/workers/durable_objects/namespaces` | List Durable Object namespaces |
| `GET /cdn-cgi/local/explorer/api/workflows` | List Workflows |
| `POST /cdn-cgi/local/explorer/api/local/observability/query` | Run a read-only SQL query (SELECT/WITH only) over captured request traces and console logs. Tables: `spans`, `logs` (read attributes via `json(attributes)`). Example: `curl -X POST <base>/cdn-cgi/local/explorer/api/local/observability/query -H 'Content-Type: application/json' -d '{"sql":"SELECT service, name, outcome, duration_ms FROM spans WHERE parent_id IS NULL LIMIT 20"}'` |
| `POST /cdn-cgi/local/explorer/api/local/observability/clear` | Clear all captured traces and logs |

If the routes above don't cover what you need, fetch the full OpenAPI schema (large - use only as a last resort): `GET /cdn-cgi/local/explorer/api`

Use the Local Explorer to debug issues by inspecting storage state (KV keys, D1 rows, R2 objects, DO storage), viewing Worker bindings, and querying request traces and logs captured during the dev session.

### Node.js Compatibility

https://developers.cloudflare.com/workers/runtime-apis/nodejs/

### Errors

- **Error 1102** (CPU/Memory exceeded): Retrieve limits from `/workers/platform/limits/`
- **All errors**: https://developers.cloudflare.com/workers/observability/errors/

### Product Docs

Retrieve API references and limits from:
`/kv/` · `/r2/` · `/d1/` · `/durable-objects/` · `/queues/` · `/vectorize/` · `/workers-ai/` · `/agents/`

### Best Practices (conditional)

If the application uses Durable Objects or Workflows, refer to the relevant best practices:

- Durable Objects: https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- Workflows: https://developers.cloudflare.com/workflows/build/rules-of-workflows/
