import {
  computeProductionCost,
  requiredIngredientQuantity,
} from "../shared/costs";
import {
  APP_TIME_ZONE,
  addDaysToDate,
  isIsoDate,
  isIsoTimestamp,
  todayInArgentina,
} from "../shared/dates";
import {
  allocateFifo,
  type FifoConsumption,
  type FifoStockEntry,
} from "../shared/fifo";
import { multiplyMoney } from "../shared/money";
import { inactiveIngredientProductionMessage } from "./errors";
import { json } from "./http";
import type {
  ProductionLotRow,
  ProductionWithRecipeRow,
  RecipeIngredientProductionRow,
  RecipeRow,
} from "./types";

// Mensajes en español rioplatense. Los códigos de error internos no se exponen.
const INVALID_PRODUCTION_DATA_MESSAGE = "Revisá los datos de la producción.";
const INVALID_RECIPE_ID_MESSAGE = "ID de receta inválido.";
const INVALID_PORTIONS_MESSAGE =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const INVALID_SHELF_LIFE_MESSAGE =
  "La vida útil tiene que ser un número entero de días mayor a cero.";
const INVALID_PRODUCED_AT_MESSAGE =
  "La fecha y hora de producción no es válida. Usá una fecha con hora.";
const METHOD_NOT_ALLOWED_MESSAGE = "Método no permitido.";
const MISSING_RECIPE_MESSAGE = "La receta no existe.";
const INACTIVE_RECIPE_MESSAGE =
  "La receta está desactivada. Reactivala antes de registrar una producción.";
const INVALID_RECIPE_PORTIONS_MESSAGE =
  "La receta no tiene una cantidad de porciones válida. Editala antes de producir.";
const EMPTY_RECIPE_MESSAGE =
  "La receta no tiene ingredientes. Editala antes de producir.";
const INVALID_RECIPE_INGREDIENTS_MESSAGE =
  "La receta tiene cantidades de ingredientes inválidas. Editala antes de producir.";
const MISSING_RECIPE_INGREDIENT_MESSAGE =
  "Uno de los ingredientes de la receta no existe.";
const INSUFFICIENT_STOCK_MESSAGE =
  "No hay stock suficiente para registrar la producción.";
const STOCK_CHANGED_MESSAGE =
  "El stock cambió mientras se registraba la producción. Revisá el stock e intentá de nuevo.";
const SAVE_PRODUCTION_ERROR_MESSAGE = "No se pudo registrar la producción.";

/**
 * Vida útil por defecto (§3.2) si la receta no trae un valor válido. El esquema
 * la define con DEFAULT 5, así que este respaldo solo cubre datos históricos
 * inconsistentes y evita inventar un número distinto en cada producción.
 */
const FALLBACK_SHELF_LIFE_DAYS = 5;

/**
 * `datetime-local` de un `<input type="datetime-local">`: fecha y hora sin
 * zona. Se interpreta como hora local de Argentina, que es lo que envía la UI.
 * Se toleran segundos y fracciones opcionales (`14:35`, `14:35:00`,
 * `14:35:00.000`) porque algunos navegadores los incluyen.
 */
const LOCAL_DATETIME_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/;

const ARGENTINA_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/**
 * Desfase de Argentina (en minutos) para un instante concreto. Se calcula con
 * Intl en vez de hardcodear -3 para que siga siendo correcto si la zona cambia
 * (histórico o futuro).
 */
function argentinaOffsetMinutes(instant: Date): number {
  const parts: Record<string, string> = {};

  for (const part of ARGENTINA_FORMATTER.formatToParts(instant)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }

  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  // Intl no expone milisegundos: se comparan segundos completos.
  const instantSeconds = Math.floor(instant.getTime() / 1000) * 1000;

  return Math.round((asUtc - instantSeconds) / 60000);
}

/**
 * Normaliza la fecha/hora de producción a un timestamp ISO 8601 UTC (`...Z`),
 * que es como se guarda en `productions.produced_at` (contrato E4.0).
 *
 * Acepta:
 *  - un timestamp ISO 8601 con zona explícita (`Z` o `±HH:MM`), que se
 *    convierte al mismo instante en UTC;
 *  - una fecha/hora local sin zona (`YYYY-MM-DDTHH:mm[:ss]`), que se interpreta
 *    como hora de Argentina.
 *
 * Devuelve `null` si el valor no es una fecha/hora válida; el llamador decide
 * el mensaje.
 */
