import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  APP_TIME_ZONE,
  formatDateAr,
  formatDateTimeAr,
  todayInArgentina,
} from "../shared/dates";
import {
  allocateFifo,
  type FifoConsumption,
  type FifoStockEntry,
} from "../shared/fifo";
import { formatMoney, multiplyMoney, roundMoney, sumMoney } from "../shared/money";

/**
 * Sección Ventas (E6.5).
 *
 * Conecta la interfaz con los endpoints ya existentes:
 *  - GET /api/viandas: stock vendible por producción (FIFO).
 *  - POST /api/sales: registra viandas sueltas y packs personalizados.
 *  - GET /api/sales: historial con filtros por día argentino.
 *  - GET /api/sales/:id: detalle con composición y costos.
 *
 * El costo estimado se calcula en el cliente con los mismos módulos
 * compartidos que usa el backend (allocateFifo + dinero). Nunca se usan
 * promedios: cada vianda se valora con el costo real de su producción.
 */

type ViandaStockRow = {
  id: number;
  recipeId: number;
  recipeName: string;
  remainingPortions: number;
  /** Timestamp ISO 8601 UTC. */
  producedAt: string;
  /** Fecha local `YYYY-MM-DD`. */
  expirationDate: string;
  costPerPortion: number;
};

type SaleKind = "vianda" | "pack";

type SaleSummary = {
  id: number;
  /** Timestamp ISO 8601 UTC. */
  soldAt: string;
  customerName: string | null;
  paymentMethod: string | null;
  channel: string | null;
  notes: string | null;
  totalAmount: number;
  totalCost: number;
  gain: number;
  linesCount: number;
};

type SaleComponentDetail = {
  productionId: number;
  recipeId: number;
  recipeName: string;
  /** Proporción de la línea que aporta esa producción (por vianda o por pack). */
  quantity: number;
  unitCost: number;
  totalCost: number;
};

type SaleLineDetail = {
  id: number | null;
  kind: SaleKind;
  description: string | null;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  totalCost: number;
  components: SaleComponentDetail[];
};

type SaleDetail = {
  id: number | null;
  soldAt: string;
  customerName: string | null;
  paymentMethod: string | null;
  channel: string | null;
  notes: string | null;
  totalAmount: number;
  totalCost: number;
  gain: number;
  lines: SaleLineDetail[];
};

/** Faltante de stock de una variedad, tal como lo devuelve el 409 del alta. */
type SaleStockDetail = {
  recipeId: number;
  recipeName: string;
  requested: number;
  available: number;
  missing: number;
};

/** Variedad agrupada a partir del stock vendible. */
type VarietyGroup = {
  recipeId: number;
  recipeName: string;
  totalPortions: number;
  /** Vencimiento más próximo de las producciones con stock de esa variedad. */
  nearestExpiration: string;
  /** Producciones subyacentes, en orden FIFO, para estimar el costo. */
  entries: FifoStockEntry[];
};

type PackComponentDraft = {
  key: number;
  recipeId: string;
  /** Cantidad de esa variedad dentro de un pack. */
  quantity: string;
};

type SaleLineDraft = {
  key: number;
  kind: SaleKind;
  /** Solo vianda. */
  recipeId: string;
  quantity: string;
  /** Precio por vianda o por pack, según el tipo. */
  unitPrice: string;
  /** Solo pack. */
  description: string;
  components: PackComponentDraft[];
};

type SaleFormState = {
  customerName: string;
  /** Opción sugerida elegida; "Otro" habilita el texto libre. */
  paymentMethodChoice: string;
  paymentMethodOther: string;
  channelChoice: string;
  channelOther: string;
  /** Valor de un `<input type="datetime-local">`: `YYYY-MM-DDTHH:mm`. */
  soldAt: string;
  notes: string;
  lines: SaleLineDraft[];
};

type SaleFilters = {
  from: string;
  to: string;
};

/** Línea ya validada, lista para el envío y para la estimación de costos. */
type PlanLine =
  | {
      draftKey: number;
      kind: "vianda";
      recipeId: number;
      quantity: number;
      unitPrice: number;
      totalPrice: number;
    }
  | {
      draftKey: number;
      kind: "pack";
      quantity: number;
      unitPrice: number;
      totalPrice: number;
      description: string | null;
      components: { recipeId: number; quantityPerPack: number }[];
    };

type StockRow = {
  recipeId: number;
  recipeName: string;
  requested: number;
  available: number;
  missing: number;
};

type SalePlan = {
  lines: PlanLine[];
  /** Motivos de bloqueo en lenguaje simple; vacío cuando la venta es válida. */
  messages: string[];
  stockRows: StockRow[];
  totalAmount: number;
  estimatedCost: number | null;
  estimatedGain: number | null;
  isValid: boolean;
};

const CUSTOMER_NAME_MAX_LENGTH = 120;
const PAYMENT_METHOD_MAX_LENGTH = 60;
const CHANNEL_MAX_LENGTH = 60;
const NOTES_MAX_LENGTH = 500;
const PACK_DESCRIPTION_MAX_LENGTH = 200;

/** Sugerencias de §4.6; siempre se puede escribir otra opción. */
const PAYMENT_SUGGESTIONS = [
  "Efectivo",
  "Transferencia",
  "Mercado Pago",
  "Tarjeta",
] as const;
const CHANNEL_SUGGESTIONS = ["WhatsApp", "Mostrador", "Delivery"] as const;
const OTHER_OPTION = "Otro";

/** Clave local de líneas y filas de composición (solo para React). */
let nextDraftKey = 1;
const newDraftKey = () => nextDraftKey++;

/** Cantidad legible en es-AR: hasta 3 decimales, sin ceros de más. */
const formatQuantity = (value: number) =>
  value.toLocaleString("es-AR", { maximumFractionDigits: 3 });

/** Importe con signo delante del símbolo: "-$ 1.234,56". */
const moneyLabel = (value: number) =>
  value < 0 ? `-$${formatMoney(Math.abs(value))}` : `$${formatMoney(value)}`;

/**
 * Valor para un `<input type="datetime-local">` con la fecha y hora actuales en
 * Argentina. Réplica local de la función del padre: el backend interpreta un
 * valor sin zona como hora argentina.
 */
const nowInArgentinaForInput = (): string => {
  const parts: Record<string, string> = {};

  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone: APP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date())) {
    if (part.type !== "literal") {
      parts[part.type] = part.value;
    }
  }

  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};

/** Fecha legible; si el dato viene mal, no rompe la pantalla. */
const formatDateSafe = (date: string): string => {
  try {
    return formatDateAr(date);
  } catch {
    return date;
  }
};

/** Fecha y hora legible; si el dato viene mal, no rompe la pantalla. */
const formatDateTimeSafe = (iso: string): string => {
  try {
    return formatDateTimeAr(iso);
  } catch {
    return iso;
  }
};

const emptyPackComponent = (): PackComponentDraft => ({
  key: newDraftKey(),
  recipeId: "",
  quantity: "1",
});

