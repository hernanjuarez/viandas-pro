import {
  addDaysToDate,
  isIsoDate,
  normalizeArgentinaDateTime,
} from "../shared/dates";
import { multiplyMoney, roundMoney, roundUnitCost } from "../shared/money";
import { roundQuantity } from "../shared/units";
import { json, rejectInvalidBusiness } from "./http";
import { isStockGuardError } from "./stock";
import type { DiscardWithNamesRow } from "./types";

// Mensajes en español rioplatense. Los códigos de error internos no se exponen.
const INVALID_DISCARD_DATA_MESSAGE = "Revisá los datos del descarte.";
const INVALID_ITEM_TYPE_MESSAGE =
  "El tipo de descarte no es válido. Elegí vianda o ingrediente.";
const INVALID_PRODUCTION_ID_MESSAGE =
  "Elegí una producción válida para descartar.";
const MISSING_PRODUCTION_MESSAGE = "La producción no existe.";
const INVALID_QUANTITY_MESSAGE =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const INVALID_REASON_MESSAGE = "Indicá el motivo del descarte.";
const REASON_TOO_LONG_MESSAGE =
  "El motivo no puede superar los 200 caracteres.";
const NOTES_TOO_LONG_MESSAGE = "Las notas no pueden superar los 500 caracteres.";
const INVALID_DISCARDED_AT_MESSAGE =
  "La fecha y hora del descarte no es válida. Usá una fecha con hora.";
const INSUFFICIENT_STOCK_MESSAGE =
  "No hay suficientes viandas disponibles para descartar.";
const STOCK_CHANGED_MESSAGE =
  "El stock cambió mientras se registraba el descarte. Revisá el stock e intentá de nuevo.";
const SAVE_DISCARD_ERROR_MESSAGE = "No se pudo registrar el descarte.";
const METHOD_NOT_ALLOWED_MESSAGE = "Método no permitido.";
// Descarte de ingredientes (E5.3): la pérdida se descuenta de un lote concreto.
const INVALID_INGREDIENT_ID_MESSAGE =
  "Elegí un ingrediente válido para descartar.";
const INVALID_LOT_ID_MESSAGE = "Elegí un lote válido para descartar.";
const MISSING_INGREDIENT_MESSAGE = "El ingrediente no existe.";
const MISSING_LOT_MESSAGE = "El lote no existe.";
const LOT_INGREDIENT_MISMATCH_MESSAGE =
  "El lote no pertenece al ingrediente elegido.";
const INVALID_INGREDIENT_QUANTITY_MESSAGE =
  "La cantidad a descartar tiene que ser mayor a cero.";
const QUANTITY_TOO_SMALL_MESSAGE =
  "La cantidad es demasiado chica: se redondea a cero. Cargá una cantidad mayor.";
const INSUFFICIENT_LOT_STOCK_MESSAGE =
  "No hay suficiente stock en ese lote para descartar.";

const INVALID_FILTER_DATE_MESSAGE =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_DATE_RANGE_MESSAGE =
  "La fecha desde no puede ser posterior a la fecha hasta.";

/** Límites de texto libre del descarte (§4.5). */
const REASON_MAX_LENGTH = 200;
const NOTES_MAX_LENGTH = 500;

/**
 * Producción reducida a lo que necesita el descarte de viandas: cuánto queda, a
 * qué costo unitario snapshot y el nombre de la receta para el detalle.
 */
type ProductionForDiscardRow = {
  id: number;
  remaining_portions: number;
  cost_per_portion: number;
  recipe_id: number;
  recipe_name: string;
};

/**
 * Cuerpo crudo del descarte, antes de validar. Las dos ramas leen los mismos
 * campos y difieren en qué exigen: vianda usa `productionId`, ingrediente usa
 * `ingredientId` + `lotId`.
 */
type DiscardBody = {
  itemType?: unknown;
  productionId?: unknown;
  ingredientId?: unknown;
  lotId?: unknown;
  quantity?: unknown;
  reason?: unknown;
  discardedAt?: unknown;
  notes?: unknown;
};

/** Ingrediente reducido a lo que necesita el descarte: solo que exista. */
type IngredientForDiscardRow = {
  id: number;
  name: string;
  unit: string;
};

