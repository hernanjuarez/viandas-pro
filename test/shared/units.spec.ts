import { describe, expect, it } from "vitest";
import {
  fromInventoryQuantity,
  getIngredientUnitLabel,
  getRecipeEntryUnit,
  getRecipeEntryUnitLabel,
  isIngredientUnit,
  roundQuantity,
  toGrams,
  toInventoryQuantity,
  type GramsConversionResult,
  type IngredientUnit,
  type RecipeEntryUnit,
  type UnitConversionResult,
  type UnitErrorCode,
} from "../../src/shared/units";

/**
 * Pruebas puras de `src/shared/units.ts` (sin D1 ni Worker).
 *
 * Cubren los dos bugs de la auditoría:
 * - E2: el costo por porción no aplicaba conversión (g de receta contra kg de
 *   inventario). Acá se fija la conversión que la UI y los costos deben usar.
 * - E4: un ingrediente en `unidades` sin `gramsPerUnit` aportaba costo 0 en
 *   silencio. Acá se exige `MISSING_GRAMS_PER_UNIT`, nunca un 0 implícito.
 *
 * `toGrams` es la otra conversión del módulo: la base de la nutrición, que no
 * redondea y por eso acepta cantidades chicas que `toInventoryQuantity` rechaza.
 */

/** Desenvuelve un resultado esperado como válido, o falla mostrando el error. */
function expectOk(result: UnitConversionResult): number {
  if (!result.ok) {
    throw new Error(
      `Se esperaba una conversión válida y falló con ${result.error.code}: ${result.error.message}`
    );
  }

  return result.quantity;
}

/** Devuelve el código de error de un resultado esperado como inválido. */
function expectError(result: UnitConversionResult): UnitErrorCode {
  if (result.ok) {
    throw new Error(
      `Se esperaba un error de conversión y devolvió la cantidad ${result.quantity}.`
    );
  }

  return result.error.code;
}

/** Fuerza un valor arbitrario donde se espera un número (entradas del usuario). */
function asQuantity(value: unknown): number {
  return value as number;
}

/** Desenvuelve un resultado en gramos esperado como válido. */
function expectGramsOk(result: GramsConversionResult): number {
  if (!result.ok) {
    throw new Error(
      `Se esperaban gramos y falló con ${result.error.code}: ${result.error.message}`
    );
  }

  return result.grams;
}

/** Devuelve el código de error de un resultado en gramos esperado como inválido. */
function expectGramsError(result: GramsConversionResult): UnitErrorCode {
  if (result.ok) {
    throw new Error(
      `Se esperaba un error de conversión y devolvió los gramos ${result.grams}.`
    );
  }

  return result.error.code;
}

describe("getRecipeEntryUnit", () => {
  it("pide gramos para kg/g, mililitros para l/ml y unidades para unidades", () => {
    expect(getRecipeEntryUnit("kg")).toBe("g");
    expect(getRecipeEntryUnit("g")).toBe("g");
    expect(getRecipeEntryUnit("l")).toBe("ml");
    expect(getRecipeEntryUnit("ml")).toBe("ml");
    expect(getRecipeEntryUnit("unidades")).toBe("unidades");
  });

  it("tiene etiquetas en español", () => {
    expect(getIngredientUnitLabel("kg")).toBe("kilogramos");
    expect(getIngredientUnitLabel("unidades")).toBe("unidades");
    expect(getRecipeEntryUnitLabel("g")).toBe("gramos");
    expect(getRecipeEntryUnitLabel("ml")).toBe("mililitros");
  });
});

describe("isIngredientUnit", () => {
  it("acepta las unidades del inventario y rechaza el resto", () => {
    for (const unit of ["kg", "g", "l", "ml", "unidades"]) {
      expect(isIngredientUnit(unit)).toBe(true);
    }

    expect(isIngredientUnit("oz")).toBe(false);
    expect(isIngredientUnit("KG")).toBe(false);
    expect(isIngredientUnit("")).toBe(false);
    expect(isIngredientUnit(null)).toBe(false);
    expect(isIngredientUnit(1)).toBe(false);
  });
});

