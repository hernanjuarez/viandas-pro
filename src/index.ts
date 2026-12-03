
import { roundMoney, roundUnitCost } from "./shared/money";
import { validateIngredientName } from "./shared/names";
import { isValidNutrition, type NutritionPer100g } from "./shared/nutrition";
import { isIngredientUnit, roundQuantity } from "./shared/units";

type IngredientRow = {
  id: number;
  name: string;
  category: string;
  unit: string;
  min_stock: number;
  grams_per_unit: number | null;
  active: number;
  grams_per_ml: number | null;
  name_key: string | null;
};

type IngredientNutritionRow = {
  ingredient_id: number;
  kcal_per_100g: number;
  protein_g_per_100g: number;
  carbs_g_per_100g: number;
  fat_g_per_100g: number;
};

const DUPLICATE_INGREDIENT_MESSAGE =
  "Ya existe un ingrediente con ese nombre.";
const NUTRITION_REQUIRED_MESSAGE =
  "Faltan o son inválidos los datos nutricionales del ingrediente. Cargá calorías, proteínas, carbohidratos y grasas por 100 g (pueden ser 0).";

/**
 * El índice único del esquema es la garantía real contra duplicados: si dos
 * altas simultáneas pasan la consulta previa, una falla acá. Se traduce a un
 * 409 de negocio en vez de exponer el error crudo de SQLite.
 */
function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/**
 * Normaliza un valor numérico opcional que llega del cliente (peso por unidad o
 * gramos por mililitro). Vacío, `null` y `undefined` significan "no cargado"
 * (`null`), no cero; un valor presente tiene que ser finito y mayor que cero.
 */
function parseOptionalPositiveNumber(
  value: unknown
): { ok: true; value: number | null } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }

  if (typeof value !== "number" && typeof value !== "string") {
    return { ok: false };
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { ok: false };
  }

  return { ok: true, value: parsed };
}

type RecipeRow = {
  id: number;
  name: string;
  description: string | null;
  portions: number;
};

type RecipeIngredientRow = {
  id: number;
  recipe_id: number;
  ingredient_id: number;
  quantity: number;
};

type LotRow = {
  id: number;
  ingredient_id: number;
  quantity: number;
  remaining_quantity: number;
  unit_cost: number;
  supplier: string | null;
  purchase_date: string;
  expiration_date: string | null;
};

