/**
 * FIFO de lotes: orden, stock y asignación todo-o-nada.
 *
 * Qué sí hace: ordena lotes por fecha y id, calcula stock físico / disponible /
 * vencido y reparte una cantidad requerida entre los lotes más antiguos que no
 * estén vencidos.
 *
 * Qué NO hace: no toca la base de datos, no resta stock por su cuenta y no
 * decide qué lote de viandas vender. Devuelve el plan de consumo para que el
 * llamador lo escriba en un `batch()`. Las cantidades se manejan con 3 decimales
 * (milésimas enteras) para que el reparto no deje residuos ni negativos.
 */

import { isExpired, isIsoDate, isIsoTimestamp } from "./dates";
import { roundQuantity } from "./units";

export type FifoStockEntry = {
  refId: number;
  remaining: number;
  unitCost: number;
  sortDate: string;
  expirationDate: string | null;
};

export type FifoConsumption = {
  refId: number;
  quantity: number;
  unitCost: number;
};

export type FifoAllocation =
  | { ok: true; consumed: FifoConsumption[]; available: number }
  | {
      ok: false;
      missing: number;
      available: number;
      error: { code: "INSUFFICIENT_STOCK"; message: string };
    };

const MILLIS_PER_UNIT = 1000;
const INSUFFICIENT_STOCK_CODE = "INSUFFICIENT_STOCK" as const;

function toMillis(value: number): number {
  return Math.round(value * MILLIS_PER_UNIT);
}

function formatQuantity(value: number): string {
  return String(value).replace(".", ",");
}

type DateKind = "date" | "timestamp";

function dateKindOf(value: string): DateKind | null {
  if (isIsoDate(value)) {
    return "date";
  }

  if (isIsoTimestamp(value)) {
    return "timestamp";
  }

  return null;
}

/**
 * Valida y devuelve una copia ordenada. No muta el array de entrada.
 * Lanza RangeError si hay `refId` repetidos o si se mezclan fechas sin hora con
 * timestamps (comparar ambos formatos daría un orden ambiguo).
 */
export function sortEntriesByFifo(
  entries: readonly FifoStockEntry[]
): FifoStockEntry[] {
  const seen = new Set<number>();
  let kind: DateKind | null = null;

  for (const entry of entries) {
    if (seen.has(entry.refId)) {
      throw new RangeError(
        `Hay dos entradas con el mismo identificador (${entry.refId}).`
      );
    }

    seen.add(entry.refId);

    const entryKind = dateKindOf(entry.sortDate);

    if (entryKind === null) {
      throw new RangeError(
        "La fecha de orden no es válida: usá YYYY-MM-DD o un timestamp ISO 8601."
      );
    }

    if (kind === null) {
      kind = entryKind;
    } else if (kind !== entryKind) {
      throw new RangeError(
        "No se pueden mezclar fechas sin hora con timestamps en el mismo orden FIFO."
      );
    }
  }

  return [...entries].sort((left, right) => {
    if (left.sortDate < right.sortDate) {
      return -1;
    }

    if (left.sortDate > right.sortDate) {
      return 1;
    }

    return left.refId - right.refId;
  });
}

/**
 * Un lote está vencido si su fecha de vencimiento es anterior a hoy. Vence al
 * finalizar el día: si la fecha es hoy, todavía sirve. `null`/vacío no vence.
 */
export function isExpiredEntry(
  entry: FifoStockEntry,
  today: string
): boolean {
  return isExpired(entry.expirationDate, today);
}

function positiveRemaining(entry: FifoStockEntry): number {
  return entry.remaining > 0 ? entry.remaining : 0;
}

/** Stock físico: suma de todo lo que queda, incluidos los lotes vencidos. */
export function sumRemaining(entries: readonly FifoStockEntry[]): number {
  let total = 0;

  for (const entry of entries) {
    total += positiveRemaining(entry);
  }

  return roundQuantity(total);
}

/** Stock disponible: solo lotes no vencidos. */
export function sumRemainingAvailable(
  entries: readonly FifoStockEntry[],
  today: string
): number {
  let total = 0;

  for (const entry of entries) {
    if (!isExpiredEntry(entry, today)) {
      total += positiveRemaining(entry);
    }
  }

  return roundQuantity(total);
}

/** Stock vencido: lo que sigue existiendo físicamente pero no se puede usar. */
export function sumRemainingExpired(
  entries: readonly FifoStockEntry[],
  today: string
): number {
  let total = 0;

  for (const entry of entries) {
    if (isExpiredEntry(entry, today)) {
      total += positiveRemaining(entry);
    }
  }

  return roundQuantity(total);
}

/**
 * Reparte `required` entre los lotes no vencidos, del más antiguo al más nuevo.
 * Es todo-o-nada: si no alcanza, devuelve `ok: false` sin consumos parciales.
 * `available` en el resultado es el stock disponible ANTES de consumir.
 */
export function allocateFifo(
  entries: readonly FifoStockEntry[],
  required: number,
  today: string
): FifoAllocation {
  if (
    typeof required !== "number" ||
    !Number.isFinite(required) ||
    required <= 0
  ) {
    throw new RangeError("La cantidad a consumir tiene que ser mayor que cero.");
  }

  const target = roundQuantity(required);
  const targetMillis = toMillis(target);

  if (targetMillis <= 0) {
    throw new RangeError(
      "La cantidad a consumir es demasiado chica: al redondear queda en cero."
    );
  }

  const ordered = sortEntriesByFifo(entries);

  let availableMillis = 0;

  for (const entry of ordered) {
    if (!isExpiredEntry(entry, today)) {
      availableMillis += toMillis(positiveRemaining(entry));
    }
  }

  const available = availableMillis / MILLIS_PER_UNIT;

  if (availableMillis < targetMillis) {
    const missing = (targetMillis - availableMillis) / MILLIS_PER_UNIT;

    return {
      ok: false,
      missing,
      available,
      error: {
        code: INSUFFICIENT_STOCK_CODE,
        message: `No alcanza el stock: faltan ${formatQuantity(
          missing
        )} y hay ${formatQuantity(available)} disponibles.`,
      },
    };
  }

  const consumed: FifoConsumption[] = [];
  let pendingMillis = targetMillis;

  for (const entry of ordered) {
    if (pendingMillis <= 0) {
      break;
    }

    if (isExpiredEntry(entry, today)) {
      continue;
    }

    const entryMillis = toMillis(positiveRemaining(entry));

    if (entryMillis <= 0) {
      continue;
    }

    const takeMillis = Math.min(entryMillis, pendingMillis);

    consumed.push({
      refId: entry.refId,
      quantity: takeMillis / MILLIS_PER_UNIT,
      unitCost: entry.unitCost,
    });

    pendingMillis -= takeMillis;
  }

  return { ok: true, consumed, available };
}
