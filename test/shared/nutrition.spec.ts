import { describe, expect, it } from "vitest";
import {
  computeRecipeNutrition,
  formatKcal,
  formatMacro,
  isValidNutrition,
  scaleNutrition,
  type NutritionPer100g,
  type RecipeNutritionItem,
  type RecipeNutritionResult,
} from "../../src/shared/nutrition";

/**
 * Pruebas puras de `src/shared/nutrition.ts` (sin D1 ni Worker).
 *
 * El punto crítico: la nutrición se carga siempre por 100 g, así que cada
 * ingrediente tiene que convertirse a gramos con `toGrams` antes de escalar. Si
 * falta un dato (nutrición, peso por unidad, gramos por mililitro) no se muestran
 * totales parciales: se devuelven todos los problemas juntos.
 */

const CHICKEN: NutritionPer100g = {
  kcalPer100g: 165,
  proteinGPer100g: 31,
  carbsGPer100g: 0,
  fatGPer100g: 3.6,
};

const EGG: NutritionPer100g = {
  kcalPer100g: 143,
  proteinGPer100g: 12.6,
  carbsGPer100g: 0.7,
  fatGPer100g: 9.5,
};

/** 200 g de pollo cargados en gramos. */
function chicken(): RecipeNutritionItem {
  return {
    ingredientId: 1,
    name: "Pollo",
    quantity: 200,
    unit: "g",
    gramsPerUnit: null,
    gramsPerMl: null,
    nutrition: CHICKEN,
  };
}

/** 2 huevos de 50 g cada uno, cargados en unidades. */
function eggs(): RecipeNutritionItem {
  return {
    ingredientId: 2,
    name: "Huevo",
    quantity: 2,
    unit: "unidades",
    gramsPerUnit: 50,
    gramsPerMl: null,
    nutrition: EGG,
  };
}

/** Desenvuelve los problemas de un resultado esperado como inválido. */
function issuesOf(result: RecipeNutritionResult) {
  if (result.ok) {
    throw new Error("Se esperaba ok: false");
  }

  return result.issues;
}

describe("scaleNutrition", () => {
  it("escala 100, 0, 200 y 50 g", () => {
    expect(scaleNutrition(CHICKEN, 100)).toEqual({
      kcal: 165,
      proteinG: 31,
      carbsG: 0,
      fatG: 3.6,
    });
    expect(scaleNutrition(CHICKEN, 0)).toEqual({
      kcal: 0,
      proteinG: 0,
      carbsG: 0,
      fatG: 0,
    });
    expect(scaleNutrition(CHICKEN, 200).kcal).toBe(330);
    expect(scaleNutrition(CHICKEN, 50).proteinG).toBe(15.5);
  });

  it("conserva precisión con decimales", () => {
    expect(
      scaleNutrition(
        { kcalPer100g: 10, proteinGPer100g: 1, carbsGPer100g: 1, fatGPer100g: 1 },
        33.333
      ).kcal
    ).toBeCloseTo(3.3333, 10);
  });
});

describe("isValidNutrition", () => {
  it("acepta ceros y valores válidos", () => {
    expect(
      isValidNutrition({
        kcalPer100g: 0,
        proteinGPer100g: 0,
        carbsGPer100g: 0,
        fatGPer100g: 0,
      })
    ).toBe(true);
    expect(isValidNutrition(CHICKEN)).toBe(true);
  });

  it("rechaza negativos, no finitos, faltantes y strings", () => {
    expect(isValidNutrition({ ...CHICKEN, kcalPer100g: -1 })).toBe(false);
    expect(isValidNutrition({ ...CHICKEN, proteinGPer100g: Number.NaN })).toBe(
      false
    );
    expect(
      isValidNutrition({ ...CHICKEN, fatGPer100g: Number.POSITIVE_INFINITY })
    ).toBe(false);
    expect(
      isValidNutrition({ kcalPer100g: 1, proteinGPer100g: 1, carbsGPer100g: 1 })
    ).toBe(false);
    expect(
      isValidNutrition({
        kcalPer100g: "165",
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      })
    ).toBe(false);
    expect(isValidNutrition(null)).toBe(false);
  });
});