/**
 * Lote reducido a lo que necesita el descarte de ingrediente: a qué ingrediente
 * pertenece, cuánto queda y el costo unitario snapshot. El nombre y la unidad se
 * resuelven por join para la respuesta.
 */
type LotForDiscardRow = {
  id: number;
  ingredient_id: number;
  remaining_quantity: number;
  unit_cost: number;
  ingredient_name: string;
  unit: string;
};

/** Motivo, fecha y notas: los tres campos comunes a las dos ramas. */
type DiscardDetails = {
  reason: string;
  discardedAt: string;
  notes: string | null;
};

type ParsedDiscardDetails =
  | { ok: true; details: DiscardDetails }
  | { ok: false; response: Response };

/**
 * Columnas y joins del historial. Los joins son LEFT porque un descarte de
 * vianda no tiene ingrediente y uno de ingrediente no tiene producción: las
 * columnas del tipo que no corresponde llegan en `NULL` en vez de ocultar la
 * fila.
 *
 * E8.1.3: cada join exige que la fila relacionada sea del mismo negocio que el
 * descarte, así una pérdida propia nunca resuelve el nombre de una producción,
 * receta o ingrediente de otro negocio (el `business_id` del descarte manda).
 */
const DISCARD_SELECT = `SELECT
    d.id AS id,
    d.item_type AS item_type,
    d.production_id AS production_id,
    d.ingredient_id AS ingredient_id,
    d.lot_id AS lot_id,
    d.quantity AS quantity,
    d.unit_cost AS unit_cost,
    d.total_loss AS total_loss,
    d.reason AS reason,
    d.discarded_at AS discarded_at,
    d.notes AS notes,
    d.created_at AS created_at,
    p.recipe_id AS recipe_id,
    r.name AS recipe_name,
    i.name AS ingredient_name,
    i.unit AS ingredient_unit
  FROM discards AS d
  LEFT JOIN productions AS p
         ON p.id = d.production_id AND p.business_id = d.business_id
  LEFT JOIN recipes AS r
         ON r.id = p.recipe_id AND r.business_id = p.business_id
  LEFT JOIN ingredients AS i
         ON i.id = d.ingredient_id AND i.business_id = d.business_id`;

/**
 * Descarte de viandas: inserta la pérdida y descuenta las porciones restantes
 * de la producción en un único `batch()` transaccional. El `UPDATE` condicional
 * deja el stock en negativo si el `CASE` cae en la rama de la guarda
 * (`json_extract('not-json', '$')`), abortando el batch completo y traduciendo
 * el error a `409 STOCK_CHANGED`. Sin stock suficiente no se escribe nada.
 */
const INSERT_DISCARD = `INSERT INTO discards
      (item_type, production_id, quantity, unit_cost, total_loss,
       reason, discarded_at, notes, business_id)
    VALUES ('vianda', ?, ?, ?, ?, ?, ?, ?, ?)`;

const DECREMENT_PRODUCTION_STOCK = `UPDATE productions
    SET remaining_portions = CASE
          WHEN remaining_portions >= ?2
            THEN ROUND(remaining_portions - ?2, 3)
          ELSE json_extract('not-json', '$')
        END
  WHERE id = ?1 AND business_id = ?3`;

/**
 * Descarte de ingrediente (E5.3): inserta la pérdida con `ingredient_id` y
 * `lot_id` (y `production_id` en NULL, como exige el CHECK de la tabla) y
 * descuenta el lote elegido. La guarda `CASE` evita dejar `remaining_quantity`
 * en negativo: si no alcanza, el `json_extract` de la rama `ELSE` hace fallar el
 * batch y se traduce a `409 STOCK_CHANGED`.
 */