describe("roundQuantity", () => {
  it("redondea a 3 decimales, medio hacia arriba", () => {
    expect(roundQuantity(1.2345)).toBe(1.235);
    expect(roundQuantity(0.0004)).toBe(0);
    expect(roundQuantity(0.0006)).toBe(0.001);
  });

  it("redondea negativos alejándose del cero y nunca devuelve -0", () => {
    expect(roundQuantity(-1.2345)).toBe(-1.235);
    expect(Object.is(roundQuantity(-0.0001), -0)).toBe(false);
  });
});

describe("toInventoryQuantity: peso", () => {
  it("convierte gramos de receta a kilos de inventario (bug E2)", () => {
    // 250 g de pollo en una receta, con el ingrediente cargado en kg.
    expect(expectOk(toInventoryQuantity(250, "g", "kg", null))).toBe(0.25);
    expect(expectOk(toInventoryQuantity(1000, "g", "kg", null))).toBe(1);
  });

  it("no toca la cantidad cuando el ingrediente ya está en gramos", () => {
    expect(expectOk(toInventoryQuantity(250, "g", "g", null))).toBe(250);
  });
});

describe("toInventoryQuantity: volumen", () => {
  it("convierte mililitros de receta a litros de inventario", () => {
    expect(expectOk(toInventoryQuantity(500, "ml", "l", null))).toBe(0.5);
    expect(expectOk(toInventoryQuantity(1500, "ml", "l", null))).toBe(1.5);
  });

  it("no toca la cantidad cuando el ingrediente ya está en mililitros", () => {
    expect(expectOk(toInventoryQuantity(500, "ml", "ml", null))).toBe(500);
  });
});

describe("toInventoryQuantity: unidades", () => {
  it("pasa unidades a unidades sin cambios", () => {
    expect(expectOk(toInventoryQuantity(3, "unidades", "unidades", null))).toBe(3);
    expect(expectOk(toInventoryQuantity(2.5, "unidades", "unidades", null))).toBe(
      2.5
    );
  });

  it("convierte gramos a unidades usando el peso por unidad", () => {
    // 100 g de huevo, huevo de 50 g -> 2 unidades.
    expect(expectOk(toInventoryQuantity(100, "g", "unidades", 50))).toBe(2);
    expect(expectOk(toInventoryQuantity(75, "g", "unidades", 50))).toBe(1.5);
  });

  it("falla con MISSING_GRAMS_PER_UNIT si el ingrediente no tiene peso por unidad (bug E4)", () => {
    // Nunca debe devolver 0 ni un costo 0 silencioso.
    expect(expectError(toInventoryQuantity(100, "g", "unidades", null))).toBe(
      "MISSING_GRAMS_PER_UNIT"
    );
    expect(expectError(toInventoryQuantity(100, "g", "unidades", undefined as unknown as null))).toBe(
      "MISSING_GRAMS_PER_UNIT"
    );
  });

  it("falla con INVALID_GRAMS_PER_UNIT si el peso por unidad es cero o negativo", () => {
    expect(expectError(toInventoryQuantity(100, "g", "unidades", 0))).toBe(
      "INVALID_GRAMS_PER_UNIT"
    );
    expect(expectError(toInventoryQuantity(100, "g", "unidades", -50))).toBe(
      "INVALID_GRAMS_PER_UNIT"
    );
    expect(expectError(toInventoryQuantity(100, "g", "unidades", Number.NaN))).toBe(
      "INVALID_GRAMS_PER_UNIT"
    );
  });

  it("devuelve un mensaje accionable y en español al faltar el peso por unidad", () => {
    const result = toInventoryQuantity(100, "g", "unidades", null);

    if (result.ok) {
      throw new Error("Se esperaba un error por peso por unidad faltante.");
    }

    expect(result.error.message).toMatch(/peso por unidad/i);
  });
});

