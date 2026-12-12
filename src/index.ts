import {
  getSessionContext,
  handleAuthRoute,
  readSessionToken,
} from "./server/auth";
import { handleDashboard } from "./server/dashboard";
import { handleDiscards } from "./server/discards";
import { NO_BUSINESS_MESSAGE } from "./server/errors";
import { corsHeadersFor, json, withCors } from "./server/http";
import { handleIngredient } from "./server/ingredient";
import { handleIngredients } from "./server/ingredients";
import { handleProductions, handleViandas } from "./server/productions";
import { handlePurchases } from "./server/purchases";
import { handleRecipe, handleRecipes } from "./server/recipes";
import { handleSale, handleSales } from "./server/sales";

const SESSION_REQUIRED_MESSAGE =
  "No hay sesión iniciada. Iniciá sesión para continuar.";
const CSRF_ERROR_MESSAGE = "La solicitud no es válida.";

/** Métodos que modifican estado y por lo tanto exigen la guarda CSRF. */
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE"]);

/**
 * CSRF básico: una petición mutante que trae cookie de sesión tiene que enviar
 * el cuerpo como JSON. Los navegadores no permiten ese `Content-Type` en un
 * envío cross-site "simple" (formulario, text/plain), así que esto corta la
 * clase de ataques CSRF sin tokens adicionales.
 */
function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("Content-Type");

  return (
    contentType !== null &&
    contentType.toLowerCase().includes("application/json")
  );
}

export default {
  async fetch(request, env): Promise<Response> {
    return withCors(await routeRequest(request, env), request);
  },
} satisfies ExportedHandler<Env>;

/**
 * Router principal. Orden:
 *   1. OPTIONS (CORS).
 *   2. Guarda CSRF para mutaciones con cookie.
 *   3. Rutas /api/auth/* (las públicas no exigen sesión; me/logout la validan
 *      internamente).
 *   4. Gating: todo el resto de /api/* exige sesión.
 *   5. Handlers de negocio.
 *   6. 404.
 */
async function routeRequest(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: corsHeadersFor(request),
    });
  }

  if (
    MUTATING_METHODS.has(request.method) &&
    readSessionToken(request) !== null &&
    !hasJsonContentType(request)
  ) {
    return json({ error: CSRF_ERROR_MESSAGE }, 403);
  }

  // AUTENTICACIÓN (E8.1.2)
  // Se resuelve antes del gating general porque register/login y el recupero
  // de contraseña son públicos. El gating de negocio por business_id se aplica
  // después, en el bloque de /api/* (E8.1.3).
  // `/me` reemite por su cuenta la cookie de renovación; logout/login/register
  // ya fijan su propio `Set-Cookie`.
  if (url.pathname.startsWith("/api/auth/")) {
    return handleAuthRoute(request, env, url);
  }

  // Gating de autenticación: sin sesión válida, ninguna ruta de negocio responde.
  // Gating de negocio (E8.1.3): una sesión sin negocio asociado tampoco opera
  // rutas de negocio, ni siquiera listados GET. El corte ocurre acá, antes de
  // cualquier handler, y no reemite cookie de renovación: no hubo operación.
  if (url.pathname.startsWith("/api/")) {
    const context = await getSessionContext(request, env);

    if (!context) {
      return json({ error: SESSION_REQUIRED_MESSAGE }, 401);
    }

    if (context.businessId === null) {
      return json({ error: NO_BUSINESS_MESSAGE }, 403);
    }

    // Si la resolución renovó la sesión deslizante, la respuesta de negocio
    // reemite la cookie con el mismo token. Sin renovación no se toca.
    return applyRenewedCookie(
      await routeBusinessRequest(request, env, url, context.businessId),
      context.renewedCookie
    );
  }

  // Fuera de /api/ no hay rutas: `routeBusinessRequest` sólo atiende /api/*.
  return json({ error: "Ruta no encontrada." }, 404);
}

/**
 * Agrega la cookie de renovación deslizante a una respuesta ya construida por
 * un handler. Si no hubo renovación (`renewedCookie` undefined) devuelve la
 * misma respuesta; si el handler ya trae su propio `Set-Cookie` (login/register/
 * logout), la cookie del handler manda y no se duplica ni se pisa.
 */
function applyRenewedCookie(
  response: Response,
  renewedCookie: string | undefined
): Response {
  if (renewedCookie === undefined || response.headers.has("Set-Cookie")) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Set-Cookie", renewedCookie);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Rutas de negocio. Ya autenticadas y con negocio resuelto: el `businessId`
 * (siempre entero positivo) viaja explícito hasta cada handler, que en esta
 * etapa todavía no filtra las consultas por él (scoping por módulo, E8.1.3+).
 * Devuelve 404 si ninguna ruta coincide.
 */
async function routeBusinessRequest(
  request: Request,
  env: Env,
  url: URL,
  businessId: number
): Promise<Response> {
  if (url.pathname === "/api/ingredients") {
    return handleIngredients(request, env, businessId);
  }

  // RUTA DE UN INGREDIENTE (edición y baja)
  // El id se extrae con una expresión regular para no aceptar rutas como
  // "/api/ingredients/abc" ni ids negativos o decimales. Las rutas exactas se
  // evalúan antes, así que esta solo captura "/api/ingredients/<id>".
  const ingredientIdMatch = url.pathname.match(/^\/api\/ingredients\/(\d+)$/);

  if (ingredientIdMatch) {
    return handleIngredient(
      request,
      env,
      businessId,
      Number(ingredientIdMatch[1])
    );
  }

  if (url.pathname === "/api/purchases") {
    return handlePurchases(request, env, businessId, url);
  }

  if (url.pathname === "/api/recipes") {
    return handleRecipes(request, env, businessId);
  }

  // RUTA DE UNA RECETA (detalle, edición y baja)
  // Igual que con los ingredientes, la expresión regular sólo captura
  // "/api/recipes/<id>" con dígitos, y la ruta exacta se evalúa antes.
  const recipeIdMatch = url.pathname.match(/^\/api\/recipes\/(\d+)$/);

  if (recipeIdMatch) {
    return handleRecipe(request, env, businessId, Number(recipeIdMatch[1]));
  }

  // PRODUCCIÓN Y STOCK DE VIANDAS
  // GET lista historial y stock vendible; POST (E4.2) produce y descuenta
  // ingredientes por FIFO. El resto de los métodos responde 405.
  if (url.pathname === "/api/productions") {
    return handleProductions(request, env, businessId);
  }

  if (url.pathname === "/api/viandas") {
    return handleViandas(request, env, businessId);
  }

  if (url.pathname === "/api/discards") {
    return handleDiscards(request, env, businessId);
  }

  // VENTAS (E6.1)
  // GET lista el historial y POST registra una venta de viandas descontando
  // stock por FIFO. La ruta con id es solo de lectura: la venta es inmutable en
  // 1.0, así que PUT/DELETE/PATCH responden 405.
  if (url.pathname === "/api/sales") {
    return handleSales(request, env, businessId);
  }

  const saleIdMatch = url.pathname.match(/^\/api\/sales\/(\d+)$/);

  if (saleIdMatch) {
    return handleSale(request, env, businessId, Number(saleIdMatch[1]));
  }

  // DASHBOARD (E7.1)
  // GET con filtros opcionales from/to (día argentino inclusivo). Calcula
  // históricos por snapshot y métricas actuales de stock/alertas en una sola
  // respuesta. Solo lectura: el resto de los métodos responde 405.
  if (url.pathname === "/api/dashboard") {
    return handleDashboard(request, env, businessId);
  }

  return json({ error: "Ruta no encontrada." }, 404);
}
