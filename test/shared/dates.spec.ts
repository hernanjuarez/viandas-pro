import { describe, expect, it } from "vitest";
import {
  addDaysToDate,
  daysBetween,
  formatDateAr,
  formatDateTimeAr,
  getExpirationStatus,
  isExpired,
  isIsoDate,
  isIsoTimestamp,
  toArgentinaTimestamp,
  todayInArgentina,
} from "../../src/shared/dates";

/**
 * Pruebas puras de `src/shared/dates.ts` (sin D1 ni Worker).
 *
 * Lo que se fija acá: "hoy" se calcula en America/Argentina/Buenos_Aires y no
 * con la hora UTC del servidor, y una cosa vence al FINALIZAR su fecha (si vence
 * hoy, todavía se puede vender/usar).
 */

describe("todayInArgentina", () => {
  it("usa la fecha argentina aunque en UTC ya sea el día siguiente", () => {
    // 02:30 UTC del 2 de diciembre = 23:30 del 1 de diciembre en Argentina.
    expect(todayInArgentina(new Date("2026-12-02T02:30:00Z"))).toBe("2026-12-01");
  });

  it("cambia de día a las 03:00 UTC (00:00 en Argentina)", () => {
    expect(todayInArgentina(new Date("2026-12-02T02:59:59Z"))).toBe("2026-12-01");
    expect(todayInArgentina(new Date("2026-12-02T03:00:00Z"))).toBe("2026-12-02");
  });

  it("puede quedar un día atrás de UTC a la mañana", () => {
    // 01:00 UTC del 1 de diciembre = 22:00 del 30 de noviembre en Argentina.
    expect(todayInArgentina(new Date("2026-12-01T01:00:00Z"))).toBe("2026-11-30");
  });

  it("devuelve el formato YYYY-MM-DD", () => {
    expect(todayInArgentina(new Date("2026-12-01T12:00:00Z"))).toMatch(
      /^\d{4}-\d{2}-\d{2}$/
    );
  });

  it("rechaza una fecha inválida", () => {
    expect(() => todayInArgentina(new Date("no es una fecha"))).toThrow(RangeError);
  });
});

describe("isIsoDate", () => {
  it("acepta fechas que existen en el calendario", () => {
    expect(isIsoDate("2026-12-01")).toBe(true);
    expect(isIsoDate("2028-02-29")).toBe(true);
  });

  it("rechaza fechas inexistentes y formatos raros", () => {
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("2026-04-31")).toBe(false);
    expect(isIsoDate("2026-2-1")).toBe(false);
    expect(isIsoDate("01/12/2026")).toBe(false);
    expect(isIsoDate("")).toBe(false);
    expect(isIsoDate(null)).toBe(false);
    expect(isIsoDate(20261201)).toBe(false);
  });
});

describe("isIsoTimestamp", () => {
  it("acepta timestamps ISO 8601 con zona explícita", () => {
    expect(isIsoTimestamp("2026-12-01T14:35:00Z")).toBe(true);
    expect(isIsoTimestamp("2026-12-01T14:35Z")).toBe(true);
    expect(isIsoTimestamp("2026-12-01T14:35:00.123Z")).toBe(true);
    expect(isIsoTimestamp("2026-12-01T14:35:00-03:00")).toBe(true);
    expect(isIsoTimestamp("2026-12-01T14:35:00+14:00")).toBe(true);
    expect(isIsoTimestamp("2026-12-01T14:35:00-14:00")).toBe(true);
  });

  it("rechaza timestamps sin zona, con hora imposible o con fecha inválida", () => {
    expect(isIsoTimestamp("2026-12-01T14:35:00")).toBe(false);
    expect(isIsoTimestamp("2026-12-01T24:00:00Z")).toBe(false);
    expect(isIsoTimestamp("2026-12-01T14:60:00Z")).toBe(false);
    expect(isIsoTimestamp("2026-02-30T14:35:00Z")).toBe(false);
    expect(isIsoTimestamp("2026-12-01")).toBe(false);
    expect(isIsoTimestamp("2026-12-01T14:35:00+15:00")).toBe(false);
    expect(isIsoTimestamp("2026-12-01T14:35:00+14:30")).toBe(false);
    expect(isIsoTimestamp(null)).toBe(false);
  });
});

