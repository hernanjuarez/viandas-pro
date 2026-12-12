import type {
  IngredientNutritionRow,
  IngredientRow,
  LotRow,
} from "./types";

/**
 * `ingredients.active` llega como 1/0 cuando la migración 0005 está aplicada.
 * Si todavía no se aplicó, `SELECT *` no devuelve esa columna y la propiedad
 * queda `undefined`: antes de la 0005 no existía la baja lógica, así que el
 * valor correcto es `true`. De esta forma el listado funciona en bases locales
 * con la 0005 pendiente (ver N5 en AGENTS.md) sin tocar el esquema.
 */
function readActiveFlag(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }

  return value === 1;
}

/**
 * Error esperable cuando la tabla `ingredient_nutrition` todavía no existe
 * porque la migración 0006 no se aplicó. Se detecta por mensaje (`no such
 * table`) porque D1 no expone un código de error de esquema tipado.
 */
function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table/i.test(message);
}

export async function listIngredientsWithLots(
  db: D1Database,
  businessId: number
) {
  // E8.1.3: el listado y sus tablas hijas se limitan al negocio de la sesión.
  // Los ids de ingrediente/lote son globales, pero se filtra también cada hija
  // por `business_id` como defensa aunque la FK sea simple: una fila con otro
  // negocio nunca debe aparecer en el detalle de un ingrediente propio.
  const ingredientsResult = await db
    .prepare("SELECT * FROM ingredients WHERE business_id = ? ORDER BY name ASC")
    .bind(businessId)
    .all<IngredientRow>();

  const lotsResult = await db
    .prepare(
      "SELECT * FROM ingredient_lots WHERE business_id = ? ORDER BY id ASC"
    )
    .bind(businessId)
    .all<LotRow>();

  // La nutrición vive en otra tabla (una fila por ingrediente, migración 0006).
  // Se lee entera y se cruza en memoria para no hacer una consulta por fila.
  //
  // Tolerancia a esquema pendiente: si la 0006 no está aplicada, la tabla no
  // existe y el listado se sirve igual, con nutrición `null` para todos (la UI
  // ya muestra "pendiente" cuando no hay fila). Cualquier otro error de base se
  // propaga: no se ocultan fallas reales.
  let nutritionRows: IngredientNutritionRow[] = [];

  try {
    const nutritionResult = await db
      .prepare(
        "SELECT * FROM ingredient_nutrition WHERE business_id = ?"
      )
      .bind(businessId)
      .all<IngredientNutritionRow>();

    nutritionRows = nutritionResult.results;
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }

    console.warn(
      "La tabla ingredient_nutrition no existe todavía (migración 0006 pendiente): se listan los ingredientes sin datos nutricionales."
    );
  }

  const nutritionByIngredient = new Map<number, IngredientNutritionRow>();

  for (const row of nutritionRows) {
    nutritionByIngredient.set(row.ingredient_id, row);
  }

  return ingredientsResult.results.map((ingredient) => {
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
      // `grams_per_ml` y `name_key` llegan con la 0005: `??` (no `||`) convierte
      // `undefined` en `null` cuando falta la columna, sin confundir "no
      // cargado" con 0 ni con "".
      gramsPerMl: ingredient.grams_per_ml ?? null,
      nameKey: ingredient.name_key ?? null,
      active: readActiveFlag(ingredient.active),
      lots,
    };
  });
}