export function normalizeProducedAt(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const input = value.trim();

  if (isIsoTimestamp(input)) {
    const instant = new Date(input);

    return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
  }

  const match = LOCAL_DATETIME_PATTERN.exec(input);

  if (!match) {
    return null;
  }

  const [, datePart, rawHours, rawMinutes, rawSeconds] = match;

  if (!isIsoDate(datePart)) {
    return null;
  }

  const hours = Number(rawHours);
  const minutes = Number(rawMinutes);
  const seconds = rawSeconds === undefined ? 0 : Number(rawSeconds);

  if (hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }

  const [year, month, day] = datePart.split("-").map(Number);
  const wallTimeAsUtc = Date.UTC(year, month - 1, day, hours, minutes, seconds);

  // Dos pasadas: el desfase depende del instante, y el instante depende del
  // desfase. La primera estimación alcanza salvo justo en un cambio de hora;
  // la segunda corrige ese caso.
  const firstGuess = new Date(
    wallTimeAsUtc - argentinaOffsetMinutes(new Date(wallTimeAsUtc)) * 60000
  );
  const corrected = new Date(
    wallTimeAsUtc - argentinaOffsetMinutes(firstGuess) * 60000
  );

  return corrected.toISOString();
}

/**
 * Calcula el vencimiento de la producción: fecha local argentina del instante
 * de producción + días de vida útil, como fecha `YYYY-MM-DD` (contrato E4.0).
 * Vence al finalizar ese día (D4), así que ese mismo día todavía es vendible.
 */
export function computeExpirationDate(
  producedAtUtc: string,
  shelfLifeDays: number
): string {
  if (!isIsoTimestamp(producedAtUtc)) {
    throw new RangeError(INVALID_PRODUCED_AT_MESSAGE);
  }

  if (!Number.isInteger(shelfLifeDays) || shelfLifeDays <= 0) {
    throw new RangeError(INVALID_SHELF_LIFE_MESSAGE);
  }

  const localProductionDate = todayInArgentina(new Date(producedAtUtc));

  return addDaysToDate(localProductionDate, shelfLifeDays);
}

/**
 * Resuelve la vida útil efectiva de una producción: la elegida por el usuario
 * o, si no vino, la de la receta. Nunca devuelve un valor no positivo.
 */
export function resolveShelfLifeDays(
  requested: number | null,
  recipeDefaultShelfLifeDays: number
): number {
  if (requested !== null) {
    return requested;
  }

  if (
    Number.isInteger(recipeDefaultShelfLifeDays) &&
    recipeDefaultShelfLifeDays > 0
  ) {
    return recipeDefaultShelfLifeDays;
  }

  return FALLBACK_SHELF_LIFE_DAYS;
}

export type ProductionRequestData = {
  recipeId: number;
  portions: number;
  /** Timestamp ISO UTC ya normalizado. */
  producedAt: string;
  /** `null` significa "usar la vida útil por defecto de la receta". */
  shelfLifeDays: number | null;
  /** Nota libre; vacía o ausente se guarda como `null`. */
  notes: string | null;
};

export type ProductionRequestValidation =
  | { ok: true; value: ProductionRequestData }
  | { ok: false; status: number; error: string };

/**
 * Valida la forma del cuerpo de una producción sin tocar la base de datos.
 * La existencia y el estado de la receta, el stock disponible y el costo FIFO
 * los resuelve el alta (E4.2). Acá solo se rechazan datos imposibles.
 */
