/**
 * Unidades de ingredientes y conversión a la unidad de inventario.
 *
 * Qué sí hace: define las unidades válidas, qué unidad usa la UI al cargar una
 * receta, sus etiquetas en español y la ÚNICA conversión entre la cantidad que
 * se escribe en una receta y la cantidad que se guarda en el inventario.
 *
 * Qué NO hace: no calcula costos ni consume stock. Tampoco decide qué ingrediente
 * usar: recibe la unidad y, si hace falta, el peso por unidad o los gramos por
 * mililitro ya cargados. El llamador valida los datos de negocio; acá solo se
 * rechazan cantidades o unidades imposibles y se devuelve un error accionable,
 * no una excepción.
 *
 * `toGrams` es la única conversión a gramos (la usa nutrición). A diferencia de
 * `toInventoryQuantity`, no redondea: la nutrición se calcula con precisión
 * completa y una cantidad chica sigue siendo válida.
 */

import { roundToDecimals } from "./money";

export type IngredientUnit = "kg" | "g" | "l" | "ml" | "unidades";
export type RecipeEntryUnit = "g" | "ml" | "unidades";

export const INGREDIENT_UNITS: readonly IngredientUnit[] = [
  "kg",
  "g",
  "l",
  "ml",
  "unidades",
];

const RECIPE_ENTRY_UNITS: readonly RecipeEntryUnit[] = [
  "g",
  "ml",
  "unidades",
];

const INGREDIENT_UNIT_LABELS: Record<IngredientUnit, string> = {
  kg: "kilogramos",
  g: "gramos",
  l: "litros",
  ml: "mililitros",
  unidades: "unidades",
};

const RECIPE_ENTRY_UNIT_LABELS: Record<RecipeEntryUnit, string> = {
  g: "gramos",
  ml: "mililitros",
  unidades: "unidades",
};

export function isIngredientUnit(value: unknown): value is IngredientUnit {
  return (
    typeof value === "string" &&
    (INGREDIENT_UNITS as readonly string[]).includes(value)
  );
}

function isRecipeEntryUnit(value: unknown): value is RecipeEntryUnit {
  return (
    typeof value === "string" &&
    (RECIPE_ENTRY_UNITS as readonly string[]).includes(value)
  );
}

/**
 * Unidad en la que la UI pide la cantidad de una receta:
 * kg/g se piden en gramos, l/ml en mililitros y `unidades` en unidades.
 */
export function getRecipeEntryUnit(unit: IngredientUnit): RecipeEntryUnit {
  switch (unit) {
    case "kg":
    case "g":
      return "g";
    case "l":
    case "ml":
      return "ml";
    case "unidades":
      return "unidades";
  }
}

export function getIngredientUnitLabel(unit: IngredientUnit): string {
  return INGREDIENT_UNIT_LABELS[unit];
}

export function getRecipeEntryUnitLabel(unit: RecipeEntryUnit): string {
  return RECIPE_ENTRY_UNIT_LABELS[unit];
}

/** Redondea una cantidad a 3 decimales, half-away-from-zero. */
export function roundQuantity(value: number): number {
  return roundToDecimals(value, 3);
}

export type UnitErrorCode =
  | "INVALID_QUANTITY"
  | "INVALID_UNIT"
  | "INCOMPATIBLE_UNITS"
  | "MISSING_GRAMS_PER_UNIT"
  | "INVALID_GRAMS_PER_UNIT"
  | "MISSING_GRAMS_PER_ML"
  | "INVALID_GRAMS_PER_ML"
  | "QUANTITY_TOO_SMALL";

export type UnitConversionError = {
  code: UnitErrorCode;
  message: string;
};

export type UnitConversionResult =
  | { ok: true; quantity: number }
  | { ok: false; error: UnitConversionError };

export type GramsConversionResult =
  | { ok: true; grams: number }
  | { ok: false; error: UnitConversionError };

const INVALID_QUANTITY_MESSAGE =
  "La cantidad no es válida. Ingresá un número mayor que cero.";
const INVALID_UNIT_MESSAGE =
  "La unidad no es válida. Usá kg, g, l, ml o unidades.";
const INCOMPATIBLE_UNITS_MESSAGE =
  "No se puede convertir entre peso, volumen y unidades. Revisá la unidad del ingrediente.";
