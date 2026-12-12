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

/**
 * Fila de `sales` (cabecera de venta), alineada a la migración 0004.
 * `total_amount` y `total_cost` son snapshot: la ganancia histórica no se
 * recalcula aunque cambien precios o costos (§3.6).
 */
export type SaleRow = {
  id: number;
  sold_at: string;
  customer_name: string | null;
  payment_method: string | null;
  channel: string | null;
  notes: string | null;
  total_amount: number;
  total_cost: number;
  created_at: string;
};

/**
 * Venta del listado con la cantidad de líneas resuelta por subconsulta, para no
 * traer todas las líneas solo para contarlas.
 */
export type SaleWithLineCountRow = SaleRow & {
  lines_count: number;
};

/**
 * Fila de `sale_lines` (vianda individual o pack personalizado). En 1.0 el
 * `description` de una vianda es `NULL`; el pack lo usará en E6.3.
 */
export type SaleLineRow = {
  id: number;
  sale_id: number;
  kind: string;
  description: string | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  total_cost: number;
};

/**
 * Fila de `sale_line_components`: cuánto se consumió de una producción concreta
 * y su costo unitario snapshot (FIFO de viandas, §4.4).
 */
export type SaleLineComponentRow = {
  id: number;
  sale_line_id: number;
  production_id: number;
  quantity: number;
  unit_cost: number;
  total_cost: number;
};

/**
 * Componente con la receta resuelta por join (producción -> receta) para el
 * detalle de la venta y la respuesta del alta.
 */
export type SaleLineComponentWithRecipeRow = SaleLineComponentRow & {
  recipe_id: number;
  recipe_name: string;
};

/**
 * Fila de `users` (identidad, migración 0007). `password_hash`/`password_salt`
 * son base64 de PBKDF2; nunca se devuelven al cliente. La unicidad del email la
 * garantiza el índice sobre `lower(trim(email))`.
 */
export type UserRow = {
  id: number;
  email: string;
  password_hash: string;
  password_salt: string;
  created_at: string;
  last_login_at: string | null;
};

/**
 * Fila de `businesses` (tenant, migración 0007). `owner_user_id` es `null` para
 * el negocio legacy sin dueño; la adopción se decide en una etapa posterior.
 */
export type BusinessRow = {
  id: number;
  owner_user_id: number | null;
  name: string;
  created_at: string;
};

/**
 * Fila de `sessions` (migración 0007). Solo se persiste el hash del token
 * (`token_hash`), nunca el token en claro. `revoked_at` marca el cierre de
 * sesión; `expires_at` se compara con el `now` en UTC.
 */
export type SessionRow = {
  id: number;
  user_id: number;
  token_hash: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
};

/**
 * Fila de `password_resets` (migración 0007). Igual que las sesiones, solo se
 * guarda el hash del token. `used_at` marca el enlace consumido y `expires_at`
 * su vencimiento (1 hora).
 */
export type PasswordResetRow = {
  id: number;
  user_id: number;
  token_hash: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
};
