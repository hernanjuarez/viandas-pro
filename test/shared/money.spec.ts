import { describe, expect, it } from "vitest";
import {
  divideMoney,
  formatMoney,
  formatMoneyWithSymbol,
  isMoney,
  multiplyMoney,
  roundMoney,
  roundToDecimals,
  roundUnitCost,
  sumMoney,
} from "../../src/shared/money";

/**
 * Pruebas puras de `src/shared/money.ts` (sin D1 ni Worker).
 *
 * El punto crítico es el redondeo "de verdad": el error clásico
 * `Math.round(n * 100) / 100` arrastra el error binario de `1.005` y devuelve
 * `1`. Varias pruebas de acá fallan si alguien "simplifica" el redondeo.
 */

describe("roundMoney", () => {
  it("redondea a 2 decimales", () => {
    expect(roundMoney(1234.567)).toBe(1234.57);
  });

  it("redondea 1.005 para arriba y no cae en el error binario", () => {
    // Math.round(1.005 * 100) / 100 === 1 porque 1.005 * 100 da 100.4999...
    expect(Math.round(1.005 * 100) / 100).toBe(1);
    expect(roundMoney(1.005)).toBe(1.01);
  });

  it("redondea 2.675 para arriba", () => {
    // Acá el error binario de Math.round no se nota, pero el resultado tiene que
    // ser el mismo que con 1.005: el 5 se aleja del cero.
    expect(roundMoney(2.675)).toBe(2.68);
  });

  it("redondea negativos alejándose del cero", () => {
    expect(roundMoney(-1.005)).toBe(-1.01);
    expect(roundMoney(-1234.567)).toBe(-1234.57);
  });

  it("deja los enteros sin cambios", () => {
    expect(roundMoney(0)).toBe(0);
    expect(roundMoney(1234)).toBe(1234);
    expect(roundMoney(-1234)).toBe(-1234);
  });

  it("es idempotente: redondear dos veces no mueve el valor", () => {
    for (const value of [1234.567, 1.005, 2.675, -1.005, 0.004, 999.999]) {
      const once = roundMoney(value);
      expect(roundMoney(once)).toBe(once);
    }
  });

  it("nunca devuelve -0", () => {
    expect(Object.is(roundMoney(-0), -0)).toBe(false);
    expect(roundMoney(-0)).toBe(0);
    expect(Object.is(roundMoney(-0.001), -0)).toBe(false);
  });

  it("rechaza valores que no son números finitos", () => {
    expect(() => roundMoney(Number.NaN)).toThrow(RangeError);
    expect(() => roundMoney(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => roundMoney(Number.NEGATIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("roundUnitCost", () => {
  it("conserva 6 decimales para costos unitarios", () => {
    expect(roundUnitCost(333.3333333333333)).toBe(333.333333);
    expect(roundUnitCost(1 / 3)).toBe(0.333333);
  });

  it("no destruye la precisión de un costo por kilo", () => {
    // Con 2 decimales esto sería 0.33 y se perdería el costo real.
    expect(roundUnitCost(0.3333349)).toBe(0.333335);
  });

  it("rechaza valores que no son números finitos", () => {
    expect(() => roundUnitCost(Number.NaN)).toThrow(RangeError);
  });
});

describe("roundToDecimals (aritmética interna compartida)", () => {
  it("acepta cualquier cantidad de decimales", () => {
    expect(roundToDecimals(1.2345, 2)).toBe(1.23);
    expect(roundToDecimals(1.2345, 3)).toBe(1.235);
    expect(roundToDecimals(1.2345, 0)).toBe(1);
  });

  it("rechaza una cantidad de decimales inválida", () => {
    expect(() => roundToDecimals(1, -1)).toThrow(RangeError);
    expect(() => roundToDecimals(1, 1.5)).toThrow(RangeError);
    expect(() => roundToDecimals(1, Number.NaN)).toThrow(RangeError);
  });
});

describe("isMoney", () => {
  it("acepta números finitos y rechaza el resto", () => {
    expect(isMoney(0)).toBe(true);
    expect(isMoney(-1234.56)).toBe(true);
    expect(isMoney(Number.NaN)).toBe(false);
    expect(isMoney(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isMoney("1000")).toBe(false);
    expect(isMoney(null)).toBe(false);
    expect(isMoney(undefined)).toBe(false);
  });
});

describe("sumMoney", () => {
  it("suma y redondea una sola vez al final", () => {
    expect(sumMoney([0.1, 0.2])).toBe(0.3);
    expect(sumMoney([1234.567, 2.675])).toBe(1237.24);
  });

  it("devuelve 0 para una lista vacía", () => {
    expect(sumMoney([])).toBe(0);
  });
});

describe("multiplyMoney", () => {
  it("multiplica cantidad por precio y redondea a 2 decimales", () => {
    expect(multiplyMoney(3, 8000)).toBe(24000);
    expect(multiplyMoney(0.5, 8000)).toBe(4000);
    expect(multiplyMoney(10, 0.123)).toBe(1.23);
  });
});

describe("divideMoney", () => {
  it("divide y redondea a 2 decimales", () => {
    expect(divideMoney(16000, 12)).toBe(1333.33);
  });

  it("lanza RangeError si la cantidad de partes es cero o negativa", () => {
    expect(() => divideMoney(100, 0)).toThrow(RangeError);
    expect(() => divideMoney(100, -3)).toThrow(RangeError);
    expect(() => divideMoney(100, Number.NaN)).toThrow(RangeError);
  });
});

describe("formatMoney", () => {
  it("formatea en es-AR con punto de miles y coma decimal", () => {
    expect(formatMoney(1234.567)).toBe("1.234,57");
    expect(formatMoney(1234567.891)).toBe("1.234.567,89");
    expect(formatMoney(999.999)).toBe("1.000,00");
  });

  it("siempre muestra dos decimales", () => {
    expect(formatMoney(0)).toBe("0,00");
    expect(formatMoney(1000)).toBe("1.000,00");
    expect(formatMoney(0.5)).toBe("0,50");
  });

  it("formatea negativos con el signo adelante", () => {
    expect(formatMoney(-1234.5)).toBe("-1.234,50");
  });

  it("nunca muestra -0,00", () => {
    expect(formatMoney(-0)).toBe("0,00");
    expect(formatMoney(-0.001)).toBe("0,00");
  });
});

describe("formatMoneyWithSymbol", () => {
  it("antepone el símbolo de peso", () => {
    expect(formatMoneyWithSymbol(1234.567)).toBe("$ 1.234,57");
    expect(formatMoneyWithSymbol(0)).toBe("$ 0,00");
  });

  it("muestra el signo antes del símbolo en negativos", () => {
    expect(formatMoneyWithSymbol(-1234.567)).toBe("-$ 1.234,57");
  });

  it("no muestra -$ 0,00", () => {
    expect(formatMoneyWithSymbol(-0.001)).toBe("$ 0,00");
  });
});
