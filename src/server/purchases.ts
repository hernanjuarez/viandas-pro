import { roundMoney } from "../shared/money";
import { json } from "./http";
import type { PurchaseRow } from "./types";

export async function handlePurchases(
  request: Request,
  env: Env,
  url: URL
): Promise<Response> {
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

      const baseQuery = `SELECT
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
              i.active AS active
            FROM ingredient_lots AS l
            JOIN ingredients AS i ON i.id = l.ingredient_id`;

      const orderClause = "ORDER BY l.purchase_date DESC, l.id DESC";

      const statement =
        ingredientFilter === null
          ? env.viandas_pro_db.prepare(`${baseQuery} ${orderClause}`)
          : env.viandas_pro_db
              .prepare(
                `${baseQuery} WHERE l.ingredient_id = ? ${orderClause}`
              )
              .bind(ingredientFilter);

      const result = await statement.all<PurchaseRow>();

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
