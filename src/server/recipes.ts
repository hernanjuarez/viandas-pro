import {
  computeRecipeCost,
  weightedAverageUnitCost,
  type RecipeCostItem,
  type RecipeCostResult,
} from "../shared/costs";
import { normalizeIngredientName, validateIngredientName } from "../shared/names";
import { roundQuantity } from "../shared/units";
import { inactiveIngredientRecipeMessage } from "./errors";
import { json, rejectInvalidBusiness } from "./http";
import type {
  IngredientCostLotRow,
  RecipeIngredientRow,
  RecipeIngredientWithNameRow,
  RecipeRow,
} from "./types";

// Mensajes en español rioplatense. Los códigos de error internos no se exponen.
const INVALID_RECIPE_DATA_MESSAGE = "Revisá los datos de la receta.";
const EMPTY_RECIPE_NAME_MESSAGE = "El nombre de la receta no puede estar vacío.";
const DUPLICATE_RECIPE_NAME_MESSAGE = "Ya existe una receta con ese nombre.";
const DUPLICATE_RECIPE_INGREDIENT_MESSAGE =
  "No se puede repetir el mismo ingrediente en una misma receta.";
const INVALID_INGREDIENTS_MESSAGE = "Revisá los ingredientes y sus cantidades.";
const MISSING_INGREDIENT_MESSAGE = "Uno de los ingredientes no existe.";
const QUANTITY_TOO_SMALL_MESSAGE =
  "Una de las cantidades es demasiado chica para la unidad del ingrediente. Revisala e intentá de nuevo.";
const MISSING_RECIPE_MESSAGE = "La receta no existe.";
const INVALID_RECIPE_ID_MESSAGE = "ID de receta inválido.";
const INVALID_RECIPE_ACTIVE_MESSAGE = "El estado de la receta no es válido.";
const DEACTIVATE_RECIPE_VIA_DELETE_MESSAGE =
  "Para desactivar una receta usá la opción de baja.";
const RECIPE_REACTIVATED_MESSAGE = "Receta reactivada correctamente.";

type RecipeIngredientInput = {
  ingredientId: number;
  quantity: number;
};

type RecipeInput = {
  name?: unknown;
  description?: unknown;
  portions?: unknown;
  ingredients?: unknown;
  active?: unknown;
};

type ParsedRecipeInput = {
  name: string;
  description: string | null;
  portions: number;
  items: RecipeIngredientInput[];
};

type RecipeValidationResult =
  | { ok: true; value: ParsedRecipeInput }
  | { ok: false; status: number; error: string };

/**
 * Lee el cuerpo de la receta sin dejar que un JSON mal formado se convierta en
 * un 500. Devuelve `null` cuando el cuerpo no es un objeto válido; el llamador
 * responde 400 con un mensaje accionable.
 */
async function readRecipeInput(request: Request): Promise<RecipeInput | null> {
  try {
    return await request.json<RecipeInput>();
  } catch {
    return null;
  }
}

/**
 * Compara nombres de receta con la misma clave que usan los ingredientes
 * (minúsculas, sin diacríticos y con espacios colapsados). Las recetas no
 * tienen índice único de nombre, así que el duplicado se detecta acá.
 */
function normalizeRecipeName(name: string): string {
  return normalizeIngredientName(name);
}

/**
 * Agrupa los lotes con stock por ingrediente y calcula su promedio ponderado
 * actual (§4.2: incluye vencidos, porque siguen siendo stock físico). Devuelve
 * además qué ingredientes tienen al menos un lote con stock para poder avisar
 * cuándo el costo no es calculable por falta de compras.
 */
