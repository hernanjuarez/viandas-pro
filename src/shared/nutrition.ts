/**
 * Nutrición de recetas: escala y suma valores por 100 g.
 *
 * Qué sí hace: valida una tabla nutricional, escala cada nutriente desde los
 * valores por 100 g a los gramos reales del ingrediente, suma el total de la
 * receta y lo divide por porción. También ofrece el único redondeo de
 * presentación (1 decimal para kcal, 2 para macros).
 *
 * Qué NO hace: no participa de costos ni de stock, no consulta la base de datos
 * y no convierte unidades por su cuenta: usa `toGrams` de `./units`. Los valores
 * son SIEMPRE por 100 g; las calorías se usan tal como se cargan, no se derivan
 * de los macros. Los cálculos no redondean: si falta un dato se devuelve un
 * issue y no se muestran totales parciales.
 */

import { roundToDecimals } from "./money";
import { toGrams } from "./units";

export type NutritionPer100g = {
  kcalPer100g: number;
  proteinGPer100g: number;
  carbsGPer100g: number;
  fatGPer100g: number;
};

export type Nutrients = {
  kcal: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
};

export type NutritionIssueCode =
  | "MISSING_NUTRITION"
  | "MISSING_GRAMS_PER_UNIT"
  | "MISSING_GRAMS_PER_ML"
  | "INVALID_NUTRITION"
  | "INVALID_PORTIONS";

export type NutritionIssue = {
  ingredientId: number;
  name: string;
  code: NutritionIssueCode;
  message: string;
};

export type RecipeNutritionItem = {
  ingredientId: number;
  name: string;
  quantity: number;
  unit: string;
  gramsPerUnit: number | null;
  gramsPerMl: number | null;
  nutrition: NutritionPer100g | null;
};

export type RecipeNutritionResult =
  | { ok: true; total: Nutrients; perPortion: Nutrients }
  | { ok: false; issues: NutritionIssue[] };

const KCAL_DECIMALS = 1;
const MACRO_DECIMALS = 2;

const INVALID_PORTIONS_MESSAGE =
  "La cantidad de porciones tiene que ser un número mayor que cero.";
const INVALID_NUTRITION_MESSAGE_SUFFIX =
  "Revisá que los valores por 100 g sean números mayores o iguales a cero.";

const ZERO_NUTRIENTS: Nutrients = {
  kcal: 0,
  proteinG: 0,
  carbsG: 0,
  fatG: 0,
};

/**
 * Escala una tabla por 100 g a los gramos indicados. No redondea: 50 g de un
 * valor por 100 g queda exactamente a la mitad.
 */
export function scaleNutrition(
  per100g: NutritionPer100g,
  grams: number
): Nutrients {
  const factor = grams / 100;

  return {
    kcal: per100g.kcalPer100g * factor,
    proteinG: per100g.proteinGPer100g * factor,
    carbsG: per100g.carbsGPer100g * factor,
    fatG: per100g.fatGPer100g * factor,
  };
}

/** Suma dos conjuntos de nutrientes sin redondear. */
export function addNutrients(a: Nutrients, b: Nutrients): Nutrients {
  return {
    kcal: a.kcal + b.kcal,
    proteinG: a.proteinG + b.proteinG,
    carbsG: a.carbsG + b.carbsG,
    fatG: a.fatG + b.fatG,
  };
}