describe("addDaysToDate", () => {
  it("cruza fin de mes", () => {
    expect(addDaysToDate("2026-02-28", 1)).toBe("2026-03-01");
  });

  it("respeta el 29 de febrero en año bisiesto", () => {
    expect(addDaysToDate("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDaysToDate("2026-02-28", 2)).toBe("2026-03-02");
  });

  it("cruza fin de año", () => {
    expect(addDaysToDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysToDate("2027-01-01", -1)).toBe("2026-12-31");
  });

  it("suma cero y varios días", () => {
    expect(addDaysToDate("2026-12-01", 0)).toBe("2026-12-01");
    expect(addDaysToDate("2026-12-01", 5)).toBe("2026-12-06");
    expect(addDaysToDate("2026-12-01", 31)).toBe("2027-01-01");
  });

  it("rechaza fechas y cantidades de días inválidas", () => {
    expect(() => addDaysToDate("2026-02-30", 1)).toThrow(RangeError);
    expect(() => addDaysToDate("01/12/2026", 1)).toThrow(RangeError);
    expect(() => addDaysToDate("2026-12-01", 1.5)).toThrow(RangeError);
    expect(() => addDaysToDate("2026-12-01", Number.NaN)).toThrow(RangeError);
  });
});

describe("daysBetween", () => {
  it("cuenta días calendario en los dos sentidos", () => {
    expect(daysBetween("2026-12-01", "2026-12-10")).toBe(9);
    expect(daysBetween("2026-12-10", "2026-12-01")).toBe(-9);
    expect(daysBetween("2026-12-01", "2026-12-01")).toBe(0);
  });

  it("cruza fin de año y año bisiesto", () => {
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
  });

  it("rechaza fechas inválidas", () => {
    expect(() => daysBetween("2026-12-01", "2026-02-30")).toThrow(RangeError);
  });
});

describe("isExpired", () => {
  it("un vencimiento de hoy todavía no está vencido", () => {
    expect(isExpired("2026-12-01", "2026-12-01")).toBe(false);
  });

  it("un vencimiento de ayer sí está vencido", () => {
    expect(isExpired("2026-11-30", "2026-12-01")).toBe(true);
  });

  it("un vencimiento futuro no está vencido", () => {
    expect(isExpired("2026-12-02", "2026-12-01")).toBe(false);
  });

  it("sin fecha de vencimiento nunca está vencido", () => {
    expect(isExpired(null, "2026-12-01")).toBe(false);
    expect(isExpired("", "2026-12-01")).toBe(false);
  });
});

describe("getExpirationStatus", () => {
  const TODAY = "2026-12-01";

  it("marca vencido, por vencer, vigente y sin vencimiento", () => {
    expect(getExpirationStatus("2026-11-30", TODAY)).toBe("vencido");
    expect(getExpirationStatus("2026-12-02", TODAY)).toBe("por_vencer");
    expect(getExpirationStatus("2026-12-04", TODAY)).toBe("por_vencer");
    expect(getExpirationStatus("2026-12-20", TODAY)).toBe("vigente");
    expect(getExpirationStatus(null, TODAY)).toBe("sin_vencimiento");
    expect(getExpirationStatus("", TODAY)).toBe("sin_vencimiento");
  });

  it("avisa por vencer un día antes o el mismo día del vencimiento", () => {
    expect(getExpirationStatus(TODAY, TODAY)).toBe("por_vencer");
  });

  it("usa 3 días de aviso por defecto y acepta otro valor", () => {
    // 4 días de vida: no entra en el aviso por defecto, sí en uno de 7 días.
    expect(getExpirationStatus("2026-12-05", TODAY)).toBe("vigente");
    expect(getExpirationStatus("2026-12-05", TODAY, 7)).toBe("por_vencer");
    expect(getExpirationStatus("2026-12-05", TODAY, 4)).toBe("por_vencer");
  });

  it("rechaza días de aviso inválidos", () => {
    expect(() => getExpirationStatus("2026-12-20", TODAY, Number.NaN)).toThrow(
      RangeError
    );
  });
});

describe("toArgentinaTimestamp", () => {
  it("convierte UTC a la hora argentina con su desfase", () => {
    expect(toArgentinaTimestamp("2026-12-01T17:35:00Z")).toBe(
      "2026-12-01T14:35:00-03:00"
    );
  });

  it("cruza de día al restar tres horas", () => {
    expect(toArgentinaTimestamp("2026-12-02T02:30:00Z")).toBe(
      "2026-12-01T23:30:00-03:00"
    );
  });

  it("rechaza un timestamp inválido", () => {
    expect(() => toArgentinaTimestamp("2026-12-01 17:35")).toThrow(RangeError);
    expect(() => toArgentinaTimestamp("2026-12-01T17:35:00")).toThrow(RangeError);
  });

  it("mantiene el mismo instante al volver a leerlo", () => {
    const iso = "2026-12-01T17:35:00Z";
    expect(new Date(toArgentinaTimestamp(iso)).getTime()).toBe(
      new Date(iso).getTime()
    );
  });
});

describe("formatDateAr / formatDateTimeAr", () => {
  it("formatea una fecha como DD/MM/AAAA", () => {
    expect(formatDateAr("2026-12-01")).toBe("01/12/2026");
    expect(formatDateAr("2026-01-05")).toBe("05/01/2026");
  });

  it("formatea fecha y hora en horario argentino", () => {
    expect(formatDateTimeAr("2026-12-01T17:35:00Z")).toBe("01/12/2026 14:35");
    // 02:30 UTC del día 2 = 23:30 del día 1 en Argentina.
    expect(formatDateTimeAr("2026-12-02T02:30:00Z")).toBe("01/12/2026 23:30");
  });

  it("rechaza valores inválidos", () => {
    expect(() => formatDateAr("2026-02-30")).toThrow(RangeError);
    expect(() => formatDateTimeAr("2026-12-01")).toThrow(RangeError);
  });
});
