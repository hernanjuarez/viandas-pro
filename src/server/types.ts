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
};

export type RecipeIngredientRow = {
  id: number;
  recipe_id: number;
  ingredient_id: number;
  quantity: number;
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