function averageCostByIngredient(lots: readonly IngredientCostLotRow[]): {
  averages: Map<number, number>;
  stocked: Set<number>;
} {
  const grouped = new Map<
    number,
    Array<{ remaining: number; unitCost: number }>
  >();
  const stocked = new Set<number>();

  for (const lot of lots) {
    if (!Number.isFinite(lot.remaining_quantity) || lot.remaining_quantity <= 0) {
      continue;
    }

    const bucket = grouped.get(lot.ingredient_id) ?? [];
    bucket.push({
      remaining: lot.remaining_quantity,
      unitCost: lot.unit_cost,
    });
    grouped.set(lot.ingredient_id, bucket);
    stocked.add(lot.ingredient_id);
  }

  const averages = new Map<number, number>();

  for (const [ingredientId, bucket] of grouped) {
    averages.set(ingredientId, weightedAverageUnitCost(bucket));
  }

  return { averages, stocked };
}

/**
 * Costo de una receta tolerante a datos históricos raros: si las porciones no
 * son válidas no se puede costear y se devuelve cero en vez de romper el
 * listado entero. Las recetas nuevas siempre se validan al escribir.
 */
function safeRecipeCost(
  items: readonly RecipeCostItem[],
  portions: number
): RecipeCostResult {
  if (!Number.isFinite(portions) || portions <= 0) {
    return {
      totalCost: 0,
      costPerPortion: 0,
      perIngredient: items.map((item) => ({
        ingredientId: item.ingredientId,
        cost: 0,
      })),
    };
  }

  return computeRecipeCost(items, portions);
}

/**
 * Valida de punta a punta el cuerpo de una receta (alta o edición completa).
 * El orden es deliberado:
 *  1. datos de la receta,
 *  2. datos y cantidades de CADA ingrediente (incluye existencia),
 *  3. estado inactivo (N3),
 *  4. ingrediente repetido,
 *  5. nombre de receta duplicado.
 *
 * El estado inactivo gana sobre el ingrediente repetido para que una receta con
 * un ingrediente desactivado repetido responda 409 (R8) y no un 400 genérico.
 */
