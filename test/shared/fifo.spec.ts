import { describe, expect, it } from "vitest";
import {
  allocateFifo,
  isExpiredEntry,
  sortEntriesByFifo,
  sumRemaining,
  sumRemainingAvailable,
  sumRemainingExpired,
  type FifoStockEntry,
} from "../../src/shared/fifo";

/**
 * Pruebas puras de `src/shared/fifo.ts` (sin D1 ni Worker).
 *
 * Regla de negocio fijada acá (§4.2): FIFO por `purchase_date ASC, id ASC`,
 * excluyendo vencidos, y la asignación es todo-o-nada (nunca deja consumos
 * parciales si no alcanza el stock).
 */

const TODAY = "2026-12-01";

/** Lote de prueba con todos los campos explícitos y sin casts. */
function lot(
  refId: number,
  remaining: number,
  unitCost: number,
  sortDate: string,
  expirationDate: string | null = null
): FifoStockEntry {
  return { refId, remaining, unitCost, sortDate, expirationDate };
}

function sumConsumed(consumed: ReadonlyArray<{ quantity: number }>): number {
  return consumed.reduce((total, item) => total + item.quantity, 0);
}

describe("sortEntriesByFifo", () => {
  it("ordena por fecha ascendente, del lote más viejo al más nuevo", () => {
    const ordered = sortEntriesByFifo([
      lot(3, 10, 100, "2026-11-20"),
      lot(1, 10, 100, "2026-11-01"),
      lot(2, 10, 100, "2026-11-10"),
    ]);

    expect(ordered.map((entry) => entry.refId)).toEqual([1, 2, 3]);
  });

  it("desempata por refId cuando la fecha es la misma", () => {
    const ordered = sortEntriesByFifo([
      lot(7, 10, 100, "2026-11-01"),
      lot(3, 10, 100, "2026-11-01"),
      lot(5, 10, 100, "2026-11-01"),
    ]);

    // Las fechas iguales dejan el orden a cargo del id, como en SQL (id ASC).
    expect(ordered.map((entry) => entry.refId)).toEqual([3, 5, 7]);
  });

  it("ordena timestamps ISO igual que fechas sin hora", () => {
    const ordered = sortEntriesByFifo([
      lot(2, 10, 100, "2026-11-01T09:00:00Z"),
      lot(1, 10, 100, "2026-11-01T08:00:00Z"),
    ]);

    expect(ordered.map((entry) => entry.refId)).toEqual([1, 2]);
  });

  it("no muta el array de entrada", () => {
    const entries = [
      lot(2, 10, 100, "2026-11-20"),
      lot(1, 10, 100, "2026-11-01"),
    ];

    sortEntriesByFifo(entries);

    expect(entries.map((entry) => entry.refId)).toEqual([2, 1]);
  });

  it("rechaza refId duplicados: consumir dos veces el mismo lote sería un error", () => {
    expect(() =>
      sortEntriesByFifo([lot(1, 10, 100, "2026-11-01"), lot(1, 5, 100, "2026-11-02")])
    ).toThrow(RangeError);
  });

  it("rechaza mezclar fechas sin hora con timestamps", () => {
    expect(() =>
      sortEntriesByFifo([
        lot(1, 10, 100, "2026-11-01"),
        lot(2, 10, 100, "2026-11-02T10:00:00Z"),
      ])
    ).toThrow(RangeError);
  });

  it("rechaza una fecha de orden inválida", () => {
    expect(() => sortEntriesByFifo([lot(1, 10, 100, "01/11/2026")])).toThrow(
      RangeError
    );
    expect(() => sortEntriesByFifo([lot(1, 10, 100, "2026-02-30")])).toThrow(
      RangeError
    );
  });
});