type PurchaseRow = {
  id: number;
  ingredient_id: number;
  ingredient_name: string;
  ingredient_unit: string;
  quantity: number;
  remaining_quantity: number;
  unit_cost: number;
  supplier: string | null;
  purchase_date: string;
  expiration_date: string | null;
  active: number;
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // RUTA DE INGREDIENTES
    if (url.pathname === "/api/ingredients") {
      if (request.method === "GET") {
        try {
          const ingredientsResult = await env.viandas_pro_db
            .prepare("SELECT * FROM ingredients ORDER BY name ASC")
            .all<IngredientRow>();

          const lotsResult = await env.viandas_pro_db
            .prepare("SELECT * FROM ingredient_lots ORDER BY id ASC")
            .all<LotRow>();

          // La nutrición vive en otra tabla (una fila por ingrediente). Se lee
          // entera y se cruza en memoria para no hacer una consulta por fila.
          const nutritionResult = await env.viandas_pro_db
            .prepare("SELECT * FROM ingredient_nutrition")
            .all<IngredientNutritionRow>();

          const nutritionByIngredient = new Map<number, IngredientNutritionRow>();

          for (const row of nutritionResult.results) {
            nutritionByIngredient.set(row.ingredient_id, row);
          }

          const ingredients = ingredientsResult.results.map((ingredient) => {
            const lots = lotsResult.results
              .filter((lot) => lot.ingredient_id === ingredient.id)
              .map((lot) => ({
                id: lot.id,
                quantity: lot.quantity,
                remainingQuantity: lot.remaining_quantity,
                unitCost: lot.unit_cost,
                supplier: lot.supplier || "",
                purchaseDate: lot.purchase_date,
                expirationDate: lot.expiration_date || "",
              }));

            const nutrition = nutritionByIngredient.get(ingredient.id);

            return {
              id: ingredient.id,
              name: ingredient.name,
              category: ingredient.category,
              unit: ingredient.unit,
              minStock: ingredient.min_stock,
              gramsPerUnit: ingredient.grams_per_unit ?? null,
              // Sin fila de nutrición no se inventan ceros: queda `null` para
              // que la UI lo muestre como "pendiente".
              nutrition: nutrition
                ? {
                    kcalPer100g: nutrition.kcal_per_100g,
                    proteinGPer100g: nutrition.protein_g_per_100g,
                    carbsGPer100g: nutrition.carbs_g_per_100g,
                    fatGPer100g: nutrition.fat_g_per_100g,
                  }
                : null,
              gramsPerMl: ingredient.grams_per_ml ?? null,
              nameKey: ingredient.name_key ?? null,
              active: ingredient.active === 1,
              lots,
            };
          });

          return json(ingredients);
        } catch (error) {
          console.error("Error al consultar ingredientes:", error);
          return json(
            { error: "No se pudieron consultar los ingredientes." },
            500
          );
        }
      }

      if (request.method === "POST") {
        try {
          const data = await request.json<{
            ingredientId?: number;
            name?: string;
            category?: string;
            quantity: number;
            unit?: string;
            totalCost: number;
            supplier?: string;
            purchaseDate: string;
            expirationDate?: string;
            minStock?: number;
            gramsPerUnit?: number | null;
            gramsPerMl?: number | string | null;
            nutrition?: NutritionPer100g;
          }>();

          const quantity = Number(data.quantity);
          const totalCost = Number(data.totalCost);

          if (
            !Number.isFinite(quantity) ||
            quantity <= 0 ||
            !Number.isFinite(totalCost) ||
            totalCost < 0 ||
            !data.purchaseDate
          ) {
            return json({ error: "Revisá los datos de la compra." }, 400);
          }

          // La cantidad se guarda con 3 decimales; si es tan chica que redondea
          // a cero, no hay stock posible y se rechaza antes de escribir nada.
          const lotQuantity = roundQuantity(quantity);

          if (lotQuantity <= 0) {
            return json(
              {
                error:
                  "La cantidad es demasiado chica: al redondear queda en cero. Usá una cantidad mayor.",
              },
              400
            );
          }

          // El importe se normaliza a 2 decimales antes de calcular el costo
          // unitario (D3: dinero a 2 decimales, costos unitarios a 6).
          const lotTotalCost = roundMoney(totalCost);

          let ingredientId: number;

          // La creación de un ingrediente nuevo ya deja escrita su primera
          // compra dentro del mismo batch atómico; en ese caso no hay que
          // volver a insertar otro lote después.
          let purchaseAlreadyWritten = false;

          // Compra de un ingrediente existente
          if (data.ingredientId !== undefined) {
            ingredientId = Number(data.ingredientId);

            if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
              return json({ error: "ID de ingrediente inválido." }, 400);
            }

            const existingIngredient = await env.viandas_pro_db
              .prepare("SELECT id FROM ingredients WHERE id = ?")
              .bind(ingredientId)
              .first();

            if (!existingIngredient) {
              return json({ error: "El ingrediente no existe." }, 404);
            }
          } else {
            // Creación de un ingrediente nuevo
            const minStock = Number(data.minStock);
            const gramsPerUnit =
              data.gramsPerUnit === undefined ||
              data.gramsPerUnit === null ||
              data.gramsPerUnit === ("" as unknown)
                ? null
                : Number(data.gramsPerUnit);

            if (
              !data.name?.trim() ||
              !data.category ||
              !data.unit ||
              !Number.isFinite(minStock) ||
              minStock < 0
            ) {
              return json(
                { error: "Revisá los datos del ingrediente." },
                400
              );
            }

            const unit = data.unit;

            if (!isIngredientUnit(unit)) {
              return json(
                {
                  error:
                    "La unidad no es válida. Usá kg, g, l, ml o unidades.",
                },
                400
              );
            }

            if (
              gramsPerUnit !== null &&
              (!Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0)
            ) {
              return json(
                { error: "El peso por unidad debe ser mayor que cero." },
                400
              );
            }

            // Nombre: se guarda tal como lo devuelve el módulo compartido
            // (trim + espacios colapsados, conservando mayúsculas y tildes) y
            // se calcula la clave normalizada para detectar duplicados.
            const nameResult = validateIngredientName(data.name);

            if (!nameResult.ok) {
              // Código interno INVALID_NAME; al usuario solo le llega el texto.
              return json({ error: nameResult.error.message }, 400);
            }

            // La consulta previa es la UX; el índice único es la garantía.
            // No se filtra por `active`: un ingrediente desactivado sigue
            // reservando su nombre para evitar confusiones.
            const duplicated = await env.viandas_pro_db
              .prepare("SELECT id FROM ingredients WHERE name_key = ?")
              .bind(nameResult.nameKey)
              .first();

            if (duplicated) {
              return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
            }

            // Nutrición obligatoria al crear: sin estos cuatro valores no se
            // puede calcular la nutrición de ninguna receta. Se distingue en el
            // código (faltante o inválida), no en el mensaje, y NUNCA se
            // derivan las kcal de los macros: se guardan tal como llegan.
            if (!isValidNutrition(data.nutrition)) {
              return json({ error: NUTRITION_REQUIRED_MESSAGE }, 400);
            }

            const nutrition = data.nutrition;

            // Densidad opcional: vacío es "no cargado" (null), no cero.
            const rawGramsPerMl = data.gramsPerMl;
            const gramsPerMl =
              rawGramsPerMl === undefined ||
              rawGramsPerMl === null ||
              rawGramsPerMl === ""
                ? null
                : Number(rawGramsPerMl);

            if (
              gramsPerMl !== null &&
              (!Number.isFinite(gramsPerMl) || gramsPerMl <= 0)
            ) {
              return json(
                {
                  error:
                    "La densidad debe ser mayor que cero (gramos por mililitro).",
                },
                400
              );
            }

            // Alta atómica: ingrediente + primer lote + nutrición en un solo
            // batch. Los statements corren en secuencia sobre la misma conexión
            // y transacción, pero `last_insert_rowid()` cambia con cada INSERT:
            // tras el statement 2 ya apunta al lote, no al ingrediente. Por eso
            // los statements 2 y 3 resuelven el id con una subconsulta a la fila
            // recién insertada por su clave única `name_key` (única e insertada
            // en este mismo batch), sin depender de estado implícito de la
            // conexión.
            try {
              const batchResults = await env.viandas_pro_db.batch([
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredients
                     (name, name_key, category, unit, min_stock, grams_per_unit, grams_per_ml)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.name,
                    nameResult.nameKey,
                    data.category,
                    unit,
                    minStock,
                    gramsPerUnit,
                    gramsPerMl
                  ),
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredient_lots
                     (ingredient_id, quantity, remaining_quantity, unit_cost, supplier, purchase_date, expiration_date)
                     VALUES ((SELECT id FROM ingredients WHERE name_key = ?), ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.nameKey,
                    lotQuantity,
                    lotQuantity,
                    roundUnitCost(lotTotalCost / lotQuantity),
                    data.supplier?.trim() || null,
                    data.purchaseDate,
                    data.expirationDate || null
                  ),
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredient_nutrition
                     (ingredient_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
                     VALUES ((SELECT id FROM ingredients WHERE name_key = ?), ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.nameKey,
                    nutrition.kcalPer100g,
                    nutrition.proteinGPer100g,
                    nutrition.carbsGPer100g,
                    nutrition.fatGPer100g
                  ),
              ]);

              ingredientId = Number(batchResults[0]?.meta.last_row_id);
              purchaseAlreadyWritten = true;
            } catch (error) {
              // Dos altas simultáneas pueden pasar la consulta previa: el
              // índice único (name_key o lower(trim(name))) corta la segunda.
              if (isUniqueConstraintError(error)) {
                return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
              }

              throw error;
            }
          }

          // Registrar la compra como un lote independiente (solo la compra de
          // un ingrediente existente: el alta nueva ya lo hizo en su batch).
          // `remaining_quantity` nace igual a `quantity`: el stock se calcula
          // con ese campo y el DEFAULT 0 dejaría la compra sin stock.
          if (!purchaseAlreadyWritten) {
            await env.viandas_pro_db
              .prepare(
                `INSERT INTO ingredient_lots
                 (ingredient_id, quantity, remaining_quantity, unit_cost, supplier, purchase_date, expiration_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                ingredientId,
                lotQuantity,
                lotQuantity,
                roundUnitCost(lotTotalCost / lotQuantity),
                data.supplier?.trim() || null,
                data.purchaseDate,
                data.expirationDate || null
              )
              .run();
          }

          return json(
            {
              message: "Compra registrada correctamente.",
              id: ingredientId,
            },
            201
          );
        } catch (error) {
          console.error("Error al guardar la compra:", error);
          return json(
            { error: "No se pudo guardar la compra." },
            500
          );
        }
      }

      return json({ error: "Método no permitido." }, 405);
    }

    // RUTA DE UN INGREDIENTE (edición y baja)
    // El id se extrae con una expresión regular para no aceptar rutas como
    // "/api/ingredients/abc" ni ids negativos o decimales. Las rutas exactas se
    // evalúan antes, así que esta solo captura "/api/ingredients/<id>".
    const ingredientIdMatch = url.pathname.match(/^\/api\/ingredients\/(\d+)$/);

    if (ingredientIdMatch) {
      const ingredientId = Number(ingredientIdMatch[1]);

      if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
        return json({ error: "ID de ingrediente inválido." }, 400);
      }

      if (request.method === "PUT") {
        try {
          // 1. Existencia: se leen la unidad y la categoría actuales porque la
          // unidad es inmutable cuando ya hay compras y la categoría se conserva
          // si el cliente no la manda.
          const existing = await env.viandas_pro_db
            .prepare("SELECT id, category, unit FROM ingredients WHERE id = ?")
            .bind(ingredientId)
            .first<{ id: number; category: string; unit: string }>();

          if (!existing) {
            return json({ error: "El ingrediente no existe." }, 404);
          }

          const data = await request.json<{
            name?: string;
            category?: string;
            unit?: string;
            minStock?: number;
            gramsPerUnit?: number | string | null;
            gramsPerMl?: number | string | null;
            nutrition?: NutritionPer100g;
          }>();

          // 2. Nombre: mismo módulo compartido que el alta (trim, espacios
          // colapsados y clave normalizada para detectar duplicados).
          const nameResult = validateIngredientName(data.name);

          if (!nameResult.ok) {
            return json({ error: nameResult.error.message }, 400);
          }

          // 3. Duplicado: se excluye el propio ingrediente. No se filtra por
          // `active`: un ingrediente desactivado sigue reservando su nombre.
          const duplicated = await env.viandas_pro_db
            .prepare("SELECT id FROM ingredients WHERE name_key = ? AND id <> ?")
            .bind(nameResult.nameKey, ingredientId)
            .first();

          if (duplicated) {
            return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
          }

          // 4. Unidad: mismo mensaje que el alta. Cambiarla dejaría las
          // cantidades y los costos de los lotes en otra unidad, así que solo
          // se permite mientras el ingrediente no tenga compras.
          if (!isIngredientUnit(data.unit)) {
            return json(
              {
                error: "La unidad no es válida. Usá kg, g, l, ml o unidades.",
              },
              400
            );
          }

          const unit = data.unit;

          const lotsCount = await env.viandas_pro_db
            .prepare(
              "SELECT COUNT(*) AS count FROM ingredient_lots WHERE ingredient_id = ?"
            )
            .bind(ingredientId)
            .first<{ count: number }>();

          if ((lotsCount?.count ?? 0) > 0 && unit !== existing.unit) {
            return json(
              {
                error:
                  "No se puede cambiar la unidad de un ingrediente que ya tiene compras registradas.",
              },
              409
            );
          }

          // Categoría: obligatoria en la práctica (la columna es NOT NULL). Si
          // el cliente no la manda se conserva la actual; si la manda vacía, se
          // rechaza sin escribir nada.
          const category =
            data.category === undefined
              ? existing.category
              : typeof data.category === "string" &&
                  data.category.trim() !== ""
                ? data.category
                : null;

          if (category === null) {
            return json({ error: "Revisá los datos del ingrediente." }, 400);
          }

          // 5. Stock mínimo: finito y no negativo.
          const minStock = Number(data.minStock);

          if (!Number.isFinite(minStock) || minStock < 0) {
            return json(
              {
                error:
                  "El stock mínimo no es válido. Ingresá un número mayor o igual a cero.",
              },
              400
            );
          }

          // 6. Peso por unidad opcional: vacío es "no cargado" (null), no cero.
          const gramsPerUnitResult = parseOptionalPositiveNumber(
            data.gramsPerUnit
          );

          if (!gramsPerUnitResult.ok) {
            return json(
              { error: "El peso por unidad debe ser mayor que cero." },
              400
            );
          }

          // 7. Densidad opcional: misma regla que el peso por unidad.
          const gramsPerMlResult = parseOptionalPositiveNumber(data.gramsPerMl);

          if (!gramsPerMlResult.ok) {
            return json(
              {
                error:
                  "La densidad debe ser mayor que cero (gramos por mililitro).",
              },
              400
            );
          }

          // 8. Nutrición obligatoria, igual que en el alta: se aceptan ceros y
          // los cuatro valores se guardan tal como llegan (no se derivan kcal).
          if (!isValidNutrition(data.nutrition)) {
            return json({ error: NUTRITION_REQUIRED_MESSAGE }, 400);
          }

          const nutrition = data.nutrition;

          // 9. Escritura atómica de datos maestros + nutrición. No se tocan
          // `active`, los lotes, el stock ni los costos.
          try {
            await env.viandas_pro_db.batch([
              env.viandas_pro_db
                .prepare(
                  `UPDATE ingredients
                   SET name = ?, name_key = ?, category = ?, unit = ?, min_stock = ?, grams_per_unit = ?, grams_per_ml = ?
                   WHERE id = ?`
                )
                .bind(
                  nameResult.name,
                  nameResult.nameKey,
                  category,
                  unit,
                  minStock,
                  gramsPerUnitResult.value,
                  gramsPerMlResult.value,
                  ingredientId
                ),
              env.viandas_pro_db
                .prepare(
                  `INSERT INTO ingredient_nutrition
                   (ingredient_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(ingredient_id) DO UPDATE SET
                     kcal_per_100g = excluded.kcal_per_100g,
                     protein_g_per_100g = excluded.protein_g_per_100g,
                     carbs_g_per_100g = excluded.carbs_g_per_100g,
                     fat_g_per_100g = excluded.fat_g_per_100g,
                     updated_at = CURRENT_TIMESTAMP`
                )
                .bind(
                  ingredientId,
                  nutrition.kcalPer100g,
                  nutrition.proteinGPer100g,
                  nutrition.carbsGPer100g,
                  nutrition.fatGPer100g
                ),
            ]);
          } catch (error) {
            // Dos ediciones simultáneas pueden pasar la consulta previa: los
            // índices únicos de nombre cortan la segunda y se traduce el error
            // crudo de SQLite a un 409 de negocio.
            if (isUniqueConstraintError(error)) {
              return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
            }

            throw error;
          }

          return json({
            message: "Ingrediente actualizado correctamente.",
            id: ingredientId,
          });
        } catch (error) {
          console.error("Error al actualizar el ingrediente:", error);
          return json(
            { error: "No se pudo actualizar el ingrediente." },
            500
          );
        }
      }

      if (request.method === "DELETE") {
        try {
          const existing = await env.viandas_pro_db
            .prepare("SELECT id FROM ingredients WHERE id = ?")
            .bind(ingredientId)
            .first<{ id: number }>();

          if (!existing) {
            return json({ error: "El ingrediente no existe." }, 404);
          }

          // Conteo previo obligatorio: `ingredient_lots.ingredient_id` tiene
          // ON DELETE CASCADE, así que borrar el ingrediente sin mirar antes
          // eliminaría sus compras en silencio. Las otras tres tablas no
          // cascadean, pero también son historial que no se puede perder (§3.7).
          const references = await env.viandas_pro_db
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM ingredient_lots WHERE ingredient_id = ?) AS lots,
                 (SELECT COUNT(*) FROM recipe_ingredients WHERE ingredient_id = ?) AS recipes,
                 (SELECT COUNT(*) FROM production_items WHERE ingredient_id = ?) AS productions,
                 (SELECT COUNT(*) FROM discards WHERE ingredient_id = ?) AS discards`
            )
            .bind(ingredientId, ingredientId, ingredientId, ingredientId)
            .first<{
              lots: number;
              recipes: number;
              productions: number;
              discards: number;
            }>();

          const hasHistory =
            (references?.lots ?? 0) > 0 ||
            (references?.recipes ?? 0) > 0 ||
            (references?.productions ?? 0) > 0 ||
            (references?.discards ?? 0) > 0;

          if (!hasHistory) {
            // Sin historial: borrado físico atómico de la nutrición y del
            // ingrediente. La nutrición se borra explícitamente aunque el FK
            // cascadee, para no depender del orden ni del motor.
            await env.viandas_pro_db.batch([
              env.viandas_pro_db
                .prepare(
                  "DELETE FROM ingredient_nutrition WHERE ingredient_id = ?"
                )
                .bind(ingredientId),
              env.viandas_pro_db
                .prepare("DELETE FROM ingredients WHERE id = ?")
                .bind(ingredientId),
            ]);

            return json({
              message: "Ingrediente eliminado.",
              deleted: true,
              deactivated: false,
            });
          }

          // Con historial: baja lógica. Nunca se borran lotes, recetas,
          // producciones ni descartes. Es idempotente: si ya estaba inactivo,
          // el UPDATE no cambia nada y la respuesta es la misma.
          await env.viandas_pro_db
            .prepare("UPDATE ingredients SET active = 0 WHERE id = ?")
            .bind(ingredientId)
            .run();

          return json({
            message:
              "El ingrediente tiene movimientos registrados, así que no se borra: queda desactivado y su historial se conserva.",
            deleted: false,
            deactivated: true,
          });
        } catch (error) {
          console.error("Error al eliminar el ingrediente:", error);
          return json({ error: "No se pudo eliminar el ingrediente." }, 500);
        }
      }

      return json({ error: "Método no permitido." }, 405);
    }

    // RUTA DE COMPRAS (historial)
    // Todo el historial de compras vive en `ingredient_lots`: cada compra es un
    // lote. No hay tabla de compras ni columna con el importe exacto, así que no
    // se inventa otra fuente: el total se reconstruye desde el costo unitario.
    if (url.pathname === "/api/purchases") {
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

    // RUTA DE RECETAS
    if (url.pathname === "/api/recipes") {
      if (request.method === "GET") {
        try {
          const recipesResult = await env.viandas_pro_db
            .prepare("SELECT * FROM recipes ORDER BY name ASC")
            .all<RecipeRow>();

          const ingredientsResult = await env.viandas_pro_db
            .prepare("SELECT * FROM recipe_ingredients")
            .all<RecipeIngredientRow>();

          const recipes = recipesResult.results.map((recipe) => ({
            id: recipe.id,
            name: recipe.name,
            description: recipe.description || "",
            portions: recipe.portions,
            ingredients: ingredientsResult.results
              .filter((item) => item.recipe_id === recipe.id)
              .map((item) => ({
                ingredientId: item.ingredient_id,
                quantity: item.quantity,
              })),
          }));

          return json(recipes);
        } catch (error) {
          console.error("Error al consultar recetas:", error);
          return json(
            { error: "No se pudieron consultar las recetas." },
            500
          );
        }
      }

      if (request.method === "POST") {
        try {
          const data = await request.json<{
            name: string;
            description?: string;
            portions: number;
            ingredients: {
              ingredientId: number;
              quantity: number;
            }[];
          }>();

          const name = data.name?.trim();
          const portions = Number(data.portions);
          const recipeIngredients = data.ingredients;

          if (
            !name ||
            !Number.isInteger(portions) ||
            portions <= 0 ||
            !Array.isArray(recipeIngredients) ||
            recipeIngredients.length === 0
          ) {
            return json(
              { error: "Revisá los datos de la receta." },
              400
            );
          }

          for (const item of recipeIngredients) {
            if (
              !Number.isInteger(Number(item.ingredientId)) ||
              Number(item.ingredientId) <= 0 ||
              !Number.isFinite(Number(item.quantity)) ||
              Number(item.quantity) <= 0
            ) {
              return json(
                { error: "Revisá los ingredientes y sus cantidades." },
                400
              );
            }

            const ingredient = await env.viandas_pro_db
              .prepare("SELECT id FROM ingredients WHERE id = ?")
              .bind(Number(item.ingredientId))
              .first();

            if (!ingredient) {
              return json(
                { error: "Uno de los ingredientes no existe." },
                400
              );
            }

            // Las cantidades se guardan en la unidad del ingrediente, con
            // hasta 3 decimales. Si una cantidad se redondea a cero se
            // rechaza en vez de guardar un ingrediente que no aporta nada.
            if (roundQuantity(Number(item.quantity)) <= 0) {
              return json(
                {
                  error:
                    "Una de las cantidades es demasiado chica para la unidad del ingrediente. Revisala e intentá de nuevo.",
                },
                400
              );
            }
          }

          const recipeResult = await env.viandas_pro_db
            .prepare(
              `INSERT INTO recipes (name, description, portions)
               VALUES (?, ?, ?)`
            )
            .bind(name, data.description?.trim() || null, portions)
            .run();

          const recipeId = Number(recipeResult.meta.last_row_id);

          for (const item of recipeIngredients) {
            await env.viandas_pro_db
              .prepare(
                `INSERT INTO recipe_ingredients
                 (recipe_id, ingredient_id, quantity)
                 VALUES (?, ?, ?)`
              )
              .bind(
                recipeId,
                Number(item.ingredientId),
                roundQuantity(Number(item.quantity))
              )
              .run();
          }

          return json(
            {
              message: "Receta guardada correctamente.",
              id: recipeId,
            },
            201
          );
        } catch (error) {
          console.error("Error al guardar la receta:", error);
          return json(
            { error: "No se pudo guardar la receta." },
            500
          );
        }
      }

      return json({ error: "Método no permitido." }, 405);
    }

    return json({ error: "Ruta no encontrada." }, 404);
  },
} satisfies ExportedHandler<Env>;
