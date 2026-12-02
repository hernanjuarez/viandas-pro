import { describe, expect, it } from "vitest";
import {
  normalizeIngredientName,
  validateIngredientName,
} from "../../src/shared/names";

/**
 * Pruebas puras de `src/shared/names.ts` (sin D1 ni Worker).
 *
 * El nombre se muestra tal como lo escribió el usuario, pero la comparación de
 * duplicados usa `nameKey`: minúsculas, sin tildes y con un solo espacio entre
 * palabras. Así "Ñandú", "NANDU" y "  ñandú " son el mismo ingrediente.
 */

describe("names", () => {
  it("normaliza mayúsculas, espacios y tildes", () => {
    expect(normalizeIngredientName("Pollo")).toBe("pollo");
    expect(normalizeIngredientName("POLLO")).toBe("pollo");
    expect(normalizeIngredientName("  pollo  ")).toBe("pollo");
    expect(normalizeIngredientName("Ñandú")).toBe("nandu");
    expect(normalizeIngredientName("NANDU")).toBe("nandu");
    expect(normalizeIngredientName("  ñandú ")).toBe("nandu");
    expect(normalizeIngredientName("Café")).toBe("cafe");
    expect(normalizeIngredientName("cafe")).toBe("cafe");
  });

  it("conserva el nombre para mostrar", () => {
    expect(validateIngredientName("Ñandú")).toEqual({
      ok: true,
      name: "Ñandú",
      nameKey: "nandu",
    });
    expect(validateIngredientName("  Pollo   con   arroz ")).toEqual({
      ok: true,
      name: "Pollo con arroz",
      nameKey: "pollo con arroz",
    });
  });

  it("rechaza nombres vacíos o que no son texto", () => {
    for (const value of ["", "   ", null, undefined, 123]) {
      const result = validateIngredientName(value);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("INVALID_NAME");
      }
    }
  });
});
