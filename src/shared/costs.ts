/**
 * Costos de ingredientes, recetas, producción y margen.
 *
 * Qué sí hace: suma consumos, calcula promedio ponderado y valor de inventario,
 * escala cantidades de receta, costea una receta y una producción, y calcula el
 * margen porcentual.
 *
 * Qué NO hace: no convierte unidades (recibe cantidades YA en unidad de
 * inventario), no consume stock, no accede a la base y no decide qué lote usar.
 * El costo por porción es un snapshot: se redondea, pero no se fuerza a que
 * `costPerPortion * portions` sea exactamente `totalCost`.
 */

import {
  multiplyMoney,
  roundMoney,
  roundUnitCost,
  sumMoney,
} from "./money";
import { roundQuantity } from "./units";
import type { FifoConsumption } from "./fifo";

export type ConsumptionLine = {
  quantity: number;
  unitCost: number;
};

export type AverageCostLot = {
  remaining: number;
  unitCost: number;
};

export type RecipeCostItem = {
  ingredientId: number;
  name: string;
  quantity: number;
  averageUnitCost: number;
};

export type RecipeCostResult = {
  totalCost: number;
  costPerPortion: number;
  perIngredient: Array<{ ingredientId: number; cost: number }>;
};

function assertPositiveParts(parts: number, label: string): void {
  if (!Number.isFinite(parts) || parts <= 0) {
    throw new RangeError(`${label} tiene que ser mayor que cero.`);
  }
}

/**
 * Costo de un consumo: redondea cada línea a 2 decimales y después suma el
 * total, también a 2 decimales.
 */
export function sumConsumptionCost(
  lines: readonly ConsumptionLine[]
): number {
  return sumMoney(lines.map((line) => multiplyMoney(line.quantity, line.unitCost)));
}

/**
 * Promedio ponderado de los lotes con stock. Devuelve 0 si no hay stock.
 * El resultado queda con 6 decimales porque es un costo unitario.
 */
export function weightedAverageUnitCost(
  lots: readonly AverageCostLot[]
): number {
  let quantity = 0;
  let value = 0;

  for (const lot of lots) {
    if (!Number.isFinite(lot.remaining) || lot.remaining <= 0) {
      continue;
    }

    if (!Number.isFinite(lot.unitCost)) {
      continue;
    }

    quantity += lot.remaining;
    value += lot.remaining * lot.unitCost;
  }

  if (quantity <= 0) {
    return 0;
  }

  return roundUnitCost(value / quantity);
}

/**
 * Valor del inventario a 2 decimales. INCLUYE los lotes vencidos porque siguen
 * siendo stock físico hasta que se registre un descarte.
 */
export function inventoryValue(
  lots: readonly AverageCostLot[]
): number {
  return sumMoney(
    lots.map((lot) => multiplyMoney(Math.max(0, lot.remaining), lot.unitCost))
  );
}

/**
 * Cantidad de ingrediente necesaria para producir `producedPortions`:
 * `recipeQuantity × producedPortions / recipePortions`, a 3 decimales.
 */
export function requiredIngredientQuantity(
  recipeQuantity: number,
  recipePortions: number,
  producedPortions: number
): number {
  assertPositiveParts(recipePortions, "La cantidad de porciones de la receta");
  assertPositiveParts(producedPortions, "La cantidad de porciones a producir");

  if (!Number.isFinite(recipeQuantity) || recipeQuantity < 0) {
    throw new RangeError(
      "La cantidad del ingrediente en la receta no es válida."
    );
  }

  return roundQuantity(
    (recipeQuantity * producedPortions) / recipePortions
  );
}

/**
 * Costo de una receta completa y por porción. Se redondea el costo de cada
 * ingrediente, se suma, y recién ahí se divide por las porciones.
 */
export function computeRecipeCost(
  items: readonly RecipeCostItem[],
  portions: number
): RecipeCostResult {
  assertPositiveParts(portions, "La cantidad de porciones");

  const perIngredient = items.map((item) => ({
    ingredientId: item.ingredientId,
    cost: multiplyMoney(roundQuantity(item.quantity), item.averageUnitCost),
  }));

  const totalCost = sumMoney(perIngredient.map((item) => item.cost));
  const costPerPortion = roundMoney(totalCost / portions);

  return { totalCost, costPerPortion, perIngredient };
}

/**
 * Costo real de una producción a partir de los consumos FIFO. El costo por
 * porción es snapshot: no se ajusta para que multiplicado dé el total exacto.
 */
export function computeProductionCost(
  consumed: readonly FifoConsumption[],
  portions: number
): { totalCost: number; costPerPortion: number } {
  assertPositiveParts(portions, "La cantidad de porciones producidas");

  const totalCost = sumConsumptionCost(consumed);

  return {
    totalCost,
    costPerPortion: roundMoney(totalCost / portions),
  };
}

/**
 * Margen porcentual: `(ingreso - costo) / ingreso × 100`, a 2 decimales.
 * Devuelve 0 si el ingreso es cero, negativo o no finito.
 */
export function marginPercent(income: number, cost: number): number {
  if (!Number.isFinite(income) || income <= 0) {
    return 0;
  }

  if (!Number.isFinite(cost)) {
    return 0;
  }

  return roundMoney(((income - cost) / income) * 100);
}