export function parseProductionRequest(
  data: unknown
): ProductionRequestValidation {
  if (data === null || typeof data !== "object") {
    return { ok: false, status: 400, error: INVALID_PRODUCTION_DATA_MESSAGE };
  }

  const raw = data as {
    recipeId?: unknown;
    portions?: unknown;
    producedAt?: unknown;
    shelfLifeDays?: unknown;
    notes?: unknown;
  };

  if (
    raw.notes !== undefined &&
    raw.notes !== null &&
    typeof raw.notes !== "string"
  ) {
    return { ok: false, status: 400, error: INVALID_PRODUCTION_DATA_MESSAGE };
  }

  const recipeId = Number(raw.recipeId);

  if (!Number.isInteger(recipeId) || recipeId <= 0) {
    return { ok: false, status: 400, error: INVALID_RECIPE_ID_MESSAGE };
  }

  const portions = Number(raw.portions);

  if (!Number.isInteger(portions) || portions <= 0) {
    return { ok: false, status: 400, error: INVALID_PORTIONS_MESSAGE };
  }

  const producedAt = normalizeProducedAt(raw.producedAt);

  if (producedAt === null) {
    return { ok: false, status: 400, error: INVALID_PRODUCED_AT_MESSAGE };
  }

  let shelfLifeDays: number | null = null;

  if (
    raw.shelfLifeDays !== undefined &&
    raw.shelfLifeDays !== null &&
    raw.shelfLifeDays !== ""
  ) {
    const parsed = Number(raw.shelfLifeDays);

    if (!Number.isInteger(parsed) || parsed <= 0) {
      return { ok: false, status: 400, error: INVALID_SHELF_LIFE_MESSAGE };
    }

    shelfLifeDays = parsed;
  }

  return {
    ok: true,
    value: {
      recipeId,
      portions,
      producedAt,
      shelfLifeDays,
      notes: typeof raw.notes === "string" ? raw.notes.trim() || null : null,
    },
  };
}

/**
 * Columnas y join comunes a los dos listados. `productions` siempre apunta a
 * una receta existente (FK), así que el INNER JOIN no oculta producciones.
 */
const PRODUCTION_SELECT = `SELECT
    p.id AS id,
    p.recipe_id AS recipe_id,
    p.portions AS portions,
    p.remaining_portions AS remaining_portions,
    p.produced_at AS produced_at,
    p.expiration_date AS expiration_date,
    p.total_cost AS total_cost,
    p.cost_per_portion AS cost_per_portion,
    p.notes AS notes,
    p.created_at AS created_at,
    r.name AS recipe_name
  FROM productions AS p
  JOIN recipes AS r ON r.id = p.recipe_id`;

function toProductionResponse(row: ProductionWithRecipeRow) {
  return {
    id: row.id,
    recipeId: row.recipe_id,
    recipeName: row.recipe_name,
    portions: row.portions,
    remainingPortions: row.remaining_portions,
    producedAt: row.produced_at,
    expirationDate: row.expiration_date,
    totalCost: row.total_cost,
    costPerPortion: row.cost_per_portion,
    notes: row.notes,
  };
}

/**
 * Consumo FIFO ya resuelto para escribir una fila de `production_items`. El
 * `ingredientId` no viene en `FifoConsumption` (solo el `lotId`), así que se
 * arrastra desde la línea de receta que originó la asignación.
 */
type ProductionConsumption = {
  ingredientId: number;
  lotId: number;
  quantity: number;
  unitCost: number;
  totalCost: number;
};

type MissingStockDetail = {
  ingredientId: number;
  ingredientName: string;
  required: number;
  available: number;
  missing: number;
};

/**
 * Guarda del batch: el `UPDATE` condicional resta stock solo si alcanza y, si no
 * alcanza (carrera con otra producción), evalúa `json_extract('not-json', '$')`,
 * que hace fallar la sentencia. D1 ejecuta el batch como una transacción, así que
 * el error revierte también la cabecera y los descuentos previos.
 */
function isStockGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return /malformed JSON|json_extract|not-json/i.test(message);
}

/**
 * Lee el cuerpo de la producción sin convertir un JSON mal formado en un 500.
 * Devuelve `null`; `parseProductionRequest` lo traduce a un 400 accionable.
 */
async function readProductionBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/**
 * Id de la producción creada por el primer statement del batch, resuelto con
 * una subconsulta explícita a la fila ya escrita en vez de `last_insert_rowid()`.
 *
 * Por qué no `last_insert_rowid()`: devuelve el rowid del último INSERT de la
 * conexión, así que al insertar el primer item ya apunta a `production_items` y
 * no a `productions`; la FK `production_id -> productions(id)` fallaba con 3 o
 * más consumos.
 *
 * Por qué `MAX(id)` es seguro acá: `productions.id` es
 * `INTEGER PRIMARY KEY AUTOINCREMENT`, así que la fila creada en este mismo
 * batch tiene siempre el id más alto de la tabla (AUTOINCREMENT nunca reutiliza
 * ids) y una transacción de escritura de D1 no admite otra escritura
 * concurrente entre sus statements (`batch()` es una única transacción
 * serializada). Es una lectura del dato ya escrito, no estado implícito.
 */
