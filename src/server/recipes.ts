import { roundQuantity } from "../shared/units";
import { inactiveIngredientRecipeMessage } from "./errors";
import { json } from "./http";
import type { RecipeIngredientRow, RecipeRow } from "./types";

export async function handleRecipes(
  request: Request,
  env: Env
): Promise<Response> {
  // RUTA DE RECETAS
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

      // Primera pasada: datos, existencia y cantidades de TODOS los
      // ingredientes. Así un dato inválido gana sobre el estado y el error es
      // determinista aunque la receta mezcle activos e inactivos.
      const ingredientRows: Array<{
        id: number;
        name: string;
        active: number;
      }> = [];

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
          .prepare("SELECT id, name, active FROM ingredients WHERE id = ?")
          .bind(Number(item.ingredientId))
          .first<{ id: number; name: string; active: number }>();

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

        ingredientRows.push(ingredient);
      }

      // Segunda pasada: estado. Un ingrediente desactivado (N3) no puede
      // entrar en una receta nueva; el GET y las recetas históricas no se
      // tocan. La comprobación es previa a cualquier INSERT.
      for (const ingredient of ingredientRows) {
        if (ingredient.active !== 1) {
          return json(
            { error: inactiveIngredientRecipeMessage(ingredient.name) },
            409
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
