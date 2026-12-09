export type IngredientRow = {
  id: number;
  name: string;
  category: string;
  unit: string;
  min_stock: number;
  grams_per_unit: number | null;
  active: number;
  grams_per_ml: number | null;
  name_key: string | null;
};

export type IngredientNutritionRow = {
  ingredient_id: number;
  kcal_per_100g: number;
  protein_g_per_100g: number;
  carbs_g_per_100g: number;
  fat_g_per_100g: number;
};

export type RecipeRow = {
  id: number;
  name: string;
  description: string | null;
  portions: number;
  default_shelf_life_days: number;
  active: number;
};

export type RecipeIngredientRow = {
  id: number;
  recipe_id: number;
  ingredient_id: number;
  quantity: number;
};

/**
 * Línea de receta con los datos del ingrediente que se necesitan para el
 * detalle (nombre para mostrar y unidad de inventario). La cantidad ya está
 * expresada en esa unidad.
 */
export type RecipeIngredientWithNameRow = {
  ingredient_id: number;
  quantity: number;
  ingredient_name: string;
  unit: string;
};

/**
 * Lote reducido a lo que necesita el promedio ponderado: cuánto queda y a qué
 * costo unitario. Se consulta solo para lotes con `remaining_quantity > 0`.
 */
export type IngredientCostLotRow = {
  ingredient_id: number;
  remaining_quantity: number;
  unit_cost: number;
};

/**
 * Línea de receta con lo mínimo para producir: la cantidad en unidad de
 * inventario y el estado del ingrediente. `ingredient_name`/`active` quedan
 * `null` si la fila de `recipe_ingredients` apunta a un ingrediente inexistente
 * (dato histórico inconsistente); el alta de producción lo rechaza.
 */
export type RecipeIngredientProductionRow = {
  ingredient_id: number;
  quantity: number;
  ingredient_name: string | null;
  active: number | null;
};

/**
 * Lote reducido a lo que necesita el FIFO de producción: cuánto queda, a qué
 * costo, cuándo se compró y cuándo vence. Solo se consultan lotes con
 * `remaining_quantity > 0`; los vencidos se filtran con `allocateFifo`.
 */
export type ProductionLotRow = {
  id: number;
  ingredient_id: number;
  remaining_quantity: number;
  unit_cost: number;
  purchase_date: string;
  expiration_date: string | null;
};

/**
 * Fila de `productions` (lote de viandas producido), alineada a la migración
 * 0004. `total_cost` y `cost_per_portion` son snapshot y no se recalculan.
 */
export type ProductionRow = {
  id: number;
  recipe_id: number;
  portions: number;
  remaining_portions: number;
  produced_at: string;
  expiration_date: string;
  total_cost: number;
  cost_per_portion: number;
  notes: string | null;
  created_at: string;
};

/**
 * Producción con el nombre de la receta resuelto por join, para los listados de
 * historial y de stock vendible. No agrega columnas que no existan en 0004.
 */
export type ProductionWithRecipeRow = ProductionRow & {
  recipe_name: string;
};

/**
 * Fila de `discards` (pérdidas), alineada a la migración 0004. La coherencia
 * entre `item_type` y las FKs la garantiza el CHECK de la tabla: un descarte de
 * vianda trae `production_id` y deja `ingredient_id`/`lot_id` en `NULL`, y uno
 * de ingrediente al revés.
 */
export type DiscardRow = {
  id: number;
  item_type: string;
  ingredient_id: number | null;
  lot_id: number | null;
  production_id: number | null;
  quantity: number;
  unit_cost: number;
  total_loss: number;
  reason: string;
  discarded_at: string;
  notes: string | null;
  created_at: string;
};

/**
 * Descarte con los nombres resueltos por join para el historial: receta (vía
 * producción) e ingrediente (vía `ingredient_id`). Los nombres del tipo que no
 * corresponde quedan en `NULL`.
 */
export type DiscardWithNamesRow = DiscardRow & {
  recipe_id: number | null;
  recipe_name: string | null;
  ingredient_name: string | null;
  ingredient_unit: string | null;
};

export type LotRow = {
  id: number;
  ingredient_id: number;
  quantity: number;
  remaining_quantity: number;
  unit_cost: number;
  supplier: string | null;
  purchase_date: string;
  expiration_date: string | null;
};

export type PurchaseRow = {
  id: number;
  ingredient_id: number;
  ingredient_name: string;
  ingredient_unit: string;
  quantity: number;
  remaining_quantity: number;
  unit_cost: number;
  supplier: string | null;
  purchase_date: string;
  expiration_date: string | null;
  active: number;
};
