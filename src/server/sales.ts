import {
  addDaysToDate,
  isIsoDate,
  normalizeArgentinaDateTime,
  todayInArgentina,
} from "../shared/dates";
import {
  allocateFifo,
  type FifoAllocation,
  type FifoConsumption,
  type FifoStockEntry,
} from "../shared/fifo";
import { multiplyMoney, roundMoney, sumMoney } from "../shared/money";
import { json, rejectInvalidBusiness } from "./http";
import { isStockGuardError } from "./stock";
import type {
  SaleLineComponentWithRecipeRow,
  SaleLineRow,
  SaleRow,
  SaleWithLineCountRow,
} from "./types";

// Mensajes en español rioplatense. Los códigos de error internos no se exponen.
const INVALID_SALE_DATA_MESSAGE = "Revisá los datos de la venta.";
const EMPTY_LINES_MESSAGE = "Agregá al menos una vianda a la venta.";
const INVALID_LINE_MESSAGE = "Revisá los datos de cada línea de la venta.";
const INVALID_QUANTITY_MESSAGE =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const NEGATIVE_PRICE_MESSAGE = "El precio unitario no puede ser negativo.";
const DUPLICATE_VARIETY_MESSAGE =
  "La misma variedad no puede repetirse en líneas distintas de una venta. Sumá las cantidades en una sola línea.";
const CUSTOMER_NAME_TOO_LONG_MESSAGE =
  "El nombre del cliente no puede superar los 120 caracteres.";
const PAYMENT_METHOD_TOO_LONG_MESSAGE =
  "La forma de pago no puede superar los 60 caracteres.";
const CHANNEL_TOO_LONG_MESSAGE =
  "El canal de venta no puede superar los 60 caracteres.";
const NOTES_TOO_LONG_MESSAGE = "Las notas no pueden superar los 500 caracteres.";
const INVALID_SOLD_AT_MESSAGE =
  "La fecha y hora de la venta no es válida. Usá una fecha con hora.";
const MISSING_RECIPE_MESSAGE = "Una de las variedades elegidas no existe.";
const INSUFFICIENT_VIANDAS_MESSAGE =
  "No hay suficientes viandas disponibles para vender.";
const STOCK_CHANGED_MESSAGE =
  "El stock cambió mientras se registraba la venta. Revisá el stock e intentá de nuevo.";
const SAVE_SALE_ERROR_MESSAGE = "No se pudo registrar la venta.";
const MISSING_SALE_MESSAGE = "La venta no existe.";
const METHOD_NOT_ALLOWED_MESSAGE = "Método no permitido.";
const INVALID_FILTER_DATE_MESSAGE =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_DATE_RANGE_MESSAGE =
  "La fecha desde no puede ser posterior a la fecha hasta.";
const LIST_SALES_ERROR_MESSAGE = "No se pudieron consultar las ventas.";
const GET_SALE_ERROR_MESSAGE = "No se pudo consultar la venta.";

/** Límites de texto libre de la venta (§4.6). */
const CUSTOMER_NAME_MAX_LENGTH = 120;
const PAYMENT_METHOD_MAX_LENGTH = 60;
const CHANNEL_MAX_LENGTH = 60;
const NOTES_MAX_LENGTH = 500;
/** Descripción opcional de una línea de pack (contrato E6.3). */
const PACK_DESCRIPTION_MAX_LENGTH = 200;

/** Variedad de un pack, ya agrupada, expresada por pack. */
type PackComponentInput = {
  recipeId: number;
  quantityPerPack: number;
};

/**
 * Línea de venta ya validada. Una vianda referencia una receta y una cantidad;
 * un pack referencia la cantidad de packs y su composición agrupada por variedad
 * (D-E6-6: el mismo `recipeId` repetido se suma en una sola variedad).
 */
type SaleLineInput =
  | {
      kind: "vianda";
      recipeId: number;
      quantity: number;
      unitPrice: number;
    }
  | {
      kind: "pack";
      quantity: number;
      unitPrice: number;
      description: string | null;
      components: PackComponentInput[];
    };

type ParsedSaleInput = {
  /** Timestamp ISO UTC ya normalizado. */
  soldAt: string;
  customerName: string | null;
  paymentMethod: string | null;
  channel: string | null;
  notes: string | null;
  lines: SaleLineInput[];
};

type ParsedSale =
  | { ok: true; value: ParsedSaleInput }
  | { ok: false; response: Response };

