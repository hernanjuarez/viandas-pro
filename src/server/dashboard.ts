import { inventoryValue, type AverageCostLot } from "../shared/costs";
import {
  addDaysToDate,
  daysBetween,
  isIsoDate,
  normalizeArgentinaDateTime,
  todayInArgentina,
} from "../shared/dates";
import { multiplyMoney, roundMoney, sumMoney } from "../shared/money";
import { roundQuantity } from "../shared/units";
import { json, rejectInvalidBusiness } from "./http";

/**
 * Dashboard (E7.1): métricas históricas del período y métricas actuales de
 * stock/alertas en una sola respuesta agregada (`GET /api/dashboard`).
 *
 * Qué hace: valida el período (from/to por día argentino inclusivo), calcula los
 * totales históricos desde los snapshots guardados (nunca recalculando costos) y
 * los indicadores actuales con las MISMAS definiciones que usa la pantalla de
 * ingredientes (`App.tsx`).
 *
 * Qué NO hace: no escribe, no anula ventas, no reparte ingresos por variedad
 * (decisión E7.0: los packs no se reparten) y no inventa costos actuales sobre
 * ventas históricas.
 *
 * Fórmulas (contrato E7.0):
 * - Históricos por snapshot: ventas (`sales`), producción (`productions`),
 *   descartes (`discards`) y compras (`ingredient_lots`) del período.
 * - `afterDiscards` = ganancia bruta − pérdidas del período (resultado estimado
 *   tras descartes; las compras NO se restan).
 * - `unitsSold` y variedades: reconstrucción `component.quantity × line.quantity`
 *   (no se suman costos de componentes por encima del total de la venta).
 * - Actuales: stock vendible de viandas, valor de inventario, stock bajo y
 *   vencimientos, con "hoy" siempre en `America/Argentina/Buenos_Aires`.
 */

// Mensajes en español rioplatense. Los códigos de error internos no se exponen.
const METHOD_NOT_ALLOWED_MESSAGE = "Método no permitido.";
const INVALID_FILTER_DATE_MESSAGE =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_DATE_RANGE_MESSAGE =
  "La fecha desde no puede ser posterior a la fecha hasta.";
const RANGE_TOO_LONG_MESSAGE = "El rango no puede superar los 366 días.";
const DASHBOARD_ERROR_MESSAGE = "No se pudo generar el dashboard.";

/**
 * Diferencia máxima entre `from` y `to` para un rango de 366 días inclusivos:
 * de `from` a `to` hay `daysBetween` días, así que 366 días inclusivos son 365.
 */
const MAX_RANGE_DAYS = 365;
/** D10: la UI avisa "por vencer" con 7 días de anticipación. */
const WARNING_DAYS = 7;
/** Máximo de variedades en `topVarieties` y `varietyCosts`. */
const TOP_VARIETIES_LIMIT = 5;

/** Venta del período reducida a lo que necesita el dashboard. */
type SaleSummaryRow = {
  sold_at: string;
  total_amount: number;
  total_cost: number;
};

/**
 * Unidades y costos agregados por receta en el período. `units_sold` reconstruye
 * las porciones vendidas desde los componentes sin depender del total de la
 * venta (que ya viene de `sales`).
 */
type VarietyAggregateRow = {
  recipe_id: number;
  recipe_name: string;
  units_sold: number;
  total_cost: number;
};

type ProductionAggregateRow = {
  count: number;
  portions: number;
  total_cost: number;
};

type DiscardAggregateRow = {
  count: number;
  total_loss: number;
  vianda_loss: number;
  ingredient_loss: number;
  discarded_viandas: number;
};

/** Lote comprado en el período (para reconstruir la inversión en stock). */
type PurchaseLotRow = {
  quantity: number;
  unit_cost: number;
};

/** Producción con stock remanente: stock vendible y alertas de viandas. */
type ProductionStockRow = {
  id: number;
  recipe_id: number;
  recipe_name: string;
  remaining_portions: number;
  cost_per_portion: number;
  expiration_date: string;
};

