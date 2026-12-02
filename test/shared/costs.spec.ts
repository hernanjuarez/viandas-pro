import { describe, expect, it } from "vitest";
import { allocateFifo, type FifoStockEntry } from "../../src/shared/fifo";
import {
  computeProductionCost,
  computeRecipeCost,
  inventoryValue,
  marginPercent,
  requiredIngredientQuantity,
  sumConsumptionCost,
  weightedAverageUnitCost,
} from "../../src/shared/costs";

/**
 * Pruebas puras de `src/shared/costs.ts` (sin D1 ni Worker).
 *
 * El caso que más importa es el costo de producción: sale del costo REAL de los
 * lotes consumidos por FIFO, no del promedio ponderado del inventario. Con los
 * dos lotes de acá (10 @ 1000 y 10 @ 3000), producir 12 cuesta 16000 y no 24000
 * (que es lo que daría usar el promedio de 2000).
 */

const TODAY = "2026-12-01";

function lot(
  refId: number,
  remaining: number,
  unitCost: number,
  sortDate: string,
  expirationDate: string | null = null
): FifoStockEntry {
  return { refId, remaining, unitCost, sortDate, expirationDate };
}

describe("sumConsumptionCost", () => {
  it("suma cantidad por costo unitario de cada línea", () => {
    expect(
      sumConsumptionCost([
        { quantity: 10, unitCost: 1000 },
        { quantity: 2, unitCost: 3000 },
      ])
    ).toBe(16000);
  });

  it("redondea cada línea a 2 decimales antes de sumar", () => {
    // 0.333 kg * 1000.555 $/kg = 333.184815 -> 333.18
    expect(sumConsumptionCost([{ quantity: 0.333, unitCost: 1000.555 }])).toBe(
      333.18
    );
  });

  it("devuelve 0 sin consumos", () => {
    expect(sumConsumptionCost([])).toBe(0);
  });
});

describe("costo real de producción (FIFO)", () => {
  const entries = [
    lot(1, 10, 1000, "2026-11-01"),
    lot(2, 10, 3000, "2026-11-10"),
  ];

  it("consume 12 con FIFO: 5 lotes viejos y 2 nuevos, no el promedio", () => {
    const allocation = allocateFifo(entries, 12, TODAY);

    if (!allocation.ok) {
      throw new Error(`Se esperaba stock suficiente: ${allocation.error.message}`);
    }

    // 10 * 1000 + 2 * 3000 = 16000. El promedio ponderado (2000) daría 24000.
    expect(sumConsumptionCost(allocation.consumed)).toBe(16000);

    const production = computeProductionCost(allocation.consumed, 12);
    expect(production.totalCost).toBe(16000);
    expect(production.costPerPortion).toBe(1333.33);
  });

  it("el costo por porción es un snapshot: no se ajusta para que cierre el total", () => {
    const production = computeProductionCost(
      [
        { refId: 1, quantity: 10, unitCost: 1000 },
        { refId: 2, quantity: 2, unitCost: 3000 },
      ],
      7
    );

    expect(production.totalCost).toBe(16000);
    // 16000 / 7 = 2285.714... -> 2285.71; 2285.71 * 7 = 15999.97, no el total.
    expect(production.costPerPortion).toBe(2285.71);
    expect(production.costPerPortion * 7).not.toBe(production.totalCost);
  });

  it("cobra el costo del lote vencido solo si no se consume", () => {
    // El lote vencido (más barato) queda afuera: se paga el costo real del lote
    // que sí se usa.
    const allocation = allocateFifo(
      [
        lot(1, 10, 500, "2026-10-01", "2026-11-30"),
        lot(2, 10, 3000, "2026-11-10", null),
      ],
      4,
      TODAY
    );

    if (!allocation.ok) {
      throw new Error(`Se esperaba stock suficiente: ${allocation.error.message}`);
    }

    expect(computeProductionCost(allocation.consumed, 4)).toEqual({
      totalCost: 12000,
      costPerPortion: 3000,
    });
  });

  it("rechaza porciones producidas iguales a cero o negativas", () => {
    expect(() => computeProductionCost([], 0)).toThrow(RangeError);
    expect(() => computeProductionCost([], -2)).toThrow(RangeError);
  });
});

describe("weightedAverageUnitCost", () => {
  it("pondera por cantidad: 10 @ 1000 + 10 @ 3000 = 2000", () => {
    expect(
      weightedAverageUnitCost([
        { remaining: 10, unitCost: 1000 },
        { remaining: 10, unitCost: 3000 },
      ])
    ).toBe(2000);
  });

  it("pondera cantidades distintas", () => {
    // (30 * 100 + 10 * 500) / 40 = 200
    expect(
      weightedAverageUnitCost([
        { remaining: 30, unitCost: 100 },
        { remaining: 10, unitCost: 500 },
      ])
    ).toBe(200);
  });

  it("ignora lotes sin stock y devuelve 0 si no hay ninguno", () => {
    expect(
      weightedAverageUnitCost([
        { remaining: 0, unitCost: 9999 },
        { remaining: 10, unitCost: 1000 },
      ])
    ).toBe(1000);
    expect(weightedAverageUnitCost([])).toBe(0);
    expect(weightedAverageUnitCost([{ remaining: 0, unitCost: 1000 }])).toBe(0);
  });

  it("devuelve un costo unitario con 6 decimales", () => {
    expect(
      weightedAverageUnitCost([
        { remaining: 1, unitCost: 1000 },
        { remaining: 2, unitCost: 1000.01 },
      ])
    ).toBe(1000.006667);
  });
});