async function validateRecipeInput(
  db: D1Database,
  businessId: number,
  data: RecipeInput | null,
  excludeRecipeId?: number
): Promise<RecipeValidationResult> {
  if (data === null || typeof data !== "object") {
    return { ok: false, status: 400, error: INVALID_RECIPE_DATA_MESSAGE };
  }

  if (
    data.description !== undefined &&
    data.description !== null &&
    typeof data.description !== "string"
  ) {
    return { ok: false, status: 400, error: INVALID_RECIPE_DATA_MESSAGE };
  }

  const nameResult = validateIngredientName(data.name);

  if (!nameResult.ok) {
    return { ok: false, status: 400, error: EMPTY_RECIPE_NAME_MESSAGE };
  }

  const portions = Number(data.portions);
  const recipeIngredients = data.ingredients;

  if (
    !Number.isInteger(portions) ||
    portions <= 0 ||
    !Array.isArray(recipeIngredients) ||
    recipeIngredients.length === 0
  ) {
    return { ok: false, status: 400, error: INVALID_RECIPE_DATA_MESSAGE };
  }

  const ingredientRows: Array<{ id: number; name: string; active: number }> = [];
  const items: RecipeIngredientInput[] = [];

  for (const raw of recipeIngredients as Array<{
    ingredientId?: unknown;
    quantity?: unknown;
  }>) {
    const ingredientId = Number(raw?.ingredientId);
    const quantity = Number(raw?.quantity);

    if (
      !Number.isInteger(ingredientId) ||
      ingredientId <= 0 ||
      !Number.isFinite(quantity) ||
      quantity <= 0
    ) {
      return { ok: false, status: 400, error: INVALID_INGREDIENTS_MESSAGE };
    }

    const ingredient = await db
      .prepare(
        "SELECT id, name, active FROM ingredients WHERE id = ? AND business_id = ?"
      )
      .bind(ingredientId, businessId)
      .first<{ id: number; name: string; active: number }>();

    if (!ingredient) {
      return { ok: false, status: 400, error: MISSING_INGREDIENT_MESSAGE };
    }

    // Las cantidades se guardan en la unidad del ingrediente, con hasta 3
    // decimales. Una cantidad que redondea a cero no aporta nada y se rechaza.
    const roundedQuantity = roundQuantity(quantity);

    if (roundedQuantity <= 0) {
      return { ok: false, status: 400, error: QUANTITY_TOO_SMALL_MESSAGE };
    }

    ingredientRows.push(ingredient);
    items.push({ ingredientId, quantity: roundedQuantity });
  }

  // N3: un ingrediente desactivado no entra en una receta nueva ni en una
  // edición. GET y recetas históricas no se bloquean.
  for (const ingredient of ingredientRows) {
    if (ingredient.active !== 1) {
      return {
        ok: false,
        status: 409,
        error: inactiveIngredientRecipeMessage(ingredient.name),
      };
    }
  }

  const seenIngredientIds = new Set<number>();

  for (const item of items) {
    if (seenIngredientIds.has(item.ingredientId)) {
      return {
        ok: false,
        status: 400,
        error: DUPLICATE_RECIPE_INGREDIENT_MESSAGE,
      };
    }

    seenIngredientIds.add(item.ingredientId);
  }

  // Nombre duplicado: se comparan TODAS las recetas del negocio, activas o
  // inactivas, para no reutilizar un nombre que el usuario ya conoce. En edición
  // se excluye la propia receta. E8.1.3: dos negocios pueden tener la misma
  // receta; el duplicado se evalúa solo dentro del negocio.
  const recipesResult = await db
    .prepare("SELECT id, name FROM recipes WHERE business_id = ?")
    .bind(businessId)
    .all<{ id: number; name: string }>();

  const duplicated = recipesResult.results.some(
    (recipe) =>
      recipe.id !== excludeRecipeId &&
      normalizeRecipeName(recipe.name) === nameResult.nameKey
  );

  if (duplicated) {
    return { ok: false, status: 409, error: DUPLICATE_RECIPE_NAME_MESSAGE };
  }

  return {
    ok: true,
    value: {
      name: nameResult.name,
      description:
        typeof data.description === "string"
          ? data.description.trim() || null
          : null,
      portions,
      items,
    },
  };
}

/**
 * Listado de recetas con su costo total y por porción, calculado con el
 * promedio ponderado actual del stock (§4.2). Incluye recetas inactivas.
 *
 * La forma de `ingredients` se mantiene en `{ ingredientId, quantity }` por
 * compatibilidad con el frontend actual; los costos van a nivel de receta.
 */