type IngredientBasicRow = {
  id: number;
  name: string;
  unit: string;
  min_stock: number;
  active: number;
};

/** Lote con lo mínimo para valor de inventario, stock bajo y "por vencer". */
type LotBasicRow = {
  id: number;
  ingredient_id: number;
  remaining_quantity: number;
  unit_cost: number;
  expiration_date: string | null;
};

type Period = { from: string; to: string };

type ParsedPeriod =
  | { ok: true; period: Period }
  | { ok: false; response: Response };

/**
 * Resuelve el período del filtro.
 *
 * Regla simple elegida para un extremo faltante: **si falta `from` o `to`, ambos
 * toman el defecto de "mes actual"** (`from` = primer día del mes argentino y
 * `to` = hoy). Es predecible y evita derivar un extremo que produzca un rango
 * invertido. Los valores presentes igual se validan; uno inválido responde 400.
 */
function parsePeriod(url: URL): ParsedPeriod {
  const rawFrom = url.searchParams.get("from");
  const rawTo = url.searchParams.get("to");

  if (rawFrom !== null && !isIsoDate(rawFrom)) {
    return { ok: false, response: json({ error: INVALID_FILTER_DATE_MESSAGE }, 400) };
  }

  if (rawTo !== null && !isIsoDate(rawTo)) {
    return { ok: false, response: json({ error: INVALID_FILTER_DATE_MESSAGE }, 400) };
  }

  let from: string;
  let to: string;

  if (rawFrom === null || rawTo === null) {
    const today = todayInArgentina();
    from = `${today.slice(0, 7)}-01`;
    to = today;
  } else {
    from = rawFrom;
    to = rawTo;
  }

  if (from > to) {
    return { ok: false, response: json({ error: INVALID_DATE_RANGE_MESSAGE }, 400) };
  }

  if (daysBetween(from, to) > MAX_RANGE_DAYS) {
    return { ok: false, response: json({ error: RANGE_TOO_LONG_MESSAGE }, 400) };
  }

  return { ok: true, period: { from, to } };
}

/**
 * Indicadores de un ingrediente para el stock bajo. Replica la definición de la
 * pantalla (`App.tsx`): stock físico (todo lo que queda) menos lo vencido, y se
 * compara contra `min_stock`. `expiration_date` `null` o vacío no vence.
 */
function availableStockOf(
  lots: readonly LotBasicRow[],
  today: string
): number {
  let physicalTotal = 0;
  let expiredTotal = 0;

  for (const lot of lots) {
    const remaining =
      lot.remaining_quantity > 0 ? lot.remaining_quantity : 0;
    physicalTotal += remaining;

    if (
      lot.expiration_date !== null &&
      lot.expiration_date !== "" &&
      lot.expiration_date < today
    ) {
      expiredTotal += remaining;
    }
  }

  // `physicalTotal` se redondea una vez (como `sumRemaining`); lo vencido se
  // resta sin redondeo extra, igual que `getExpirationStock` en la pantalla.
  return roundQuantity(physicalTotal) - expiredTotal;
}

/**
 * Dashboard (§6, E7). Solo GET. El resto de los métodos responde 405.
 */