const MISSING_GRAMS_PER_UNIT_MESSAGE =
  "Falta el peso por unidad del ingrediente. Cargalo para poder calcular el costo.";
const INVALID_GRAMS_PER_UNIT_MESSAGE =
  "El peso por unidad tiene que ser mayor que cero.";
const MISSING_GRAMS_PER_ML_MESSAGE =
  "Falta la cantidad de gramos por mililitro del ingrediente. Cargala para poder calcular la nutrición.";
const INVALID_GRAMS_PER_ML_MESSAGE =
  "Los gramos por mililitro tienen que ser mayores que cero.";
const QUANTITY_TOO_SMALL_MESSAGE =
  "La cantidad es demasiado chica: al redondear queda en cero. Usá una cantidad mayor.";

const GRAMS_PER_UNIT_FACTOR = 1000;

function failure(code: UnitErrorCode, message: string): UnitConversionResult {
  return { ok: false, error: { code, message } };
}

function isValidQuantity(quantity: unknown): quantity is number {
  return (
    typeof quantity === "number" &&
    Number.isFinite(quantity) &&
    quantity > 0
  );
}

function resolveGramsPerUnit(
  gramsPerUnit: number | null
): { ok: true; value: number } | { ok: false; error: UnitConversionError } {
  if (gramsPerUnit === null || gramsPerUnit === undefined) {
    return {
      ok: false,
      error: {
        code: "MISSING_GRAMS_PER_UNIT",
        message: MISSING_GRAMS_PER_UNIT_MESSAGE,
      },
    };
  }

  if (!Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0) {
    return {
      ok: false,
      error: {
        code: "INVALID_GRAMS_PER_UNIT",
        message: INVALID_GRAMS_PER_UNIT_MESSAGE,
      },
    };
  }

  return { ok: true, value: gramsPerUnit };
}

function resolveGramsPerMl(
  gramsPerMl: number | null
): { ok: true; value: number } | { ok: false; error: UnitConversionError } {
  if (gramsPerMl === null || gramsPerMl === undefined) {
    return {
      ok: false,
      error: {
        code: "MISSING_GRAMS_PER_ML",
        message: MISSING_GRAMS_PER_ML_MESSAGE,
      },
    };
  }

  if (!Number.isFinite(gramsPerMl) || gramsPerMl <= 0) {
    return {
      ok: false,
      error: {
        code: "INVALID_GRAMS_PER_ML",
        message: INVALID_GRAMS_PER_ML_MESSAGE,
      },
    };
  }

  return { ok: true, value: gramsPerMl };
}

function finish(quantity: number): UnitConversionResult {
  const rounded = roundQuantity(quantity);

  if (rounded <= 0) {
    return failure("QUANTITY_TOO_SMALL", QUANTITY_TOO_SMALL_MESSAGE);
  }

  return { ok: true, quantity: rounded };
}

/**
 * Convierte la cantidad que el usuario escribe en una receta (g, ml o unidades)
 * a la unidad de inventario del ingrediente (kg, g, l, ml o unidades).
 *
 * `gramsPerUnit` solo se usa para el caso legacy g -> unidades. El resultado
 * siempre queda con 3 decimales y nunca devuelve 0 en silencio: si algo positivo
 * redondea a 0.000, devuelve `QUANTITY_TOO_SMALL`.
 */