describe("computeRecipeNutrition", () => {
  it("calcula total y por porción con precisión completa", () => {
    const result = computeRecipeNutrition([chicken(), eggs()], 2);

    if (!result.ok) {
      throw new Error(JSON.stringify(result.issues));
    }

    expect(result.total.kcal).toBeCloseTo(473, 10);
    expect(result.total.proteinG).toBeCloseTo(74.6, 10);
    expect(result.total.carbsG).toBeCloseTo(0.7, 10);
    expect(result.total.fatG).toBeCloseTo(16.7, 10);

    expect(result.perPortion.kcal).toBeCloseTo(236.5, 10);
    expect(result.perPortion.proteinG).toBeCloseTo(37.3, 10);
    expect(result.perPortion.carbsG).toBeCloseTo(0.35, 10);
    expect(result.perPortion.fatG).toBeCloseTo(8.35, 10);
  });

  it("formatea kcal y macros en es-AR", () => {
    expect(formatKcal(236.5)).toBe("236,5");
    expect(formatKcal(473)).toBe("473,0");
    expect(formatMacro(37.3)).toBe("37,30");
    expect(formatMacro(0.35)).toBe("0,35");
    expect(formatMacro(8.35)).toBe("8,35");
  });

  it("falla sin nutrición y no devuelve totales parciales", () => {
    const result = computeRecipeNutrition(
      [{ ...chicken(), nutrition: null }],
      2
    );

    expect(result).not.toHaveProperty("total");
    expect(issuesOf(result).map((issue) => issue.code)).toEqual([
      "MISSING_NUTRITION",
    ]);
  });

  it("falla si falta el peso por unidad", () => {
    expect(
      issuesOf(computeRecipeNutrition([{ ...eggs(), gramsPerUnit: null }], 2))[0]
        .code
    ).toBe("MISSING_GRAMS_PER_UNIT");
  });

  it("falla si falta gramos por mililitro", () => {
    const milk: RecipeNutritionItem = {
      ...chicken(),
      unit: "ml",
      gramsPerMl: null,
      nutrition: { kcalPer100g: 42, proteinGPer100g: 3.4, carbsGPer100g: 5, fatGPer100g: 1 },
    };

    expect(issuesOf(computeRecipeNutrition([milk], 2))[0].code).toBe(
      "MISSING_GRAMS_PER_ML"
    );
  });

  it("junta todos los problemas", () => {
    const result = computeRecipeNutrition(
      [
        { ...chicken(), nutrition: null },
        { ...eggs(), gramsPerUnit: null },
        { ...chicken(), ingredientId: 3, unit: "l", gramsPerMl: null },
      ],
      2
    );

    const issues = issuesOf(result);
    expect(issues).toHaveLength(3);
    expect(issues.map((item) => item.code)).toEqual([
      "MISSING_NUTRITION",
      "MISSING_GRAMS_PER_UNIT",
      "MISSING_GRAMS_PER_ML",
    ]);
  });

  it("rechaza porciones inválidas", () => {
    const issues = issuesOf(computeRecipeNutrition([chicken()], 0));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      ingredientId: 0,
      name: "",
      code: "INVALID_PORTIONS",
    });
  });

  it("el total no cambia con las porciones", () => {
    const two = computeRecipeNutrition([chicken(), eggs()], 2);
    const four = computeRecipeNutrition([chicken(), eggs()], 4);

    if (!two.ok || !four.ok) {
      throw new Error("Se esperaba ok en ambos casos");
    }

    expect(four.total.kcal).toBeCloseTo(two.total.kcal, 10);
    expect(four.total.proteinG).toBeCloseTo(74.6, 10);
    expect(four.perPortion.kcal).toBeCloseTo(118.25, 10);
  });
});
