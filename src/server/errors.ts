export const DUPLICATE_INGREDIENT_MESSAGE =
  "Ya existe un ingrediente con ese nombre.";
export const NUTRITION_REQUIRED_MESSAGE =
  "Faltan o son inválidos los datos nutricionales del ingrediente. Cargá calorías, proteínas, carbohidratos y grasas por 100 g (pueden ser 0).";

/**
 * El índice único del esquema es la garantía real contra duplicados: si dos
 * altas simultáneas pasan la consulta previa, una falla acá. Se traduce a un
 * 409 de negocio en vez de exponer el error crudo de SQLite.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}