export function toInventoryQuantity(
  quantity: number,
  from: RecipeEntryUnit,
  ingredientUnit: IngredientUnit,
  gramsPerUnit: number | null
): UnitConversionResult {
  if (!isValidQuantity(quantity)) {
    return failure("INVALID_QUANTITY", INVALID_QUANTITY_MESSAGE);
  }

  if (!isRecipeEntryUnit(from)) {
    return failure("INVALID_UNIT", INVALID_UNIT_MESSAGE);
  }

  if (!isIngredientUnit(ingredientUnit)) {
    return failure("INVALID_UNIT", INVALID_UNIT_MESSAGE);
  }

  switch (from) {
    case "g": {
      if (ingredientUnit === "kg") {
        return finish(quantity / GRAMS_PER_UNIT_FACTOR);
      }

      if (ingredientUnit === "g") {
        return finish(quantity);
      }

      if (ingredientUnit === "unidades") {
        const grams = resolveGramsPerUnit(gramsPerUnit);

        if (!grams.ok) {
          return { ok: false, error: grams.error };
        }

        return finish(quantity / grams.value);
      }

      return failure("INCOMPATIBLE_UNITS", INCOMPATIBLE_UNITS_MESSAGE);
    }

    case "ml": {
      if (ingredientUnit === "l") {
        return finish(quantity / GRAMS_PER_UNIT_FACTOR);
      }

      if (ingredientUnit === "ml") {
        return finish(quantity);
      }

      return failure("INCOMPATIBLE_UNITS", INCOMPATIBLE_UNITS_MESSAGE);
    }

    case "unidades": {
      if (ingredientUnit === "unidades") {
        return finish(quantity);
      }

      return failure("INCOMPATIBLE_UNITS", INCOMPATIBLE_UNITS_MESSAGE);
    }
  }
}

/**
 * Convierte una cantidad de inventario a la unidad con la que se muestra y se
 * carga una receta (kg -> g, l -> ml, el resto 1:1).
 *
 * `gramsPerUnit` se acepta por simetría con `toInventoryQuantity`; en este
 * sentido no hace falta porque `unidades` se muestra en unidades.
 */
export function fromInventoryQuantity(
  quantity: number,
  ingredientUnit: IngredientUnit,
  gramsPerUnit: number | null
): UnitConversionResult {
  if (!isValidQuantity(quantity)) {
    return failure("INVALID_QUANTITY", INVALID_QUANTITY_MESSAGE);
  }

  if (!isIngredientUnit(ingredientUnit)) {
    return failure("INVALID_UNIT", INVALID_UNIT_MESSAGE);
  }

  switch (ingredientUnit) {
    case "kg":
    case "l":
      return finish(quantity * GRAMS_PER_UNIT_FACTOR);
    case "g":
    case "ml":
    case "unidades":
      return finish(quantity);
  }
}

/**
 * Convierte una cantidad en la unidad del ingrediente a gramos, que es la base
 * de la nutrición (siempre por 100 g).
 *
 * Reglas:
 * - `kg` → `quantity × 1000`; `g` → `quantity`.
 * - `unidades` → exige `gramsPerUnit` (peso de una unidad en gramos).
 * - `ml` → exige `gramsPerMl`; `l` → exige `gramsPerMl` y multiplica por 1000.
 *
 * No redondea y no rechaza cantidades chicas: a diferencia de
 * `toInventoryQuantity`, acá la precisión importa (0.0001 kg son 0.1 g
 * válidos). Una cantidad o unidad imposible, o un dato faltante, se devuelve
 * como error tipado con mensaje en español; nunca como excepción.
 */
export function toGrams(
  quantity: number,
  unit: string,
  gramsPerUnit: number | null,
  gramsPerMl: number | null
): GramsConversionResult {
  if (!isValidQuantity(quantity)) {
    return { ok: false, error: { code: "INVALID_QUANTITY", message: INVALID_QUANTITY_MESSAGE } };
  }

  if (!isIngredientUnit(unit)) {
    return { ok: false, error: { code: "INVALID_UNIT", message: INVALID_UNIT_MESSAGE } };
  }

  switch (unit) {
    case "kg":
      return { ok: true, grams: quantity * GRAMS_PER_UNIT_FACTOR };
    case "g":
      return { ok: true, grams: quantity };
    case "unidades": {
      const perUnit = resolveGramsPerUnit(gramsPerUnit);

      if (!perUnit.ok) {
        return { ok: false, error: perUnit.error };
      }

      return { ok: true, grams: quantity * perUnit.value };
    }
    case "ml": {
      const perMl = resolveGramsPerMl(gramsPerMl);

      if (!perMl.ok) {
        return { ok: false, error: perMl.error };
      }

      return { ok: true, grams: quantity * perMl.value };
    }
    case "l": {
      const perMl = resolveGramsPerMl(gramsPerMl);

      if (!perMl.ok) {
        return { ok: false, error: perMl.error };
      }

      return { ok: true, grams: quantity * GRAMS_PER_UNIT_FACTOR * perMl.value };
    }
  }
}