/** Suma una lista de nutrientes. Con lista vacía devuelve todo en cero. */
export function sumNutrients(values: readonly Nutrients[]): Nutrients {
  let total = { ...ZERO_NUTRIENTS };

  for (const value of values) {
    total = addNutrients(total, value);
  }

  return total;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * ¿La tabla nutricional es usable? Los cuatro campos son obligatorios, se
 * acepta 0 (un alimento puede no tener grasa) y se rechazan negativos, `NaN`,
 * `Infinity` y valores que no son números.
 */
export function isValidNutrition(
  value: unknown
): value is NutritionPer100g {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;

  return (
    isNonNegativeFinite(candidate.kcalPer100g) &&
    isNonNegativeFinite(candidate.proteinGPer100g) &&
    isNonNegativeFinite(candidate.carbsGPer100g) &&
    isNonNegativeFinite(candidate.fatGPer100g)
  );
}

function issue(
  item: RecipeNutritionItem,
  code: NutritionIssueCode,
  message: string
): NutritionIssue {
  return { ingredientId: item.ingredientId, name: item.name, code, message };
}

function scaleItem(item: RecipeNutritionItem): NutritionIssue | Nutrients {
  if (item.nutrition === null || item.nutrition === undefined) {
    return issue(
      item,
      "MISSING_NUTRITION",
      `Falta cargar la nutrición por 100 g de ${item.name}.`
    );
  }

  if (!isValidNutrition(item.nutrition)) {
    return issue(
      item,
      "INVALID_NUTRITION",
      `La nutrición de ${item.name} no es válida. ${INVALID_NUTRITION_MESSAGE_SUFFIX}`
    );
  }

  const grams = toGrams(
    item.quantity,
    item.unit,
    item.gramsPerUnit,
    item.gramsPerMl
  );

  if (!grams.ok) {
    const code =
      grams.error.code === "MISSING_GRAMS_PER_UNIT"
        ? "MISSING_GRAMS_PER_UNIT"
        : grams.error.code === "MISSING_GRAMS_PER_ML"
          ? "MISSING_GRAMS_PER_ML"
          : // Cantidad o unidad inválida, o un ratio de conversión inválido:
            // no hay un código propio en nutrición, así que se informa como
            // dato nutricional inválido.
            "INVALID_NUTRITION";

    return issue(
      item,
      code,
      `No se puede calcular la nutrición de ${item.name}: ${grams.error.message}`
    );
  }

  return scaleNutrition(item.nutrition, grams.grams);
}

/**
 * Nutrición de una receta completa y por porción.
 *
 * Si falta cualquier dato (nutrición, peso por unidad, gramos por mililitro) o
 * hay un valor inválido, devuelve `ok: false` con TODOS los problemas juntos y
 * sin totales parciales. Con `portions` inválido devuelve un único issue
 * `INVALID_PORTIONS` con `ingredientId: 0` y `name: ""` porque el problema es
 * de la receta, no de un ingrediente.
 *
 * Cuando todo está bien, `total` y `perPortion` quedan con precisión completa
 * (el redondeo es solo de presentación).
 */
export function computeRecipeNutrition(
  items: readonly RecipeNutritionItem[],
  portions: number
): RecipeNutritionResult {
  if (!Number.isFinite(portions) || portions <= 0) {
    return {
      ok: false,
      issues: [
        {
          ingredientId: 0,
          name: "",
          code: "INVALID_PORTIONS",
          message: INVALID_PORTIONS_MESSAGE,
        },
      ],
    };
  }

  const issues: NutritionIssue[] = [];
  const scaled: Nutrients[] = [];

  for (const item of items) {
    const result = scaleItem(item);

    if ("kcal" in result) {
      scaled.push(result);
    } else {
      issues.push(result);
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const total = sumNutrients(scaled);

  return {
    ok: true,
    total,
    perPortion: {
      kcal: total.kcal / portions,
      proteinG: total.proteinG / portions,
      carbsG: total.carbsG / portions,
      fatG: total.fatG / portions,
    },
  };
}

/**
 * Redondeo de presentación: kcal a 1 decimal. Es el único lugar donde la
 * nutrición se redondea; los cálculos de arriba quedan con precisión completa.
 */
export function roundKcal(value: number): number {
  return roundToDecimals(value, KCAL_DECIMALS);
}

/** Redondeo de presentación: macros a 2 decimales. */
export function roundMacro(value: number): number {
  return roundToDecimals(value, MACRO_DECIMALS);
}

const KCAL_FORMATTER = new Intl.NumberFormat("es-AR", {
  minimumFractionDigits: KCAL_DECIMALS,
  maximumFractionDigits: KCAL_DECIMALS,
});

const MACRO_FORMATTER = new Intl.NumberFormat("es-AR", {
  minimumFractionDigits: MACRO_DECIMALS,
  maximumFractionDigits: MACRO_DECIMALS,
});

/** Formatea kcal en es-AR con exactamente 1 decimal: `236.5` → `"236,5"`. */
export function formatKcal(value: number): string {
  return KCAL_FORMATTER.format(roundKcal(value));
}

/**
 * Formatea un macro en es-AR con exactamente 2 decimales:
 * `37.3` → `"37,30"` y `8.35` → `"8,35"`.
 */
export function formatMacro(value: number): string {
  return MACRO_FORMATTER.format(roundMacro(value));
}