const emptySaleLine = (kind: SaleKind = "vianda"): SaleLineDraft => ({
  key: newDraftKey(),
  kind,
  recipeId: "",
  quantity: "1",
  unitPrice: "",
  description: "",
  components: kind === "pack" ? [emptyPackComponent()] : [],
});

const emptySaleForm = (): SaleFormState => ({
  customerName: "",
  paymentMethodChoice: "",
  paymentMethodOther: "",
  channelChoice: "",
  channelOther: "",
  soldAt: nowInArgentinaForInput(),
  notes: "",
  lines: [emptySaleLine("vianda")],
});

/**
 * Agrupa el stock vendible por variedad. Las filas llegan en orden FIFO
 * (`produced_at ASC, id ASC`), así que la primera fila de cada variedad es la
 * más antigua; igual se toma el vencimiento más próximo por seguridad.
 */
const groupViandas = (rows: ViandaStockRow[]): VarietyGroup[] => {
  const groups = new Map<number, VarietyGroup>();

  for (const row of rows) {
    const entry: FifoStockEntry = {
      refId: row.id,
      remaining: row.remainingPortions,
      unitCost: row.costPerPortion,
      sortDate: row.producedAt,
      expirationDate: row.expirationDate,
    };

    const existing = groups.get(row.recipeId);

    if (!existing) {
      groups.set(row.recipeId, {
        recipeId: row.recipeId,
        recipeName: row.recipeName,
        totalPortions: row.remainingPortions,
        nearestExpiration: row.expirationDate,
        entries: [entry],
      });
      continue;
    }

    existing.totalPortions += row.remainingPortions;
    existing.entries.push(entry);

    if (row.expirationDate < existing.nearestExpiration) {
      existing.nearestExpiration = row.expirationDate;
    }
  }

  return [...groups.values()].sort((left, right) =>
    left.recipeName.localeCompare(right.recipeName, "es")
  );
};