/**
 * Producción reducida a lo que necesita la venta de viandas: cuánto queda, a qué
 * costo unitario snapshot, cuándo se produjo y cuándo vence (orden FIFO).
 */
type ProductionForSaleRow = {
  id: number;
  recipe_id: number;
  remaining_portions: number;
  cost_per_portion: number;
  produced_at: string;
  expiration_date: string;
};

/** Faltante de stock de una variedad, tal como se informa en el 409. */
type MissingViandaDetail = {
  recipeId: number;
  recipeName: string;
  requested: number;
  available: number;
  missing: number;
};

/**
 * Componente calculado en memoria antes de escribir. `consumedQuantity` son las
 * porciones enteras consumidas de esa producción; `quantity` es la proporción de
 * la línea que representa, sin redondear (contrato E6.0). En una línea de pack la
 * proporción queda expresada por pack (contrato E6.3).
 */
type SaleComponentPlan = {
  productionId: number;
  recipeId: number;
  recipeName: string;
  consumedQuantity: number;
  quantity: number;
  unitCost: number;
  totalCost: number;
};

/** Línea de venta calculada en memoria antes de escribir. */
type SaleLinePlan = {
  kind: "vianda" | "pack";
  description: string | null;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  totalCost: number;
  components: SaleComponentPlan[];
};

const INSERT_SALE = `INSERT INTO sales
      (sold_at, customer_name, payment_method, channel, notes,
       total_amount, total_cost, business_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id`;

/**
 * La línea se vincula con `MAX(id)` de `sales`: la cabecera se insertó en el
 * mismo batch y `sales.id` es AUTOINCREMENT (nunca reutiliza ids), así que es la
 * fila más alta de la tabla. Mismo criterio que `NEW_PRODUCTION_ID` (E4.2).
 */
const INSERT_SALE_LINE = `INSERT INTO sale_lines
      (sale_id, kind, description, quantity, unit_price, total_price, total_cost, business_id)
    VALUES ((SELECT MAX(id) FROM sales), ?, ?, ?, ?, ?, ?, ?)
    RETURNING id`;

/**
 * El componente se vincula con `MAX(id)` de `sale_lines`: la línea anterior se
 * insertó en el mismo batch y es la última fila de la tabla en ese momento.
 */
const INSERT_SALE_LINE_COMPONENT = `INSERT INTO sale_line_components
      (sale_line_id, production_id, quantity, unit_cost, total_cost, business_id)
    VALUES ((SELECT MAX(id) FROM sale_lines), ?, ?, ?, ?, ?)`;

/**
 * Respaldo intra-batch del id de la venta: se lee la fila ya escrita dentro de
 * la misma transacción, antes del commit, así que ninguna otra escritura puede
 * intercalarse (D1 serializa el batch).
 */
const SELECT_LAST_SALE_ID = "SELECT id FROM sales ORDER BY id DESC LIMIT 1";

/**
 * Descuento condicional de porciones del lote de viandas. La guarda
 * `remaining_portions >= ?2` evita dejar stock negativo; el `ELSE` con JSON
 * inválido aborta el batch completo si el stock cambió entre la lectura y la
 * escritura (mismo patrón que producción y descartes).
 */
const DECREMENT_PRODUCTION_STOCK = `UPDATE productions
    SET remaining_portions = CASE
          WHEN remaining_portions >= ?2
            THEN ROUND(remaining_portions - ?2, 3)
          ELSE json_extract('not-json', '$')
        END
  WHERE id = ?1 AND business_id = ?3`;

const SALE_LIST_SELECT = `SELECT
    s.id AS id,
    s.sold_at AS sold_at,
    s.customer_name AS customer_name,
    s.payment_method AS payment_method,
    s.channel AS channel,
    s.notes AS notes,
    s.total_amount AS total_amount,
    s.total_cost AS total_cost,
    s.created_at AS created_at,
    (SELECT COUNT(*)
       FROM sale_lines AS sl
      WHERE sl.sale_id = s.id AND sl.business_id = s.business_id) AS lines_count
  FROM sales AS s`;

/**
 * Lee el cuerpo de la venta sin convertir un JSON mal formado en un 500.
 * Devuelve `null`; `parseSaleRequest` lo traduce a un 400 accionable.
 */
async function readSaleBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/**
 * Normaliza un texto opcional de la venta: ausente o `null` quedan en `null`,
 * los espacios se recortan y una cadena vacía también pasa a `null`. Un valor
 * que no es string o que supera el límite se rechaza con el mensaje indicado
 * (mismo criterio que el contrato E6.1).
 */
