import { NO_BUSINESS_MESSAGE } from "./errors";

/**
 * Cabeceras CORS para una respuesta concreta.
 *
 * Se refleja el `Origin` del request en vez de emitir `*`: la autenticación por
 * cookie requiere `Access-Control-Allow-Credentials: true`, y los navegadores
 * rechazan esa combinación cuando el origen permitido es `*`. Sin `Origin` (por
 * ejemplo una llamada server-to-server o same-origin) no se emite
 * `Access-Control-Allow-Origin`, así que nunca se anuncia `*` a una respuesta
 * que pueda llevar cookie.
 *
 * `Vary: Origin` evita que un cache intermedio reutilice una respuesta con el
 * origen de otra petición.
 */
const CORS_ALLOW_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS = "Content-Type";

export function corsHeadersFor(
  request: Request
): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };

  const origin = request.headers.get("Origin");

  if (origin !== null && origin !== "") {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

/**
 * Respuesta JSON. Compatible con el uso previo `json(data, status)`: el tercer
 * parámetro es opcional y permite agregar cabeceras (por ejemplo `Set-Cookie`
 * en las respuestas de autenticación) sin tocar las llamadas existentes.
 *
 * Las cabeceras CORS no se agregan acá porque `json` no conoce el request: el
 * router las refleja con `withCors` sobre cada respuesta.
 */
export function json(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

/**
 * Guarda de tenant (E8.1.3). El router ya responde 403 cuando la sesión no
 * tiene negocio; los handlers de negocio la repiten como segunda línea
 * defensiva para que un `businessId` inválido nunca llegue a las consultas.
 *
 * Devuelve `null` cuando el id es utilizable (entero positivo) y la respuesta
 * 403 ya armada cuando no lo es.
 */
export function rejectInvalidBusiness(businessId: number): Response | null {
  if (Number.isInteger(businessId) && businessId > 0) {
    return null;
  }

  return json({ error: NO_BUSINESS_MESSAGE }, 403);
}

/**
 * Copia una respuesta agregándole las cabeceras CORS reflectadas del request.
 * Se centraliza en el router para cubrir todos los handlers (que no reciben el
 * request de forma uniforme) sin duplicar la lógica en cada uno.
 */
export function withCors(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);

  for (const [name, value] of Object.entries(corsHeadersFor(request))) {
    headers.set(name, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