const parseInteger = (value: string): number | null => {
  if (value.trim() === "") return null;

  const parsed = Number(value);

  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Precio redondeado a 2 decimales (el backend hace lo mismo al guardar). */
const parsePrice = (value: string): number | null => {
  if (value.trim() === "") return null;

  const parsed = Number(value);

  return Number.isFinite(parsed) && parsed >= 0 ? roundMoney(parsed) : null;
};

/**
 * Valida el constructor de la venta espejando el contrato del backend y
 * calcula la estimación FIFO. Devuelve todos los motivos de bloqueo juntos.
 */
const buildSalePlan = (
  form: SaleFormState,
  varieties: VarietyGroup[]
): SalePlan => {
  const messages: string[] = [];
  const parsed: PlanLine[] = [];
  const varietyById = new Map(
    varieties.map((group) => [group.recipeId, group])
  );

  if (form.lines.length === 0) {
    messages.push("Agregá al menos una vianda a la venta.");
  }

  form.lines.forEach((line, index) => {
    const label = `Línea ${index + 1}`;

    if (line.kind === "vianda") {
      const group =
        line.recipeId === ""
          ? undefined
          : varietyById.get(Number(line.recipeId));

      if (!group) {
        messages.push(`${label}: elegí una variedad disponible.`);
        return;
      }

      const quantity = parseInteger(line.quantity);

      if (quantity === null) {
        messages.push(
          `${label}: la cantidad de viandas tiene que ser un número entero mayor a cero.`
        );
        return;
      }

      const unitPrice = parsePrice(line.unitPrice);

      if (unitPrice === null) {
        messages.push(
          `${label}: el precio unitario tiene que ser cero o más.`
        );
        return;
      }

      parsed.push({
        draftKey: line.key,
        kind: "vianda",
        recipeId: group.recipeId,
        quantity,
        unitPrice,
        totalPrice: multiplyMoney(quantity, unitPrice),
      });
      return;
    }

    const quantity = parseInteger(line.quantity);

    if (quantity === null) {
      messages.push(
        `${label}: la cantidad de packs tiene que ser un número entero mayor a cero.`
      );
      return;
    }

    const unitPrice = parsePrice(line.unitPrice);

    if (unitPrice === null) {
      messages.push(`${label}: el precio por pack tiene que ser cero o más.`);
      return;
    }

    const description = line.description.trim();

    if (description.length > PACK_DESCRIPTION_MAX_LENGTH) {
      messages.push(
        `${label}: la descripción del pack no puede superar los ${PACK_DESCRIPTION_MAX_LENGTH} caracteres.`
      );
      return;
    }

    if (line.components.length === 0) {
      messages.push(`${label}: agregá al menos una variedad al pack.`);
      return;
    }

    const quantitiesByRecipe = new Map<number, number>();
    let componentsOk = true;

    for (const component of line.components) {
      const group =
        component.recipeId === ""
          ? undefined
          : varietyById.get(Number(component.recipeId));

      if (!group) {
        messages.push(`${label}: elegí la variedad de cada fila del pack.`);
        componentsOk = false;
        break;
      }

      const perPack = parseInteger(component.quantity);

      if (perPack === null) {
        messages.push(
          `${label}: la cantidad de ${group.recipeName} por pack tiene que ser un entero mayor a cero.`
        );
        componentsOk = false;
        break;
      }

      // Repetidas dentro del pack se agrupan (D-E6-6), igual que el backend.
      quantitiesByRecipe.set(
        group.recipeId,
        (quantitiesByRecipe.get(group.recipeId) ?? 0) + perPack
      );
    }

    if (!componentsOk) return;

    parsed.push({
      draftKey: line.key,
      kind: "pack",
      quantity,
      unitPrice,
      totalPrice: multiplyMoney(quantity, unitPrice),
      description: description === "" ? null : description,
      components: [...quantitiesByRecipe].map(
        ([recipeId, quantityPerPack]) => ({ recipeId, quantityPerPack })
      ),
    });
  });

  // Una variedad por venta, sea vianda suelta o componente de pack (D-E6-6).
  const ownerByRecipe = new Map<number, number>();
  const duplicates = new Set<number>();

  for (const line of parsed) {
    const recipeIds =
      line.kind === "vianda"
        ? [line.recipeId]
        : line.components.map((component) => component.recipeId);

    for (const recipeId of recipeIds) {
      const owner = ownerByRecipe.get(recipeId);

      if (owner !== undefined && owner !== line.draftKey) {
        duplicates.add(recipeId);
      } else {
        ownerByRecipe.set(recipeId, line.draftKey);
      }
    }
  }

  if (duplicates.size > 0) {
    const names = [...duplicates]
      .map((recipeId) => varietyById.get(recipeId)?.recipeName ?? "")
      .filter((name) => name !== "")
      .join(", ");

    messages.push(
      `La misma variedad no puede repetirse en líneas distintas${
        names ? ` (${names})` : ""
      }. Sumá las cantidades en una sola línea.`
    );
  }

  // Demanda agregada por variedad: viandas sueltas + packs (por pack).
  const demandByRecipe = new Map<number, number>();

  for (const line of parsed) {
    if (line.kind === "vianda") {
      demandByRecipe.set(
        line.recipeId,
        (demandByRecipe.get(line.recipeId) ?? 0) + line.quantity
      );
      continue;
    }

    for (const component of line.components) {
      demandByRecipe.set(
        component.recipeId,
        (demandByRecipe.get(component.recipeId) ?? 0) +
          line.quantity * component.quantityPerPack
      );
    }
  }

  const stockRows: StockRow[] = [];
  const consumedByRecipe = new Map<number, FifoConsumption[]>();

  if (duplicates.size === 0) {
    const today = todayInArgentina();

    for (const [recipeId, demand] of demandByRecipe) {
      const group = varietyById.get(recipeId);

      if (!group) {
        stockRows.push({
          recipeId,
          recipeName: "Variedad sin stock",
          requested: demand,
          available: 0,
          missing: demand,
        });
        continue;
      }

      try {
        const allocation = allocateFifo(group.entries, demand, today);

        if (allocation.ok) {
          consumedByRecipe.set(recipeId, allocation.consumed);
          stockRows.push({
            recipeId,
            recipeName: group.recipeName,
            requested: demand,
            available: allocation.available,
            missing: 0,
          });
        } else {
          stockRows.push({
            recipeId,
            recipeName: group.recipeName,
            requested: demand,
            available: allocation.available,
            missing: allocation.missing,
          });
        }
      } catch {
        messages.push(
          `No se pudo estimar la disponibilidad de ${group.recipeName}. Revisá el stock e intentá de nuevo.`
        );
        stockRows.push({
          recipeId,
          recipeName: group.recipeName,
          requested: demand,
          available: 0,
          missing: demand,
        });
      }
    }

    const shortages = stockRows.filter((row) => row.missing > 0);

    if (shortages.length > 0) {
      messages.push(
        `No hay stock suficiente: ${shortages
          .map(
            (row) =>
              `${row.recipeName}: faltan ${formatQuantity(
                row.missing
              )} (hay ${formatQuantity(row.available)})`
          )
          .join("; ")}.`
      );
    }
  }

  const totalAmount = sumMoney(parsed.map((line) => line.totalPrice));
  const canEstimate = messages.length === 0;
  let estimatedCost: number | null = null;

  if (canEstimate) {
    const costParts: number[] = [];

    for (const consumed of consumedByRecipe.values()) {
      for (const item of consumed) {
        costParts.push(multiplyMoney(item.quantity, item.unitCost));
      }
    }

    estimatedCost = sumMoney(costParts);
  }

  return {
    lines: parsed,
    messages,
    stockRows,
    totalAmount,
    estimatedCost,
    estimatedGain:
      estimatedCost === null
        ? null
        : roundMoney(totalAmount - estimatedCost),
    isValid: messages.length === 0,
  };
};

/** ¿El usuario ya tocó algo del constructor? Evita mostrar errores en vacío. */
const isSaleFormDirty = (form: SaleFormState): boolean => {
  if (
    form.customerName.trim() !== "" ||
    form.paymentMethodChoice !== "" ||
    form.paymentMethodOther.trim() !== "" ||
    form.channelChoice !== "" ||
    form.channelOther.trim() !== "" ||
    form.notes.trim() !== "" ||
    form.lines.length > 1
  ) {
    return true;
  }

  return form.lines.some(
    (line) =>
      line.kind === "pack" ||
      line.recipeId !== "" ||
      line.quantity !== "1" ||
      line.unitPrice !== "" ||
      line.description.trim() !== "" ||
      line.components.some(
        (component) =>
          component.recipeId !== "" || component.quantity !== "1"
      )
  );
};

const toSaleStockDetails = (value: unknown): SaleStockDetail[] => {
  if (!Array.isArray(value)) return [];

  const details: SaleStockDetail[] = [];

  for (const item of value) {
    if (item === null || typeof item !== "object") continue;

    const raw = item as Record<string, unknown>;
    const recipeId = Number(raw.recipeId);
    const requested = Number(raw.requested);
    const available = Number(raw.available);
    const missing = Number(raw.missing);
    const recipeName =
      typeof raw.recipeName === "string" ? raw.recipeName : "";

    if (
      !Number.isFinite(recipeId) ||
      !Number.isFinite(requested) ||
      !Number.isFinite(available) ||
      !Number.isFinite(missing)
    ) {
      continue;
    }

    details.push({ recipeId, recipeName, requested, available, missing });
  }

  return details;
};

/**
 * Lee el error de ventas en español y los faltantes de stock. Lector local:
 * no modifica los helpers del padre.
 */
const readSaleErrorBody = async (
  response: Response,
  fallback: string
): Promise<{ message: string; details: SaleStockDetail[] }> => {
  try {
    const data = (await response.json()) as {
      error?: unknown;
      details?: unknown;
    };
    const message =
      typeof data.error === "string" && data.error.trim() !== ""
        ? data.error
        : fallback;

    return { message, details: toSaleStockDetails(data.details) };
  } catch {
    return { message: fallback, details: [] };
  }
};

/** Resumen legible de una línea ya validada, para la confirmación. */
const describePlanLine = (
  line: PlanLine,
  varietyById: Map<number, VarietyGroup>
): string => {
  const quantityLabel =
    line.quantity === 1 ? "1" : String(line.quantity);

  if (line.kind === "vianda") {
    const name = varietyById.get(line.recipeId)?.recipeName ?? "Vianda";

    return `${quantityLabel} ${
      line.quantity === 1 ? "vianda" : "viandas"
    } de ${name} — ${moneyLabel(line.totalPrice)}`;
  }

  const composition = line.components
    .map(
      (component) =>
        `${varietyById.get(component.recipeId)?.recipeName ?? "Variedad"} x${
          component.quantityPerPack
        }`
    )
    .join(", ");

  return `${quantityLabel} ${
    line.quantity === 1 ? "pack" : "packs"
  }${line.description ? ` "${line.description}"` : ""} (${composition}) — ${moneyLabel(
    line.totalPrice
  )}`;
};

/** Descripción textual de las variedades de una línea del detalle. */
const describeDetailLine = (line: SaleLineDetail): string => {
  const names = [
    ...new Set(
      line.components
        .map((component) => component.recipeName)
        .filter((name) => name !== "")
    ),
  ];
  const composition = names.join(", ");

  if (line.kind === "pack") {
    return line.description || composition || "Pack personalizado";
  }

  return composition || "Vianda suelta";
};

type SalesSectionProps = {
  /** Refresca el stock y las producciones del padre después de una venta. */
  onSaleRegistered?: () => void;
};

function SalesSection({ onSaleRegistered }: SalesSectionProps) {
  // Disponibilidad vendible agrupada por variedad.
  const [viandas, setViandas] = useState<ViandaStockRow[]>([]);
  const [availabilityLoading, setAvailabilityLoading] = useState(true);
  const [availabilityError, setAvailabilityError] = useState<string | null>(
    null
  );
  const availabilityRequestRef = useRef(0);

  // Constructor de la venta.
  const [form, setForm] = useState<SaleFormState>(emptySaleForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const submitRef = useRef(false);

  // Historial.
  const [sales, setSales] = useState<SaleSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [filters, setFilters] = useState<SaleFilters>({ from: "", to: "" });
  const [filterError, setFilterError] = useState<string | null>(null);
  const historyRequestRef = useRef(0);

  // Detalle de una venta.
  const [selectedSaleId, setSelectedSaleId] = useState<number | null>(null);
  const [detail, setDetail] = useState<SaleDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRequestRef = useRef(0);

  const loadAvailability = useCallback(async () => {
    const requestId = availabilityRequestRef.current + 1;
    availabilityRequestRef.current = requestId;

    setAvailabilityLoading(true);
    setAvailabilityError(null);

    try {
      const response = await fetch("/api/viandas");

      if (!response.ok) {
        const { message } = await readSaleErrorBody(
          response,
          "No se pudo cargar el stock de viandas."
        );
        throw new Error(message);
      }

      const data = (await response.json()) as ViandaStockRow[];

      if (availabilityRequestRef.current !== requestId) return;

      setViandas(data);
    } catch (error) {
      if (availabilityRequestRef.current !== requestId) return;

      setAvailabilityError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el stock de viandas."
      );
    } finally {
      if (availabilityRequestRef.current === requestId) {
        setAvailabilityLoading(false);
      }
    }
  }, []);

  const loadHistory = useCallback(async (currentFilters: SaleFilters) => {
    const requestId = historyRequestRef.current + 1;
    historyRequestRef.current = requestId;

    setHistoryLoading(true);
    setHistoryError(null);

    try {
      const params = new URLSearchParams();

      if (currentFilters.from !== "") {
        params.set("from", currentFilters.from);
      }
      if (currentFilters.to !== "") {
        params.set("to", currentFilters.to);
      }

      const query = params.toString();
      const response = await fetch(
        query === "" ? "/api/sales" : `/api/sales?${query}`
      );

      if (!response.ok) {
        const { message } = await readSaleErrorBody(
          response,
          "No se pudo cargar el historial de ventas."
        );
        throw new Error(message);
      }

      const data = (await response.json()) as SaleSummary[];

      if (historyRequestRef.current !== requestId) return;

      setSales(data);
    } catch (error) {
      if (historyRequestRef.current !== requestId) return;

      setHistoryError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el historial de ventas."
      );
    } finally {
      if (historyRequestRef.current === requestId) {
        setHistoryLoading(false);
      }
    }
  }, []);

  const loadDetail = useCallback(async (saleId: number) => {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;

    setDetailLoading(true);
    setDetailError(null);

    try {
      const response = await fetch(`/api/sales/${saleId}`);

      if (!response.ok) {
        const { message } = await readSaleErrorBody(
          response,
          "No se pudo cargar el detalle de la venta."
        );
        throw new Error(message);
      }

      const data = (await response.json()) as SaleDetail;

      if (detailRequestRef.current !== requestId) return;

      setDetail(data);
    } catch (error) {
      if (detailRequestRef.current !== requestId) return;

      setDetail(null);
      setDetailError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el detalle de la venta."
      );
    } finally {
      if (detailRequestRef.current === requestId) {
        setDetailLoading(false);
      }
    }
  }, []);

  // Al montar se carga la disponibilidad. El historial lo dispara el efecto
  // de filtros, que también corre en el primer render.
  useEffect(() => {
    void loadAvailability();
  }, [loadAvailability]);

  // Patrón Descartes: el historial se recarga al cambiar los filtros. Un rango
  // invertido se avisa en pantalla y no se envía al backend.
  useEffect(() => {
    if (filters.from !== "" && filters.to !== "" && filters.from > filters.to) {
      setFilterError(
        "La fecha desde no puede ser posterior a la fecha hasta."
      );
      return;
    }

    setFilterError(null);
    void loadHistory(filters);
  }, [filters, loadHistory]);

  const varieties = useMemo(() => groupViandas(viandas), [viandas]);
  const varietyById = useMemo(
    () => new Map(varieties.map((group) => [group.recipeId, group])),
    [varieties]
  );
  const plan = useMemo(() => buildSalePlan(form, varieties), [form, varieties]);

  const paymentMethod =
    form.paymentMethodChoice === OTHER_OPTION
      ? form.paymentMethodOther.trim()
      : form.paymentMethodChoice;
  const channel =
    form.channelChoice === OTHER_OPTION
      ? form.channelOther.trim()
      : form.channelChoice;

  const formProblems: string[] = [];

  if (form.soldAt === "") {
    formProblems.push("Indicá la fecha y hora de la venta.");
  }
  if (form.customerName.trim().length > CUSTOMER_NAME_MAX_LENGTH) {
    formProblems.push(
      `El nombre del cliente no puede superar los ${CUSTOMER_NAME_MAX_LENGTH} caracteres.`
    );
  }
  if (paymentMethod.length > PAYMENT_METHOD_MAX_LENGTH) {
    formProblems.push(
      `La forma de pago no puede superar los ${PAYMENT_METHOD_MAX_LENGTH} caracteres.`
    );
  }
  if (channel.length > CHANNEL_MAX_LENGTH) {
    formProblems.push(
      `El canal de venta no puede superar los ${CHANNEL_MAX_LENGTH} caracteres.`
    );
  }
  if (form.notes.trim().length > NOTES_MAX_LENGTH) {
    formProblems.push(
      `Las notas no pueden superar los ${NOTES_MAX_LENGTH} caracteres.`
    );
  }

  const problemsText = [...formProblems, ...plan.messages].join(" ");
  const formDirty = isSaleFormDirty(form);
  const showProblems = formDirty && problemsText !== "";
  const canSubmit =
    !saving && !availabilityLoading && formProblems.length === 0 && plan.isValid;

  /** ¿La variedad ya está elegida en otra línea? (Dentro del pack se agrupa). */
  const isVarietyTakenElsewhere = (
    recipeId: number,
    currentLineKey: number
  ): boolean =>
    form.lines.some(
      (line) =>
        line.key !== currentLineKey &&
        (line.kind === "vianda"
          ? line.recipeId === String(recipeId)
          : line.components.some(
              (component) => component.recipeId === String(recipeId)
            ))
    );

  const touch = () => {
    setFormError(null);
    setSuccess(null);
  };

  const updateLine = (key: number, patch: Partial<SaleLineDraft>) => {
    setForm((current) => ({
      ...current,
      lines: current.lines.map((line) =>
        line.key === key ? { ...line, ...patch } : line
      ),
    }));
    touch();
  };

  const changeLineKind = (key: number, kind: SaleKind) => {
    setForm((current) => ({
      ...current,
      lines: current.lines.map((line) =>
        line.key === key
          ? {
              ...line,
              kind,
              recipeId: "",
              components: kind === "pack" ? [emptyPackComponent()] : [],
            }
          : line
      ),
    }));
    touch();
  };

  const addLine = (kind: SaleKind) => {
    setForm((current) => ({
      ...current,
      lines: [...current.lines, emptySaleLine(kind)],
    }));
    touch();
  };

  const removeLine = (key: number) => {
    setForm((current) =>
      current.lines.length <= 1
        ? current
        : {
            ...current,
            lines: current.lines.filter((line) => line.key !== key),
          }
    );
    touch();
  };

  const addPackComponent = (lineKey: number) => {
    setForm((current) => ({
      ...current,
      lines: current.lines.map((line) =>
        line.key === lineKey
          ? { ...line, components: [...line.components, emptyPackComponent()] }
          : line
      ),
    }));
    touch();
  };

  const updatePackComponent = (
    lineKey: number,
    componentKey: number,
    patch: Partial<PackComponentDraft>
  ) => {
    setForm((current) => ({
      ...current,
      lines: current.lines.map((line) =>
        line.key === lineKey
          ? {
              ...line,
              components: line.components.map((component) =>
                component.key === componentKey
                  ? { ...component, ...patch }
                  : component
              ),
            }
          : line
      ),
    }));
    touch();
  };

  const removePackComponent = (lineKey: number, componentKey: number) => {
    setForm((current) => ({
      ...current,
      lines: current.lines.map((line) =>
        line.key === lineKey && line.components.length > 1
          ? {
              ...line,
              components: line.components.filter(
                (component) => component.key !== componentKey
              ),
            }
          : line
      ),
    }));
    touch();
  };

  const openDetail = (saleId: number) => {
    setSelectedSaleId(saleId);
    setDetail(null);
    void loadDetail(saleId);
  };

  const closeDetail = () => {
    // Invalida una respuesta en vuelo para que no reabra el panel.
    detailRequestRef.current += 1;
    setSelectedSaleId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (saving || submitRef.current) return;

    setFormError(null);
    setSuccess(null);

    if (!canSubmit) {
      setFormError(
        problemsText !== ""
          ? problemsText
          : "Revisá los datos de la venta antes de confirmar."
      );
      return;
    }

    const linesText = plan.lines
      .map((line, index) => `${index + 1}. ${describePlanLine(line, varietyById)}`)
      .join("\n");

    const totalsText =
      plan.estimatedCost !== null && plan.estimatedGain !== null
        ? `\nCosto estimado (FIFO): ${moneyLabel(
            plan.estimatedCost
          )}\nGanancia estimada: ${moneyLabel(plan.estimatedGain)}`
        : "";

    const confirmed = window.confirm(
      `Vas a registrar esta venta:\n\n` +
        `${linesText}\n\n` +
        `Total a cobrar: ${moneyLabel(plan.totalAmount)}${totalsText}\n\n` +
        `Se van a descontar las viandas del stock de forma definitiva y no se puede deshacer. ¿Confirmás?`
    );

    if (!confirmed) return;

    submitRef.current = true;
    setSaving(true);

    try {
      const body = {
        soldAt: form.soldAt,
        customerName: form.customerName.trim(),
        paymentMethod,
        channel,
        notes: form.notes.trim(),
        lines: plan.lines.map((line) =>
          line.kind === "vianda"
            ? {
                kind: "vianda" as const,
                recipeId: line.recipeId,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
              }
            : {
                kind: "pack" as const,
                quantity: line.quantity,
                unitPrice: line.unitPrice,
                description: line.description ?? undefined,
                components: line.components.map((component) => ({
                  recipeId: component.recipeId,
                  quantity: component.quantityPerPack,
                })),
              }
        ),
      };

      const response = await fetch("/api/sales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const { message, details } = await readSaleErrorBody(
          response,
          "No se pudo registrar la venta."
        );

        const shortfallText = details
          .map(
            (detail) =>
              `${detail.recipeName || "Variedad"}: faltan ${formatQuantity(
                detail.missing
              )} (hay ${formatQuantity(detail.available)})`
          )
          .join("; ");

        throw new Error(
          shortfallText ? `${message} Faltantes: ${shortfallText}.` : message
        );
      }

      const data = (await response.json()) as {
        message?: string;
        sale?: SaleDetail;
      };

      const sale = data.sale;

      setSuccess(
        sale
          ? `Venta registrada: total ${moneyLabel(
              sale.totalAmount
            )}, costo ${moneyLabel(sale.totalCost)} y ganancia ${moneyLabel(
              sale.gain
            )}.`
          : data.message || "Venta registrada correctamente."
      );

      // Se deja una línea de vianda vacía para cargar la próxima venta.
      setForm(emptySaleForm());

      // El stock cambió: disponibilidad propia, historial y datos del padre.
      await Promise.allSettled([
        loadAvailability(),
        loadHistory(filters),
      ]);
      onSaleRegistered?.();
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : "No se pudo registrar la venta."
      );
    } finally {
      submitRef.current = false;
      setSaving(false);
    }
  };

  const displayedTotalAmount = sumMoney(
    sales.map((sale) => sale.totalAmount)
  );
  const displayedTotalCost = sumMoney(sales.map((sale) => sale.totalCost));
  const displayedTotalGain = sumMoney(sales.map((sale) => sale.gain));

  const refreshAll = () => {
    void loadAvailability();
    void loadHistory(filters);
  };

  return (
    <>
      <div className="section-heading">
        <div>
          <h2>Ventas</h2>
          <span>
            Vendé viandas sueltas o armá un pack personalizado. El stock se
            descuenta al guardar.
          </span>
        </div>

        <button
          type="button"
          className="secondary-button"
          onClick={refreshAll}
          disabled={availabilityLoading || historyLoading}
        >
          {availabilityLoading || historyLoading
            ? "Actualizando..."
            : "Actualizar"}
        </button>
      </div>

      {success && (
        <div className="status-banner success" role="status">
          <div>
            <strong>¡Listo!</strong>
            <p>{success}</p>
          </div>
        </div>
      )}

      {availabilityLoading && viandas.length === 0 && !availabilityError && (
        <div className="status-banner" role="status">
          Cargando las viandas disponibles…
        </div>
      )}

      {availabilityError && (
        <div className="status-banner error" role="alert">
          <div>
            <strong>No pudimos cargar las viandas disponibles.</strong>
            <p>{availabilityError}</p>
          </div>
          <button
            type="button"
            className="secondary-button"
            onClick={() => void loadAvailability()}
          >
            Reintentar
          </button>
        </div>
      )}

      {!availabilityLoading &&
        !availabilityError &&
        varieties.length === 0 && (
          <div className="expiry-empty">
            <div className="expiry-empty-icon">🍱</div>
            <h3>No hay viandas disponibles para vender</h3>
            <p>
              Registrá una producción primero y las viandas van a aparecer acá
              listas para vender.
            </p>
          </div>
        )}

      {!availabilityError && varieties.length > 0 && (
        <div className="production-card">
          <h3>Registrar venta</h3>

          <form className="ingredient-form" onSubmit={handleSubmit}>
            {formError && (
              <div className="form-error-banner" role="alert">
                {formError}
              </div>
            )}

            {showProblems && (
              <div className="form-error-banner" role="alert">
                {problemsText}
              </div>
            )}

            <div className="form-grid">
              <div>
                <label htmlFor="sale-customer">Cliente (opcional)</label>
                <input
                  id="sale-customer"
                  type="text"
                  maxLength={CUSTOMER_NAME_MAX_LENGTH}
                  placeholder="Ej: Juan Pérez"
                  value={form.customerName}
                  onChange={(e) => {
                    setForm({ ...form, customerName: e.target.value });
                    touch();
                  }}
                />
              </div>

              <div>
                <label htmlFor="sale-sold-at">Fecha y hora de la venta</label>
                <input
                  id="sale-sold-at"
                  type="datetime-local"
                  value={form.soldAt}
                  onChange={(e) => {
                    setForm({ ...form, soldAt: e.target.value });
                    touch();
                  }}
                  required
                />
              </div>

              <div>
                <label htmlFor="sale-payment">Forma de pago (opcional)</label>
                <select
                  id="sale-payment"
                  value={form.paymentMethodChoice}
                  onChange={(e) => {
                    setForm({
                      ...form,
                      paymentMethodChoice: e.target.value,
                      paymentMethodOther:
                        e.target.value === OTHER_OPTION
                          ? form.paymentMethodOther
                          : "",
                    });
                    touch();
                  }}
                >
                  <option value="">Sin especificar</option>
                  {PAYMENT_SUGGESTIONS.map((suggestion) => (
                    <option key={suggestion} value={suggestion}>
                      {suggestion}
                    </option>
                  ))}
                  <option value={OTHER_OPTION}>{OTHER_OPTION}</option>
                </select>
              </div>

              {form.paymentMethodChoice === OTHER_OPTION && (
                <div>
                  <label htmlFor="sale-payment-other">
                    Otra forma de pago
                  </label>
                  <input
                    id="sale-payment-other"
                    type="text"
                    maxLength={PAYMENT_METHOD_MAX_LENGTH}
                    placeholder="Ej: cheque"
                    value={form.paymentMethodOther}
                    onChange={(e) => {
                      setForm({
                        ...form,
                        paymentMethodOther: e.target.value,
                      });
                      touch();
                    }}
                  />
                </div>
              )}

              <div>
                <label htmlFor="sale-channel">Canal de venta (opcional)</label>
                <select
                  id="sale-channel"
                  value={form.channelChoice}
                  onChange={(e) => {
                    setForm({
                      ...form,
                      channelChoice: e.target.value,
                      channelOther:
                        e.target.value === OTHER_OPTION
                          ? form.channelOther
                          : "",
                    });
                    touch();
                  }}
                >
                  <option value="">Sin especificar</option>
                  {CHANNEL_SUGGESTIONS.map((suggestion) => (
                    <option key={suggestion} value={suggestion}>
                      {suggestion}
                    </option>
                  ))}
                  <option value={OTHER_OPTION}>{OTHER_OPTION}</option>
                </select>
              </div>

              {form.channelChoice === OTHER_OPTION && (
                <div>
                  <label htmlFor="sale-channel-other">Otro canal</label>
                  <input
                    id="sale-channel-other"
                    type="text"
                    maxLength={CHANNEL_MAX_LENGTH}
                    placeholder="Ej: retiro en casa"
                    value={form.channelOther}
                    onChange={(e) => {
                      setForm({ ...form, channelOther: e.target.value });
                      touch();
                    }}
                  />
                </div>
              )}
            </div>

            <label htmlFor="sale-notes">Notas (opcional)</label>
            <input
              id="sale-notes"
              type="text"
              maxLength={NOTES_MAX_LENGTH}
              placeholder="Ej: entregar el jueves a las 12"
              value={form.notes}
              onChange={(e) => {
                setForm({ ...form, notes: e.target.value });
                touch();
              }}
            />

            <h3>Líneas de la venta</h3>

            <div className="sales-lines">
              {form.lines.map((line, index) => {
                const subtotal = (() => {
                  const quantity = parseInteger(line.quantity);
                  const unitPrice = parsePrice(line.unitPrice);

                  return quantity !== null && unitPrice !== null
                    ? multiplyMoney(quantity, unitPrice)
                    : null;
                })();

                return (
                  <div className="sales-line" key={line.key}>
                    <div className="sales-line-header">
                      <strong>
                        Línea {index + 1} ·{" "}
                        {line.kind === "vianda"
                          ? "Vianda suelta"
                          : "Pack personalizado"}
                      </strong>

                      <button
                        type="button"
                        className="secondary-button danger-button"
                        onClick={() => removeLine(line.key)}
                        disabled={form.lines.length <= 1}
                      >
                        Quitar línea
                      </button>
                    </div>

                    <div className="form-grid">
                      <div>
                        <label htmlFor={`sale-line-${line.key}-kind`}>
                          Tipo de línea
                        </label>
                        <select
                          id={`sale-line-${line.key}-kind`}
                          value={line.kind}
                          onChange={(e) =>
                            changeLineKind(
                              line.key,
                              e.target.value === "pack" ? "pack" : "vianda"
                            )
                          }
                        >
                          <option value="vianda">Vianda suelta</option>
                          <option value="pack">Pack personalizado</option>
                        </select>
                      </div>

                      {line.kind === "vianda" ? (
                        <>
                          <div>
                            <label htmlFor={`sale-line-${line.key}-variety`}>
                              Variedad
                            </label>
                            <select
                              id={`sale-line-${line.key}-variety`}
                              value={line.recipeId}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  recipeId: e.target.value,
                                })
                              }
                              required
                            >
                              <option value="" disabled>
                                Elegí una variedad
                              </option>
                              {varieties.map((group) => (
                                <option
                                  key={group.recipeId}
                                  value={group.recipeId}
                                  disabled={isVarietyTakenElsewhere(
                                    group.recipeId,
                                    line.key
                                  )}
                                >
                                  {group.recipeName} — quedan{" "}
                                  {formatQuantity(group.totalPortions)} · vence{" "}
                                  {formatDateSafe(group.nearestExpiration)}
                                </option>
                              ))}
                            </select>
                          </div>

                          <div>
                            <label htmlFor={`sale-line-${line.key}-quantity`}>
                              Cantidad de viandas
                            </label>
                            <input
                              id={`sale-line-${line.key}-quantity`}
                              type="number"
                              min="1"
                              step="1"
                              value={line.quantity}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  quantity: e.target.value,
                                })
                              }
                              required
                            />
                          </div>

                          <div>
                            <label htmlFor={`sale-line-${line.key}-price`}>
                              Precio unitario ($)
                            </label>
                            <input
                              id={`sale-line-${line.key}-price`}
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="Ej: 4500"
                              value={line.unitPrice}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  unitPrice: e.target.value,
                                })
                              }
                              required
                            />
                          </div>

                          <div className="sales-subtotal">
                            <span>Subtotal de la línea</span>
                            <strong>
                              {subtotal === null
                                ? "—"
                                : moneyLabel(subtotal)}
                            </strong>
                          </div>
                        </>
                      ) : (
                        <>
                          <div>
                            <label htmlFor={`sale-line-${line.key}-quantity`}>
                              Cantidad de packs
                            </label>
                            <input
                              id={`sale-line-${line.key}-quantity`}
                              type="number"
                              min="1"
                              step="1"
                              value={line.quantity}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  quantity: e.target.value,
                                })
                              }
                              required
                            />
                          </div>

                          <div>
                            <label htmlFor={`sale-line-${line.key}-price`}>
                              Precio por pack ($)
                            </label>
                            <input
                              id={`sale-line-${line.key}-price`}
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="Ej: 12000"
                              value={line.unitPrice}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  unitPrice: e.target.value,
                                })
                              }
                              required
                            />
                          </div>

                          <div className="sales-pack">
                            <h4>Composición de cada pack</h4>

                            {line.components.map((component) => (
                              <div
                                className="sales-component-row"
                                key={component.key}
                              >
                                <div>
                                  <label
                                    htmlFor={`sale-line-${line.key}-comp-${component.key}-variety`}
                                  >
                                    Variedad
                                  </label>
                                  <select
                                    id={`sale-line-${line.key}-comp-${component.key}-variety`}
                                    value={component.recipeId}
                                    onChange={(e) =>
                                      updatePackComponent(
                                        line.key,
                                        component.key,
                                        { recipeId: e.target.value }
                                      )
                                    }
                                    required
                                  >
                                    <option value="" disabled>
                                      Elegí una variedad
                                    </option>
                                    {varieties.map((group) => (
                                      <option
                                        key={group.recipeId}
                                        value={group.recipeId}
                                        disabled={isVarietyTakenElsewhere(
                                          group.recipeId,
                                          line.key
                                        )}
                                      >
                                        {group.recipeName} — quedan{" "}
                                        {formatQuantity(group.totalPortions)}
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                <div>
                                  <label
                                    htmlFor={`sale-line-${line.key}-comp-${component.key}-quantity`}
                                  >
                                    Cantidad por pack
                                  </label>
                                  <input
                                    id={`sale-line-${line.key}-comp-${component.key}-quantity`}
                                    type="number"
                                    min="1"
                                    step="1"
                                    value={component.quantity}
                                    onChange={(e) =>
                                      updatePackComponent(
                                        line.key,
                                        component.key,
                                        { quantity: e.target.value }
                                      )
                                    }
                                    required
                                  />
                                </div>

                                <button
                                  type="button"
                                  className="secondary-button danger-button"
                                  onClick={() =>
                                    removePackComponent(
                                      line.key,
                                      component.key
                                    )
                                  }
                                  disabled={line.components.length <= 1}
                                >
                                  Quitar
                                </button>
                              </div>
                            ))}

                            <button
                              type="button"
                              className="secondary-button"
                              onClick={() => addPackComponent(line.key)}
                            >
                              + Agregar variedad
                            </button>

                            <small className="form-hint">
                              Cada pack incluye estas cantidades. Si repetís
                              una variedad, se suma dentro del pack.
                            </small>
                          </div>

                          <div>
                            <label
                              htmlFor={`sale-line-${line.key}-description`}
                            >
                              Descripción del pack (opcional)
                            </label>
                            <input
                              id={`sale-line-${line.key}-description`}
                              type="text"
                              maxLength={PACK_DESCRIPTION_MAX_LENGTH}
                              placeholder="Ej: Pack semanal"
                              value={line.description}
                              onChange={(e) =>
                                updateLine(line.key, {
                                  description: e.target.value,
                                })
                              }
                            />
                          </div>

                          <div className="sales-subtotal">
                            <span>Subtotal de la línea</span>
                            <strong>
                              {subtotal === null
                                ? "—"
                                : moneyLabel(subtotal)}
                            </strong>
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {form.lines.length < 1 && (
              <p className="form-hint">
                Agregá al menos una vianda o un pack para vender.
              </p>
            )}

            <div className="sales-line-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => addLine("vianda")}
              >
                + Agregar vianda
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => addLine("pack")}
              >
                + Agregar pack
              </button>
            </div>

            <div className="production-preview">
              <h3>Vista previa de la venta</h3>

              {plan.stockRows.length === 0 ? (
                <p className="table-note">
                  Elegí las variedades y las cantidades para ver el total y el
                  costo estimado.
                </p>
              ) : (
                <>
                  <div className="inventory-table-container">
                    <table className="inventory-table">
                      <thead>
                        <tr>
                          <th>Variedad</th>
                          <th>Pedís</th>
                          <th>Disponible</th>
                          <th>Estado</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.stockRows.map((row) => (
                          <tr key={row.recipeId}>
                            <td>{row.recipeName}</td>
                            <td>{formatQuantity(row.requested)}</td>
                            <td>{formatQuantity(row.available)}</td>
                            <td>
                              {row.missing > 0 ? (
                                <span className="production-missing">
                                  Faltan {formatQuantity(row.missing)}
                                </span>
                              ) : (
                                <span className="production-enough">
                                  Alcanza
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="production-summary">
                    <div>
                      <span>Total a cobrar</span>
                      <strong>{moneyLabel(plan.totalAmount)}</strong>
                    </div>
                    <div>
                      <span>Costo estimado (FIFO)</span>
                      <strong>
                        {plan.estimatedCost === null
                          ? "—"
                          : moneyLabel(plan.estimatedCost)}
                      </strong>
                    </div>
                    <div>
                      <span>Ganancia estimada</span>
                      <strong>
                        {plan.estimatedGain === null
                          ? "—"
                          : moneyLabel(plan.estimatedGain)}
                      </strong>
                    </div>
                  </div>

                  <p className="table-note">
                    El costo estimado usa el costo real de cada producción
                    (FIFO). El costo y la ganancia definitivos se confirman al
                    guardar.
                  </p>
                </>
              )}
            </div>

            <div className="form-actions">
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setForm(emptySaleForm());
                  setFormError(null);
                  setSuccess(null);
                }}
                disabled={saving}
              >
                Limpiar
              </button>

              <button
                type="submit"
                className="primary-button"
                disabled={!canSubmit}
              >
                {saving ? "Registrando..." : "Registrar venta"}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="section-heading">
        <div>
          <h2>Historial de ventas</h2>
          <span>Las ventas más recientes aparecen primero.</span>
        </div>
      </div>

      <div className="production-card">
        <h3>Filtros</h3>

        <div className="ingredient-form">
          <div className="form-grid">
            <div>
              <label htmlFor="sale-filter-from">Desde</label>
              <input
                id="sale-filter-from"
                type="date"
                value={filters.from}
                onChange={(e) =>
                  setFilters({ ...filters, from: e.target.value })
                }
              />
            </div>

            <div>
              <label htmlFor="sale-filter-to">Hasta</label>
              <input
                id="sale-filter-to"
                type="date"
                value={filters.to}
                onChange={(e) =>
                  setFilters({ ...filters, to: e.target.value })
                }
              />
            </div>
          </div>

          {filterError && (
            <div className="form-error-banner" role="alert">
              {filterError}
            </div>
          )}

          <p className="table-note">
            Los filtros se aplican al cambiarlos. El rango de fechas usa días de
            Argentina.
          </p>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <h3>{sales.length}</h3>
          <small>Ventas mostradas</small>
        </div>

        <div className="stat-card">
          <h3>{moneyLabel(displayedTotalAmount)}</h3>
          <small>Total vendido</small>
        </div>

        <div className="stat-card">
          <h3>{moneyLabel(displayedTotalCost)}</h3>
          <small>Costo total</small>
        </div>

        <div className="stat-card">
          <h3>{moneyLabel(displayedTotalGain)}</h3>
          <small>Ganancia total</small>
        </div>
      </div>

      {historyLoading && sales.length === 0 && !historyError && (
        <div className="status-banner" role="status">
          Cargando el historial de ventas…
        </div>
      )}

      {historyError && (
        <div className="status-banner error" role="alert">
          <div>
            <strong>No pudimos cargar el historial de ventas.</strong>
            <p>{historyError}</p>
          </div>
          <button
            type="button"
            className="secondary-button"
            onClick={() => void loadHistory(filters)}
          >
            Reintentar
          </button>
        </div>
      )}

      {!historyLoading && !historyError && sales.length === 0 && (
        <div className="expiry-empty">
          <div className="expiry-empty-icon">🧾</div>
          <h3>Todavía no hay ventas</h3>
          <p>
            Cuando registres la primera venta, va a quedar guardada acá con su
            costo y su ganancia.
          </p>
        </div>
      )}

      {!historyError && sales.length > 0 && (
        <>
          <div className="inventory-table-container">
            <table className="inventory-table">
              <thead>
                <tr>
                  <th>Fecha y hora</th>
                  <th>Cliente</th>
                  <th>Pago</th>
                  <th>Canal</th>
                  <th>Total</th>
                  <th>Costo</th>
                  <th>Ganancia</th>
                  <th>Líneas</th>
                  <th>Detalle</th>
                </tr>
              </thead>

              <tbody>
                {sales.map((sale) => (
                  <tr key={sale.id}>
                    <td>{formatDateTimeSafe(sale.soldAt)}</td>
                    <td>{sale.customerName || "Sin cliente"}</td>
                    <td>{sale.paymentMethod || "—"}</td>
                    <td>{sale.channel || "—"}</td>
                    <td>{moneyLabel(sale.totalAmount)}</td>
                    <td>{moneyLabel(sale.totalCost)}</td>
                    <td>{moneyLabel(sale.gain)}</td>
                    <td>{sale.linesCount}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => openDetail(sale.id)}
                        aria-pressed={selectedSaleId === sale.id}
                      >
                        Ver detalle
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="table-note">
            Las ventas no se pueden editar ni anular: el costo y la ganancia
            quedan guardados como estaban al momento de vender.
          </p>
        </>
      )}

      {selectedSaleId !== null && (
        <div className="production-card">
          <div className="sales-line-header">
            <h3>
              Detalle de la venta{" "}
              {detail && detail.id !== null ? `#${detail.id}` : `#${selectedSaleId}`}
            </h3>

            <button
              type="button"
              className="secondary-button"
              onClick={closeDetail}
            >
              Cerrar detalle
            </button>
          </div>

          {detailLoading && !detail && (
            <div className="status-banner" role="status">
              Cargando el detalle de la venta…
            </div>
          )}

          {detailError && (
            <div className="status-banner error" role="alert">
              <div>
                <strong>No pudimos cargar el detalle de la venta.</strong>
                <p>{detailError}</p>
              </div>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void loadDetail(selectedSaleId)}
              >
                Reintentar
              </button>
            </div>
          )}

          {detail && !detailError && (
            <>
              <div className="production-summary">
                <div>
                  <span>Fecha y hora</span>
                  <strong>{formatDateTimeSafe(detail.soldAt)}</strong>
                </div>
                <div>
                  <span>Cliente</span>
                  <strong>{detail.customerName || "Sin cliente"}</strong>
                </div>
                <div>
                  <span>Forma de pago</span>
                  <strong>{detail.paymentMethod || "Sin especificar"}</strong>
                </div>
                <div>
                  <span>Canal</span>
                  <strong>{detail.channel || "Sin especificar"}</strong>
                </div>
                <div>
                  <span>Líneas</span>
                  <strong>{detail.lines.length}</strong>
                </div>
                <div>
                  <span>Notas</span>
                  <strong>{detail.notes || "—"}</strong>
                </div>
              </div>

              <h3>Líneas</h3>
              <div className="inventory-table-container">
                <table className="inventory-table">
                  <thead>
                    <tr>
                      <th>Línea</th>
                      <th>Tipo</th>
                      <th>Detalle</th>
                      <th>Cantidad</th>
                      <th>Precio unitario</th>
                      <th>Total</th>
                      <th>Costo</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lines.map((line, index) => (
                      <tr key={`${line.id ?? "line"}-${index}`}>
                        <td>{index + 1}</td>
                        <td>
                          {line.kind === "pack"
                            ? "Pack personalizado"
                            : "Vianda suelta"}
                        </td>
                        <td>{describeDetailLine(line)}</td>
                        <td>
                          {formatQuantity(line.quantity)}{" "}
                          {line.kind === "pack"
                            ? line.quantity === 1
                              ? "pack"
                              : "packs"
                            : line.quantity === 1
                              ? "vianda"
                              : "viandas"}
                        </td>
                        <td>{moneyLabel(line.unitPrice)}</td>
                        <td>{moneyLabel(line.totalPrice)}</td>
                        <td>{moneyLabel(line.totalCost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {detail.lines.some((line) => line.components.length > 0) && (
                <>
                  <h3>Composición y costos</h3>
                  <div className="inventory-table-container">
                    <table className="inventory-table">
                      <thead>
                        <tr>
                          <th>Línea</th>
                          <th>Variedad</th>
                          <th>Producción</th>
                          <th>Por unidad</th>
                          <th>Costo unitario</th>
                          <th>Costo</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.lines.flatMap((line, lineIndex) =>
                          line.components.map((component) => (
                            <tr
                              key={`${line.id ?? lineIndex}-${
                                component.productionId
                              }`}
                            >
                              <td>{lineIndex + 1}</td>
                              <td>{component.recipeName || "—"}</td>
                              <td>#{component.productionId}</td>
                              <td>
                                {formatQuantity(component.quantity)}{" "}
                                {line.kind === "pack"
                                  ? "por pack"
                                  : "por vianda"}
                              </td>
                              <td>{moneyLabel(component.unitCost)}</td>
                              <td>{moneyLabel(component.totalCost)}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              <div className="production-summary">
                <div>
                  <span>Total cobrado</span>
                  <strong>{moneyLabel(detail.totalAmount)}</strong>
                </div>
                <div>
                  <span>Costo total</span>
                  <strong>{moneyLabel(detail.totalCost)}</strong>
                </div>
                <div>
                  <span>Ganancia</span>
                  <strong>{moneyLabel(detail.gain)}</strong>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

export default SalesSection;
