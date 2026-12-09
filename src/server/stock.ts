/**
 * Guardas de stock compartidas por las escrituras que descuentan cantidades.
 *
 * Las altas de producción y los descartes de viandas restan stock con un
 * `UPDATE ... CASE`: si alcanza, restan; si no alcanza (carrera con otra
 * operación), evalúan `json_extract('not-json', '$')`, que hace fallar la
 * sentencia. D1 ejecuta el `batch()` como una transacción, así que el error
 * revierte también las filas ya insertadas y evita estados a medias.
 */

/**
 * ¿El error del batch viene de la guarda anti-stock-negativo? Se reconoce el
 * mensaje de SQLite por el JSON mal formado de la rama `ELSE`. El llamador
 * traduce este caso a un 409 accionable para el usuario.
 */
export function isStockGuardError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return /malformed JSON|json_extract|not-json/i.test(message);
}