function parseOptionalText(
  value: unknown,
  maxLength: number,
  tooLongMessage: string
): { ok: true; value: string | null } | { ok: false; response: Response } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== "string") {
    return { ok: false, response: json({ error: tooLongMessage }, 400) };
  }

  const trimmed = value.trim();

  if (trimmed.length > maxLength) {
    return { ok: false, response: json({ error: tooLongMessage }, 400) };
  }

  return { ok: true, value: trimmed === "" ? null : trimmed };
}

/**
 * Valida y agrupa la composición de un pack (D-E6-6): cada componente debe ser
 * `{ recipeId, quantity }` con enteros > 0 y la misma receta repetida se suma en
 * una sola variedad. Devuelve `null` si la forma es inválida.
 */
function parsePackComponents(value: unknown): PackComponentInput[] | null {
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }

  const quantitiesByRecipe = new Map<number, number>();

  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return null;
    }

    const component = entry as Record<string, unknown>;
    const recipeId = component.recipeId;

    if (
      typeof recipeId !== "number" ||
      !Number.isInteger(recipeId) ||
      recipeId <= 0
    ) {
      return null;
    }

    const quantity = component.quantity;

    if (
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      return null;
    }

    quantitiesByRecipe.set(
      recipeId,
      (quantitiesByRecipe.get(recipeId) ?? 0) + quantity
    );
  }

  return [...quantitiesByRecipe].map(([recipeId, quantityPerPack]) => ({
    recipeId,
    quantityPerPack,
  }));
}

/**
 * Valida la forma de una línea de pack (E6.3). Cualquier dato inválido responde
 * con el mensaje genérico de línea inválida de E6.1, incluido el pack con forma
 * de vianda (sin `components`) que la suite de E6.2 ya cubre.
 */
function parsePackLine(line: Record<string, unknown>): SaleLineInput | null {
  const quantity = line.quantity;

  if (
    typeof quantity !== "number" ||
    !Number.isInteger(quantity) ||
    quantity <= 0
  ) {
    return null;
  }

  const unitPrice = line.unitPrice;

  if (
    typeof unitPrice !== "number" ||
    !Number.isFinite(unitPrice) ||
    unitPrice < 0
  ) {
    return null;
  }

  const rawDescription = line.description;

  if (
    rawDescription !== undefined &&
    rawDescription !== null &&
    typeof rawDescription !== "string"
  ) {
    return null;
  }

  const trimmedDescription =
    typeof rawDescription === "string" ? rawDescription.trim() : "";

  if (trimmedDescription.length > PACK_DESCRIPTION_MAX_LENGTH) {
    return null;
  }

  const components = parsePackComponents(line.components);

  if (components === null) {
    return null;
  }

  return {
    kind: "pack",
    quantity,
    unitPrice,
    description: trimmedDescription === "" ? null : trimmedDescription,
    components,
  };
}

/**
 * Valida la forma del alta de venta sin tocar la base de datos, en el orden
 * fijado por el contrato E6.1: forma del cuerpo, líneas, duplicados de variedad,
 * campos opcionales y fecha. La existencia de las recetas, el stock y los costos
 * los resuelve el alta.
 */
