/**
 * Fechas y zona horaria de Argentina.
 *
 * Qué sí hace: calcula "hoy" en America/Argentina/Buenos_Aires sin hardcodear
 * el -3, valida fechas ISO (`YYYY-MM-DD`) y timestamps ISO 8601 UTC, normaliza
 * una fecha/hora local de Argentina a UTC, suma días sin desfase de zona
 * horaria, compara vencimientos y formatea para mostrar.
 *
 * Qué NO hace: no consulta la base de datos, no decide stock ni ventas y no
 * reformatea fechas que no estén en los formatos esperados: si algo no valida,
 * lanza RangeError para que el llamador muestre un error. La única excepción es
 * `isIsoDate` / `isIsoTimestamp`, que son predicados y devuelven booleano.
 */

export const APP_TIME_ZONE = "America/Argentina/Buenos_Aires";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Fecha/hora local sin zona (`datetime-local` de un `<input>`): se interpreta
 * como hora de Argentina. Se toleran segundos y fracciones opcionales
 * (`14:35`, `14:35:00`, `14:35:00.000`) porque algunos navegadores los incluyen.
 */
const LOCAL_DATETIME_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/;

const INVALID_DATE_MESSAGE =
  "La fecha no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_TIMESTAMP_MESSAGE =
  "La fecha y hora no es válida. Usá el formato ISO 8601 en UTC.";
const INVALID_DAYS_MESSAGE =
  "La cantidad de días tiene que ser un número entero.";

type DateParts = { year: number; month: number; day: number };

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }

  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number
): boolean {
  if (month < 1 || month > 12) {
    return false;
  }

  return day >= 1 && day <= daysInMonth(year, month);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad4(value: number): string {
  return String(value).padStart(4, "0");
}

/** Fecha UTC de un `YYYY-MM-DD` a medianoche, sin usar la zona del servidor. */
function utcMidnight(parts: DateParts): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);

  return date;
}

function parseIsoDateParts(value: string): DateParts {
  const match = ISO_DATE_PATTERN.exec(value);

  if (!match) {
    throw new RangeError(INVALID_DATE_MESSAGE);
  }

  const parts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };

  if (!isValidCalendarDate(parts.year, parts.month, parts.day)) {
    throw new RangeError(INVALID_DATE_MESSAGE);
  }

  return parts;
}

function formatPartsInTimeZone(
  instant: Date,
  includeSeconds: boolean
): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  });

  const parts: Record<string, string> = {};

  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }

  return parts;
}

/**
 * Desfase de Argentina (en minutos) para un instante concreto. Se calcula con
 * Intl en vez de hardcodear -3 para que siga siendo correcto si la zona cambia
 * (histórico o futuro).
 */
function argentinaOffsetMinutes(instant: Date): number {
  const parts = formatPartsInTimeZone(instant, true);
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  // Intl no expone milisegundos: se comparan segundos completos.
  const instantSeconds = Math.floor(instant.getTime() / 1000) * 1000;

  return Math.round((asUtc - instantSeconds) / 60000);
}

/**
 * Normaliza una fecha/hora a un timestamp ISO 8601 UTC (`...Z`), que es como se
 * guarda en la base (`productions.produced_at`, `discards.discarded_at`).
 *
 * Acepta:
 *  - un timestamp ISO 8601 con zona explícita (`Z` o `±HH:MM`), que se
 *    convierte al mismo instante en UTC;
 *  - una fecha/hora local sin zona (`YYYY-MM-DDTHH:mm[:ss]`), que se interpreta
 *    como hora de Argentina.
 *
 * Devuelve `null` si el valor no es una fecha/hora válida (incluido cualquier
 * valor que no sea un string); el llamador decide el mensaje.
 */
export function normalizeArgentinaDateTime(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  const input = value.trim();

  if (isIsoTimestamp(input)) {
    const instant = new Date(input);

    return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
  }

  const match = LOCAL_DATETIME_PATTERN.exec(input);

  if (!match) {
    return null;
  }

  const [, datePart, rawHours, rawMinutes, rawSeconds] = match;

  if (!isIsoDate(datePart)) {
    return null;
  }

  const hours = Number(rawHours);
  const minutes = Number(rawMinutes);
  const seconds = rawSeconds === undefined ? 0 : Number(rawSeconds);

  if (hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }

  const [year, month, day] = datePart.split("-").map(Number);
  const wallTimeAsUtc = Date.UTC(year, month - 1, day, hours, minutes, seconds);

  // Dos pasadas: el desfase depende del instante, y el instante depende del
  // desfase. La primera estimación alcanza salvo justo en un cambio de hora;
  // la segunda corrige ese caso.
  const firstGuess = new Date(
    wallTimeAsUtc - argentinaOffsetMinutes(new Date(wallTimeAsUtc)) * 60000
  );
  const corrected = new Date(
    wallTimeAsUtc - argentinaOffsetMinutes(firstGuess) * 60000
  );

  return corrected.toISOString();
}

/**
 * "Hoy" en Argentina como `YYYY-MM-DD`. Se usa Intl con `timeZone` para no
 * hardcodear el -3 y para que funcione igual en invierno y verano.
 */