const NEW_PRODUCTION_ID = "(SELECT MAX(id) FROM productions)";

/**
 * Un statement por consumo. No se usa un `INSERT ... SELECT ... UNION ALL`
 * multi-fila porque un compound SELECT admite como máximo 5 términos en D1
 * (y `last_insert_rowid()` se reevalúa fila por fila). Cada statement usa 5
 * parámetros, muy por debajo del máximo de 100 por query, y no impone un
 * límite artificial de consumos.
 */
const INSERT_PRODUCTION_ITEM = `INSERT INTO production_items
      (production_id, ingredient_id, lot_id, quantity, unit_cost, total_cost)
    SELECT ${NEW_PRODUCTION_ID}, ?, ?, ?, ?, ?`;

/**
 * Descuento condicional de un lote. La guarda `remaining_quantity >= ?2` evita
 * dejar stock negativo; el `ELSE` con JSON inválido es la forma deliberada de
 * abortar el batch completo si el stock cambió entre la lectura y la escritura.
 */
const DECREMENT_LOT_STOCK = `UPDATE ingredient_lots
    SET remaining_quantity = CASE
          WHEN remaining_quantity >= ?2
            THEN ROUND(remaining_quantity - ?2, 3)
          ELSE json_extract('not-json', '$')
        END
  WHERE id = ?1 AND ingredient_id = ?3`;

/**
 * Alta de producción (E4.2): valida receta, ingredientes y stock disponible;
 * asigna lotes por FIFO y escribe cabecera + descuentos + items en un único
 * `batch()` transaccional. Los vencidos nunca se consumen porque `allocateFifo`
 * los excluye según "hoy" en Argentina. Si falta stock no se escribe nada.
 */
