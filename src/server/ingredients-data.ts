import type {
  IngredientNutritionRow,
  IngredientRow,
  LotRow,
} from "./types";

export async function listIngredientsWithLots(db: D1Database) {
  const ingredientsResult = await db
    .prepare("SELECT * FROM ingredients ORDER BY name ASC")
    .all<IngredientRow>();

  const lotsResult = await db
    .prepare("SELECT * FROM ingredient_lots ORDER BY id ASC")
    .all<LotRow>();

  // La nutrición vive en otra tabla (una fila por ingrediente). Se lee
  // entera y se cruza en memoria para no hacer una consulta por fila.
  const nutritionResult = await db
    .prepare("SELECT * FROM ingredient_nutrition")
    .all<IngredientNutritionRow>();

  const nutritionByIngredient = new Map<number, IngredientNutritionRow>();

  for (const row of nutritionResult.results) {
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
      gramsPerMl: ingredient.grams_per_ml ?? null,
      nameKey: ingredient.name_key ?? null,
      active: ingredient.active === 1,
      lots,
    };
  });
}