const INSERT_INGREDIENT_DISCARD = `INSERT INTO discards
      (item_type, ingredient_id, lot_id, quantity, unit_cost, total_loss,
       reason, discarded_at, notes, business_id)
    VALUES ('ingredient', ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const DECREMENT_LOT_STOCK = `UPDATE ingredient_lots
    SET remaining_quantity = CASE
          WHEN remaining_quantity >= ?2
            THEN ROUND(remaining_quantity - ?2, 3)
          ELSE json_extract('not-json', '$')
        END
  WHERE id = ?1 AND ingredient_id = ?3 AND business_id = ?4`;

function toDiscardResponse(row: DiscardWithNamesRow) {
  return {
    id: row.id,
    itemType: row.item_type,
    productionId: row.production_id,
    recipeId: row.recipe_id,
    recipeName: row.recipe_name,
    ingredientId: row.ingredient_id,
    ingredientName: row.ingredient_name,
    unit: row.ingredient_unit,
    lotId: row.lot_id,
    quantity: row.quantity,
    unitCost: row.unit_cost,
    totalLoss: row.total_loss,
    reason: row.reason,
    discardedAt: row.discarded_at,
    notes: row.notes,
  };
}

/**
 * Lee el cuerpo del descarte sin convertir un JSON mal formado en un 500.
 * Devuelve `null`; el alta lo traduce a un 400 accionable.
 */
async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/**
 * Valida motivo, fecha y notas: los tres campos comunes a las dos ramas de
 * descarte. La fecha ausente, `null` o vacía se interpreta como "ahora".
 * Devuelve la `Response` de error ya formada para que el llamador no repita
 * ninguno de los mensajes.
 */
function parseDiscardDetails(raw: DiscardBody): ParsedDiscardDetails {
  if (typeof raw.reason !== "string") {
    return {
      ok: false,
      response: json({ error: INVALID_REASON_MESSAGE }, 400),
    };
  }

  const reason = raw.reason.trim();

  if (reason === "") {
    return {
      ok: false,
      response: json({ error: INVALID_REASON_MESSAGE }, 400),
    };
  }

  if (reason.length > REASON_MAX_LENGTH) {
    return {
      ok: false,
      response: json({ error: REASON_TOO_LONG_MESSAGE }, 400),
    };
  }

  let discardedAt: string;

  if (
    raw.discardedAt === undefined ||
    raw.discardedAt === null ||
    raw.discardedAt === ""
  ) {
    discardedAt = new Date().toISOString();
  } else {
    const normalized = normalizeArgentinaDateTime(raw.discardedAt);

    if (normalized === null) {
      return {
        ok: false,
        response: json({ error: INVALID_DISCARDED_AT_MESSAGE }, 400),
      };
    }

    discardedAt = normalized;
  }

  let notes: string | null = null;

  if (raw.notes !== undefined && raw.notes !== null) {
    if (typeof raw.notes !== "string") {
      return {
        ok: false,
        response: json({ error: INVALID_DISCARD_DATA_MESSAGE }, 400),
      };
    }

    const trimmedNotes = raw.notes.trim();

    if (trimmedNotes.length > NOTES_MAX_LENGTH) {
      return {
        ok: false,
        response: json({ error: NOTES_TOO_LONG_MESSAGE }, 400),
      };
    }

    notes = trimmedNotes === "" ? null : trimmedNotes;
  }

  return { ok: true, details: { reason, discardedAt, notes } };
}

/**
 * Descarte de viandas (E5.1): registra la pérdida y descuenta
 * `remaining_portions` de la producción elegida, guardando el costo unitario
 * (`cost_per_portion`) y la pérdida total como snapshot. El orden de validación
 * es forma, tipo, id, motivo, fecha, notas, existencia, cantidad y stock.
 *
 * E8.1.3: la producción se busca acotada al negocio de la sesión; una producción
 * de otro negocio responde el mismo `404` que una inexistente, sin revelar que
 * existe. El `INSERT` guarda el `business_id` del handler y el `UPDATE` de stock
 * repite la condición de negocio como guarda.
 */
async function createViandaDiscard(
  env: Env,
  raw: DiscardBody,
  businessId: number
): Promise<Response> {
  const productionId = Number(raw.productionId);

  if (!Number.isInteger(productionId) || productionId <= 0) {
    return json({ error: INVALID_PRODUCTION_ID_MESSAGE }, 400);
  }

  // Un descarte de vianda no lleva ingrediente ni lote: esas columnas quedan en
  // NULL por el CHECK de la tabla. Si el cliente las envía, el body es inválido.
  if (
    (raw.ingredientId !== null && raw.ingredientId !== undefined) ||
    (raw.lotId !== null && raw.lotId !== undefined)
  ) {
    return json({ error: INVALID_DISCARD_DATA_MESSAGE }, 400);
  }

  const parsed = parseDiscardDetails(raw);

  if (!parsed.ok) {
    return parsed.response;
  }

  const { reason, discardedAt, notes } = parsed.details;

  try {
    const production = await env.viandas_pro_db
      .prepare(
        `SELECT p.id AS id,
                p.remaining_portions AS remaining_portions,
                p.cost_per_portion AS cost_per_portion,
                p.recipe_id AS recipe_id,
                r.name AS recipe_name
           FROM productions AS p
           JOIN recipes AS r
             ON r.id = p.recipe_id AND r.business_id = p.business_id
          WHERE p.id = ? AND p.business_id = ?`
      )
      .bind(productionId, businessId)
      .first<ProductionForDiscardRow>();

    if (!production) {
      return json({ error: MISSING_PRODUCTION_MESSAGE }, 404);
    }

    const quantity = Number(raw.quantity);

    if (!Number.isInteger(quantity) || quantity <= 0) {
      return json({ error: INVALID_QUANTITY_MESSAGE }, 400);
    }

    const available = production.remaining_portions;

    if (quantity > available) {
      return json(
        {
          error: INSUFFICIENT_STOCK_MESSAGE,
          details: {
            productionId,
            recipeName: production.recipe_name,
            requested: quantity,
            available,
            missing: quantity - available,
          },
        },
        409
      );
    }

    // Snapshot: el costo unitario se congela al momento del descarte y la
    // pérdida es cantidad × costo, redondeados a 2 decimales.
    const unitCost = roundMoney(production.cost_per_portion);
    const totalLoss = multiplyMoney(quantity, unitCost);
    const remainingStock = roundQuantity(available - quantity);

    const statements: D1PreparedStatement[] = [
      env.viandas_pro_db
        .prepare(INSERT_DISCARD)
        .bind(
          productionId,
          quantity,
          unitCost,
          totalLoss,
          reason,
          discardedAt,
          notes,
          businessId
        ),
      env.viandas_pro_db
        .prepare(DECREMENT_PRODUCTION_STOCK)
        .bind(productionId, quantity, businessId),
    ];

    const saved = await saveDiscardBatch(env, statements);

    if (!saved.ok) {
      return saved.response;
    }

    return json(
      {
        message: "Descarte registrado correctamente.",
        discard: {
          id: saved.id,
          itemType: "vianda",
          productionId,
          recipeId: production.recipe_id,
          recipeName: production.recipe_name,
          ingredientId: null,
          ingredientName: null,
          lotId: null,
          quantity,
          unitCost,
          totalLoss,
          reason,
          discardedAt,
          notes,
          remainingStock,
        },
      },
      201
    );
  } catch (error) {
    console.error("Error al registrar el descarte:", error);
    return json({ error: SAVE_DISCARD_ERROR_MESSAGE }, 500);
  }
}

/**
 * Descarte de ingredientes (E5.3): registra la pérdida de un lote concreto y
 * descuenta su `remaining_quantity` en un único `batch()` atómico. El costo
 * unitario se guarda como snapshot a 6 decimales y la pérdida a 2. Un
 * ingrediente inactivo SÍ se puede descartar: es movimiento histórico de
 * inventario. El orden de validación es ingrediente, lote, pertenencia,
 * cantidad, stock y por último la escritura.
 *
 * E8.1.3: ingrediente y lote se buscan acotados al negocio de la sesión (un id
 * ajeno responde el `404` vigente de inexistente); la pertenencia lote↔ingrediente
 * se sigue validando sobre filas ya del negocio. El `INSERT` guarda el
 * `business_id` del handler y el `UPDATE` del lote repite la condición de negocio.
 */
async function createIngredientDiscard(
  env: Env,
  raw: DiscardBody,
  businessId: number
): Promise<Response> {
  const ingredientId = Number(raw.ingredientId);

  if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
    return json({ error: INVALID_INGREDIENT_ID_MESSAGE }, 400);
  }

  const lotId = Number(raw.lotId);

  if (!Number.isInteger(lotId) || lotId <= 0) {
    return json({ error: INVALID_LOT_ID_MESSAGE }, 400);
  }

  // Un descarte de ingrediente no lleva producción: esa columna queda en NULL
  // por el CHECK de la tabla. Si el cliente la envía, el body es inválido.
  if (raw.productionId !== null && raw.productionId !== undefined) {
    return json({ error: INVALID_DISCARD_DATA_MESSAGE }, 400);
  }

  const parsed = parseDiscardDetails(raw);

  if (!parsed.ok) {
    return parsed.response;
  }

  const { reason, discardedAt, notes } = parsed.details;

  try {
    const ingredient = await env.viandas_pro_db
      .prepare(
        "SELECT id, name, unit FROM ingredients WHERE id = ? AND business_id = ?"
      )
      .bind(ingredientId, businessId)
      .first<IngredientForDiscardRow>();

    if (!ingredient) {
      return json({ error: MISSING_INGREDIENT_MESSAGE }, 404);
    }

    const lot = await env.viandas_pro_db
      .prepare(
        `SELECT l.id AS id,
                l.ingredient_id AS ingredient_id,
                l.remaining_quantity AS remaining_quantity,
                l.unit_cost AS unit_cost,
                i.name AS ingredient_name,
                i.unit AS unit
           FROM ingredient_lots AS l
           JOIN ingredients AS i
             ON i.id = l.ingredient_id AND i.business_id = l.business_id
          WHERE l.id = ? AND l.business_id = ?`
      )
      .bind(lotId, businessId)
      .first<LotForDiscardRow>();

    if (!lot) {
      return json({ error: MISSING_LOT_MESSAGE }, 404);
    }

    if (lot.ingredient_id !== ingredientId) {
      return json({ error: LOT_INGREDIENT_MISMATCH_MESSAGE }, 400);
    }

    const rawQuantity = Number(raw.quantity);

    if (!Number.isFinite(rawQuantity) || rawQuantity <= 0) {
      return json({ error: INVALID_INGREDIENT_QUANTITY_MESSAGE }, 400);
    }

    // Cantidad ya redondeada a 3 decimales: es la que se compara, se valoriza
    // y se persiste. Si redondea a cero, la pérdida sería invisible.
    const quantity = roundQuantity(rawQuantity);

    if (quantity <= 0) {
      return json({ error: QUANTITY_TOO_SMALL_MESSAGE }, 400);
    }

    const available = lot.remaining_quantity;

    if (quantity > available) {
      return json(
        {
          error: INSUFFICIENT_LOT_STOCK_MESSAGE,
          details: {
            ingredientId,
            ingredientName: lot.ingredient_name,
            lotId,
            requested: quantity,
            available,
            missing: roundQuantity(quantity - available),
          },
        },
        409
      );
    }

    // Snapshot: costo unitario a 6 decimales y pérdida a 2.
    const unitCost = roundUnitCost(lot.unit_cost);
    const totalLoss = multiplyMoney(quantity, unitCost);
    const remainingStock = roundQuantity(available - quantity);

    const statements: D1PreparedStatement[] = [
      env.viandas_pro_db
        .prepare(INSERT_INGREDIENT_DISCARD)
        .bind(
          ingredientId,
          lotId,
          quantity,
          unitCost,
          totalLoss,
          reason,
          discardedAt,
          notes,
          businessId
        ),
      env.viandas_pro_db
        .prepare(DECREMENT_LOT_STOCK)
        .bind(lotId, quantity, ingredientId, businessId),
    ];

    const saved = await saveDiscardBatch(env, statements);

    if (!saved.ok) {
      return saved.response;
    }

    return json(
      {
        message: "Descarte registrado correctamente.",
        discard: {
          id: saved.id,
          itemType: "ingredient",
          productionId: null,
          recipeId: null,
          recipeName: null,
          ingredientId,
          ingredientName: lot.ingredient_name,
          unit: lot.unit,
          lotId,
          quantity,
          unitCost,
          totalLoss,
          reason,
          discardedAt,
          notes,
          remainingStock,
        },
      },
      201
    );
  } catch (error) {
    console.error("Error al registrar el descarte:", error);
    return json({ error: SAVE_DISCARD_ERROR_MESSAGE }, 500);
  }
}

/**
 * Ejecuta el `batch()` del descarte y resuelve el id insertado, traduciendo la
 * guarda anti-stock-negativo a `409 STOCK_CHANGED` y cualquier otro fallo a un
 * `500` accionable. Un error al leer `last_row_id` después de confirmar la
 * escritura no se puede reintentar de forma segura: se informa igual.
 */
async function saveDiscardBatch(
  env: Env,
  statements: D1PreparedStatement[]
): Promise<{ ok: true; id: number } | { ok: false; response: Response }> {
  let batchResults: D1Result[];

  try {
    batchResults = await env.viandas_pro_db.batch(statements);
  } catch (error) {
    if (isStockGuardError(error)) {
      return {
        ok: false,
        response: json({ error: STOCK_CHANGED_MESSAGE }, 409),
      };
    }

    console.error("Error al registrar el descarte:", error);
    return {
      ok: false,
      response: json({ error: SAVE_DISCARD_ERROR_MESSAGE }, 500),
    };
  }

  const insertedId = batchResults[0]?.meta?.last_row_id;

  if (
    typeof insertedId !== "number" ||
    !Number.isInteger(insertedId) ||
    insertedId <= 0
  ) {
    // La escritura ya se confirmó; no se puede simular un fallo de guardado.
    console.error(
      "El descarte se guardó pero no se pudo leer su id:",
      batchResults[0]?.meta
    );
    return {
      ok: false,
      response: json({ error: SAVE_DISCARD_ERROR_MESSAGE }, 500),
    };
  }

  return { ok: true, id: insertedId };
}

/**
 * Alta de descarte (E5.1 viandas, E5.3 ingredientes). Lee y valida la forma
 * común, despacha por `itemType` a la rama correspondiente y deja que cada una
 * aplique su propio orden de validación.
 */
async function createDiscard(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const data = await readJsonBody(request);

  if (data === null || typeof data !== "object") {
    return json({ error: INVALID_DISCARD_DATA_MESSAGE }, 400);
  }

  const raw = data as DiscardBody;

  if (raw.itemType !== "vianda" && raw.itemType !== "ingredient") {
    return json({ error: INVALID_ITEM_TYPE_MESSAGE }, 400);
  }

  return raw.itemType === "ingredient"
    ? createIngredientDiscard(env, raw, businessId)
    : createViandaDiscard(env, raw, businessId);
}

/**
 * Historial de descartes del negocio de la sesión, del más reciente al más
 * antiguo. El `business_id` es la condición base (nunca se lee del cliente) y se
 * combina con los filtros opcionales por tipo y por rango de días argentinos
 * (inclusivo). Los valores siempre se pasan como parámetros, nunca interpolados
 * en el SQL.
 */
async function listDiscards(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const url = new URL(request.url);
  const itemType = url.searchParams.get("itemType");

  if (itemType !== null && itemType !== "vianda" && itemType !== "ingredient") {
    return json({ error: INVALID_ITEM_TYPE_MESSAGE }, 400);
  }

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

  const conditions: string[] = ["d.business_id = ?"];
  const bindings: (string | number)[] = [businessId];

  if (itemType !== null) {
    conditions.push("d.item_type = ?");
    bindings.push(itemType);
  }

  if (from !== null) {
    // Medianoche argentina del día "desde", como instante UTC.
    const start = normalizeArgentinaDateTime(`${from}T00:00`);

    if (start === null) {
      return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
    }

    conditions.push("d.discarded_at >= ?");
    bindings.push(start);
  }

  if (to !== null) {
    // Hasta el final del día "hasta": medianoche argentina del día siguiente.
    const end = normalizeArgentinaDateTime(`${addDaysToDate(to, 1)}T00:00`);

    if (end === null) {
      return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
    }

    conditions.push("d.discarded_at < ?");
    bindings.push(end);
  }

  try {
    const { results } = await env.viandas_pro_db
      .prepare(
        `${DISCARD_SELECT}
        WHERE ${conditions.join(" AND ")}
        ORDER BY d.discarded_at DESC, d.id DESC`
      )
      .bind(...bindings)
      .all<DiscardWithNamesRow>();

    return json(results.map(toDiscardResponse));
  } catch (error) {
    console.error("Error al consultar los descartes:", error);
    return json({ error: "No se pudieron consultar los descartes." }, 500);
  }
}

/**
 * Descartes (§4.5). POST registra un descarte de vianda o de ingrediente y
 * descuenta stock; GET lista el historial con filtros. PUT/DELETE/PATCH no se
 * admiten: el historial de pérdidas no se edita ni se borra.
 */
export async function handleDiscards(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (request.method === "POST") {
    return createDiscard(request, env, businessId);
  }

  if (request.method === "GET") {
    return listDiscards(request, env, businessId);
  }

  return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
}
