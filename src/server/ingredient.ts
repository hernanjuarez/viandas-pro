import { validateIngredientName } from "../shared/names";
import { isValidNutrition, type NutritionPer100g } from "../shared/nutrition";
import { isIngredientUnit } from "../shared/units";
import {
  DEACTIVATE_VIA_DELETE_MESSAGE,
  DUPLICATE_INGREDIENT_MESSAGE,
  INVALID_ACTIVE_MESSAGE,
  NUTRITION_REQUIRED_MESSAGE,
  REACTIVATED_MESSAGE,
  UNIT_CHANGE_PURCHASES_MESSAGE,
  UNIT_CHANGE_RECIPES_MESSAGE,
  isUniqueConstraintError,
} from "./errors";
import { json, rejectInvalidBusiness } from "./http";
import { parseOptionalPositiveNumber } from "./validation";

export async function handleIngredient(
  request: Request,
  env: Env,
  businessId: number,
  ingredientId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

      if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
        return json({ error: "ID de ingrediente inválido." }, 400);
      }

      if (request.method === "PUT") {
        try {
          // 1. Existencia: se leen la unidad, la categoría y el estado actuales
          // porque la unidad es inmutable cuando ya hay compras o recetas, la
          // categoría se conserva si el cliente no la manda y el estado solo se
          // reactiva explícitamente. E8.1.3: la búsqueda ya está scopeada por
          // negocio, así que un ingrediente ajeno se comporta como inexistente.
          const existing = await env.viandas_pro_db
            .prepare(
              "SELECT id, category, unit, active FROM ingredients WHERE id = ? AND business_id = ?"
            )
            .bind(ingredientId, businessId)
            .first<{
              id: number;
              category: string;
              unit: string;
              active: number;
            }>();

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
            active?: boolean;
          }>();

          // El estado solo se usa para reactivar. La baja sigue siendo DELETE:
          // aceptar `active: false` acá duplicaría esa operación sin el conteo
          // de historial que protege los datos.
          if (data.active !== undefined) {
            if (typeof data.active !== "boolean") {
              return json({ error: INVALID_ACTIVE_MESSAGE }, 400);
            }

            if (data.active === false) {
              return json({ error: DEACTIVATE_VIA_DELETE_MESSAGE }, 400);
            }
          }

          // Reactivación mínima: `{ active: true }` sin el resto de los campos.
          // Es idempotente y no toca nombre, unidad, stock, lotes ni nutrición.
          const isReactivationOnly =
            data.active === true &&
            data.name === undefined &&
            data.category === undefined &&
            data.unit === undefined &&
            data.minStock === undefined &&
            data.gramsPerUnit === undefined &&
            data.gramsPerMl === undefined &&
            data.nutrition === undefined;

          if (isReactivationOnly) {
            await env.viandas_pro_db
              .prepare(
                "UPDATE ingredients SET active = 1 WHERE id = ? AND business_id = ?"
              )
              .bind(ingredientId, businessId)
              .run();

            return json({
              message: REACTIVATED_MESSAGE,
              id: ingredientId,
              active: true,
            });
          }

          // 2. Nombre: mismo módulo compartido que el alta (trim, espacios
          // colapsados y clave normalizada para detectar duplicados).
          const nameResult = validateIngredientName(data.name);

          if (!nameResult.ok) {
            return json({ error: nameResult.error.message }, 400);
          }

          // 3. Duplicado: se excluye el propio ingrediente. No se filtra por
          // `active`: un ingrediente desactivado sigue reservando su nombre.
          // E8.1.3: el nombre es único por negocio, no global.
          const duplicated = await env.viandas_pro_db
            .prepare(
              "SELECT id FROM ingredients WHERE name_key = ? AND id <> ? AND business_id = ?"
            )
            .bind(nameResult.nameKey, ingredientId, businessId)
            .first();

          if (duplicated) {
            return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
          }

          // 4. Unidad: mismo mensaje que el alta. Cambiarla dejaría las
          // cantidades de los lotes y de las recetas expresadas en otra unidad,
          // así que solo se permite si el ingrediente no tiene compras ni
          // recetas asociadas. Se cuentan todas las recetas, activas o no: la
          // cantidad guardada ya está en la unidad vieja.
          if (!isIngredientUnit(data.unit)) {
            return json(
              {
                error: "La unidad no es válida. Usá kg, g, l, ml o unidades.",
              },
              400
            );
          }

          const unit = data.unit;

          const references = await env.viandas_pro_db
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM ingredient_lots WHERE ingredient_id = ? AND business_id = ?) AS lots,
                 (SELECT COUNT(*) FROM recipe_ingredients WHERE ingredient_id = ? AND business_id = ?) AS recipes`
            )
            .bind(ingredientId, businessId, ingredientId, businessId)
            .first<{ lots: number; recipes: number }>();

          if (unit !== existing.unit) {
            if ((references?.lots ?? 0) > 0) {
              return json(
                { error: UNIT_CHANGE_PURCHASES_MESSAGE },
                409
              );
            }

            if ((references?.recipes ?? 0) > 0) {
              return json(
                { error: UNIT_CHANGE_RECIPES_MESSAGE },
                409
              );
            }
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

          // El estado solo cambia si el cliente pide reactivar; una edición
          // completa sin `active` conserva el estado actual.
          const nextActive = data.active === true ? 1 : existing.active;

          // 9. Escritura atómica de datos maestros + nutrición + estado. No se
          // tocan los lotes, el stock ni los costos.
          try {
            await env.viandas_pro_db.batch([
              env.viandas_pro_db
                .prepare(
                  `UPDATE ingredients
                   SET name = ?, name_key = ?, category = ?, unit = ?, min_stock = ?, grams_per_unit = ?, grams_per_ml = ?, active = ?
                   WHERE id = ? AND business_id = ?`
                )
                .bind(
                  nameResult.name,
                  nameResult.nameKey,
                  category,
                  unit,
                  minStock,
                  gramsPerUnitResult.value,
                  gramsPerMlResult.value,
                  nextActive,
                  ingredientId,
                  businessId
                ),
              env.viandas_pro_db
                .prepare(
                  `INSERT INTO ingredient_nutrition
                   (ingredient_id, business_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(ingredient_id) DO UPDATE SET
                     business_id = excluded.business_id,
                     kcal_per_100g = excluded.kcal_per_100g,
                     protein_g_per_100g = excluded.protein_g_per_100g,
                     carbs_g_per_100g = excluded.carbs_g_per_100g,
                     fat_g_per_100g = excluded.fat_g_per_100g,
                     updated_at = CURRENT_TIMESTAMP`
                )
                .bind(
                  ingredientId,
                  businessId,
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
            .prepare(
              "SELECT id FROM ingredients WHERE id = ? AND business_id = ?"
            )
            .bind(ingredientId, businessId)
            .first<{ id: number }>();

          if (!existing) {
            return json({ error: "El ingrediente no existe." }, 404);
          }

          // Conteo previo obligatorio: `ingredient_lots.ingredient_id` tiene
          // ON DELETE CASCADE, así que borrar el ingrediente sin mirar antes
          // eliminaría sus compras en silencio. Las otras tres tablas no
          // cascadean, pero también son historial que no se puede perder (§3.7).
          // E8.1.3: cada conteo se limita al negocio; el ingrediente ya está
          // scopeado, así que un historial ajeno no bloquea ni habilita la baja.
          const references = await env.viandas_pro_db
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM ingredient_lots WHERE ingredient_id = ? AND business_id = ?) AS lots,
                 (SELECT COUNT(*) FROM recipe_ingredients WHERE ingredient_id = ? AND business_id = ?) AS recipes,
                 (SELECT COUNT(*) FROM production_items WHERE ingredient_id = ? AND business_id = ?) AS productions,
                 (SELECT COUNT(*) FROM discards WHERE ingredient_id = ? AND business_id = ?) AS discards`
            )
            .bind(
              ingredientId,
              businessId,
              ingredientId,
              businessId,
              ingredientId,
              businessId,
              ingredientId,
              businessId
            )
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
                  "DELETE FROM ingredient_nutrition WHERE ingredient_id = ? AND business_id = ?"
                )
                .bind(ingredientId, businessId),
              env.viandas_pro_db
                .prepare(
                  "DELETE FROM ingredients WHERE id = ? AND business_id = ?"
                )
                .bind(ingredientId, businessId),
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
            .prepare(
              "UPDATE ingredients SET active = 0 WHERE id = ? AND business_id = ?"
            )
            .bind(ingredientId, businessId)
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
