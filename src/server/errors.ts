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

/**
 * N3: un ingrediente desactivado conserva su historial pero no se usa en
 * operaciones nuevas. El nombre se incluye en recetas porque puede haber
 * varios ingredientes en una misma receta.
 */
export const INACTIVE_INGREDIENT_PURCHASE_MESSAGE =
  "El ingrediente está desactivado. Reactivalo antes de registrar una compra.";

export function inactiveIngredientRecipeMessage(name: string): string {
  return `El ingrediente ${name} está desactivado. Reactivalo antes de guardar la receta.`;
}

/**
 * Una receta puede estar activa y, aun así, incluir un ingrediente que se dio
 * de baja después. Producir con él descuadraría el stock, así que el alta de
 * producción se rechaza sin escribir nada.
 */
export function inactiveIngredientProductionMessage(name: string): string {
  return `El ingrediente ${name} está desactivado. Reactivalo antes de registrar la producción.`;
}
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

/**
 * E8.1.3: una sesión válida sin negocio asociado no puede operar rutas de
 * negocio. El router corta ese caso con 403 antes de llamar a cualquier
 * handler; los handlers repiten la guarda como segunda línea defensiva para
 * que un `businessId` inválido nunca llegue a las consultas.
 */
export const NO_BUSINESS_MESSAGE =
  "Tu cuenta todavía no tiene un negocio asociado.";