function parseSaleRequest(data: unknown): ParsedSale {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return {
      ok: false,
      response: json({ error: INVALID_SALE_DATA_MESSAGE }, 400),
    };
  }

  const raw = data as Record<string, unknown>;

  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    return {
      ok: false,
      response: json({ error: EMPTY_LINES_MESSAGE }, 400),
    };
  }

  const lines: SaleLineInput[] = [];

  for (const entry of raw.lines) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        response: json({ error: INVALID_LINE_MESSAGE }, 400),
      };
    }

    const line = entry as Record<string, unknown>;

    // E6.3: solo se admiten viandas y packs; cualquier otro `kind` es inválido.
    if (line.kind === "pack") {
      const pack = parsePackLine(line);

      if (pack === null) {
        return {
          ok: false,
          response: json({ error: INVALID_LINE_MESSAGE }, 400),
        };
      }

      lines.push(pack);
      continue;
    }

    if (line.kind !== "vianda") {
      return {
        ok: false,
        response: json({ error: INVALID_LINE_MESSAGE }, 400),
      };
    }

    const recipeId = line.recipeId;

    if (
      typeof recipeId !== "number" ||
      !Number.isInteger(recipeId) ||
      recipeId <= 0
    ) {
      return {
        ok: false,
        response: json({ error: INVALID_LINE_MESSAGE }, 400),
      };
    }

    const quantity = line.quantity;

    if (
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      return {
        ok: false,
        response: json({ error: INVALID_QUANTITY_MESSAGE }, 400),
      };
    }

    const unitPrice = line.unitPrice;

    if (typeof unitPrice !== "number" || !Number.isFinite(unitPrice)) {
      return {
        ok: false,
        response: json({ error: INVALID_LINE_MESSAGE }, 400),
      };
    }

    // Precio 0 permitido (D-E6-1): una vianda de cortesía no es un dato inválido.
    if (unitPrice < 0) {
      return {
        ok: false,
        response: json({ error: NEGATIVE_PRICE_MESSAGE }, 400),
      };
    }

    lines.push({ kind: "vianda", recipeId, quantity, unitPrice });
  }

  // D-E6-6: una variedad por venta, ya sea vianda o componente de pack. Se valida
  // después de la forma de todas las líneas para no mezclar errores de datos con
  // el de duplicado.
  const seenRecipeIds = new Set<number>();

  for (const line of lines) {
    const recipeIds =
      line.kind === "vianda"
        ? [line.recipeId]
        : line.components.map((component) => component.recipeId);

    for (const recipeId of recipeIds) {
      if (seenRecipeIds.has(recipeId)) {
        return {
          ok: false,
          response: json({ error: DUPLICATE_VARIETY_MESSAGE }, 400),
        };
      }

      seenRecipeIds.add(recipeId);
    }
  }

  const customerName = parseOptionalText(
    raw.customerName,
    CUSTOMER_NAME_MAX_LENGTH,
    CUSTOMER_NAME_TOO_LONG_MESSAGE
  );

  if (!customerName.ok) {
    return customerName;
  }

  const paymentMethod = parseOptionalText(
    raw.paymentMethod,
    PAYMENT_METHOD_MAX_LENGTH,
    PAYMENT_METHOD_TOO_LONG_MESSAGE
  );

  if (!paymentMethod.ok) {
    return paymentMethod;
  }

  const channel = parseOptionalText(
    raw.channel,
    CHANNEL_MAX_LENGTH,
    CHANNEL_TOO_LONG_MESSAGE
  );

  if (!channel.ok) {
    return channel;
  }

  const notes = parseOptionalText(
    raw.notes,
    NOTES_MAX_LENGTH,
    NOTES_TOO_LONG_MESSAGE
  );

  if (!notes.ok) {
    return notes;
  }

  let soldAt: string;

  if (
    raw.soldAt === undefined ||
    raw.soldAt === null ||
    raw.soldAt === ""
  ) {
    soldAt = new Date().toISOString();
  } else {
    const normalized = normalizeArgentinaDateTime(raw.soldAt);

    if (normalized === null) {
      return {
        ok: false,
        response: json({ error: INVALID_SOLD_AT_MESSAGE }, 400),
      };
    }

    soldAt = normalized;
  }

  return {
    ok: true,
    value: {
      soldAt,
      customerName: customerName.value,
      paymentMethod: paymentMethod.value,
      channel: channel.value,
      notes: notes.value,
      lines,
    },
  };
}

/**
 * Lee el id de una fila devuelta por `INSERT ... RETURNING id` dentro de un
 * `batch()`. Primer eslabón de la cadena de recuperación del id (E6.1).
 */
