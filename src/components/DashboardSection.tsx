import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  ChefHat,
  Package,
  Percent,
  ShoppingCart,
  Trash2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";

import {
  addDaysToDate,
  daysBetween,
  formatDateAr,
  isIsoDate,
  todayInArgentina,
} from "../shared/dates";
import { formatMoney } from "../shared/money";

/**
 * Sección Dashboard (E7.3).
 *
 * Conecta la interfaz con `GET /api/dashboard` (E7.1/E7.2). El backend ya
 * calcula todo: métricas históricas del período (ventas, producción, descartes
 * y compras por snapshot) y el estado actual del negocio (stock, alertas y
 * conteos). Esta pantalla NO recalcula costos ni reparte ingresos por variedad:
 * solo elige el período, muestra lo que devuelve el servidor y formatea.
 *
 * Se separan visualmente dos bloques que no deben mezclarse:
 *  - "Resultado del período": depende del rango elegido.
 *  - "Estado actual del negocio": no depende del rango elegido.
 */

type DashboardRange = { from: string; to: string };

type DashboardResponse = {
  period: DashboardRange;
  sales: {
    count: number;
    totalAmount: number;
    totalCost: number;
    grossProfit: number;
    marginPct: number | null;
    unitsSold: number;
  };
  production: { count: number; portions: number; totalCost: number };
  discards: {
    count: number;
    totalLoss: number;
    viandaLoss: number;
    ingredientLoss: number;
    discardedViandas: number;
  };
  purchases: { totalCost: number };
  afterDiscards: number;
  stock: {
    viandasAvailable: number;
    viandasValue: number;
    varietiesWithStock: number;
    inventoryValue: number;
  };
  alerts: {
    lowStock: Array<{
      ingredientId: number;
      name: string;
      availableStock: number;
      minStock: number;
      unit: string;
    }>;
    expiringIngredients: Array<{
      ingredientId: number;
      name: string;
      lotId: number;
      remainingQuantity: number;
      unit: string;
      expirationDate: string;
    }>;
    expiringViandas: Array<{
      productionId: number;
      recipeId: number;
      recipeName: string;
      remainingPortions: number;
      expirationDate: string;
    }>;
    expiredViandasWithStock: Array<{
      productionId: number;
      recipeId: number;
      recipeName: string;
      remainingPortions: number;
      expirationDate: string;
    }>;
  };
  topVarieties: Array<{
    recipeId: number;
    recipeName: string;
    unitsSold: number;
  }>;
  varietyCosts: Array<{
    recipeId: number;
    recipeName: string;
    unitsSold: number;
    totalCost: number;
  }>;
  dailySeries: Array<{
    date: string;
    totalAmount: number;
    totalCost: number;
    gain: number;
    salesCount: number;
  }>;
  counts: { ingredients: number; recipes: number; lowStockCount: number };
};

type PeriodPreset = "today" | "last7" | "month" | "custom";

/** Máximo del servidor: 366 días inclusivos = 365 días de diferencia. */
const MAX_RANGE_DAYS = 365;
/** Días con movimientos que se listan en la tabla diaria (el resto, resumido). */
const DAILY_TABLE_LIMIT = 31;

const PRESETS: ReadonlyArray<{ id: PeriodPreset; label: string }> = [
  { id: "today", label: "Hoy" },
  { id: "last7", label: "Últimos 7 días" },
  { id: "month", label: "Mes actual" },
  { id: "custom", label: "Personalizado" },
];

/** Cantidad legible en es-AR: hasta 3 decimales, sin ceros de más. */
const formatQuantity = (value: number) =>
  value.toLocaleString("es-AR", { maximumFractionDigits: 3 });

/** Importe con signo delante del símbolo: "-$ 1.234,56". */
const moneyLabel = (value: number) =>
  value < 0 ? `-$${formatMoney(Math.abs(value))}` : `$${formatMoney(value)}`;

/** Porcentaje con 2 decimales es-AR; `null` se muestra como "—". */
const marginLabel = (value: number | null): string =>
  value === null
    ? "—"
    : `${value.toLocaleString("es-AR", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} %`;

/** Fecha legible; si el dato viene mal, no rompe la pantalla. */
const formatDateSafe = (date: string): string => {
  try {
    return formatDateAr(date);
  } catch {
    return date;
  }
};

const resolveRange = (
  preset: PeriodPreset,
  customFrom: string,
  customTo: string,
  today: string
): DashboardRange => {
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "last7":
      return { from: addDaysToDate(today, -6), to: today };
    case "month":
      return { from: `${today.slice(0, 7)}-01`, to: today };
    default:
      return { from: customFrom, to: customTo };
  }
};

