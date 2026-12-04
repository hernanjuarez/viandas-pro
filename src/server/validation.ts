/**
 * Normaliza un valor numérico opcional que llega del cliente (peso por unidad o
 * gramos por mililitro). Vacío, `null` y `undefined` significan "no cargado"
 * (`null`), no cero; un valor presente tiene que ser finito y mayor que cero.
 */
export function parseOptionalPositiveNumber(
  value: unknown
): { ok: true; value: number | null } | { ok: false } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, value: null };
  }

  if (typeof value !== "number" && typeof value !== "string") {
    return { ok: false };
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return { ok: false };
  }

  return { ok: true, value: parsed };
}