function resolveReturnedId(result: D1Result | undefined): number | null {
  const row = result?.results?.[0] as { id?: unknown } | undefined;
  const id = row?.id;

  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Último eslabón de la cadena: `meta.last_row_id` del INSERT de la cabecera.
 * Se usa solo si fallaron `RETURNING` y el SELECT final intra-batch.
 */
function resolveLastRowId(result: D1Result | undefined): number | null {
  const id = result?.meta?.last_row_id;

  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Construye los componentes de una variedad asignada por FIFO. En una línea de
 * vianda la proporción es por vianda; en una de pack queda expresada por pack
 * (contrato E6.3). El costo total usa la cantidad consumida real, no la
 * proporción.
 */
function buildSaleComponents(
  consumed: readonly FifoConsumption[],
  lineQuantity: number,
  recipeId: number,
  recipeNames: Map<number, string>
): SaleComponentPlan[] {
  const recipeName = recipeNames.get(recipeId) ?? "";

  return consumed.map((item) => {
    const unitCost = roundMoney(item.unitCost);

    return {
      productionId: item.refId,
      recipeId,
      recipeName,
      consumedQuantity: item.quantity,
      // Proporción de la línea que aporta esta producción, sin redondear (E6.0).
      quantity: item.quantity / lineQuantity,
      unitCost,
      totalCost: multiplyMoney(item.quantity, unitCost),
    };
  });
}

/**
 * Calcula el plan de consumo FIFO para todas las líneas. La demanda se agrega
 * por variedad en un solo mapa (viandas + packs, D-E6-6) y cada variedad se
 * asigna una única vez; si falta stock, devuelve los faltantes de todas las
 * variedades juntos. No escribe: separa el cálculo (que puede rechazar con 409)
 * de la escritura atómica.
 */
function planSaleLines(
  lines: readonly SaleLineInput[],
  entriesByRecipe: Map<number, FifoStockEntry[]>,
  recipeNames: Map<number, string>,
  today: string
): {
  plans: SaleLinePlan[];
  missing: MissingViandaDetail[];
  productionConsumption: Map<number, number>;
} {
  const productionConsumption = new Map<number, number>();

  // Demanda total por variedad: viandas sueltas + composition de cada pack.
  const demandByRecipe = new Map<number, number>();

  for (const line of lines) {
    if (line.kind === "vianda") {
      demandByRecipe.set(
        line.recipeId,
        (demandByRecipe.get(line.recipeId) ?? 0) + line.quantity
      );
      continue;
    }

    for (const component of line.components) {
      demandByRecipe.set(
        component.recipeId,
        (demandByRecipe.get(component.recipeId) ?? 0) +
          line.quantity * component.quantityPerPack
      );
    }
  }

  // Una asignación por variedad: la regla de no-repetición garantiza que todas
  // las porciones de esa variedad pertenecen a una sola línea de la venta.
  const allocations = new Map<number, FifoAllocation>();
  const missing: MissingViandaDetail[] = [];

  for (const [recipeId, demand] of demandByRecipe) {
    const entries = entriesByRecipe.get(recipeId) ?? [];
    const allocation = allocateFifo(entries, demand, today);

    allocations.set(recipeId, allocation);

    if (!allocation.ok) {
      missing.push({
        recipeId,
        recipeName: recipeNames.get(recipeId) ?? "",
        // `requested` es la demanda total agregada de esa variedad en la venta.
        requested: demand,
        available: allocation.available,
        missing: allocation.missing,
      });
    }
  }

  if (missing.length > 0) {
    return { plans: [], missing, productionConsumption };
  }

  const plans: SaleLinePlan[] = [];

  for (const line of lines) {
    const unitPrice = roundMoney(line.unitPrice);
    const totalPrice = multiplyMoney(line.quantity, unitPrice);
    const components: SaleComponentPlan[] = [];

    if (line.kind === "vianda") {
      const allocation = allocations.get(line.recipeId);

      if (allocation !== undefined && allocation.ok) {
        components.push(
          ...buildSaleComponents(
            allocation.consumed,
            line.quantity,
            line.recipeId,
            recipeNames
          )
        );
      }
    } else {
      for (const component of line.components) {
        const allocation = allocations.get(component.recipeId);

        if (allocation === undefined || !allocation.ok) {
          continue;
        }

        components.push(
          ...buildSaleComponents(
            allocation.consumed,
            line.quantity,
            component.recipeId,
            recipeNames
          )
        );
      }
    }

    // Consumos agregados por producción para los UPDATE con guarda. Una venta
    // mixta no repite variedad, pero se agrega igual como en E6.1.
    for (const component of components) {
      productionConsumption.set(
        component.productionId,
        (productionConsumption.get(component.productionId) ?? 0) +
          component.consumedQuantity
      );
    }

    plans.push({
      kind: line.kind,
      description: line.kind === "pack" ? line.description : null,
      quantity: line.quantity,
      unitPrice,
      totalPrice,
      totalCost: sumMoney(components.map((component) => component.totalCost)),
      components,
    });
  }

  return { plans, missing, productionConsumption };
}

/**
 * Alta de venta (E6.1 viandas, E6.3 packs): valida forma, recetas y stock
 * disponible, agrega la demanda por variedad, asigna las producciones por FIFO
 * (excluyendo vencidas) y escribe la cabecera, las líneas, los componentes y los
 * descuentos de stock en un único `batch()` transaccional. Si falta stock no se
 * escribe nada; si el stock cambia entre la lectura y la escritura, la guarda
 * aborta el batch y se responde 409.
 */
async function createSale(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const data = await readSaleBody(request);
  const parsed = parseSaleRequest(data);

  if (!parsed.ok) {
    return parsed.response;
  }

  const input = parsed.value;

  try {
    // Todas las variedades de la venta: viandas sueltas y composición de packs.
    const recipeIdSet = new Set<number>();

    for (const line of input.lines) {
      if (line.kind === "vianda") {
        recipeIdSet.add(line.recipeId);
        continue;
      }

      for (const component of line.components) {
        recipeIdSet.add(component.recipeId);
      }
    }

    const recipeIds = [...recipeIdSet];
    const placeholders = recipeIds.map(() => "?").join(", ");

    const recipesResult = await env.viandas_pro_db
      .prepare(
        `SELECT id, name FROM recipes
          WHERE business_id = ? AND id IN (${placeholders})`
      )
      .bind(businessId, ...recipeIds)
      .all<{ id: number; name: string }>();

    const recipeNames = new Map(
      recipesResult.results.map((row) => [row.id, row.name])
    );

    for (const recipeId of recipeIds) {
      if (!recipeNames.has(recipeId)) {
        return json({ error: MISSING_RECIPE_MESSAGE }, 404);
      }
    }

    const today = todayInArgentina();

    // Incluye recetas inactivas a propósito (D-E6-3): una vianda ya producida se
    // puede vender aunque la receta se haya dado de baja después. Las vencidas
    // quedan excluidas: vencen al finalizar el día, así que "vence hoy" sirve.
    const productionsResult = await env.viandas_pro_db
      .prepare(
        `SELECT p.id AS id,
                p.recipe_id AS recipe_id,
                p.remaining_portions AS remaining_portions,
                p.cost_per_portion AS cost_per_portion,
                p.produced_at AS produced_at,
                p.expiration_date AS expiration_date
           FROM productions AS p
          WHERE p.business_id = ?
            AND p.remaining_portions > 0
            AND p.expiration_date >= ?
            AND p.recipe_id IN (${placeholders})
          ORDER BY p.produced_at ASC, p.id ASC`
      )
      .bind(businessId, today, ...recipeIds)
      .all<ProductionForSaleRow>();

    const entriesByRecipe = new Map<number, FifoStockEntry[]>();

    for (const production of productionsResult.results) {
      const bucket = entriesByRecipe.get(production.recipe_id) ?? [];
      bucket.push({
        refId: production.id,
        remaining: production.remaining_portions,
        unitCost: production.cost_per_portion,
        sortDate: production.produced_at,
        expirationDate: production.expiration_date,
      });
      entriesByRecipe.set(production.recipe_id, bucket);
    }

    const { plans, missing, productionConsumption } = planSaleLines(
      input.lines,
      entriesByRecipe,
      recipeNames,
      today
    );

    if (missing.length > 0) {
      return json(
        { error: INSUFFICIENT_VIANDAS_MESSAGE, details: missing },
        409
      );
    }

    const totalAmount = sumMoney(plans.map((plan) => plan.totalPrice));
    const totalCost = sumMoney(plans.map((plan) => plan.totalCost));

    const statements: D1PreparedStatement[] = [
      env.viandas_pro_db
        .prepare(INSERT_SALE)
        .bind(
          input.soldAt,
          input.customerName,
          input.paymentMethod,
          input.channel,
          input.notes,
          totalAmount,
          totalCost,
          businessId
        ),
    ];
    const lineStatementIndexes: number[] = [];

    // Orden del contrato: línea y sus componentes intercalados, cada componente
    // vinculado a la línea recién insertada por `MAX(id)`.
    for (const plan of plans) {
      lineStatementIndexes.push(statements.length);
      statements.push(
        env.viandas_pro_db
          .prepare(INSERT_SALE_LINE)
          .bind(
            plan.kind,
            plan.description,
            plan.quantity,
            plan.unitPrice,
            plan.totalPrice,
            plan.totalCost,
            businessId
          )
      );

      for (const component of plan.components) {
        statements.push(
          env.viandas_pro_db
            .prepare(INSERT_SALE_LINE_COMPONENT)
            .bind(
              component.productionId,
              component.quantity,
              component.unitCost,
              component.totalCost,
              businessId
            )
        );
      }
    }

    const lastSaleIdStatementIndex = statements.length;
    statements.push(env.viandas_pro_db.prepare(SELECT_LAST_SALE_ID));

    for (const [productionId, quantity] of productionConsumption) {
      statements.push(
        env.viandas_pro_db
          .prepare(DECREMENT_PRODUCTION_STOCK)
          .bind(productionId, quantity, businessId)
      );
    }

    let batchResults: D1Result[];

    try {
      batchResults = await env.viandas_pro_db.batch(statements);
    } catch (error) {
      if (isStockGuardError(error)) {
        return json({ error: STOCK_CHANGED_MESSAGE }, 409);
      }

      throw error;
    }

    // Cadena de recuperación del id: RETURNING por índice de statement -> SELECT
    // final intra-batch -> meta.last_row_id. Nunca se responde 500 si el batch
    // se confirmó: en el peor caso se responde 201 con id null y se loguea.
    const saleId =
      resolveReturnedId(batchResults[0]) ??
      resolveReturnedId(batchResults[lastSaleIdStatementIndex]) ??
      resolveLastRowId(batchResults[0]);
    const lineIds = lineStatementIndexes.map((index) =>
      resolveReturnedId(batchResults[index])
    );

    if (saleId === null) {
      console.error(
        "La venta se guardó pero no se pudo leer su id. Totales y líneas:",
        { soldAt: input.soldAt, totalAmount, totalCost, plans }
      );
    }

    return json(
      {
        message: "Venta registrada correctamente.",
        sale: {
          id: saleId,
          soldAt: input.soldAt,
          customerName: input.customerName,
          paymentMethod: input.paymentMethod,
          channel: input.channel,
          notes: input.notes,
          totalAmount,
          totalCost,
          gain: roundMoney(totalAmount - totalCost),
          lines: plans.map((plan, index) => ({
            id: lineIds[index] ?? null,
            kind: plan.kind,
            description: plan.description,
            quantity: plan.quantity,
            unitPrice: plan.unitPrice,
            totalPrice: plan.totalPrice,
            totalCost: plan.totalCost,
            components: plan.components.map((component) => ({
              productionId: component.productionId,
              recipeId: component.recipeId,
              recipeName: component.recipeName,
              quantity: component.quantity,
              unitCost: component.unitCost,
              totalCost: component.totalCost,
            })),
          })),
        },
      },
      201
    );
  } catch (error) {
    console.error("Error al registrar la venta:", error);
    return json({ error: SAVE_SALE_ERROR_MESSAGE }, 500);
  }
}

/**
 * Historial de ventas, de la más reciente a la más antigua. Filtros opcionales
 * por rango de días argentinos (inclusivo). Los valores siempre se pasan como
 * parámetros, nunca interpolados en el SQL.
 */
async function listSales(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const url = new URL(request.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");

  if (from !== null && !isIsoDate(from)) {
    return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
  }

  if (to !== null && !isIsoDate(to)) {
    return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
  }

  if (from !== null && to !== null && from > to) {
    return json({ error: INVALID_DATE_RANGE_MESSAGE }, 400);
  }

  // El negocio es la condición base del listado; los filtros de fecha se suman
  // después en el mismo orden en que se bindean.
  const conditions: string[] = ["s.business_id = ?"];
  const bindings: Array<string | number> = [businessId];

  if (from !== null) {
    // Medianoche argentina del día "desde", como instante UTC.
    const start = normalizeArgentinaDateTime(`${from}T00:00`);

    if (start === null) {
      return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
    }

    conditions.push("s.sold_at >= ?");
    bindings.push(start);
  }

  if (to !== null) {
    // Hasta el final del día "hasta": medianoche argentina del día siguiente.
    const end = normalizeArgentinaDateTime(`${addDaysToDate(to, 1)}T00:00`);

    if (end === null) {
      return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
    }

    conditions.push("s.sold_at < ?");
    bindings.push(end);
  }

  const where = ` WHERE ${conditions.join(" AND ")}`;

  try {
    const { results } = await env.viandas_pro_db
      .prepare(`${SALE_LIST_SELECT}${where} ORDER BY s.sold_at DESC, s.id DESC`)
      .bind(...bindings)
      .all<SaleWithLineCountRow>();

    return json(
      results.map((row) => ({
        id: row.id,
        soldAt: row.sold_at,
        customerName: row.customer_name,
        paymentMethod: row.payment_method,
        channel: row.channel,
        notes: row.notes,
        totalAmount: row.total_amount,
        totalCost: row.total_cost,
        gain: roundMoney(row.total_amount - row.total_cost),
        linesCount: row.lines_count,
      }))
    );
  } catch (error) {
    console.error("Error al consultar las ventas:", error);
    return json({ error: LIST_SALES_ERROR_MESSAGE }, 500);
  }
}

/**
 * Detalle de una venta con sus líneas y componentes, en la misma forma que el
 * `sale` del alta. La receta de cada componente se resuelve por join a través de
 * la producción, así que una venta histórica sigue mostrando el nombre aunque la
 * receta se haya dado de baja.
 */
async function getSale(
  env: Env,
  businessId: number,
  saleId: number
): Promise<Response> {
  try {
    const sale = await env.viandas_pro_db
      .prepare("SELECT * FROM sales WHERE id = ? AND business_id = ?")
      .bind(saleId, businessId)
      .first<SaleRow>();

    if (!sale) {
      return json({ error: MISSING_SALE_MESSAGE }, 404);
    }

    const linesResult = await env.viandas_pro_db
      .prepare(
        "SELECT * FROM sale_lines WHERE sale_id = ? AND business_id = ? ORDER BY id ASC"
      )
      .bind(saleId, businessId)
      .all<SaleLineRow>();

    const lines = linesResult.results;
    const componentsByLine = new Map<number, SaleLineComponentWithRecipeRow[]>();

    if (lines.length > 0) {
      const placeholders = lines.map(() => "?").join(", ");
      const componentsResult = await env.viandas_pro_db
        .prepare(
          `SELECT c.id AS id,
                  c.sale_line_id AS sale_line_id,
                  c.production_id AS production_id,
                  c.quantity AS quantity,
                  c.unit_cost AS unit_cost,
                  c.total_cost AS total_cost,
                  p.recipe_id AS recipe_id,
                  r.name AS recipe_name
             FROM sale_line_components AS c
             JOIN productions AS p
               ON p.id = c.production_id AND p.business_id = c.business_id
             JOIN recipes AS r
               ON r.id = p.recipe_id AND r.business_id = p.business_id
            WHERE c.business_id = ?
              AND c.sale_line_id IN (${placeholders})
            ORDER BY c.sale_line_id ASC, c.id ASC`
        )
        .bind(businessId, ...lines.map((line) => line.id))
        .all<SaleLineComponentWithRecipeRow>();

      for (const component of componentsResult.results) {
        const bucket = componentsByLine.get(component.sale_line_id) ?? [];
        bucket.push(component);
        componentsByLine.set(component.sale_line_id, bucket);
      }
    }

    return json({
      id: sale.id,
      soldAt: sale.sold_at,
      customerName: sale.customer_name,
      paymentMethod: sale.payment_method,
      channel: sale.channel,
      notes: sale.notes,
      totalAmount: sale.total_amount,
      totalCost: sale.total_cost,
      gain: roundMoney(sale.total_amount - sale.total_cost),
      lines: lines.map((line) => ({
        id: line.id,
        kind: line.kind,
        description: line.description,
        quantity: line.quantity,
        unitPrice: line.unit_price,
        totalPrice: line.total_price,
        totalCost: line.total_cost,
        components: (componentsByLine.get(line.id) ?? []).map((component) => ({
          productionId: component.production_id,
          recipeId: component.recipe_id,
          recipeName: component.recipe_name,
          quantity: component.quantity,
          unitCost: component.unit_cost,
          totalCost: component.total_cost,
        })),
      })),
    });
  } catch (error) {
    console.error("Error al consultar la venta:", error);
    return json({ error: GET_SALE_ERROR_MESSAGE }, 500);
  }
}

/**
 * Ventas (§3.6, E6.1/E6.3): POST registra una venta de viandas y packs y
 * descuenta stock; GET lista el historial con filtros. PUT/DELETE/PATCH no se
 * admiten: en 1.0 la venta no se edita ni se anula (§3.6, §4.8).
 */
export async function handleSales(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (request.method === "POST") {
    return createSale(request, env, businessId);
  }

  if (request.method === "GET") {
    return listSales(request, env, businessId);
  }

  return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
}

/**
 * Detalle de una venta. Solo GET; el resto de los métodos responde 405 porque la
 * venta es inmutable en 1.0.
 */
export async function handleSale(
  request: Request,
  env: Env,
  businessId: number,
  saleId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (request.method !== "GET") {
    return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  return getSale(env, businessId, saleId);
}