/** Validación en cliente espejo del servidor: evita enviar rangos inválidos. */
const validateRange = (range: DashboardRange): string | null => {
  if (range.from === "" || range.to === "") {
    return "Elegí la fecha desde y la fecha hasta para el período personalizado.";
  }

  if (!isIsoDate(range.from) || !isIsoDate(range.to)) {
    return "La fecha no es válida. Usá el formato AAAA-MM-DD.";
  }

  if (range.from > range.to) {
    return "La fecha desde no puede ser posterior a la fecha hasta.";
  }

  if (daysBetween(range.from, range.to) > MAX_RANGE_DAYS) {
    return "El rango no puede superar los 366 días.";
  }

  return null;
};

/** Lee el error del dashboard en español; nunca muestra stack traces. */
const readDashboardError = async (
  response: Response,
  fallback: string
): Promise<string> => {
  try {
    const payload = (await response.json()) as { error?: unknown };

    return typeof payload.error === "string" && payload.error.trim() !== ""
      ? payload.error
      : fallback;
  } catch {
    return fallback;
  }
};

function DashboardSection() {
  const [today] = useState<string>(() => todayInArgentina());
  const [preset, setPreset] = useState<PeriodPreset>("month");
  const [customFrom, setCustomFrom] = useState<string>(
    () => `${todayInArgentina().slice(0, 7)}-01`
  );
  const [customTo, setCustomTo] = useState<string>(() => todayInArgentina());

  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterError, setFilterError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const range = useMemo(
    () => resolveRange(preset, customFrom, customTo, today),
    [preset, customFrom, customTo, today]
  );
  const rangeProblem = useMemo(() => validateRange(range), [range]);

  const loadDashboard = useCallback(async (from: string, to: string) => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;

    setLoading(true);
    setError(null);

    try {
      const params = new URLSearchParams({ from, to });
      const response = await fetch(`/api/dashboard?${params.toString()}`);

      if (!response.ok) {
        const message = await readDashboardError(
          response,
          "No se pudo generar el dashboard."
        );
        throw new Error(message);
      }

      const payload = (await response.json()) as DashboardResponse;

      if (requestRef.current !== requestId) return;

      setData(payload);
    } catch (loadError) {
      if (requestRef.current !== requestId) return;

      setError(
        loadError instanceof Error
          ? loadError.message
          : "No se pudo generar el dashboard."
      );
    } finally {
      if (requestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, []);

  // Se recarga al cambiar el período. Un rango inválido se avisa en pantalla
  // y no se envía al servidor.
  useEffect(() => {
    if (rangeProblem !== null) {
      setFilterError(rangeProblem);
      return;
    }

    setFilterError(null);
    void loadDashboard(range.from, range.to);
  }, [range.from, range.to, rangeProblem, loadDashboard]);

  const refresh = () => {
    if (rangeProblem !== null) {
      setFilterError(rangeProblem);
      return;
    }

    void loadDashboard(range.from, range.to);
  };

  const requestedLabel =
    isIsoDate(range.from) && isIsoDate(range.to)
      ? `${formatDateSafe(range.from)} al ${formatDateSafe(range.to)}`
      : null;

  const noMovement =
    data !== null &&
    data.sales.count === 0 &&
    data.production.count === 0 &&
    data.discards.count === 0 &&
    data.purchases.totalCost === 0;

  const maxAmount = data
    ? data.dailySeries.reduce(
        (max, day) => (day.totalAmount > max ? day.totalAmount : max),
        0
      )
    : 0;
  const daysWithSales = data
    ? data.dailySeries.filter((day) => day.salesCount > 0)
    : [];
  const dailyTableRows = daysWithSales.slice(-DAILY_TABLE_LIMIT);

  const chartLabels = useMemo(() => {
    if (!data || data.dailySeries.length === 0) return [];

    const series = data.dailySeries;
    const first = series[0].date;
    const last = series[series.length - 1].date;
    const middle = series[Math.floor((series.length - 1) / 2)].date;

    return [...new Set([first, middle, last])];
  }, [data]);

  return (
    <>
      <div className="section-heading">
        <div>
          <h2>Dashboard</h2>
          <span>
            Resultado del período elegido y estado actual del negocio.
          </span>
        </div>

        <button
          type="button"
          className="secondary-button"
          onClick={refresh}
          disabled={loading || rangeProblem !== null}
        >
          {loading ? "Actualizando..." : "Actualizar"}
        </button>
      </div>

      <div className="production-card">
        <h3>Período</h3>

        <div
          className="dashboard-presets"
          role="group"
          aria-label="Elegir período del resumen"
        >
          {PRESETS.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`dashboard-preset${
                preset === option.id ? " is-active" : ""
              }`}
              aria-pressed={preset === option.id}
              onClick={() => setPreset(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>

        {preset === "custom" && (
          <div className="form-grid dashboard-custom-range">
            <div>
              <label htmlFor="dashboard-from">Desde</label>
              <input
                id="dashboard-from"
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
            </div>

            <div>
              <label htmlFor="dashboard-to">Hasta</label>
              <input
                id="dashboard-to"
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
              />
            </div>
          </div>
        )}

        {filterError && (
          <div className="form-error-banner" role="alert">
            {filterError}
          </div>
        )}

        <p className="table-note">
          {data
            ? `Período mostrado: ${formatDateSafe(
                data.period.from
              )} al ${formatDateSafe(data.period.to)}. `
            : requestedLabel
              ? `Período solicitado: ${requestedLabel}. `
              : ""}
          Las fechas son días de Argentina y el rango admite hasta 366 días.
        </p>
      </div>

      {loading && data === null && !error && (
        <div className="status-banner" role="status">
          Cargando el dashboard…
        </div>
      )}

      {error && (
        <div className="status-banner error" role="alert">
          <div>
            <strong>No pudimos cargar el dashboard.</strong>
            <p>{error}</p>
          </div>
          <button
            type="button"
            className="secondary-button"
            onClick={refresh}
            disabled={rangeProblem !== null}
          >
            Reintentar
          </button>
        </div>
      )}

      {data === null && !loading && !error && rangeProblem !== null && (
        <div className="expiry-empty">
          <div className="expiry-empty-icon">🗓️</div>
          <h3>El período no es válido</h3>
          <p>Revisá las fechas del período personalizado para ver el resumen.</p>
        </div>
      )}

      {data !== null && (
        <>
          <div className="section-heading">
            <div>
              <h2>Resultado del período</h2>
              <span>
                {`Del ${formatDateSafe(data.period.from)} al ${formatDateSafe(
                  data.period.to
                )}`}
              </span>
            </div>
          </div>

          {noMovement && (
            <p className="table-note">
              <strong>Sin movimientos en este período.</strong> No hay ventas,
              producción, descartes ni compras registradas en el rango elegido.
            </p>
          )}

          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-icon blue">
                <ShoppingCart size={21} />
              </div>
              <span>Facturación</span>
              <strong>{moneyLabel(data.sales.totalAmount)}</strong>
              <small>{data.sales.count} ventas registradas</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon orange">
                <Package size={21} />
              </div>
              <span>Costo de ventas</span>
              <strong>{moneyLabel(data.sales.totalCost)}</strong>
              <small>Costo real guardado al vender</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon green">
                <TrendingUp size={21} />
              </div>
              <span>Ganancia bruta</span>
              <strong>{moneyLabel(data.sales.grossProfit)}</strong>
              <small>Facturación menos costo de ventas</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon purple">
                <Percent size={21} />
              </div>
              <span>Margen</span>
              <strong>{marginLabel(data.sales.marginPct)}</strong>
              <small>Ganancia sobre la facturación</small>
            </div>
          </div>

          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-icon blue">
                <ShoppingCart size={21} />
              </div>
              <span>Ventas</span>
              <strong>{data.sales.count}</strong>
              <small>
                {formatQuantity(data.sales.unitsSold)} unidades vendidas
              </small>
            </div>

            <div className="stat-card">
              <div className="stat-icon green">
                <ChefHat size={21} />
              </div>
              <span>Producción</span>
              <strong>{data.production.count}</strong>
              <small>
                {formatQuantity(data.production.portions)} porciones ·{" "}
                {moneyLabel(data.production.totalCost)} de costo
              </small>
            </div>

            <div className="stat-card">
              <div className="stat-icon orange">
                <Trash2 size={21} />
              </div>
              <span>Descartes</span>
              <strong>{moneyLabel(data.discards.totalLoss)}</strong>
              <small>
                {data.discards.count} descartes · viandas{" "}
                {moneyLabel(data.discards.viandaLoss)} · ingredientes{" "}
                {moneyLabel(data.discards.ingredientLoss)}
              </small>
            </div>

            <div className="stat-card">
              <div className="stat-icon purple">
                <TrendingDown size={21} />
              </div>
              <span>Resultado estimado tras descartes</span>
              <strong>{moneyLabel(data.afterDiscards)}</strong>
              <small>Ganancia bruta menos pérdidas del período</small>
            </div>
          </div>

          <p className="table-note">
            <strong>Estimado:</strong> ganancia bruta menos pérdidas por
            descartes del período. No incluye gastos fijos, impuestos, compras ni
            otros gastos no registrados.
          </p>

          <div className="production-card dashboard-purchases">
            <h3>Compras del período (inversión en stock)</h3>

            <div className="production-summary">
              <div>
                <span>Total comprado</span>
                <strong>{moneyLabel(data.purchases.totalCost)}</strong>
              </div>
            </div>

            <p className="table-note">
              Se muestra aparte: no se resta de la ganancia ni del resultado
              estimado del período.
            </p>
          </div>

          <div className="section-heading">
            <div>
              <h2>Evolución diaria</h2>
              <span>Facturación y ganancia por día</span>
            </div>
          </div>

          <div className="production-card">
            {maxAmount === 0 || data.dailySeries.length === 0 ? (
              <p className="table-note">
                No hay ventas en este período para graficar.
              </p>
            ) : (
              <>
                <div
                  className="dashboard-chart"
                  role="img"
                  aria-label={`Facturación por día del ${formatDateSafe(
                    data.period.from
                  )} al ${formatDateSafe(data.period.to)}: ${
                    data.sales.count
                  } ventas por ${moneyLabel(
                    data.sales.totalAmount
                  )}. El detalle con la ganancia de cada día está en “Ver ganancia por día”.`}
                >
                  <div className="dashboard-chart-bars">
                    {data.dailySeries.map((day) => {
                      const height =
                        day.totalAmount > 0
                          ? Math.max(4, (day.totalAmount / maxAmount) * 100)
                          : 0;

                      return (
                        <div className="dashboard-bar-column" key={day.date}>
                          <div
                            className="dashboard-bar"
                            style={{ height: `${height}%` }}
                            title={`${formatDateSafe(day.date)}: ${moneyLabel(
                              day.totalAmount
                            )} facturado · ${moneyLabel(day.gain)} de ganancia`}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="dashboard-chart-labels">
                  {chartLabels.map((date) => (
                    <span key={date}>{formatDateSafe(date)}</span>
                  ))}
                </div>

                <p className="table-note">
                  La barra más alta del período es de {moneyLabel(maxAmount)}.
                  Pasá el puntero por una barra para ver la fecha, el monto y la
                  ganancia.
                </p>

                <details className="dashboard-daily">
                  <summary>Ver ganancia por día</summary>

                  <div className="inventory-table-container">
                    <table className="inventory-table">
                      <thead>
                        <tr>
                          <th>Fecha</th>
                          <th>Ventas</th>
                          <th>Facturación</th>
                          <th>Ganancia</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dailyTableRows.map((day) => (
                          <tr key={day.date}>
                            <td>{formatDateSafe(day.date)}</td>
                            <td>{day.salesCount}</td>
                            <td>{moneyLabel(day.totalAmount)}</td>
                            <td>{moneyLabel(day.gain)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {daysWithSales.length > dailyTableRows.length && (
                    <p className="table-note">
                      Se muestran los últimos {DAILY_TABLE_LIMIT} días con
                      ventas de {daysWithSales.length} días con movimiento.
                    </p>
                  )}
                </details>
              </>
            )}
          </div>

          <div className="section-heading">
            <div>
              <h2>Variedades</h2>
              <span>Según las ventas del período elegido</span>
            </div>
          </div>

          <div className="dashboard-tables-grid">
            <div className="production-card">
              <h3>Más vendidas</h3>

              {data.topVarieties.length === 0 ? (
                <p className="table-note">Sin ventas en este período.</p>
              ) : (
                <div className="inventory-table-container">
                  <table className="inventory-table">
                    <thead>
                      <tr>
                        <th>Variedad</th>
                        <th>Unidades vendidas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.topVarieties.map((variety) => (
                        <tr key={variety.recipeId}>
                          <td>{variety.recipeName}</td>
                          <td>{formatQuantity(variety.unitsSold)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="production-card">
              <h3>Costo por variedad</h3>

              {data.varietyCosts.length === 0 ? (
                <p className="table-note">Sin ventas en este período.</p>
              ) : (
                <div className="inventory-table-container">
                  <table className="inventory-table">
                    <thead>
                      <tr>
                        <th>Variedad</th>
                        <th>Unidades</th>
                        <th>Costo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.varietyCosts.map((variety) => (
                        <tr key={variety.recipeId}>
                          <td>{variety.recipeName}</td>
                          <td>{formatQuantity(variety.unitsSold)}</td>
                          <td>{moneyLabel(variety.totalCost)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          <p className="table-note">
            Se listan hasta 5 variedades. Los packs combinan varias variedades,
            por eso no se muestra ingreso ni margen por variedad.
          </p>

          <div className="section-heading">
            <div>
              <h2>Estado actual del negocio</h2>
              <span>No depende del período elegido.</span>
            </div>
          </div>

          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-icon green">
                <Package size={21} />
              </div>
              <span>Ingredientes registrados</span>
              <strong>{data.counts.ingredients}</strong>
              <small>Ingredientes cargados</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon orange">
                <Package size={21} />
              </div>
              <span>Stock bajo</span>
              <strong>{data.counts.lowStockCount}</strong>
              <small>Requieren atención</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon purple">
                <ChefHat size={21} />
              </div>
              <span>Recetas cargadas</span>
              <strong>{data.counts.recipes}</strong>
              <small>Recetas registradas</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon blue">
                <Package size={21} />
              </div>
              <span>Valor del inventario</span>
              <strong>{moneyLabel(data.stock.inventoryValue)}</strong>
              <small>Stock valorizado</small>
            </div>
          </div>

          <h3 className="dashboard-subheading">Stock de viandas</h3>

          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-icon green">
                <Package size={21} />
              </div>
              <span>Viandas disponibles</span>
              <strong>{formatQuantity(data.stock.viandasAvailable)}</strong>
              <small>Porciones listas para vender</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon blue">
                <ShoppingCart size={21} />
              </div>
              <span>Valuación del stock de viandas</span>
              <strong>{moneyLabel(data.stock.viandasValue)}</strong>
              <small>Según el costo de cada producción</small>
            </div>

            <div className="stat-card">
              <div className="stat-icon purple">
                <ChefHat size={21} />
              </div>
              <span>Variedades con stock</span>
              <strong>{data.stock.varietiesWithStock}</strong>
              <small>Variedades disponibles para vender</small>
            </div>
          </div>

          <div className="section-heading">
            <div>
              <h2>Alertas</h2>
              <span>Estado actual, sin depender del período.</span>
            </div>
          </div>

          <div className="dashboard-alerts-grid">
            <div className="production-card">
              <h3>
                <AlertTriangle size={16} /> Stock bajo
              </h3>

              {data.alerts.lowStock.length === 0 ? (
                <p className="table-note">Sin alertas por ahora.</p>
              ) : (
                <ul className="dashboard-alert-list">
                  {data.alerts.lowStock.map((item) => (
                    <li key={item.ingredientId}>
                      <strong>{item.name}</strong>
                      <span>
                        Disponible {formatQuantity(item.availableStock)}{" "}
                        {item.unit} · mínimo {formatQuantity(item.minStock)}{" "}
                        {item.unit}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="production-card">
              <h3>
                <AlertTriangle size={16} /> Ingredientes por vencer
              </h3>

              {data.alerts.expiringIngredients.length === 0 ? (
                <p className="table-note">Sin alertas por ahora.</p>
              ) : (
                <ul className="dashboard-alert-list">
                  {data.alerts.expiringIngredients.map((item) => (
                    <li key={item.lotId}>
                      <strong>{item.name}</strong>
                      <span>
                        {formatQuantity(item.remainingQuantity)} {item.unit} ·
                        vence {formatDateSafe(item.expirationDate)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="production-card">
              <h3>
                <AlertTriangle size={16} /> Viandas por vencer
              </h3>

              {data.alerts.expiringViandas.length === 0 ? (
                <p className="table-note">Sin alertas por ahora.</p>
              ) : (
                <ul className="dashboard-alert-list">
                  {data.alerts.expiringViandas.map((item) => (
                    <li key={item.productionId}>
                      <strong>{item.recipeName}</strong>
                      <span>
                        {formatQuantity(item.remainingPortions)} porciones ·
                        vence {formatDateSafe(item.expirationDate)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="production-card">
              <h3>
                <AlertTriangle size={16} /> Viandas vencidas con stock
              </h3>

              {data.alerts.expiredViandasWithStock.length === 0 ? (
                <p className="table-note">Sin alertas por ahora.</p>
              ) : (
                <ul className="dashboard-alert-list">
                  {data.alerts.expiredViandasWithStock.map((item) => (
                    <li key={item.productionId}>
                      <strong>{item.recipeName}</strong>
                      <span>
                        {formatQuantity(item.remainingPortions)} porciones ·
                        venció {formatDateSafe(item.expirationDate)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </>
  );
}

export default DashboardSection;
