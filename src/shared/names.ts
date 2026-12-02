/**
 * Nombres de ingredientes: normalización y validación.
 *
 * Qué sí hace: deja un nombre listo para mostrar (sin espacios de más, con las
 * mayúsculas y tildes que escribió el usuario) y calcula la clave de
 * comparación que usa `ingredients.name_key` para detectar duplicados.
 *
 * Qué NO hace: no consulta la base de datos, no crea ni edita ingredientes, no
 * toca dinero ni stock y no decide si un nombre está duplicado; solo entrega la
 * clave para que el llamador la compare. Nunca lanza excepciones: devuelve el
 * resultado tipado con un mensaje accionable en español.
 */

export type IngredientNameErrorCode = "INVALID_NAME";

export type IngredientNameResult =
  | { ok: true; name: string; nameKey: string }
  | { ok: false; error: { code: IngredientNameErrorCode; message: string } };

const INVALID_NAME_MESSAGE = "El nombre del ingrediente no puede estar vacío.";

const COMBINING_MARKS = /[\u0300-\u036f]/g;
const WHITESPACE_RUN = /\s+/g;

/**
 * Junta los espacios internos en uno solo y recorta los de los extremos,
 * conservando mayúsculas y tildes. Es el nombre que se muestra.
 */
function collapseWhitespace(name: string): string {
  return name.replace(WHITESPACE_RUN, " ").trim();
}

/**
 * Clave de comparación de nombres: minúsculas, sin diacríticos y con un solo
 * espacio entre palabras. Así `'Ñandú'`, `'NANDU'` y `'  ñandú  '` producen
 * `'nandu'` y se detectan como el mismo ingrediente.
 */
export function normalizeIngredientName(name: string): string {
  return collapseWhitespace(name)
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase();
}

/**
 * Valida un nombre de ingrediente que viene del cliente.
 *
 * Devuelve `name` listo para mostrar (trim + espacios colapsados, con las
 * mayúsculas y tildes originales) y `nameKey` para comparar duplicados. Si el
 * valor no es un texto o queda vacío, devuelve `INVALID_NAME`.
 */
export function validateIngredientName(name: unknown): IngredientNameResult {
  if (typeof name !== "string") {
    return {
      ok: false,
      error: { code: "INVALID_NAME", message: INVALID_NAME_MESSAGE },
    };
  }

  const displayName = collapseWhitespace(name);

  if (displayName === "") {
    return {
      ok: false,
      error: { code: "INVALID_NAME", message: INVALID_NAME_MESSAGE },
    };
  }

  return {
    ok: true,
    name: displayName,
    nameKey: normalizeIngredientName(name),
  };
}