describe("stock por lote", () => {
  const entries = [
    lot(1, 10, 100, "2026-11-01", "2026-11-30"), // vencido: sigue siendo físico
    lot(2, 5, 200, "2026-11-10", "2026-12-01"), // vence hoy: todavía sirve
    lot(3, 2, 300, "2026-11-20", null), // sin vencimiento
  ];

  it("suma el stock físico incluyendo vencidos", () => {
    expect(sumRemaining(entries)).toBe(17);
  });

  it("suma el stock disponible sin los vencidos", () => {
    expect(sumRemainingAvailable(entries, TODAY)).toBe(7);
  });

  it("suma aparte el stock vencido", () => {
    expect(sumRemainingExpired(entries, TODAY)).toBe(10);
  });

  it("ignora remanentes en cero o negativos", () => {
    const mixed = [lot(1, -3, 100, "2026-11-01"), lot(2, 0, 100, "2026-11-02")];

    expect(sumRemaining(mixed)).toBe(0);
    expect(sumRemainingAvailable(mixed, TODAY)).toBe(0);
    expect(sumRemainingExpired(mixed, TODAY)).toBe(0);
  });

  it("suma cantidades con decimales sin arrastrar error binario", () => {
    const decimals = [
      lot(1, 0.1, 100, "2026-11-01"),
      lot(2, 0.2, 100, "2026-11-02"),
    ];

    expect(sumRemaining(decimals)).toBe(0.3);
  });
});

describe("isExpiredEntry", () => {
  it("vence al finalizar el día: hoy todavía sirve", () => {
    expect(isExpiredEntry(lot(1, 10, 100, "2026-11-01", TODAY), TODAY)).toBe(false);
  });

  it("está vencido si la fecha es anterior a hoy", () => {
    expect(isExpiredEntry(lot(1, 10, 100, "2026-11-01", "2026-11-30"), TODAY)).toBe(
      true
    );
  });

  it("sin fecha de vencimiento nunca vence", () => {
    expect(isExpiredEntry(lot(1, 10, 100, "2026-11-01", null), TODAY)).toBe(false);
    expect(isExpiredEntry(lot(1, 10, 100, "2026-11-01", ""), TODAY)).toBe(false);
  });
});

describe("allocateFifo: camino feliz", () => {
  it("consume del lote más viejo primero y reparte entre varios lotes", () => {
    const result = allocateFifo(
      [
        lot(1, 5, 100, "2026-11-01"),
        lot(2, 10, 200, "2026-11-10"),
      ],
      7,
      TODAY
    );

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([
      { refId: 1, quantity: 5, unitCost: 100 },
      { refId: 2, quantity: 2, unitCost: 200 },
    ]);
    // `available` es el stock disponible ANTES de consumir.
    expect(result.available).toBe(15);
  });

  it("la suma de lo consumido es exactamente lo requerido", () => {
    const result = allocateFifo(
      [
        lot(1, 1, 1000, "2026-11-01"),
        lot(2, 1, 1000, "2026-11-02"),
        lot(3, 1, 1000, "2026-11-03"),
      ],
      2.5,
      TODAY
    );

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(sumConsumed(result.consumed)).toBe(2.5);
    expect(result.consumed.map((item) => item.refId)).toEqual([1, 2, 3]);
  });

  it("consume un solo lote cuando alcanza con el más viejo", () => {
    const result = allocateFifo([lot(1, 10, 1000, "2026-11-01")], 3, TODAY);

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([{ refId: 1, quantity: 3, unitCost: 1000 }]);
  });

  it("conserva el costo unitario de cada lote consumido", () => {
    const result = allocateFifo(
      [
        lot(1, 10, 1000, "2026-11-01"),
        lot(2, 10, 3000, "2026-11-02"),
      ],
      12,
      TODAY
    );

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([
      { refId: 1, quantity: 10, unitCost: 1000 },
      { refId: 2, quantity: 2, unitCost: 3000 },
    ]);
  });
});