export async function handleRecipes(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (request.method === "GET") {
    try {
      const [recipesResult, recipeIngredientsResult, lotsResult] =
        await Promise.all([
          env.viandas_pro_db
            .prepare(
              "SELECT * FROM recipes WHERE business_id = ? ORDER BY name ASC"
            )
            .bind(businessId)
            .all<RecipeRow>(),
          env.viandas_pro_db
            .prepare(
              "SELECT * FROM recipe_ingredients WHERE business_id = ?"
            )
            .bind(businessId)
            .all<RecipeIngredientRow>(),
          env.viandas_pro_db
            .prepare(
              `SELECT ingredient_id, remaining_quantity, unit_cost
                 FROM ingredient_lots
                WHERE business_id = ? AND remaining_quantity > 0`
            )
            .bind(businessId)
            .all<IngredientCostLotRow>(),
        ]);

      const { averages, stocked } = averageCostByIngredient(lotsResult.results);

      const ingredientsByRecipe = new Map<number, RecipeIngredientRow[]>();

      for (const row of recipeIngredientsResult.results) {
        const bucket = ingredientsByRecipe.get(row.recipe_id) ?? [];
        bucket.push(row);
        ingredientsByRecipe.set(row.recipe_id, bucket);
      }

      const recipes = recipesResult.results.map((recipe) => {
        const rows = ingredientsByRecipe.get(recipe.id) ?? [];

        const costItems: RecipeCostItem[] = rows.map((row) => ({
          ingredientId: row.ingredient_id,
          // El listado no expone nombres por ingrediente: solo se usan para el
          // costo, que no depende del nombre.
          name: "",
          quantity: row.quantity,
          averageUnitCost: averages.get(row.ingredient_id) ?? 0,
        }));

        const cost = safeRecipeCost(costItems, recipe.portions);
        const costCalculable =
          rows.length > 0 &&
          recipe.portions > 0 &&
          rows.every((row) => stocked.has(row.ingredient_id));

        return {
          id: recipe.id,
          name: recipe.name,
          description: recipe.description || "",
          portions: recipe.portions,
          active: recipe.active === 1,
          defaultShelfLifeDays: recipe.default_shelf_life_days,
          ingredients: rows.map((row) => ({
            ingredientId: row.ingredient_id,
            quantity: row.quantity,
          })),
          totalCost: cost.totalCost,
          costPerPortion: cost.costPerPortion,
          costCalculable,
        };
      });

      return json(recipes);
    } catch (error) {
      console.error("Error al consultar recetas:", error);
      return json({ error: "No se pudieron consultar las recetas." }, 500);
    }
  }

  if (request.method === "POST") {
    try {
      const data = await readRecipeInput(request);
      const validation = await validateRecipeInput(
        env.viandas_pro_db,
        businessId,
        data
      );

      if (!validation.ok) {
        return json({ error: validation.error }, validation.status);
      }

      const { name, description, portions, items } = validation.value;

      // N6: el id de la cabecera se obtiene con RETURNING en vez de adivinar
      // "la última receta insertada" con un subselect. RETURNING es la forma
      // recomendada por D1 para leer el resultado de una escritura atómica.
      const inserted = await env.viandas_pro_db
        .prepare(
          `INSERT INTO recipes (name, description, portions, business_id)
           VALUES (?, ?, ?, ?)
           RETURNING id`
        )
        .bind(name, description, portions, businessId)
        .first<{ id: number }>();

      if (!inserted) {
        throw new Error("La receta no se insertó: no se obtuvo su id.");
      }

      const recipeId = inserted.id;

      // Las líneas se insertan en un único batch atómico con el id ya conocido.
      // Si el batch falla, D1 no deja líneas a medias, pero la cabecera ya está
      // escrita: se compensa borrándola antes de devolver el error para no
      // dejar una receta huérfana.
      try {
        await env.viandas_pro_db.batch(
          items.map((item) =>
            env.viandas_pro_db
              .prepare(
                `INSERT INTO recipe_ingredients
                   (recipe_id, ingredient_id, quantity, business_id)
                 VALUES (?, ?, ?, ?)`
              )
              .bind(recipeId, item.ingredientId, item.quantity, businessId)
          )
        );
      } catch (error) {
        await env.viandas_pro_db
          .batch([
            env.viandas_pro_db
              .prepare(
                "DELETE FROM recipe_ingredients WHERE recipe_id = ? AND business_id = ?"
              )
              .bind(recipeId, businessId),
            env.viandas_pro_db
              .prepare(
                "DELETE FROM recipes WHERE id = ? AND business_id = ?"
              )
              .bind(recipeId, businessId),
          ])
          .catch((cleanupError) => {
            console.error(
              "No se pudo limpiar la receta huérfana:",
              cleanupError
            );
          });

        throw error;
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
      return json({ error: "No se pudo guardar la receta." }, 500);
    }
  }

  return json({ error: "Método no permitido." }, 405);
}

/**
 * Detalle, edición completa y baja lógica de una receta puntual.
 *
 * - GET: detalle con costo por ingrediente.
 * - PUT: actualización atómica de cabecera + reemplazo de ingredientes.
 * - DELETE: baja lógica (`active = 0`), nunca borrado físico e idempotente.
 */
export async function handleRecipe(
  request: Request,
  env: Env,
  businessId: number,
  recipeId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

  if (!Number.isInteger(recipeId) || recipeId <= 0) {
    return json({ error: INVALID_RECIPE_ID_MESSAGE }, 400);
  }

  if (request.method === "GET") {
    try {
      const recipe = await env.viandas_pro_db
        .prepare("SELECT * FROM recipes WHERE id = ? AND business_id = ?")
        .bind(recipeId, businessId)
        .first<RecipeRow>();

      if (!recipe) {
        return json({ error: MISSING_RECIPE_MESSAGE }, 404);
      }

      const ingredientsResult = await env.viandas_pro_db
        .prepare(
          `SELECT ri.ingredient_id, ri.quantity,
                  i.name AS ingredient_name, i.unit
             FROM recipe_ingredients AS ri
             JOIN ingredients AS i
               ON i.id = ri.ingredient_id AND i.business_id = ri.business_id
            WHERE ri.recipe_id = ? AND ri.business_id = ?
            ORDER BY ri.id ASC`
        )
        .bind(recipeId, businessId)
        .all<RecipeIngredientWithNameRow>();

      const rows = ingredientsResult.results;
      const ingredientIds = rows.map((row) => row.ingredient_id);

      let lotRows: IngredientCostLotRow[] = [];

      if (ingredientIds.length > 0) {
        const placeholders = ingredientIds.map(() => "?").join(", ");
        const lotsResult = await env.viandas_pro_db
          .prepare(
            `SELECT ingredient_id, remaining_quantity, unit_cost
               FROM ingredient_lots
              WHERE business_id = ?
                AND remaining_quantity > 0
                AND ingredient_id IN (${placeholders})`
          )
          .bind(businessId, ...ingredientIds)
          .all<IngredientCostLotRow>();

        lotRows = lotsResult.results;
      }

      const { averages, stocked } = averageCostByIngredient(lotRows);

      const costItems: RecipeCostItem[] = rows.map((row) => ({
        ingredientId: row.ingredient_id,
        name: row.ingredient_name,
        quantity: row.quantity,
        averageUnitCost: averages.get(row.ingredient_id) ?? 0,
      }));

      const cost = safeRecipeCost(costItems, recipe.portions);
      const costCalculable =
        rows.length > 0 &&
        recipe.portions > 0 &&
        rows.every((row) => stocked.has(row.ingredient_id));

      return json({
        id: recipe.id,
        name: recipe.name,
        description: recipe.description || "",
        portions: recipe.portions,
        active: recipe.active === 1,
        defaultShelfLifeDays: recipe.default_shelf_life_days,
        ingredients: rows.map((row, index) => ({
          ingredientId: row.ingredient_id,
          ingredientName: row.ingredient_name,
          unit: row.unit,
          quantity: row.quantity,
          averageUnitCost: costItems[index].averageUnitCost,
          cost: cost.perIngredient[index]?.cost ?? 0,
        })),
        totalCost: cost.totalCost,
        costPerPortion: cost.costPerPortion,
        costCalculable,
      });
    } catch (error) {
      console.error("Error al consultar la receta:", error);
      return json({ error: "No se pudo consultar la receta." }, 500);
    }
  }

  if (request.method === "PUT") {
    try {
      // Se lee el estado actual porque una edición completa sin `active`
      // conserva el estado y la reactivación mínima lo cambia solo a 1.
      const existing = await env.viandas_pro_db
        .prepare(
          "SELECT id, active FROM recipes WHERE id = ? AND business_id = ?"
        )
        .bind(recipeId, businessId)
        .first<{ id: number; active: number }>();

      if (!existing) {
        return json({ error: MISSING_RECIPE_MESSAGE }, 404);
      }

      // El body se lee UNA sola vez: un Request se consume al leerlo.
      const data = await readRecipeInput(request);

      // Estado (D11/D12/D13): `active` solo sirve para reactivar; la baja
      // sigue siendo DELETE. Una edición completa sin `active` conserva el
      // estado actual.
      if (
        data !== null &&
        typeof data === "object" &&
        data.active !== undefined
      ) {
        if (typeof data.active !== "boolean") {
          return json({ error: INVALID_RECIPE_ACTIVE_MESSAGE }, 400);
        }

        if (data.active === false) {
          return json(
            { error: DEACTIVATE_RECIPE_VIA_DELETE_MESSAGE },
            400
          );
        }
      }

      // Reactivación mínima: `{ active: true }` sin el resto de los campos.
      // Es idempotente y no toca ingredientes, nombre, porciones ni vida útil.
      const isReactivationOnly =
        data !== null &&
        typeof data === "object" &&
        data.active === true &&
        data.name === undefined &&
        data.description === undefined &&
        data.portions === undefined &&
        data.ingredients === undefined;

      if (isReactivationOnly) {
        await env.viandas_pro_db
          .prepare(
            "UPDATE recipes SET active = 1 WHERE id = ? AND business_id = ?"
          )
          .bind(recipeId, businessId)
          .run();

        return json({
          message: RECIPE_REACTIVATED_MESSAGE,
          id: recipeId,
          active: true,
        });
      }

      const validation = await validateRecipeInput(
        env.viandas_pro_db,
        businessId,
        data,
        recipeId
      );

      if (!validation.ok) {
        return json({ error: validation.error }, validation.status);
      }

      const { name, description, portions, items } = validation.value;

      // El estado solo cambia si el cliente pide reactivar; una edición
      // completa sin `active` conserva el estado actual.
      const nextActive = data?.active === true ? 1 : existing.active;

      // Edición atómica: la cabecera (incluido el estado) y el reemplazo
      // completo de ingredientes van en un solo batch. `default_shelf_life_days`
      // se conserva (la vida útil se define al producir).
      await env.viandas_pro_db.batch([
        env.viandas_pro_db
          .prepare(
            `UPDATE recipes
                SET name = ?, description = ?, portions = ?, active = ?
              WHERE id = ? AND business_id = ?`
          )
          .bind(name, description, portions, nextActive, recipeId, businessId),
        env.viandas_pro_db
          .prepare(
            "DELETE FROM recipe_ingredients WHERE recipe_id = ? AND business_id = ?"
          )
          .bind(recipeId, businessId),
        ...items.map((item) =>
          env.viandas_pro_db
            .prepare(
              `INSERT INTO recipe_ingredients
                 (recipe_id, ingredient_id, quantity, business_id)
               VALUES (?, ?, ?, ?)`
            )
            .bind(recipeId, item.ingredientId, item.quantity, businessId)
        ),
      ]);

      return json({
        message: "Receta actualizada correctamente.",
        id: recipeId,
      });
    } catch (error) {
      console.error("Error al actualizar la receta:", error);
      return json({ error: "No se pudo actualizar la receta." }, 500);
    }
  }

  if (request.method === "DELETE") {
    try {
      const existing = await env.viandas_pro_db
        .prepare("SELECT id FROM recipes WHERE id = ? AND business_id = ?")
        .bind(recipeId, businessId)
        .first<{ id: number }>();

      if (!existing) {
        return json({ error: MISSING_RECIPE_MESSAGE }, 404);
      }

      // Baja SIEMPRE lógica (§3.7): las recetas conservan historial de
      // producción y ventas. Idempotente: si ya estaba inactiva, no cambia nada.
      await env.viandas_pro_db
        .prepare(
          "UPDATE recipes SET active = 0 WHERE id = ? AND business_id = ?"
        )
        .bind(recipeId, businessId)
        .run();

      return json({
        message: "Receta desactivada correctamente.",
        id: recipeId,
        active: false,
      });
    } catch (error) {
      console.error("Error al desactivar la receta:", error);
      return json({ error: "No se pudo desactivar la receta." }, 500);
    }
  }

  return json({ error: "Método no permitido." }, 405);
}
