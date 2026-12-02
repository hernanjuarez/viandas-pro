/**
 * Dinero: redondeo, aritmética básica y formato es-AR.
 *
 * Qué sí hace: define una única forma de redondear importes (2 decimales) y
 * costos unitarios (6 decimales, para ratios como $/kg o $/unidad), suma,
 * multiplica y divide importes, y los muestra en formato es-AR.
 *
 * Qué NO hace: no convierte unidades, no consume stock, no toca la base de
 * datos, no lee el reloj ni decide reglas de negocio. El llamador es quien
 * valida los datos de entrada; estas funciones solo rechazan valores que no
 * son números finitos porque no se puede redondear algo imposible.
 */

const MONEY_DECIMALS = 2;
const UNIT_COST_DECIMALS = 6;
const MONEY_SYMBOL = "$";

/**
 * Redondeo half-away-from-zero (el 5 se aleja del cero) a la cantidad de
 * decimales indicada. Se usa el desplazamiento por notación decimal en texto
 * (`1.005e2`) en lugar de multiplicar por 10^decimals, porque la multiplicación
 * en binario convierte `1.005` en `100.49999999999999` y redondearía para abajo.
 *
 * Se exporta como pieza interna compartida para no duplicar la aritmética de
 * redondeo en `units.ts`; no es parte de la API de negocio.
 *
 * @internal
 */
export function roundToDecimals(value: number, decimals: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError("El valor a redondear no es un número finito.");
  }

  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new RangeError(
      "La cantidad de decimales tiene que ser un entero mayor o igual a cero."
    );
  }

  if (value === 0) {
    return 0;
  }

  const sign = value < 0 ? -1 : 1;
  const magnitude = Math.abs(value);
  const rounded = Math.round(shiftDecimal(magnitude, decimals));

  if (rounded === 0) {
    // Nunca devolver -0: rompe comparaciones y formatos.
    return 0;
  }

  return (sign * rounded) / 10 ** decimals;
}

/** Corre el punto decimal usando texto para no arrastrar error binario. */
function shiftDecimal(value: number, decimals: number): number {
  const text = String(value);
  const [mantissa, exponentText] = text.toLowerCase().split("e");

  if (exponentText === undefined) {
    return Number(`${text}e${decimals}`);
  }

  return Number(`${mantissa}e${Number(exponentText) + decimals}`);
}

/** Redondea un importe a 2 decimales, half-away-from-zero. */
export function roundMoney(value: number): number {
  return roundToDecimals(value, MONEY_DECIMALS);
}

/**
 * Redondea un costo unitario a 6 decimales, half-away-from-zero.
 * Se usa para ratios ($/kg, $/unidad) donde 2 decimales destruirían precisión.
 */
export function roundUnitCost(value: number): number {
  return roundToDecimals(value, UNIT_COST_DECIMALS);
}

/** ¿Es un número finito? No exige que ya esté redondeado a 2 decimales. */
export function isMoney(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Suma importes y redondea el total a 2 decimales (una sola vez, al final). */
export function sumMoney(values: readonly number[]): number {
  let total = 0;

  for (const value of values) {
    total += value;
  }

  return roundMoney(total);
}

/** Multiplica una cantidad por un precio unitario y redondea a 2 decimales. */
export function multiplyMoney(quantity: number, unitPrice: number): number {
  return roundMoney(quantity * unitPrice);
}

/** Divide un importe en partes iguales. Lanza RangeError si `parts <= 0`. */
export function divideMoney(amount: number, parts: number): number {
  if (!Number.isFinite(parts) || parts <= 0) {
    throw new RangeError("No se puede dividir un importe en cero partes.");
  }

  return roundMoney(amount / parts);
}

/**
 * Formatea un importe como "1.234,56": punto para miles, coma para decimales,
 * siempre 2 decimales y sin "-0,00".
 */
export function formatMoney(value: number): string {
  const rounded = roundMoney(value);
  const negative = rounded < 0;
  const fixed = Math.abs(rounded).toFixed(MONEY_DECIMALS);
  const [integerPart, decimalPart] = fixed.split(".");
  const grouped = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

  return `${negative ? "-" : ""}${grouped},${decimalPart}`;
}

/**
 * Formatea con símbolo: "$ 1.234,56". Un importe negativo queda "-$ 1.234,56",
 * que es como lo muestra el locale es-AR.
 */
export function formatMoneyWithSymbol(value: number): string {
  const rounded = roundMoney(value);
  const symbol = `${MONEY_SYMBOL} `;

  return rounded < 0
    ? `-${symbol}${formatMoney(Math.abs(rounded))}`
    : `${symbol}${formatMoney(rounded)}`;
}