describe("allocateFifo: vencimientos", () => {
  it("excluye un lote vencido aunque sea el más viejo", () => {
    const result = allocateFifo(
      [
        lot(1, 10, 100, "2026-11-01", "2026-11-30"), // vencido
        lot(2, 10, 200, "2026-11-10", null),
      ],
      3,
      TODAY
    );

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([{ refId: 2, quantity: 3, unitCost: 200 }]);
    expect(result.available).toBe(10);
  });

  it("consume un lote que vence hoy", () => {
    const result = allocateFifo([lot(1, 10, 100, "2026-11-01", TODAY)], 4, TODAY);

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([{ refId: 1, quantity: 4, unitCost: 100 }]);
  });

  it("no consume un lote que venció ayer", () => {
    const result = allocateFifo(
      [lot(1, 10, 100, "2026-11-01", "2026-11-30")],
      1,
      TODAY
    );

    expect(result.ok).toBe(false);
  });

  it("si todo está vencido informa INSUFFICIENT_STOCK con available 0", () => {
    const result = allocateFifo(
      [
        lot(1, 10, 100, "2026-11-01", "2026-11-30"),
        lot(2, 4, 100, "2026-11-02", "2026-11-15"),
      ],
      1,
      TODAY
    );

    if (result.ok) {
      throw new Error("Se esperaba un error por stock insuficiente.");
    }

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("INSUFFICIENT_STOCK");
    expect(result.available).toBe(0);
    expect(result.missing).toBe(1);
    expect(result.error.message).toMatch(/no alcanza el stock/i);
  });
});

describe("allocateFifo: stock insuficiente", () => {
  it("no deja consumos parciales", () => {
    const result = allocateFifo([lot(1, 5, 100, "2026-11-01")], 8, TODAY);

    if (result.ok) {
      throw new Error("Se esperaba un error por stock insuficiente.");
    }

    expect(result.available).toBe(5);
    expect(result.missing).toBe(3);
    // Todo-o-nada: el resultado no trae ningún consumo que el llamador pueda
    // escribir por error en la base.
    expect("consumed" in result).toBe(false);
  });

  it("informa los faltantes con decimales", () => {
    const result = allocateFifo(
      [lot(1, 0.5, 100, "2026-11-01"), lot(2, 0.25, 100, "2026-11-02")],
      1,
      TODAY
    );

    if (result.ok) {
      throw new Error("Se esperaba un error por stock insuficiente.");
    }

    expect(result.available).toBe(0.75);
    expect(result.missing).toBe(0.25);
  });
});

describe("allocateFifo: lotes vacíos", () => {
  it("saltea un lote con remanente cero", () => {
    const result = allocateFifo(
      [
        lot(1, 0, 100, "2026-11-01"),
        lot(2, 10, 200, "2026-11-02"),
      ],
      2,
      TODAY
    );

    if (!result.ok) {
      throw new Error(`Se esperaba stock suficiente: ${result.error.message}`);
    }

    expect(result.consumed).toEqual([{ refId: 2, quantity: 2, unitCost: 200 }]);
    expect(result.available).toBe(10);
  });

  it("no encuentra stock en una lista vacía", () => {
    const result = allocateFifo([], 1, TODAY);

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("Se esperaba un error por stock insuficiente.");
    }

    expect(result.available).toBe(0);
    expect(result.missing).toBe(1);
  });
});

describe("allocateFifo: entradas inválidas", () => {
  it("rechaza una cantidad requerida igual a cero o negativa", () => {
    expect(() => allocateFifo([lot(1, 10, 100, "2026-11-01")], 0, TODAY)).toThrow(
      RangeError
    );
    expect(() => allocateFifo([lot(1, 10, 100, "2026-11-01")], -1, TODAY)).toThrow(
      RangeError
    );
    expect(() =>
      allocateFifo([lot(1, 10, 100, "2026-11-01")], Number.NaN, TODAY)
    ).toThrow(RangeError);
  });

  it("rechaza una cantidad que al redondear queda en cero", () => {
    expect(() =>
      allocateFifo([lot(1, 10, 100, "2026-11-01")], 0.0004, TODAY)
    ).toThrow(RangeError);
  });

  it("rechaza refId duplicados", () => {
    expect(() =>
      allocateFifo(
        [lot(1, 10, 100, "2026-11-01"), lot(1, 10, 100, "2026-11-02")],
        1,
        TODAY
      )
    ).toThrow(RangeError);
  });

  it("no consume un lote vencido ni siquiera si el stock disponible alcanza justo", () => {
    // 5 disponibles + 10 vencidos: pedir 5 funciona, pedir 6 no.
    const entries = [
      lot(1, 10, 100, "2026-11-01", "2026-11-30"),
      lot(2, 5, 100, "2026-11-02", null),
    ];

    const exact = allocateFifo(entries, 5, TODAY);
    expect(exact.ok).toBe(true);

    const over = allocateFifo(entries, 6, TODAY);
    expect(over.ok).toBe(false);
  });
});