export function todayInArgentina(now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) {
    throw new RangeError(INVALID_DATE_MESSAGE);
  }

  const parts = formatPartsInTimeZone(now, false);

  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Predicado: ¿es una fecha `YYYY-MM-DD` que existe en el calendario? */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const match = ISO_DATE_PATTERN.exec(value);

  if (!match) {
    return false;
  }

  return isValidCalendarDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3])
  );
}

/** Predicado: ¿es un timestamp ISO 8601 UTC con zona explícita? */
export function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const match = ISO_TIMESTAMP_PATTERN.exec(value);

  if (!match) {
    return false;
  }

  if (!isIsoDate(match[1])) {
    return false;
  }

  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = match[4] === undefined ? 0 : Number(match[4]);
  const offset = match[5];

  if (hours > 23 || minutes > 59 || seconds > 59) {
    return false;
  }

  if (offset !== "Z") {
    const offsetHours = Number(offset.slice(1, 3));
    const offsetMinutes = Number(offset.slice(4, 6));

    // ISO 8601 admite como máximo ±14:00.
    if (offsetHours > 14 || offsetMinutes > 59) {
      return false;
    }

    if (offsetHours === 14 && offsetMinutes !== 0) {
      return false;
    }
  }

  return true;
}

/**
 * Suma (o resta) días a una fecha `YYYY-MM-DD`. La aritmética es en UTC, así
 * que no hay desfase por cambios de horario.
 */
export function addDaysToDate(date: string, days: number): string {
  const parts = parseIsoDateParts(date);

  if (!Number.isInteger(days) || !Number.isFinite(days)) {
    throw new RangeError(INVALID_DAYS_MESSAGE);
  }

  const shifted = new Date(
    utcMidnight(parts).getTime() + days * MILLISECONDS_PER_DAY
  );

  return `${pad4(shifted.getUTCFullYear())}-${pad2(
    shifted.getUTCMonth() + 1
  )}-${pad2(shifted.getUTCDate())}`;
}

/** Días calendario entre dos fechas `YYYY-MM-DD`. Puede ser negativo. */
export function daysBetween(from: string, to: string): number {
  const fromParts = parseIsoDateParts(from);
  const toParts = parseIsoDateParts(to);

  return Math.round(
    (utcMidnight(toParts).getTime() - utcMidnight(fromParts).getTime()) /
      MILLISECONDS_PER_DAY
  );
}

/**
 * ¿Está vencido? Vence al FINALIZAR el día de vencimiento: si la fecha es hoy,
 * todavía no está vencido. `null` o vacío significa "no vence".
 */
export function isExpired(
  expirationDate: string | null,
  today: string
): boolean {
  if (expirationDate === null || expirationDate === "") {
    return false;
  }

  return expirationDate < today;
}

export type ExpirationStatus =
  | "vencido"
  | "por_vencer"
  | "vigente"
  | "sin_vencimiento";

/**
 * Estado de un vencimiento. `warningDays` es la anticipación con la que se
 * avisa "por vencer" (por defecto 3 días).
 */
export function getExpirationStatus(
  expirationDate: string | null,
  today: string,
  warningDays = 3
): ExpirationStatus {
  if (expirationDate === null || expirationDate === "") {
    return "sin_vencimiento";
  }

  if (isExpired(expirationDate, today)) {
    return "vencido";
  }

  if (!Number.isFinite(warningDays)) {
    throw new RangeError(
      "Los días de aviso tienen que ser un número mayor o igual a cero."
    );
  }

  const daysLeft = daysBetween(today, expirationDate.slice(0, 10));

  return daysLeft <= Math.max(0, Math.floor(warningDays))
    ? "por_vencer"
    : "vigente";
}

function timeZoneOffset(instant: Date): string {
  const parts = formatPartsInTimeZone(instant, true);
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  const seconds = Math.floor(instant.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((asUtc - seconds) / 60000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absolute = Math.abs(offsetMinutes);

  return `${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`;
}

/**
 * Pasa un timestamp ISO UTC a un timestamp ISO con el desfase de Argentina,
 * por ejemplo "2026-12-01T14:35:00-03:00". No cambia el instante.
 */
export function toArgentinaTimestamp(isoUtc: string): string {
  if (!isIsoTimestamp(isoUtc)) {
    throw new RangeError(INVALID_TIMESTAMP_MESSAGE);
  }

  const instant = new Date(isoUtc);
  const parts = formatPartsInTimeZone(instant, true);

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${timeZoneOffset(
    instant
  )}`;
}

/** Formatea `YYYY-MM-DD` como "01/12/2026". */
export function formatDateAr(date: string): string {
  const parts = parseIsoDateParts(date);

  return `${pad2(parts.day)}/${pad2(parts.month)}/${pad4(parts.year)}`;
}

/** Formatea un timestamp ISO UTC como "01/12/2026 14:35" en Argentina. */
export function formatDateTimeAr(isoUtc: string): string {
  if (!isIsoTimestamp(isoUtc)) {
    throw new RangeError(INVALID_TIMESTAMP_MESSAGE);
  }

  const parts = formatPartsInTimeZone(new Date(isoUtc), false);

  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}
