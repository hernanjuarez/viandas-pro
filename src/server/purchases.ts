import { roundMoney } from "../shared/money";
import { json, rejectInvalidBusiness } from "./http";
import type { PurchaseRow } from "./types";

/**
 * Error esperable cuando la columna `ingredients.active` todavía no existe
 * porque la migración 0005 no se aplicó. Se detecta por mensaje (`no such
 * column: i.active`) porque D1 no expone un código de error de esquema tipado.
 */
function isMissingActiveColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such column/i.test(message) && /active/i.test(message);
}

/**
 * Historial de compras sobre `ingredient_lots` (cada compra es un lote).
 *
 * `active` viaja siempre en la respuesta. Si la columna todavía no existe
 * (0005 pendiente) se selecciona la constante 1: antes de la baja lógica todos
 * los ingredientes eran activos, así que el contrato no cambia y no se
 * inventan datos.
 *
 * E8.1.3: el historial se limita al negocio de la sesión. Se filtra la raíz
 * (`ingredient_lots.business_id`) y el JOIN exige que el ingrediente sea del
 * mismo negocio que el lote, así una fila hija nunca expone un ingrediente
 * ajeno (defensa aunque la FK sea simple).
 */
function buildPurchasesQuery(includeActiveColumn: boolean): string {
  const activeColumn = includeActiveColumn
    ? "i.active AS active"
    : "1 AS active";

  return `SELECT
              l.id AS id,
              l.ingredient_id AS ingredient_id,
              i.name AS ingredient_name,
              i.unit AS ingredient_unit,
              l.quantity AS quantity,
              l.remaining_quantity AS remaining_quantity,
              l.unit_cost AS unit_cost,
              l.supplier AS supplier,
              l.purchase_date AS purchase_date,
              l.expiration_date AS expiration_date,
              ${activeColumn}
            FROM ingredient_lots AS l
            JOIN ingredients AS i
              ON i.id = l.ingredient_id AND i.business_id = l.business_id
            WHERE l.business_id = ?`;
}

export async function handlePurchases(
  request: Request,
  env: Env,
  businessId: number,
  url: URL
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  // RUTA DE COMPRAS (historial)
  // Todo el historial de compras vive en `ingredient_lots`: cada compra es un
  // lote. No hay tabla de compras ni columna con el importe exacto, así que no
  // se inventa otra fuente: el total se reconstruye desde el costo unitario.
  if (request.method === "GET") {
    try {
      const rawIngredientId = url.searchParams.get("ingredientId");
      let ingredientFilter: number | null = null;

      if (rawIngredientId !== null) {
        if (
          !/^\d+$/.test(rawIngredientId) ||
          Number(rawIngredientId) <= 0
        ) {
          return json({ error: "ID de ingrediente inválido." }, 400);
        }

        ingredientFilter = Number(rawIngredientId);
      }

      const orderClause = "ORDER BY l.purchase_date DESC, l.id DESC";

      const loadRows = (includeActiveColumn: boolean) => {
        const baseQuery = buildPurchasesQuery(includeActiveColumn);

        const statement =
          ingredientFilter === null
            ? env.viandas_pro_db
                .prepare(`${baseQuery} ${orderClause}`)
                .bind(businessId)
            : env.viandas_pro_db
                .prepare(
                  `${baseQuery} AND l.ingredient_id = ? ${orderClause}`
                )
                .bind(businessId, ingredientFilter);

        return statement.all<PurchaseRow>();
      };

      let result: D1Result<PurchaseRow>;

      try {
        result = await loadRows(true);
      } catch (error) {
        // Esquema pendiente: se reintenta sin la columna `active` y con 1 fijo.
        // Cualquier otro error de base se propaga para no ocultar fallas reales.
        if (!isMissingActiveColumnError(error)) {
          throw error;
        }

        console.warn(
          "La columna ingredients.active no existe todavía (migración 0005 pendiente): GET /api/purchases devuelve active = true."
        );
        result = await loadRows(false);
      }

      const purchases = result.results.map((row) => ({
        id: row.id,
        ingredientId: row.ingredient_id,
        ingredientName: row.ingredient_name,
        ingredientUnit: row.ingredient_unit,
        quantity: row.quantity,
        remainingQuantity: row.remaining_quantity,
        unitCost: row.unit_cost,
        // El importe exacto de la compra no se guardó como columna. El costo
        // unitario guardado (6 decimales) por la cantidad vuelve al importe
        // original redondeado a 2 decimales: esto lo reconcilia, no inventa
        // una fuente nueva.
        totalCost: roundMoney(row.unit_cost * row.quantity),
        supplier: row.supplier || "",
        purchaseDate: row.purchase_date,
        expirationDate: row.expiration_date || "",
        active: row.active === 1,
      }));

      return json(purchases);
    } catch (error) {
      console.error("Error al consultar las compras:", error);
      return json(
        { error: "No se pudieron consultar las compras." },
        500
      );
    }
  }

  return json({ error: "Método no permitido." }, 405);
}
