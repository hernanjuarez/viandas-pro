import { corsHeaders, json } from "./server/http";
import { handleIngredient } from "./server/ingredient";
import { handleIngredients } from "./server/ingredients";
import { handlePurchases } from "./server/purchases";
import { handleRecipes } from "./server/recipes";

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

    return json({ error: "Ruta no encontrada." }, 404);
  },
} satisfies ExportedHandler<Env>;