async function createProduction(
  request: Request,
  env: Env
): Promise<Response> {
  const data = await readProductionBody(request);
  const validation = parseProductionRequest(data);

  if (!validation.ok) {
    return json({ error: validation.error }, validation.status);
  }

  const input = validation.value;

  try {
    const recipe = await env.viandas_pro_db
      .prepare("SELECT * FROM recipes WHERE id = ?")
      .bind(input.recipeId)
      .first<RecipeRow>();

    if (!recipe) {
      return json({ error: MISSING_RECIPE_MESSAGE }, 404);
    }

    if (recipe.active !== 1) {
      return json({ error: INACTIVE_RECIPE_MESSAGE }, 409);
    }

    if (!Number.isFinite(recipe.portions) || recipe.portions <= 0) {
      return json({ error: INVALID_RECIPE_PORTIONS_MESSAGE }, 400);
    }

    // LEFT JOIN a propósito: una fila de receta que apunta a un ingrediente
    // inexistente llega con `ingredient_name`/`active` en NULL y se rechaza abajo
    // en vez de desaparecer silenciosamente del cálculo.
    const recipeIngredientsResult = await env.viandas_pro_db
      .prepare(
        `SELECT ri.ingredient_id AS ingredient_id,
                ri.quantity AS quantity,
                i.name AS ingredient_name,
                i.active AS active
           FROM recipe_ingredients AS ri
           LEFT JOIN ingredients AS i ON i.id = ri.ingredient_id
          WHERE ri.recipe_id = ?
          ORDER BY ri.id ASC`
      )
      .bind(input.recipeId)
      .all<RecipeIngredientProductionRow>();

    const recipeRows = recipeIngredientsResult.results;

    if (recipeRows.length === 0) {
      return json({ error: EMPTY_RECIPE_MESSAGE }, 400);
    }

    // Orden de validación: existencia, estado inactivo y recién después
    // cantidades. La existencia se resuelve para TODA la receta antes que el
    // estado para que un dato histórico roto no se confunda con un inactivo.
    for (const row of recipeRows) {
      if (row.ingredient_name === null || row.active === null) {
        return json({ error: MISSING_RECIPE_INGREDIENT_MESSAGE }, 400);
      }
    }

    for (const row of recipeRows) {
      if (row.active !== 1) {
        return json(
          {
            error: inactiveIngredientProductionMessage(
              row.ingredient_name ?? ""
            ),
          },
          409
        );
      }
    }

    let requirements: Array<{
      row: RecipeIngredientProductionRow;
      required: number;
    }>;

    try {
      requirements = recipeRows.map((row) => ({
        row,
        required: requiredIngredientQuantity(
          row.quantity,
          recipe.portions,
          input.portions
        ),
      }));
    } catch {
      // Cantidad de receta no numérica o negativa en un dato histórico.
      return json({ error: INVALID_RECIPE_INGREDIENTS_MESSAGE }, 400);
    }

    for (const requirement of requirements) {
      // Una cantidad que redondea a 0 no se puede consumir ni costear.
      if (requirement.required <= 0) {
        return json({ error: INVALID_RECIPE_INGREDIENTS_MESSAGE }, 400);
      }
    }

    const ingredientIds = [
      ...new Set(recipeRows.map((row) => row.ingredient_id)),
    ];
    const placeholders = ingredientIds.map(() => "?").join(", ");

    const lotsResult = await env.viandas_pro_db
      .prepare(
        `SELECT id, ingredient_id, remaining_quantity, unit_cost,
                purchase_date, expiration_date
           FROM ingredient_lots
          WHERE remaining_quantity > 0
            AND ingredient_id IN (${placeholders})
          ORDER BY purchase_date ASC, id ASC`
      )
      .bind(...ingredientIds)
      .all<ProductionLotRow>();

    const lotsByIngredient = new Map<number, FifoStockEntry[]>();

    for (const lot of lotsResult.results) {
      const bucket = lotsByIngredient.get(lot.ingredient_id) ?? [];
      bucket.push({
        refId: lot.id,
        remaining: lot.remaining_quantity,
        unitCost: lot.unit_cost,
        sortDate: lot.purchase_date,
        expirationDate: lot.expiration_date,
      });
      lotsByIngredient.set(lot.ingredient_id, bucket);
    }

    const today = todayInArgentina();
    const allocations: Array<{
      row: RecipeIngredientProductionRow;
      consumed: FifoConsumption[];
    }> = [];
    const missingStock: MissingStockDetail[] = [];

    // Se evalúan TODOS los ingredientes para informar todos los faltantes juntos,
    // no solo el primero.
    for (const requirement of requirements) {
      const entries =
        lotsByIngredient.get(requirement.row.ingredient_id) ?? [];
      const allocation = allocateFifo(entries, requirement.required, today);

      if (!allocation.ok) {
        missingStock.push({
          ingredientId: requirement.row.ingredient_id,
          ingredientName: requirement.row.ingredient_name ?? "",
          required: requirement.required,
          available: allocation.available,
          missing: allocation.missing,
        });
        continue;
      }

      allocations.push({ row: requirement.row, consumed: allocation.consumed });
    }

    if (missingStock.length > 0) {
      return json(
        { error: INSUFFICIENT_STOCK_MESSAGE, details: missingStock },
        409
      );
    }

    const consumptionRecords: ProductionConsumption[] = [];
    const allConsumed: FifoConsumption[] = [];

    for (const allocation of allocations) {
      for (const consumed of allocation.consumed) {
        consumptionRecords.push({
          ingredientId: allocation.row.ingredient_id,
          lotId: consumed.refId,
          quantity: consumed.quantity,
          unitCost: consumed.unitCost,
          totalCost: multiplyMoney(consumed.quantity, consumed.unitCost),
        });
        allConsumed.push(consumed);
      }
    }

    if (consumptionRecords.length === 0) {
      // Inalcanzable con una receta válida; evita un batch sin items.
      return json({ error: INVALID_RECIPE_INGREDIENTS_MESSAGE }, 400);
    }

    const { totalCost, costPerPortion } = computeProductionCost(
      allConsumed,
      input.portions
    );

    const shelfLifeDays = resolveShelfLifeDays(
      input.shelfLifeDays,
      recipe.default_shelf_life_days
    );
    const expirationDate = computeExpirationDate(
      input.producedAt,
      shelfLifeDays
    );

    // Un solo batch transaccional: cabecera, descuentos FIFO e items. La
    // composición es 1 + N + N statements (N = consumos FIFO): la cabecera, un
    // `UPDATE` con guarda por lote y un `INSERT` de item por lote consumido. D1
    // cuenta el batch como una sola query y no documenta un máximo de
    // statements, así que no se recorta la cantidad de consumos.
    const statements: D1PreparedStatement[] = [
      env.viandas_pro_db
        .prepare(
          `INSERT INTO productions
             (recipe_id, portions, remaining_portions, produced_at,
              expiration_date, total_cost, cost_per_portion, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          recipe.id,
          input.portions,
          input.portions,
          input.producedAt,
          expirationDate,
          totalCost,
          costPerPortion,
          input.notes
        ),
      ...consumptionRecords.map((consumption) =>
        env.viandas_pro_db
          .prepare(DECREMENT_LOT_STOCK)
          .bind(
            consumption.lotId,
            consumption.quantity,
            consumption.ingredientId
          )
      ),
      ...consumptionRecords.map((consumption) =>
        env.viandas_pro_db.prepare(INSERT_PRODUCTION_ITEM).bind(
          consumption.ingredientId,
          consumption.lotId,
          consumption.quantity,
          consumption.unitCost,
          consumption.totalCost
        )
      ),
    ];

    let batchResults: D1Result[];

    try {
      batchResults = await env.viandas_pro_db.batch(statements);
    } catch (error) {
      if (isStockGuardError(error)) {
        return json({ error: STOCK_CHANGED_MESSAGE }, 409);
      }

      throw error;
    }

    const insertedId = batchResults[0]?.meta?.last_row_id;

    if (
      typeof insertedId !== "number" ||
      !Number.isInteger(insertedId) ||
      insertedId <= 0
    ) {
      // La escritura ya se confirmó; no se puede simular un fallo de guardado.
      console.error(
        "La producción se guardó pero no se pudo leer su id:",
        batchResults[0]?.meta
      );
      return json({ error: SAVE_PRODUCTION_ERROR_MESSAGE }, 500);
    }

    return json(
      {
        message: "Producción registrada correctamente.",
        production: {
          id: insertedId,
          recipeId: recipe.id,
          recipeName: recipe.name,
          portions: input.portions,
          remainingPortions: input.portions,
          producedAt: input.producedAt,
          expirationDate,
          totalCost,
          costPerPortion,
          notes: input.notes,
        },
      },
      201
    );
  } catch (error) {
    console.error("Error al registrar la producción:", error);
    return json({ error: SAVE_PRODUCTION_ERROR_MESSAGE }, 500);
  }
}

/**
 * Historial de producciones, de la más reciente a la más antigua. Incluye las
 * que ya no tienen stock: el historial no se filtra por vencimiento.
 *
 * POST registra una producción nueva (E4.2); ver `createProduction`.
 */
export async function handleProductions(
  request: Request,
  env: Env
): Promise<Response> {
  if (request.method === "POST") {
    return createProduction(request, env);
  }

  if (request.method !== "GET") {
    return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  try {
    const { results } = await env.viandas_pro_db
      .prepare(`${PRODUCTION_SELECT} ORDER BY p.produced_at DESC, p.id DESC`)
      .all<ProductionWithRecipeRow>();

    return json(results.map(toProductionResponse));
  } catch (error) {
    console.error("Error al consultar producciones:", error);
    return json(
      { error: "No se pudieron consultar las producciones." },
      500
    );
  }
}

/**
 * Stock vendible de viandas (§4.4): porciones restantes de producciones no
 * vencidas, en orden FIFO `produced_at ASC, id ASC`. Una producción que vence
 * hoy todavía es vendible (D4). Las vencidas con stock solo salen de acá con un
 * descarte explícito; no se ocultan silenciosamente del stock físico, pero este
 * endpoint es exclusivamente el stock disponible para vender.
 */
export async function handleViandas(
  request: Request,
  env: Env
): Promise<Response> {
  if (request.method !== "GET") {
    return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  try {
    const today = todayInArgentina();
    const { results } = await env.viandas_pro_db
      .prepare(
        `${PRODUCTION_SELECT}
        WHERE p.remaining_portions > 0
          AND p.expiration_date >= ?
        ORDER BY p.produced_at ASC, p.id ASC`
      )
      .bind(today)
      .all<ProductionWithRecipeRow>();

    return json(
      results.map((row) => ({
        id: row.id,
        recipeId: row.recipe_id,
        recipeName: row.recipe_name,
        remainingPortions: row.remaining_portions,
        producedAt: row.produced_at,
        expirationDate: row.expiration_date,
        costPerPortion: row.cost_per_portion,
      }))
    );
  } catch (error) {
    console.error("Error al consultar el stock de viandas:", error);
    return json(
      { error: "No se pudo consultar el stock de viandas." },
      500
    );
  }
}