describe("inventoryValue", () => {
  it("valora el inventario con el promedio ponderado de los lotes", () => {
    expect(
      inventoryValue([
        { remaining: 10, unitCost: 1000 },
        { remaining: 10, unitCost: 3000 },
      ])
    ).toBe(40000);
  });

  it("incluye los lotes vencidos: siguen siendo stock físico hasta el descarte", () => {
    // La función no conoce fechas: el llamador debe pasar también los vencidos.
    // Si filtrara por vencimiento, el valor del inventario bajaría sin descarte.
    expect(inventoryValue([{ remaining: 10, unitCost: 1000 }])).toBe(10000);
  });

  it("no resta stock negativo", () => {
    expect(
      inventoryValue([
        { remaining: -5, unitCost: 1000 },
        { remaining: 2, unitCost: 500 },
      ])
    ).toBe(1000);
  });
});

describe("requiredIngredientQuantity", () => {
  it("escala la cantidad de la receta a las porciones producidas", () => {
    // 0.3 kg de pollo para 1 porción, producir 5 -> 1.5 kg
    expect(requiredIngredientQuantity(0.3, 1, 5)).toBe(1.5);
    expect(requiredIngredientQuantity(0.25, 10, 4)).toBe(0.1);
    expect(requiredIngredientQuantity(2, 2, 2)).toBe(2);
  });

  it("redondea a 3 decimales", () => {
    expect(requiredIngredientQuantity(1, 3, 1)).toBe(0.333);
    expect(requiredIngredientQuantity(0.1, 3, 1)).toBe(0.033);
  });

  it("permite una cantidad de receta en cero", () => {
    expect(requiredIngredientQuantity(0, 1, 5)).toBe(0);
  });

  it("rechaza porciones de receta o producidas no positivas", () => {
    expect(() => requiredIngredientQuantity(0.3, 0, 5)).toThrow(RangeError);
    expect(() => requiredIngredientQuantity(0.3, -1, 5)).toThrow(RangeError);
    expect(() => requiredIngredientQuantity(0.3, 1, 0)).toThrow(RangeError);
    expect(() => requiredIngredientQuantity(0.3, 1, -5)).toThrow(RangeError);
  });

  it("rechaza una cantidad de receta negativa", () => {
    expect(() => requiredIngredientQuantity(-1, 1, 5)).toThrow(RangeError);
  });
});

describe("computeRecipeCost", () => {
  it("suma los ingredientes y divide por las porciones", () => {
    const result = computeRecipeCost(
      [
        { ingredientId: 1, name: "Pollo", quantity: 0.5, averageUnitCost: 8000 },
        { ingredientId: 2, name: "Arroz", quantity: 0.25, averageUnitCost: 4000 },
      ],
      4
    );

    expect(result.totalCost).toBe(5000);
    expect(result.costPerPortion).toBe(1250);
    expect(result.perIngredient).toEqual([
      { ingredientId: 1, cost: 4000 },
      { ingredientId: 2, cost: 1000 },
    ]);
  });

  it("redondea el costo de cada ingrediente antes de sumar", () => {
    const result = computeRecipeCost(
      [{ ingredientId: 1, name: "Queso", quantity: 0.333, averageUnitCost: 1000.555 }],
      2
    );

    expect(result.perIngredient).toEqual([{ ingredientId: 1, cost: 333.18 }]);
    expect(result.totalCost).toBe(333.18);
    expect(result.costPerPortion).toBe(166.59);
  });

  it("devuelve 0 si la receta no tiene ingredientes", () => {
    expect(computeRecipeCost([], 4)).toEqual({
      totalCost: 0,
      costPerPortion: 0,
      perIngredient: [],
    });
  });

  it("rechaza porciones no positivas", () => {
    expect(() => computeRecipeCost([], 0)).toThrow(RangeError);
    expect(() => computeRecipeCost([], -3)).toThrow(RangeError);
  });
});

describe("marginPercent", () => {
  it("calcula el margen sobre el precio cobrado", () => {
    expect(marginPercent(10000, 6000)).toBe(40);
    expect(marginPercent(1000, 1000)).toBe(0);
  });

  it("devuelve negativo cuando se vende por debajo del costo", () => {
    expect(marginPercent(1000, 1500)).toBe(-50);
  });

  it("devuelve 0 si el ingreso es cero, negativo o inválido", () => {
    expect(marginPercent(0, 500)).toBe(0);
    expect(marginPercent(-100, 500)).toBe(0);
    expect(marginPercent(Number.NaN, 500)).toBe(0);
    expect(marginPercent(1000, Number.NaN)).toBe(0);
  });
});