export async function handleDashboard(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (request.method !== "GET") {
    return json({ error: METHOD_NOT_ALLOWED_MESSAGE }, 405);
  }

  const url = new URL(request.url);
  const parsed = parsePeriod(url);

  if (!parsed.ok) {
    return parsed.response;
  }

  const period = parsed.period;

  // Límites del período como instantes UTC (día argentino inclusivo). Las fechas
  // ya se validaron con `isIsoDate`, así que no deberían ser `null`; el chequeo
  // es defensivo (p. ej. un `to` = 9999-12-31 desborda al sumar un día).
  const start = normalizeArgentinaDateTime(`${period.from}T00:00`);
  const end = normalizeArgentinaDateTime(`${addDaysToDate(period.to, 1)}T00:00`);

  if (start === null || end === null) {
    return json({ error: INVALID_FILTER_DATE_MESSAGE }, 400);
  }

  try {
    const db = env.viandas_pro_db;
    const today = todayInArgentina();
    const warningLimit = addDaysToDate(today, WARNING_DAYS);

    // 1. Ventas del período por snapshot (agregado y serie diaria en memoria).
    const salesResult = await db
      .prepare(
        `SELECT sold_at AS sold_at,
                total_amount AS total_amount,
                total_cost AS total_cost
           FROM sales
          WHERE business_id = ?
            AND sold_at >= ? AND sold_at < ?
          ORDER BY sold_at ASC, id ASC`
      )
      .bind(businessId, start, end)
      .all<SaleSummaryRow>();

    // 2. Unidades vendidas y costo por receta, reconstruidos desde componentes.
    const varietyResult = await db
      .prepare(
        `SELECT p.recipe_id AS recipe_id,
                r.name AS recipe_name,
                SUM(c.quantity * sl.quantity) AS units_sold,
                SUM(c.total_cost) AS total_cost
           FROM sale_line_components AS c
           JOIN sale_lines AS sl
             ON sl.id = c.sale_line_id AND sl.business_id = c.business_id
           JOIN sales AS s
             ON s.id = sl.sale_id AND s.business_id = sl.business_id
           JOIN productions AS p
             ON p.id = c.production_id AND p.business_id = c.business_id
           JOIN recipes AS r
             ON r.id = p.recipe_id AND r.business_id = p.business_id
          WHERE c.business_id = ?
            AND s.sold_at >= ? AND s.sold_at < ?
          GROUP BY p.recipe_id, r.name`
      )
      .bind(businessId, start, end)
      .all<VarietyAggregateRow>();

    // 3. Producción del período por snapshot.
    const productionResult = await db
      .prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(portions), 0) AS portions,
                COALESCE(SUM(total_cost), 0) AS total_cost
           FROM productions
          WHERE business_id = ?
            AND produced_at >= ? AND produced_at < ?`
      )
      .bind(businessId, start, end)
      .first<ProductionAggregateRow>();

    // 4. Descartes del período por snapshot, separados por tipo de pérdida.
    const discardResult = await db
      .prepare(
        `SELECT COUNT(*) AS count,
                COALESCE(SUM(total_loss), 0) AS total_loss,
                COALESCE(SUM(CASE WHEN item_type = 'vianda' THEN total_loss ELSE 0 END), 0) AS vianda_loss,
                COALESCE(SUM(CASE WHEN item_type = 'ingredient' THEN total_loss ELSE 0 END), 0) AS ingredient_loss,
                COALESCE(SUM(CASE WHEN item_type = 'vianda' THEN quantity ELSE 0 END), 0) AS discarded_viandas
           FROM discards
          WHERE business_id = ?
            AND discarded_at >= ? AND discarded_at < ?`
      )
      .bind(businessId, start, end)
      .first<DiscardAggregateRow>();

    // 5. Compras del período: `purchase_date` es una fecha local `YYYY-MM-DD`,
    //    así que se compara como fecha argentina inclusiva `[from, to]`.
    const purchasesResult = await db
      .prepare(
        `SELECT quantity AS quantity, unit_cost AS unit_cost
           FROM ingredient_lots
          WHERE business_id = ?
            AND purchase_date >= ? AND purchase_date <= ?`
      )
      .bind(businessId, period.from, period.to)
      .all<PurchaseLotRow>();

    // 6. Producciones con stock remanente: stock vendible y alertas de viandas.
    //    Se traen todas las que tienen porciones y se clasifican en memoria por
    //    vencimiento (una sola consulta, sin N+1).
    const productionStockResult = await db
      .prepare(
        `SELECT p.id AS id,
                p.recipe_id AS recipe_id,
                r.name AS recipe_name,
                p.remaining_portions AS remaining_portions,
                p.cost_per_portion AS cost_per_portion,
                p.expiration_date AS expiration_date
           FROM productions AS p
           JOIN recipes AS r
             ON r.id = p.recipe_id AND r.business_id = p.business_id
          WHERE p.business_id = ?
            AND p.remaining_portions > 0
          ORDER BY p.expiration_date ASC, p.id ASC`
      )
      .bind(businessId)
      .all<ProductionStockRow>();

    // 7. Ingredientes: stock bajo (solo activos) y valor de inventario (todos).
    const ingredientsResult = await db
      .prepare(
        `SELECT id AS id,
                name AS name,
                unit AS unit,
                min_stock AS min_stock,
                active AS active
           FROM ingredients
          WHERE business_id = ?`
      )
      .bind(businessId)
      .all<IngredientBasicRow>();

    // 8. Lotes: valor de inventario (incluye vencidos), stock bajo y por vencer.
    const lotsResult = await db
      .prepare(
        `SELECT id AS id,
                ingredient_id AS ingredient_id,
                remaining_quantity AS remaining_quantity,
                unit_cost AS unit_cost,
                expiration_date AS expiration_date
           FROM ingredient_lots
          WHERE business_id = ?`
      )
      .bind(businessId)
      .all<LotBasicRow>();

    // 9. Conteo de recetas (los ingredientes salen del listado anterior).
    const recipesCountRow = await db
      .prepare("SELECT COUNT(*) AS total FROM recipes WHERE business_id = ?")
      .bind(businessId)
      .first<{ total: number }>();

    // --- Ventas del período (snapshots) -------------------------------------
    const sales = salesResult.results;
    let salesAmountSum = 0;
    let salesCostSum = 0;

    for (const row of sales) {
      salesAmountSum += row.total_amount;
      salesCostSum += row.total_cost;
    }

    const totalAmount = roundMoney(salesAmountSum);
    const totalCost = roundMoney(salesCostSum);
    const grossProfit = roundMoney(totalAmount - totalCost);
    const marginPct =
      totalAmount > 0
        ? roundMoney((grossProfit / totalAmount) * 100)
        : null;

    // --- Serie diaria: una entrada por cada día del rango -------------------
    type DayBucket = { amount: number; cost: number; count: number };
    const buckets = new Map<string, DayBucket>();

    for (const row of sales) {
      const day = todayInArgentina(new Date(row.sold_at));
      const bucket = buckets.get(day) ?? { amount: 0, cost: 0, count: 0 };
      bucket.amount += row.total_amount;
      bucket.cost += row.total_cost;
      bucket.count += 1;
      buckets.set(day, bucket);
    }

    const dayCount = daysBetween(period.from, period.to) + 1;
    const dailySeries: Array<{
      date: string;
      totalAmount: number;
      totalCost: number;
      gain: number;
      salesCount: number;
    }> = [];

    for (let index = 0; index < dayCount; index += 1) {
      const date = addDaysToDate(period.from, index);
      const bucket = buckets.get(date);
      const amount = roundMoney(bucket?.amount ?? 0);
      const cost = roundMoney(bucket?.cost ?? 0);

      dailySeries.push({
        date,
        totalAmount: amount,
        totalCost: cost,
        gain: roundMoney(amount - cost),
        salesCount: bucket?.count ?? 0,
      });
    }

    // --- Unidades y variedades (reconstrucción desde componentes) -----------
    const varietyRows = varietyResult.results;
    let unitsTotal = 0;

    for (const row of varietyRows) {
      unitsTotal += row.units_sold;
    }

    const unitsSold = roundQuantity(unitsTotal);

    const topVarieties = [...varietyRows]
      .filter((row) => row.units_sold > 0)
      .sort((left, right) => right.units_sold - left.units_sold)
      .slice(0, TOP_VARIETIES_LIMIT)
      .map((row) => ({
        recipeId: row.recipe_id,
        recipeName: row.recipe_name,
        unitsSold: roundQuantity(row.units_sold),
      }));

    const varietyCosts = [...varietyRows]
      .sort((left, right) => right.total_cost - left.total_cost)
      .slice(0, TOP_VARIETIES_LIMIT)
      .map((row) => ({
        recipeId: row.recipe_id,
        recipeName: row.recipe_name,
        unitsSold: roundQuantity(row.units_sold),
        totalCost: roundMoney(row.total_cost),
      }));

    // --- Producción del período ---------------------------------------------
    const productionAggregate = productionResult ?? {
      count: 0,
      portions: 0,
      total_cost: 0,
    };
    const production = {
      count: productionAggregate.count,
      portions: roundQuantity(productionAggregate.portions),
      totalCost: roundMoney(productionAggregate.total_cost),
    };

    // --- Descartes del período ----------------------------------------------
    const discardAggregate = discardResult ?? {
      count: 0,
      total_loss: 0,
      vianda_loss: 0,
      ingredient_loss: 0,
      discarded_viandas: 0,
    };
    const discards = {
      count: discardAggregate.count,
      totalLoss: roundMoney(discardAggregate.total_loss),
      viandaLoss: roundMoney(discardAggregate.vianda_loss),
      ingredientLoss: roundMoney(discardAggregate.ingredient_loss),
      discardedViandas: roundQuantity(discardAggregate.discarded_viandas),
    };

    // --- Compras del período (inversión en stock, nunca se resta) -----------
    const purchasesTotal = sumMoney(
      purchasesResult.results.map((row) =>
        multiplyMoney(row.quantity, row.unit_cost)
      )
    );
    const purchases = { totalCost: purchasesTotal };

    // Resultado estimado tras descartes: ganancia bruta − pérdidas.
    const afterDiscards = roundMoney(grossProfit - discards.totalLoss);

    // --- Stock actual de viandas y alertas de viandas -----------------------
    const ingredients = ingredientsResult.results;
    const ingredientById = new Map(
      ingredients.map((ingredient) => [ingredient.id, ingredient])
    );

    let viandasAvailable = 0;
    const viandasValueParts: number[] = [];
    const varietiesWithStock = new Set<number>();
    const expiringViandas: Array<{
      productionId: number;
      recipeId: number;
      recipeName: string;
      remainingPortions: number;
      expirationDate: string;
    }> = [];
    const expiredViandasWithStock: Array<{
      productionId: number;
      recipeId: number;
      recipeName: string;
      remainingPortions: number;
      expirationDate: string;
    }> = [];

    // El orden de la consulta (vencimiento ascendente) se conserva en ambas
    // alertas. "Vence hoy" todavía es vendible (D4).
    for (const row of productionStockResult.results) {
      const remaining = row.remaining_portions;
      const expiration = row.expiration_date;

      if (expiration >= today) {
        // Vendible: stock disponible y su valor a costo snapshot.
        viandasAvailable += remaining;
        viandasValueParts.push(
          multiplyMoney(remaining, row.cost_per_portion)
        );
        varietiesWithStock.add(row.recipe_id);

        if (expiration <= warningLimit) {
          expiringViandas.push({
            productionId: row.id,
            recipeId: row.recipe_id,
            recipeName: row.recipe_name,
            remainingPortions: roundQuantity(remaining),
            expirationDate: expiration,
          });
        }
      } else {
        // Vencida con stock: se informa para poder descartarla (E5).
        expiredViandasWithStock.push({
          productionId: row.id,
          recipeId: row.recipe_id,
          recipeName: row.recipe_name,
          remainingPortions: roundQuantity(remaining),
          expirationDate: expiration,
        });
      }
    }

    // --- Ingredientes: valor de inventario, stock bajo y por vencer ---------
    const lotsByIngredient = new Map<number, LotBasicRow[]>();

    for (const lot of lotsResult.results) {
      const bucket = lotsByIngredient.get(lot.ingredient_id) ?? [];
      bucket.push(lot);
      lotsByIngredient.set(lot.ingredient_id, bucket);
    }

    // Valor de inventario: promedio ponderado por ingrediente (incluye vencidos
    // y también inactivos, igual que `totalInventoryValue` en la pantalla).
    const ingredientValueParts: number[] = [];

    for (const ingredient of ingredients) {
      const lots = lotsByIngredient.get(ingredient.id) ?? [];
      const costLots: AverageCostLot[] = lots.map((lot) => ({
        remaining: lot.remaining_quantity,
        unitCost: lot.unit_cost,
      }));
      ingredientValueParts.push(inventoryValue(costLots));
    }

    const inventoryValueTotal = sumMoney(ingredientValueParts);

    // Stock bajo: solo activos con disponible (físico no vencido) ≤ mínimo.
    const lowStock: Array<{
      ingredientId: number;
      name: string;
      availableStock: number;
      minStock: number;
      unit: string;
    }> = [];

    for (const ingredient of ingredients) {
      if (ingredient.active !== 1) {
        continue;
      }

      const lots = lotsByIngredient.get(ingredient.id) ?? [];
      const available = availableStockOf(lots, today);

      if (available <= ingredient.min_stock) {
        lowStock.push({
          ingredientId: ingredient.id,
          name: ingredient.name,
          availableStock: roundQuantity(available),
          minStock: ingredient.min_stock,
          unit: ingredient.unit,
        });
      }
    }

    lowStock.sort((left, right) => left.name.localeCompare(right.name, "es"));

    // Lotes por vencer: con stock y vencimiento entre hoy y hoy + 7 (inclusive).
    const expiringIngredients: Array<{
      ingredientId: number;
      name: string;
      lotId: number;
      remainingQuantity: number;
      unit: string;
      expirationDate: string;
    }> = [];

    for (const lot of lotsResult.results) {
      if (lot.remaining_quantity <= 0) {
        continue;
      }

      const expiration = lot.expiration_date;

      if (expiration === null || expiration === "") {
        continue;
      }

      if (expiration >= today && expiration <= warningLimit) {
        const ingredient = ingredientById.get(lot.ingredient_id);

        if (!ingredient) {
          continue;
        }

        expiringIngredients.push({
          ingredientId: lot.ingredient_id,
          name: ingredient.name,
          lotId: lot.id,
          remainingQuantity: roundQuantity(lot.remaining_quantity),
          unit: ingredient.unit,
          expirationDate: expiration,
        });
      }
    }

    expiringIngredients.sort((left, right) => {
      if (left.expirationDate !== right.expirationDate) {
        return left.expirationDate < right.expirationDate ? -1 : 1;
      }

      return left.lotId - right.lotId;
    });

    const stock = {
      viandasAvailable: roundQuantity(viandasAvailable),
      viandasValue: sumMoney(viandasValueParts),
      varietiesWithStock: varietiesWithStock.size,
      inventoryValue: inventoryValueTotal,
    };

    const alerts = {
      lowStock,
      expiringIngredients,
      expiringViandas,
      expiredViandasWithStock,
    };

    const counts = {
      ingredients: ingredients.length,
      recipes: recipesCountRow?.total ?? 0,
      lowStockCount: lowStock.length,
    };

    return json({
      period: { from: period.from, to: period.to },
      sales: {
        count: sales.length,
        totalAmount,
        totalCost,
        grossProfit,
        marginPct,
        unitsSold,
      },
      production,
      discards,
      purchases,
      afterDiscards,
      stock,
      alerts,
      topVarieties,
      varietyCosts,
      dailySeries,
      counts,
    });
  } catch (error) {
    console.error("Error al generar el dashboard:", error);
    return json({ error: DASHBOARD_ERROR_MESSAGE }, 500);
  }
}
