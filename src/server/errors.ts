export const DUPLICATE_INGREDIENT_MESSAGE =
  "Ya existe un ingrediente con ese nombre.";
export const NUTRITION_REQUIRED_MESSAGE =
  "Faltan o son inválidos los datos nutricionales del ingrediente. Cargá calorías, proteínas, carbohidratos y grasas por 100 g (pueden ser 0).";

export const UNIT_CHANGE_PURCHASES_MESSAGE =
  "No se puede cambiar la unidad de un ingrediente que ya tiene compras registradas.";
export const UNIT_CHANGE_RECIPES_MESSAGE =
  "No se puede cambiar la unidad de un ingrediente que está asociado a recetas.";

export const INVALID_ACTIVE_MESSAGE =
  "El estado del ingrediente no es válido.";
export const DEACTIVATE_VIA_DELETE_MESSAGE =
  "Para desactivar un ingrediente usá la opción de baja.";
export const REACTIVATED_MESSAGE = "Ingrediente reactivado correctamente.";

/**
 * El índice único del esquema es la garantía real contra duplicados: si dos
 * altas simultáneas pasan la consulta previa, una falla acá. Se traduce a un
 * 409 de negocio en vez de exponer el error crudo de SQLite.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}
