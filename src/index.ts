import { handleDiscards } from "./server/discards";
import { corsHeaders, json } from "./server/http";
import { handleIngredient } from "./server/ingredient";
import { handleIngredients } from "./server/ingredients";
import { handleProductions, handleViandas } from "./server/productions";
import { handlePurchases } from "./server/purchases";
import { handleRecipe, handleRecipes } from "./server/recipes";

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (url.pathname === "/api/ingredients") {
      return handleIngredients(request, env);
    }

    // RUTA DE UN INGREDIENTE (edición y baja)
    // El id se extrae con una expresión regular para no aceptar rutas como
    // "/api/ingredients/abc" ni ids negativos o decimales. Las rutas exactas se
    // evalúan antes, así que esta solo captura "/api/ingredients/<id>".
    const ingredientIdMatch = url.pathname.match(/^\/api\/ingredients\/(\d+)$/);

    if (ingredientIdMatch) {
      return handleIngredient(request, env, Number(ingredientIdMatch[1]));
    }

    if (url.pathname === "/api/purchases") {
      return handlePurchases(request, env, url);
    }

    if (url.pathname === "/api/recipes") {
      return handleRecipes(request, env);
    }

    // RUTA DE UNA RECETA (detalle, edición y baja)
    // Igual que con los ingredientes, la expresión regular sólo captura
    // "/api/recipes/<id>" con dígitos, y la ruta exacta se evalúa antes.
    const recipeIdMatch = url.pathname.match(/^\/api\/recipes\/(\d+)$/);

    if (recipeIdMatch) {
      return handleRecipe(request, env, Number(recipeIdMatch[1]));
    }

    // PRODUCCIÓN Y STOCK DE VIANDAS
    // GET lista historial y stock vendible; POST (E4.2) produce y descuenta
    // ingredientes por FIFO. El resto de los métodos responde 405.
    if (url.pathname === "/api/productions") {
      return handleProductions(request, env);
    }

    if (url.pathname === "/api/viandas") {
      return handleViandas(request, env);
    }

    if (url.pathname === "/api/discards") {
      return handleDiscards(request, env);
    }

    return json({ error: "Ruta no encontrada." }, 404);
  },
} satisfies ExportedHandler<Env>;