describe("toInventoryQuantity: unidades incompatibles", () => {
  it("no convierte mililitros a kilos", () => {
    expect(expectError(toInventoryQuantity(100, "ml", "kg", null))).toBe(
      "INCOMPATIBLE_UNITS"
    );
  });

  it("no convierte unidades a kilos ni a litros", () => {
    expect(expectError(toInventoryQuantity(1, "unidades", "kg", null))).toBe(
      "INCOMPATIBLE_UNITS"
    );
    expect(expectError(toInventoryQuantity(1, "unidades", "l", null))).toBe(
      "INCOMPATIBLE_UNITS"
    );
  });

  it("no convierte gramos a litros ni a mililitros", () => {
    expect(expectError(toInventoryQuantity(100, "g", "l", null))).toBe(
      "INCOMPATIBLE_UNITS"
    );
    expect(expectError(toInventoryQuantity(100, "g", "ml", null))).toBe(
      "INCOMPATIBLE_UNITS"
    );
  });
});

describe("toInventoryQuantity: entradas inválidas", () => {
  it("rechaza cantidades que no son números positivos finitos", () => {
    expect(expectError(toInventoryQuantity(0, "g", "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(expectError(toInventoryQuantity(-5, "g", "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(expectError(toInventoryQuantity(Number.NaN, "g", "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(expectError(toInventoryQuantity(asQuantity(""), "g", "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(
      expectError(toInventoryQuantity(asQuantity("250"), "g", "kg", null))
    ).toBe("INVALID_QUANTITY");
    expect(
      expectError(toInventoryQuantity(Number.POSITIVE_INFINITY, "g", "kg", null))
    ).toBe("INVALID_QUANTITY");
  });

  it("rechaza una unidad de receta desconocida", () => {
    expect(
      expectError(
        toInventoryQuantity(100, "kg" as unknown as RecipeEntryUnit, "kg", null)
      )
    ).toBe("INVALID_UNIT");
  });

  it("rechaza una unidad de inventario desconocida", () => {
    expect(
      expectError(toInventoryQuantity(100, "g", "oz" as unknown as IngredientUnit, null))
    ).toBe("INVALID_UNIT");
  });

  it("no devuelve 0 en silencio: avisa QUANTITY_TOO_SMALL", () => {
    // 0.4 g son 0.0004 kg, que a 3 decimales es 0.000. Antes eso se guardaba
    // como 0 y el ingrediente no descontaba nada.
    expect(expectError(toInventoryQuantity(0.4, "g", "kg", null))).toBe(
      "QUANTITY_TOO_SMALL"
    );
    expect(expectError(toInventoryQuantity(0.4, "ml", "l", null))).toBe(
      "QUANTITY_TOO_SMALL"
    );
  });

  it("acepta el límite exacto de redondeo", () => {
    // 0.5 g son 0.0005 kg, que a 3 decimales es 0.001 (no cero).
    expect(expectOk(toInventoryQuantity(0.5, "g", "kg", null))).toBe(0.001);
  });
});

describe("fromInventoryQuantity", () => {
  it("pasa kilos a gramos y litros a mililitros", () => {
    expect(expectOk(fromInventoryQuantity(0.25, "kg", null))).toBe(250);
    expect(expectOk(fromInventoryQuantity(0.5, "l", null))).toBe(500);
  });

  it("convierte 0.1 kg en 100 g exactos, sin arrastrar error binario", () => {
    // 0.1 * 1000 da 100.00000000000001 en binario; debe quedar 100.
    expect(expectOk(fromInventoryQuantity(0.1, "kg", null))).toBe(100);
    expect(expectOk(fromInventoryQuantity(0.1, "l", null))).toBe(100);
  });

  it("no toca gramos, mililitros ni unidades", () => {
    expect(expectOk(fromInventoryQuantity(250, "g", null))).toBe(250);
    expect(expectOk(fromInventoryQuantity(250, "ml", null))).toBe(250);
    expect(expectOk(fromInventoryQuantity(3, "unidades", 50))).toBe(3);
  });

  it("rechaza cantidades y unidades inválidas", () => {
    expect(expectError(fromInventoryQuantity(0, "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(expectError(fromInventoryQuantity(-1, "kg", null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(
      expectError(fromInventoryQuantity(1, "oz" as unknown as IngredientUnit, null))
    ).toBe("INVALID_UNIT");
  });
});

describe("ida y vuelta entre unidad de receta y unidad de inventario", () => {
  it("kg: 0.25 kg -> 250 g -> 0.25 kg", () => {
    const grams = expectOk(fromInventoryQuantity(0.25, "kg", null));
    expect(grams).toBe(250);
    expect(expectOk(toInventoryQuantity(grams, "g", "kg", null))).toBe(0.25);
  });

  it("l: 0.75 l -> 750 ml -> 0.75 l", () => {
    const milliliters = expectOk(fromInventoryQuantity(0.75, "l", null));
    expect(milliliters).toBe(750);
    expect(expectOk(toInventoryQuantity(milliliters, "ml", "l", null))).toBe(0.75);
  });

  it("unidades: 3 huevos -> 3 unidades -> 3 unidades", () => {
    const units = expectOk(fromInventoryQuantity(3, "unidades", 50));
    expect(units).toBe(3);
    expect(expectOk(toInventoryQuantity(units, "unidades", "unidades", 50))).toBe(3);
  });

  it("g y ml son identidad en ambos sentidos", () => {
    expect(expectOk(toInventoryQuantity(expectOk(fromInventoryQuantity(250, "g", null)), "g", "g", null))).toBe(250);
    expect(expectOk(toInventoryQuantity(expectOk(fromInventoryQuantity(250, "ml", null)), "ml", "ml", null))).toBe(250);
  });
});

describe("toGrams", () => {
  it("convierte kg y g", () => {
    expect(expectGramsOk(toGrams(1.5, "kg", null, null))).toBe(1500);
    expect(expectGramsOk(toGrams(250, "g", null, null))).toBe(250);
  });

  it("convierte unidades con el peso por unidad", () => {
    expect(expectGramsOk(toGrams(2, "unidades", 50, null))).toBe(100);
  });

  it("convierte ml y l con gramos por mililitro", () => {
    expect(expectGramsOk(toGrams(200, "ml", null, 1.03))).toBeCloseTo(206, 10);
    expect(expectGramsOk(toGrams(0.5, "l", null, 1.03))).toBeCloseTo(515, 10);
  });

  it("pide el peso por unidad", () => {
    expect(expectGramsError(toGrams(2, "unidades", null, null))).toBe(
      "MISSING_GRAMS_PER_UNIT"
    );
  });

  it("pide gramos por mililitro en ml y l", () => {
    expect(expectGramsError(toGrams(200, "ml", null, null))).toBe(
      "MISSING_GRAMS_PER_ML"
    );
    expect(expectGramsError(toGrams(0.5, "l", null, null))).toBe(
      "MISSING_GRAMS_PER_ML"
    );
  });

  it("rechaza ratios inválidos", () => {
    expect(expectGramsError(toGrams(2, "unidades", 0, null))).toBe(
      "INVALID_GRAMS_PER_UNIT"
    );
    expect(expectGramsError(toGrams(200, "ml", null, 0))).toBe(
      "INVALID_GRAMS_PER_ML"
    );
  });

  it("rechaza cantidades inválidas y unidades desconocidas", () => {
    expect(expectGramsError(toGrams(0, "g", null, null))).toBe("INVALID_QUANTITY");
    expect(expectGramsError(toGrams(Number.NaN, "g", null, null))).toBe(
      "INVALID_QUANTITY"
    );
    expect(expectGramsError(toGrams(1, "oz", null, null))).toBe("INVALID_UNIT");
  });

  it("no redondea cantidades chicas", () => {
    expect(expectGramsOk(toGrams(0.0001, "kg", null, null))).toBeCloseTo(0.1, 10);
    expect(expectGramsOk(toGrams(0.3333333, "g", null, null))).toBe(0.3333333);
  });
});
