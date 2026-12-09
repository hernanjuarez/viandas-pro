
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  LayoutDashboard,
  ChefHat,
  Package,
  ClipboardList,
  ShoppingCart,
  Trash2,
  Leaf,
  Search,
} from "lucide-react";

import {
  computeProductionCost,
  computeRecipeCost,
  inventoryValue,
  requiredIngredientQuantity,
  weightedAverageUnitCost,
  type AverageCostLot,
  type RecipeCostItem,
} from "./shared/costs";
import {
  allocateFifo,
  sumRemaining,
  sumRemainingAvailable,
  type FifoConsumption,
  type FifoStockEntry,
} from "./shared/fifo";
import {
  APP_TIME_ZONE,
  addDaysToDate,
  formatDateAr,
  formatDateTimeAr,
  todayInArgentina,
} from "./shared/dates";
import { formatMoney, multiplyMoney, sumMoney } from "./shared/money";
import {
  fromInventoryQuantity,
  getRecipeEntryUnit,
  getRecipeEntryUnitLabel,
  isIngredientUnit,
  roundQuantity,
  toInventoryQuantity,
  type IngredientUnit,
} from "./shared/units";

const menuItems = [
  { label: "Dashboard", icon: LayoutDashboard, available: true },
  { label: "Ingredientes", icon: Package, available: true },
  { label: "Recetas", icon: ChefHat, available: true },
  { label: "Producción", icon: ClipboardList, available: true },
  { label: "Ventas", icon: ShoppingCart, available: false },
  { label: "Descartes", icon: Trash2, available: true },
];

type PurchaseLot = {
  id: number;
  quantity: number;
  /** Cuánto queda del lote. La API lo devuelve desde la migración 0004. */
  remainingQuantity?: number;
  unitCost: number;
  supplier: string;
  purchaseDate: string;
  expirationDate: string;
};

type IngredientNutrition = {
  kcalPer100g: number;
  proteinGPer100g: number;
  carbsGPer100g: number;
  fatGPer100g: number;
};

type Ingredient = {
  id: number;
  name: string;
  category: string;
  unit: string;
  minStock: number;
  gramsPerUnit: number | null;
  gramsPerMl: number | null;
  nutrition: IngredientNutrition | null;
  active: boolean;
  lots: PurchaseLot[];
};
type RecipeIngredient = {
  ingredientId: number;
  quantity: number;
};

type Recipe = {
  id: number;
  name: string;
  description: string;
  portions: number;
  /** Baja lógica: las recetas inactivas se conservan para no perder historial. */
  active: boolean;
  /** Vida útil sugerida al producir. La define la receta, no esta pantalla. */
  defaultShelfLifeDays: number;
  ingredients: RecipeIngredient[];
  totalCost: number;
  costPerPortion: number;
  /**
   * La API lo calcula con el promedio del stock. Si algún ingrediente no tiene
   * compras, el costo no es confiable y no se debe mostrar como $0.
   */
  costCalculable: boolean;
};

type RecipeDetailIngredient = {
  ingredientId: number;
  ingredientName: string;
  unit: string;
  /** Cantidad en la unidad de inventario del ingrediente. */
  quantity: number;
  averageUnitCost: number;
  cost: number;
};

type RecipeDetail = {
  id: number;
  name: string;
  description: string;
  portions: number;
  active: boolean;
  defaultShelfLifeDays: number;
  ingredients: RecipeDetailIngredient[];
  totalCost: number;
  costPerPortion: number;
  costCalculable: boolean;
};

/** Producción registrada (GET/POST /api/productions). */
type Production = {
  id: number;
  recipeId: number;
  recipeName: string;
  portions: number;
  remainingPortions: number;
  /** Timestamp ISO 8601 UTC. */
  producedAt: string;
  /** Fecha local de vencimiento, `YYYY-MM-DD`. */
  expirationDate: string;
  totalCost: number;
  costPerPortion: number;
  notes: string | null;
};

/** Porciones vendibles de una producción (GET /api/viandas). */
type ViandaStock = {
  id: number;
  recipeId: number;
  recipeName: string;
  remainingPortions: number;
  producedAt: string;
  expirationDate: string;
  costPerPortion: number;
};

/**
 * Vianda que se puede descartar: el mismo stock de `GET /api/viandas` pero con
 * vencidas incluidas (`?includeExpired=true`) y la marca `expired` que agrega la
 * API. Producción sigue usando `ViandaStock` sin el flag.
 */
type DiscardableVianda = ViandaStock & { expired: boolean };

/** Fila del historial de descartes (GET /api/discards). */
type Discard = {
  id: number;
  itemType: "vianda" | "ingredient";
  productionId: number | null;
  recipeId: number | null;
  recipeName: string | null;
  ingredientId: number | null;
  ingredientName: string | null;
  /** Unidad del ingrediente; `null` en los descartes de vianda. */
  unit: string | null;
  lotId: number | null;
  quantity: number;
  unitCost: number;
  totalLoss: number;
  reason: string;
  /** Timestamp ISO 8601 UTC. */
  discardedAt: string;
  notes: string | null;
};

/** Tipo de descarte en el formulario. La API usa "ingredient". */
type DiscardType = "vianda" | "ingredient";

type DiscardFormState = {
  itemType: DiscardType;
  productionId: string;
  ingredientId: string;
  lotId: string;
  quantity: string;
  /** Motivo elegido; "Otro" habilita el detalle libre. */
  reason: string;
  customReason: string;
  /** Valor de un `<input type="datetime-local">`: `YYYY-MM-DDTHH:mm`. */
  discardedAt: string;
  notes: string;
};

/** Filtros del historial. `itemType` vacío significa "todos". */
type DiscardFilters = {
  itemType: "" | DiscardType;
  from: string;
  to: string;
};

/** Motivos sugeridos (§4.5). "Otro" pide el detalle en texto libre. */
const DISCARD_REASONS = [
  "Vencido",
  "Roto/dañado",
  "Error de producción",
  "Sobrante",
  "Otro",
] as const;

const DISCARD_OTHER_REASON = "Otro";

/** Datos que devuelve el backend cuando falta stock de uno o más ingredientes. */
type StockShortageDetail = {
  ingredientId: number;
  ingredientName: string;
  required: number;
  available: number;
  missing: number;
};

type ProductionFormState = {
  recipeId: string;
  portions: string;
  /** Valor de un `<input type="datetime-local">`: `YYYY-MM-DDTHH:mm`. */
  producedAt: string;
  shelfLifeDays: string;
  notes: string;
};

type ProductionPreviewRow = {
  ingredientId: number;
  name: string;
  unit: string;
  required: number;
  available: number;
  missing: number;
  inactive: boolean;
  tooSmall: boolean;
  unknownIngredient: boolean;
};

type ProductionPreview = {
  recipe: Recipe;
  portions: number;
  shelfLifeDays: number;
  /** Fecha `YYYY-MM-DD` estimada en el cliente; la real la define el backend. */
  expirationDate: string | null;
  rows: ProductionPreviewRow[];
  shortages: ProductionPreviewRow[];
  inactiveIngredients: string[];
  hasIssues: boolean;
  /** Costo FIFO estimado; `null` si no se puede calcular con los datos actuales. */
  cost: { totalCost: number; costPerPortion: number } | null;
};

/** Cantidad legible en es-AR: hasta 3 decimales, sin ceros de más. */
const formatQuantity = (value: number) =>
  value.toLocaleString("es-AR", { maximumFractionDigits: 3 });
/**
 * Unidad de inventario del ingrediente, o null si el dato guardado no es una
 * unidad conocida. Evita propagar unidades inválidas a la conversión.
 */
const resolveIngredientUnit = (
  ingredient: Ingredient
): IngredientUnit | null =>
  isIngredientUnit(ingredient.unit) ? ingredient.unit : null;

/**
 * Lo que queda del lote. Antes de la migración 0004 la API no devolvía este
 * dato, así que se usa la cantidad comprada como respaldo.
 */
const getRemaining = (lot: PurchaseLot) =>
  lot.remainingQuantity ?? lot.quantity;

const toStockEntries = (ingredient: Ingredient): FifoStockEntry[] =>
  ingredient.lots.map((lot) => ({
    refId: lot.id,
    remaining: getRemaining(lot),
    unitCost: lot.unitCost,
    sortDate: lot.purchaseDate,
    expirationDate: lot.expirationDate || null,
  }));

const toCostLots = (ingredient: Ingredient): AverageCostLot[] =>
  ingredient.lots.map((lot) => ({
    remaining: getRemaining(lot),
    unitCost: lot.unitCost,
  }));

/**
 * Valor para un `<input type="datetime-local">` con la fecha y hora actuales en
 * Argentina. El backend interpreta un valor sin zona como hora argentina.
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

const emptyProductionForm = (): ProductionFormState => ({
  recipeId: "",
  portions: "",
  producedAt: nowInArgentinaForInput(),
  shelfLifeDays: "",
  notes: "",
});

/**
 * Formulario de descarte. Al guardar se mantiene el tipo elegido porque lo
 * habitual es descartar varias cosas del mismo tipo seguidas.
 */
const emptyDiscardForm = (itemType: DiscardType = "vianda"): DiscardFormState => ({
  itemType,
  productionId: "",
  ingredientId: "",
  lotId: "",
  quantity: "",
  reason: "",
  customReason: "",
  discardedAt: nowInArgentinaForInput(),
  notes: "",
});

/** Fecha y hora del input mostrada como "08/12/2026 14:35". */
const formatProductionInput = (value: string): string => {
  const [datePart, timePart = ""] = value.split("T");
  const [year, month, day] = datePart.split("-");

  if (!year || !month || !day) return value;

  return `${day}/${month}/${year} ${timePart}`.trim();
};

/** Fecha y hora legible a partir de un timestamp ISO UTC. */
const formatProductionDateTime = (iso: string): string => {
  try {
    return formatDateTimeAr(iso);
  } catch {
    return iso;
  }
};

/** Fecha legible `YYYY-MM-DD`; si el dato viene mal, no rompe la pantalla. */
const formatProductionDate = (date: string): string => {
  try {
    return formatDateAr(date);
  } catch {
    return date;
  }
};

/** Suma días sin romper la vista previa si la fecha del input todavía no es válida. */
const safeAddDays = (date: string, days: number): string | null => {
  try {
    return addDaysToDate(date, days);
  } catch {
    return null;
  }
};

/** Valida los faltantes que devuelve el backend antes de mostrarlos. */
const toStockShortageDetails = (value: unknown): StockShortageDetail[] => {
  if (!Array.isArray(value)) return [];

  const details: StockShortageDetail[] = [];

  for (const item of value) {
    if (item === null || typeof item !== "object") continue;

    const raw = item as Record<string, unknown>;
    const ingredientId = Number(raw.ingredientId);
    const required = Number(raw.required);
    const available = Number(raw.available);
    const missing = Number(raw.missing);
    const ingredientName =
      typeof raw.ingredientName === "string" ? raw.ingredientName : "";

    if (
      !Number.isFinite(ingredientId) ||
      !Number.isFinite(required) ||
      !Number.isFinite(available) ||
      !Number.isFinite(missing)
    ) {
      continue;
    }

    details.push({
      ingredientId,
      ingredientName,
      required,
      available,
      missing,
    });
  }

  return details;
};

/** Lee el error del backend en español y, si vienen, los faltantes de stock. */
const readErrorBody = async (
  response: Response,
  fallback: string
): Promise<{ message: string; details: StockShortageDetail[] }> => {
  try {
    const data = (await response.json()) as { error?: unknown; details?: unknown };
    const message =
      typeof data.error === "string" && data.error.trim() !== ""
        ? data.error
        : fallback;

    return { message, details: toStockShortageDetails(data.details) };
  } catch {
    return { message: fallback, details: [] };
  }
};

/**
 * Error del alta de descarte. Los `details` de descarte son un objeto con
 * `requested/available/missing` (no una lista de faltantes como en producción),
 * así que se resume en una frase con la unidad elegida. El stock que informa el
 * servidor es el real al momento de guardar.
 */
const readDiscardErrorBody = async (
  response: Response,
  fallback: string,
  unitLabel: string
): Promise<{ message: string; detailsText: string }> => {
  try {
    const data = (await response.json()) as {
      error?: unknown;
      details?: unknown;
    };
    const message =
      typeof data.error === "string" && data.error.trim() !== ""
        ? data.error
        : fallback;

    let detailsText = "";

    if (
      data.details !== null &&
      typeof data.details === "object" &&
      !Array.isArray(data.details)
    ) {
      const details = data.details as Record<string, unknown>;
      const requested = Number(details.requested);
      const available = Number(details.available);
      const missing = Number(details.missing);

      if (
        Number.isFinite(requested) &&
        Number.isFinite(available) &&
        Number.isFinite(missing)
      ) {
        const unit = unitLabel ? ` ${unitLabel}` : "";

        detailsText = ` Pediste ${formatQuantity(requested)}${unit}, hay ${formatQuantity(available)}${unit} y faltan ${formatQuantity(missing)}${unit}.`;
      }
    }

    return { message, detailsText };
  } catch {
    return { message: fallback, detailsText: "" };
  }
};

const emptyForm = {
  name: "",
  category: "",
  quantity: "",
  unit: "kg",
  totalCost: "",
  supplier: "",
  purchaseDate: todayInArgentina(),
  expirationDate: "",
  minStock: "",
  gramsPerUnit: "",
  kcalPer100g: "",
  proteinGPer100g: "",
  carbsGPer100g: "",
  fatGPer100g: "",
};

/**
 * Formulario de edición: solo datos maestros + nutrición. La compra inicial no
 * se edita acá (los lotes son historial) y `gramsPerMl` se conserva aunque no
 * se muestre como campo.
 */
const emptyEditForm = {
  name: "",
  category: "",
  unit: "kg",
  minStock: "",
  gramsPerUnit: "",
  gramsPerMl: "",
  kcalPer100g: "",
  proteinGPer100g: "",
  carbsGPer100g: "",
  fatGPer100g: "",
};
function App() {
  const [ingredients, setIngredients] = useState<Ingredient[]>([]);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showRecipeForm, setShowRecipeForm] = useState(false);

  const [recipeData, setRecipeData] = useState({
    name: "",
    description: "",
    portions: 1,
    ingredients: [] as RecipeIngredient[],
  });
  const [selectedRecipeIngredientId, setSelectedRecipeIngredientId] =
    useState("");
  const [selectedIngredient, setSelectedIngredient] =
    useState<Ingredient | null>(null);

  // Formulario de receta: alta (editingRecipeId === null) o edición completa.
  const [editingRecipeId, setEditingRecipeId] = useState<number | null>(null);
  const [recipeFormError, setRecipeFormError] = useState<string | null>(null);
  const [savingRecipe, setSavingRecipe] = useState(false);

  // Detalle de receta: se carga aparte porque el listado no trae nombres ni
  // costos por ingrediente.
  const [selectedRecipeId, setSelectedRecipeId] = useState<number | null>(null);
  const [recipeDetail, setRecipeDetail] = useState<RecipeDetail | null>(null);
  const [recipeDetailLoading, setRecipeDetailLoading] = useState(false);
  const [recipeDetailError, setRecipeDetailError] = useState<string | null>(
    null
  );
  const [recipeActionError, setRecipeActionError] = useState<string | null>(
    null
  );
  const [deactivatingRecipe, setDeactivatingRecipe] = useState(false);
  const [reactivatingRecipe, setReactivatingRecipe] = useState(false);
  const recipeDetailRequestRef = useRef(0);

  // Producción: historial, stock vendible y formulario de alta.
  const [productions, setProductions] = useState<Production[]>([]);
  const [viandas, setViandas] = useState<ViandaStock[]>([]);
  const [productionsLoading, setProductionsLoading] = useState(false);
  const [viandasLoading, setViandasLoading] = useState(false);
  const [productionsError, setProductionsError] = useState<string | null>(null);
  const [viandasError, setViandasError] = useState<string | null>(null);
  const [productionForm, setProductionForm] = useState<ProductionFormState>(
    emptyProductionForm
  );
  const [productionFormError, setProductionFormError] = useState<string | null>(
    null
  );
  const [productionSuccess, setProductionSuccess] = useState<string | null>(
    null
  );
  const [savingProduction, setSavingProduction] = useState(false);
  // Evita un segundo envío antes de que React deshabilite el botón.
  const productionSubmitRef = useRef(false);

  // Descartes (E5.5): historial con filtros y stock descartable (vencidos incluidos).
  const [discards, setDiscards] = useState<Discard[]>([]);
  const [discardsLoading, setDiscardsLoading] = useState(false);
  const [discardsError, setDiscardsError] = useState<string | null>(null);
  const [discardFilters, setDiscardFilters] = useState<DiscardFilters>({
    itemType: "",
    from: "",
    to: "",
  });
  const [discardFilterError, setDiscardFilterError] = useState<string | null>(
    null
  );
  const [discardableViandas, setDiscardableViandas] = useState<
    DiscardableVianda[]
  >([]);
  const [discardableViandasLoading, setDiscardableViandasLoading] =
    useState(false);
  const [discardableViandasError, setDiscardableViandasError] = useState<
    string | null
  >(null);
  const [discardForm, setDiscardForm] = useState<DiscardFormState>(
    emptyDiscardForm
  );
  const [discardFormError, setDiscardFormError] = useState<string | null>(null);
  const [discardSuccess, setDiscardSuccess] = useState<string | null>(null);
  const [savingDiscard, setSavingDiscard] = useState(false);
  // Mismo cuidado que Producción: el botón se deshabilita después de React.
  const discardSubmitRef = useRef(false);
  // Una respuesta vieja de filtros no debe pisar la del filtro actual.
  const discardRequestRef = useRef(0);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);

    try {
      const [ingredientsResponse, recipesResponse] = await Promise.all([
        fetch("/api/ingredients"),
        fetch("/api/recipes"),
      ]);

      if (!ingredientsResponse.ok) {
        throw new Error("No se pudieron cargar los ingredientes.");
      }

      if (!recipesResponse.ok) {
        throw new Error("No se pudieron cargar las recetas.");
      }

      const [ingredientsData, recipesData] = await Promise.all([
        ingredientsResponse.json() as Promise<Ingredient[]>,
        recipesResponse.json() as Promise<Recipe[]>,
      ]);

      setIngredients(ingredientsData);
      setRecipes(recipesData);
    } catch (error) {
      console.error("Error al cargar los datos:", error);
      setLoadError(
        error instanceof Error
          ? error.message
          : "Ocurrió un error inesperado al cargar los datos."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  /** Recarga el listado y devuelve los datos ya normalizados por la API. */
  const reloadIngredients = useCallback(async (): Promise<Ingredient[]> => {
    const response = await fetch("/api/ingredients");

    if (!response.ok) {
      throw new Error("No se pudo actualizar la lista.");
    }

    const data = (await response.json()) as Ingredient[];
    setIngredients(data);

    return data;
  }, []);

  /** Recarga el listado de recetas con sus costos calculados por la API. */
  const reloadRecipes = useCallback(async (): Promise<Recipe[]> => {
    const response = await fetch("/api/recipes");

    if (!response.ok) {
      throw new Error("No se pudo actualizar la lista de recetas.");
    }

    const data = (await response.json()) as Recipe[];
    setRecipes(data);

    return data;
  }, []);

  /** Historial de producciones, de la más reciente a la más antigua. */
  const loadProductions = useCallback(async () => {
    setProductionsLoading(true);
    setProductionsError(null);

    try {
      const response = await fetch("/api/productions");

      if (!response.ok) {
        const { message } = await readErrorBody(
          response,
          "No se pudo cargar el historial de producciones."
        );
        throw new Error(message);
      }

      setProductions((await response.json()) as Production[]);
    } catch (error) {
      setProductionsError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el historial de producciones."
      );
    } finally {
      setProductionsLoading(false);
    }
  }, []);

  /** Stock vendible: porciones restantes de producciones no vencidas. */
  const loadViandas = useCallback(async () => {
    setViandasLoading(true);
    setViandasError(null);

    try {
      const response = await fetch("/api/viandas");

      if (!response.ok) {
        const { message } = await readErrorBody(
          response,
          "No se pudo cargar el stock de viandas."
        );
        throw new Error(message);
      }

      setViandas((await response.json()) as ViandaStock[]);
    } catch (error) {
      setViandasError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el stock de viandas."
      );
    } finally {
      setViandasLoading(false);
    }
  }, []);

  /**
   * Historial de descartes, del más reciente al más antiguo. Los filtros viajan
   * en la URL y el backend los valida igual. Se ignora una respuesta que llegue
   * después de otro cambio de filtros.
   */
  const loadDiscards = useCallback(async (filters: DiscardFilters) => {
    const requestId = discardRequestRef.current + 1;
    discardRequestRef.current = requestId;

    setDiscardsLoading(true);
    setDiscardsError(null);

    try {
      const params = new URLSearchParams();

      if (filters.itemType !== "") {
        params.set("itemType", filters.itemType);
      }
      if (filters.from !== "") {
        params.set("from", filters.from);
      }
      if (filters.to !== "") {
        params.set("to", filters.to);
      }

      const query = params.toString();
      const response = await fetch(
        query === "" ? "/api/discards" : `/api/discards?${query}`
      );

      if (!response.ok) {
        const { message } = await readErrorBody(
          response,
          "No se pudo cargar el historial de descartes."
        );
        throw new Error(message);
      }

      const data = (await response.json()) as Discard[];

      if (discardRequestRef.current !== requestId) return;

      setDiscards(data);
    } catch (error) {
      if (discardRequestRef.current !== requestId) return;

      setDiscardsError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el historial de descartes."
      );
    } finally {
      if (discardRequestRef.current === requestId) {
        setDiscardsLoading(false);
      }
    }
  }, []);

  /**
   * Viandas que se pueden descartar: incluye las vencidas, que no aparecen en
   * el stock vendible. La API las marca con `expired`.
   */
  const loadDiscardableViandas = useCallback(async () => {
    setDiscardableViandasLoading(true);
    setDiscardableViandasError(null);

    try {
      const response = await fetch("/api/viandas?includeExpired=true");

      if (!response.ok) {
        const { message } = await readErrorBody(
          response,
          "No se pudo cargar el stock disponible para descartar."
        );
        throw new Error(message);
      }

      setDiscardableViandas((await response.json()) as DiscardableVianda[]);
    } catch (error) {
      setDiscardableViandasError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el stock disponible para descartar."
      );
    } finally {
      setDiscardableViandasLoading(false);
    }
  }, []);

  /**
   * Carga el detalle de una receta. Se guarda el número de pedido para que una
   * respuesta vieja no pise el detalle de la receta que se abrió después.
   */
  const loadRecipeDetail = useCallback(async (recipeId: number) => {
    const requestId = recipeDetailRequestRef.current + 1;
    recipeDetailRequestRef.current = requestId;

    setRecipeDetailLoading(true);
    setRecipeDetailError(null);

    try {
      const response = await fetch(`/api/recipes/${recipeId}`);

      if (!response.ok) {
        const errorData = (await response
          .json()
          .catch(() => null)) as { error?: string } | null;
        throw new Error(
          errorData?.error || "No se pudo cargar el detalle de la receta."
        );
      }

      const data = (await response.json()) as RecipeDetail;

      if (recipeDetailRequestRef.current !== requestId) return;

      setRecipeDetail(data);
    } catch (error) {
      if (recipeDetailRequestRef.current !== requestId) return;

      setRecipeDetail(null);
      setRecipeDetailError(
        error instanceof Error
          ? error.message
          : "No se pudo cargar el detalle de la receta."
      );
    } finally {
      if (recipeDetailRequestRef.current === requestId) {
        setRecipeDetailLoading(false);
      }
    }
  }, []);

  const [ingredientSearch, setIngredientSearch] = useState("");
  const [showIngredientForm, setShowIngredientForm] = useState(false);
  const [showPurchaseForm, setShowPurchaseForm] = useState(false);
  const [purchaseData, setPurchaseData] = useState({
  ingredientId: "",
  quantity: "",
  totalCost: "",
  supplier: "",
  purchaseDate: todayInArgentina(),
  expirationDate: "",
});
  const [activeSection, setActiveSection] = useState("Dashboard");

  // Al entrar a Producción se refresca el stock y el historial. También se
  // recargan los ingredientes porque el stock pudo cambiar en otra pantalla.
  useEffect(() => {
    if (activeSection !== "Producción") return;

    void loadProductions();
    void loadViandas();
    void reloadIngredients().catch(() => {
      // Si falla, el stock que ya está en pantalla sigue sirviendo de referencia.
    });
    void reloadRecipes().catch(() => {
      // Si falla, se sigue usando el listado de recetas ya cargado.
    });
  }, [
    activeSection,
    loadProductions,
    loadViandas,
    reloadIngredients,
    reloadRecipes,
  ]);

  // Al entrar a Descartes se recargan los ingredientes (el stock pudo cambiar
  // en otra pantalla) y las viandas descartables, que incluyen las vencidas.
  useEffect(() => {
    if (activeSection !== "Descartes") return;

    void loadDiscardableViandas();
    void reloadIngredients().catch(() => {
      // Si falla, el stock ya cargado sigue sirviendo de referencia.
    });
  }, [activeSection, loadDiscardableViandas, reloadIngredients]);

  // El historial se recarga al entrar a la sección y cada vez que cambian los
  // filtros. Un rango invertido se avisa en pantalla y no se envía al backend.
  useEffect(() => {
    if (activeSection !== "Descartes") return;

    if (
      discardFilters.from !== "" &&
      discardFilters.to !== "" &&
      discardFilters.from > discardFilters.to
    ) {
      setDiscardFilterError(
        "La fecha desde no puede ser posterior a la fecha hasta."
      );
      return;
    }

    setDiscardFilterError(null);
    void loadDiscards(discardFilters);
  }, [activeSection, discardFilters, loadDiscards]);

  const [formData, setFormData] = useState(emptyForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingIngredient, setEditingIngredient] =
    useState<Ingredient | null>(null);
  const [editForm, setEditForm] = useState(emptyEditForm);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [reactivating, setReactivating] = useState(false);

  // Stock físico: todo lo que queda en los lotes, incluidos los vencidos.
  // La lógica de sumas y promedios vive en src/shared/.
  const getStock = (ingredient: Ingredient) =>
    sumRemaining(toStockEntries(ingredient));

  // Costo promedio ponderado de lo que queda en stock (src/shared/costs.ts).
  const getAverageCost = (ingredient: Ingredient) =>
    weightedAverageUnitCost(toCostLots(ingredient));

  /**
   * Estado de un vencimiento. "Hoy" se calcula SIEMPRE en la zona horaria de
   * Argentina (D4 / §4.7): usar la hora local del navegador adelantaba o
   * atrasaba los vencimientos según dónde estuviera la persona.
   */
  const getExpirationStatus = (expirationDate: string) => {
    if (!expirationDate) return "Sin vencimiento";

    const todayString = todayInArgentina();
    // Las dos fechas se comparan a medianoche UTC para que el cálculo no
    // dependa del huso del navegador ni de los cambios de horario.
    const todayDate = Date.parse(`${todayString}T00:00:00Z`);
    const expiration = Date.parse(`${expirationDate}T00:00:00Z`);

    if (Number.isNaN(expiration)) return "Sin vencimiento";

    const daysRemaining = Math.round(
      (expiration - todayDate) / 86400000
    );

    if (daysRemaining < 0) return "Vencido";
    if (daysRemaining <= 7) return "Por vencer";

    return "Vigente";
  };

  /** Clase visual de la píldora de vencimiento, reutilizando los estilos de stock. */
  const getExpirationStatusClass = (status: string) => {
    if (status === "Vencido") return "expired";
    if (status === "Por vencer") return "warning";
    if (status === "Vigente") return "available";

    return "";
  };

  const getExpirationStock = (ingredient: Ingredient, status: string) => {
    return ingredient.lots.reduce((total, lot) => {
      return getExpirationStatus(lot.expirationDate) === status
        ? total + getRemaining(lot)
        : total;
    }, 0);
  };

  const getLatestSupplier = (ingredient: Ingredient) =>
    ingredient.lots[ingredient.lots.length - 1]?.supplier || "";

  const isIngredientUsedInRecipe = (ingredientId: number) =>
    recipes.some((recipe) =>
      recipe.ingredients.some((item) => item.ingredientId === ingredientId)
    );

  // La unidad es inmutable si hay compras o recetas: mismo criterio que la API.
  const canChangeIngredientUnit = (ingredient: Ingredient) =>
    ingredient.lots.length === 0 &&
    !isIngredientUsedInRecipe(ingredient.id);

  const activeIngredients = ingredients.filter(
    (ingredient) => ingredient.active
  );

  const availableRecipeIngredients = activeIngredients.filter(
    (ingredient) =>
      !recipeData.ingredients.some(
        (item) => item.ingredientId === ingredient.id
      )
  );

  const filteredIngredients = ingredients.filter((ingredient) =>
    ingredient.name.toLowerCase().includes(ingredientSearch.toLowerCase())
  );

  const lowStockCount = ingredients.filter((ingredient) => {
  if (!ingredient.active) return false;

  const stock = getStock(ingredient);
  const expiredStock = getExpirationStock(ingredient, "Vencido");
  const availableStock = stock - expiredStock;

  return availableStock <= ingredient.minStock;
}).length;

  const totalInventoryValue = sumMoney(
    ingredients.map((ingredient) => inventoryValue(toCostLots(ingredient)))
  );

    const handleSaveIngredient = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError(null);

    const quantity = Number(formData.quantity);
    const totalCost = Number(formData.totalCost);
    const minStock = Number(formData.minStock);

    if (
      !formData.name.trim() ||
      !formData.category ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(totalCost) ||
      totalCost < 0 ||
      !Number.isFinite(minStock) ||
      minStock < 0
    ) {
      setFormError("Revisá los datos del ingrediente y de la compra.");
      return;
    }

    // Nutrición obligatoria al crear (el backend la exige). Se validan los
    // cuatro campos como texto para no confundir vacío con 0: `Number("")`
    // devuelve 0 y guardaría ceros que el usuario nunca cargó.
    const nutritionInputs = [
      formData.kcalPer100g,
      formData.proteinGPer100g,
      formData.carbsGPer100g,
      formData.fatGPer100g,
    ];

    if (nutritionInputs.some((value) => value.trim() === "")) {
      setFormError(
        "Completá los cuatro valores nutricionales por 100 g (pueden ser 0)."
      );
      return;
    }

    const nutrition = {
      kcalPer100g: Number(formData.kcalPer100g),
      proteinGPer100g: Number(formData.proteinGPer100g),
      carbsGPer100g: Number(formData.carbsGPer100g),
      fatGPer100g: Number(formData.fatGPer100g),
    };

    if (
      Object.values(nutrition).some(
        (value) => !Number.isFinite(value) || value < 0
      )
    ) {
      setFormError(
        "Los valores nutricionales deben ser números mayores o iguales a cero."
      );
      return;
    }

    try {
      const response = await fetch("/api/ingredients", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
  name: formData.name.trim(),
  category: formData.category,
  quantity,
  unit: formData.unit,
  totalCost,
  supplier: formData.supplier.trim(),
  purchaseDate: formData.purchaseDate,
  expirationDate: formData.expirationDate,
  minStock,
  nutrition,
  gramsPerUnit:
    formData.unit === "unidades" && formData.gramsPerUnit !== ""
      ? Number(formData.gramsPerUnit)
      : null,
}),
      });

      if (!response.ok) {
        const errorData = await response.json() as { error?: string };
        throw new Error(errorData.error || "No se pudo guardar el ingrediente.");
      }

      const updatedResponse = await fetch("/api/ingredients");

      if (!updatedResponse.ok) {
        throw new Error("No se pudo actualizar la lista.");
      }

      const updatedIngredients: Ingredient[] = await updatedResponse.json();
      setIngredients(updatedIngredients);

      setFormData({
        ...emptyForm,
        purchaseDate: todayInArgentina(),
      });

      setShowIngredientForm(false);
    } catch (error) {
      console.error("Error al guardar:", error);
      setFormError(
        error instanceof Error ? error.message : "Ocurrió un error al guardar."
      );
    }
  };

  const openEditIngredient = (ingredient: Ingredient) => {
    setEditForm({
      name: ingredient.name,
      category: ingredient.category,
      unit: ingredient.unit,
      minStock: String(ingredient.minStock),
      gramsPerUnit:
        ingredient.gramsPerUnit === null ? "" : String(ingredient.gramsPerUnit),
      gramsPerMl:
        ingredient.gramsPerMl === null ? "" : String(ingredient.gramsPerMl),
      kcalPer100g:
        ingredient.nutrition === null
          ? ""
          : String(ingredient.nutrition.kcalPer100g),
      proteinGPer100g:
        ingredient.nutrition === null
          ? ""
          : String(ingredient.nutrition.proteinGPer100g),
      carbsGPer100g:
        ingredient.nutrition === null
          ? ""
          : String(ingredient.nutrition.carbsGPer100g),
      fatGPer100g:
        ingredient.nutrition === null
          ? ""
          : String(ingredient.nutrition.fatGPer100g),
    });
    setEditError(null);
    setEditingIngredient(ingredient);
  };

  const handleUpdateIngredient = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (!editingIngredient) return;

    const name = editForm.name.trim();
    const minStock = Number(editForm.minStock);
    const gramsPerUnit =
      editForm.gramsPerUnit === "" ? null : Number(editForm.gramsPerUnit);
    const gramsPerMl =
      editForm.gramsPerMl === "" ? null : Number(editForm.gramsPerMl);

    if (!name || !editForm.category) {
      setEditError("Completá el nombre y la categoría del ingrediente.");
      return;
    }

    if (!Number.isFinite(minStock) || minStock < 0) {
      setEditError("El stock mínimo debe ser un número mayor o igual a cero.");
      return;
    }

    if (
      gramsPerUnit !== null &&
      (!Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0)
    ) {
      setEditError("El peso por unidad debe ser mayor que cero.");
      return;
    }

    if (
      gramsPerMl !== null &&
      (!Number.isFinite(gramsPerMl) || gramsPerMl <= 0)
    ) {
      setEditError("La densidad debe ser mayor que cero.");
      return;
    }

    const nutritionInputs = [
      editForm.kcalPer100g,
      editForm.proteinGPer100g,
      editForm.carbsGPer100g,
      editForm.fatGPer100g,
    ];

    if (nutritionInputs.some((value) => value.trim() === "")) {
      setEditError(
        "Completá los cuatro valores nutricionales por 100 g (pueden ser 0)."
      );
      return;
    }

    const nutrition = {
      kcalPer100g: Number(editForm.kcalPer100g),
      proteinGPer100g: Number(editForm.proteinGPer100g),
      carbsGPer100g: Number(editForm.carbsGPer100g),
      fatGPer100g: Number(editForm.fatGPer100g),
    };

    if (
      Object.values(nutrition).some(
        (value) => !Number.isFinite(value) || value < 0
      )
    ) {
      setEditError(
        "Los valores nutricionales deben ser números mayores o iguales a cero."
      );
      return;
    }

    setSavingEdit(true);
    setEditError(null);

    try {
      const response = await fetch(
        `/api/ingredients/${editingIngredient.id}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name,
            category: editForm.category,
            unit: editForm.unit,
            minStock,
            gramsPerUnit,
            gramsPerMl,
            nutrition,
          }),
        }
      );

      if (!response.ok) {
        const errorData = (await response.json()) as { error?: string };
        throw new Error(
          errorData.error || "No se pudo actualizar el ingrediente."
        );
      }

      const refreshed = await reloadIngredients();
      const updated =
        refreshed.find(
          (ingredient) => ingredient.id === editingIngredient.id
        ) ?? null;

      setSelectedIngredient(updated);
      setEditingIngredient(null);
    } catch (error) {
      setEditError(
        error instanceof Error
          ? error.message
          : "No se pudo actualizar el ingrediente."
      );
    } finally {
      setSavingEdit(false);
    }
  };

  const handleReactivateIngredient = async () => {
    if (!selectedIngredient || selectedIngredient.active) return;

    const ingredientId = selectedIngredient.id;
    setReactivating(true);

    try {
      const response = await fetch(`/api/ingredients/${ingredientId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // Reactivación mínima: el backend conserva lotes, nutrición y costos.
        body: JSON.stringify({ active: true }),
      });

      if (!response.ok) {
        const errorData = (await response.json()) as { error?: string };
        throw new Error(
          errorData.error || "No se pudo reactivar el ingrediente."
        );
      }

      const refreshed = await reloadIngredients();
      setSelectedIngredient(
        refreshed.find((ingredient) => ingredient.id === ingredientId) ?? null
      );
    } catch (error) {
      alert(
        error instanceof Error
          ? error.message
          : "No se pudo reactivar el ingrediente."
      );
    } finally {
      setReactivating(false);
    }
  };

const handleSavePurchase = async (e: FormEvent<HTMLFormElement>) => {
  e.preventDefault();

  const quantity = Number(purchaseData.quantity);
  const totalCost = Number(purchaseData.totalCost);
  const ingredientId = Number(purchaseData.ingredientId);

  if (
    !ingredientId ||
    quantity <= 0 ||
    totalCost < 0 ||
    !purchaseData.purchaseDate
  ) {
    alert("Revisá los datos de la compra.");
    return;
  }

  const ingredient = ingredients.find(
    (item) => item.id === ingredientId
  );

  if (!ingredient) {
    alert("No se encontró el ingrediente seleccionado.");
    return;
  }

  if (!ingredient.active) {
    alert(
      "El ingrediente está desactivado. Reactivalo antes de registrar una compra."
    );
    return;
  }

  const confirmed = window.confirm(
    `Vas a registrar esta compra:\n\n` +
    `Ingrediente: ${ingredient.name}\n` +
    `Cantidad: ${quantity} ${ingredient.unit}\n` +
    `Costo total: $${totalCost.toLocaleString("es-AR")}\n\n` +
    `¿Confirmás que la cantidad y la unidad son correctas?`
  );

  if (!confirmed) return;

  try {
    const response = await fetch("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ingredientId,
        quantity,
        totalCost,
        supplier: purchaseData.supplier.trim(),
        purchaseDate: purchaseData.purchaseDate,
        expirationDate: purchaseData.expirationDate,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json() as { error?: string };
      throw new Error(errorData.error || "No se pudo registrar la compra.");
    }

    const updatedResponse = await fetch("/api/ingredients");

    if (!updatedResponse.ok) {
      throw new Error("No se pudo actualizar la lista.");
    }

    const updatedIngredients: Ingredient[] = await updatedResponse.json();
    setIngredients(updatedIngredients);

    setPurchaseData({
      ingredientId: "",
      quantity: "",
      totalCost: "",
      supplier: "",
      purchaseDate: todayInArgentina(),
      expirationDate: "",
    });

    setShowPurchaseForm(false);
    alert("Compra registrada correctamente.");
  } catch (error) {
    console.error("Error al registrar la compra:", error);
    alert(error instanceof Error ? error.message : "Ocurrió un error.");
  }
};

  const openRecipeDetail = (recipeId: number) => {
    setSelectedRecipeId(recipeId);
    setRecipeDetail(null);
    setRecipeActionError(null);
    void loadRecipeDetail(recipeId);
  };

  const closeRecipeDetail = () => {
    // Invalida cualquier respuesta en camino para que no reabra el detalle.
    recipeDetailRequestRef.current += 1;
    setSelectedRecipeId(null);
    setRecipeDetail(null);
    setRecipeDetailError(null);
    setRecipeActionError(null);
    setRecipeDetailLoading(false);
  };

  const openNewRecipeForm = () => {
    setEditingRecipeId(null);
    setRecipeData({
      name: "",
      description: "",
      portions: 1,
      ingredients: [],
    });
    setSelectedRecipeIngredientId("");
    setRecipeFormError(null);
    setShowRecipeForm(true);
  };

  /**
   * Precarga el formulario para editar una receta completa. La API devuelve las
   * cantidades en la unidad de inventario del ingrediente y el formulario las
   * pide en gramos, mililitros o unidades: la conversión se hace con
   * `fromInventoryQuantity`, sin repetir cuentas acá.
   */
  const openEditRecipeForm = (detail: RecipeDetail) => {
    const items: RecipeIngredient[] = detail.ingredients.map((item) => {
      const ingredient = ingredients.find(
        (current) => current.id === item.ingredientId
      );
      const unit = isIngredientUnit(item.unit) ? item.unit : null;

      if (!unit) {
        return { ingredientId: item.ingredientId, quantity: item.quantity };
      }

      const converted = fromInventoryQuantity(
        item.quantity,
        unit,
        ingredient?.gramsPerUnit ?? null
      );

      return {
        ingredientId: item.ingredientId,
        quantity: converted.ok ? converted.quantity : item.quantity,
      };
    });

    setEditingRecipeId(detail.id);
    setRecipeData({
      name: detail.name,
      description: detail.description,
      portions: detail.portions,
      ingredients: items,
    });
    setSelectedRecipeIngredientId("");
    setRecipeFormError(null);
    setShowRecipeForm(true);
  };

  const closeRecipeForm = () => {
    setShowRecipeForm(false);
    setEditingRecipeId(null);
    setRecipeFormError(null);
    setSelectedRecipeIngredientId("");
    setRecipeData({
      name: "",
      description: "",
      portions: 1,
      ingredients: [],
    });
  };

  const handleSaveRecipe = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setRecipeFormError(null);

    const name = recipeData.name.trim();

    if (!name) {
      setRecipeFormError("Escribí un nombre para la receta.");
      return;
    }

    if (!Number.isInteger(recipeData.portions) || recipeData.portions <= 0) {
      setRecipeFormError(
        "La cantidad de viandas que rinde tiene que ser un número entero mayor que cero."
      );
      return;
    }

    if (recipeData.ingredients.length === 0) {
      setRecipeFormError("Agregá al menos un ingrediente a la receta.");
      return;
    }

    // La API también rechaza ingredientes repetidos; se avisa antes de enviar
    // para no hacer esperar al usuario por un error previsible.
    const seenIngredientIds = new Set<number>();

    for (const item of recipeData.ingredients) {
      if (seenIngredientIds.has(item.ingredientId)) {
        setRecipeFormError(
          "Ese ingrediente está repetido en la receta. Revisá la lista."
        );
        return;
      }

      seenIngredientIds.add(item.ingredientId);
    }

    // Las cantidades se cargan en gramos, mililitros o unidades y se guardan en
    // la unidad del ingrediente. La conversión vive en src/shared/units.ts:
    // acá no se duplica ninguna cuenta.
    const ingredientsToSave: RecipeIngredient[] = [];

    for (const item of recipeData.ingredients) {
      const ingredient = ingredients.find(
        (current) => current.id === item.ingredientId
      );

      if (!ingredient) {
        setRecipeFormError(
          "Uno de los ingredientes ya no está disponible. Volvé a cargar la receta."
        );
        return;
      }

      if (!ingredient.active) {
        setRecipeFormError(
          `El ingrediente ${ingredient.name} está desactivado. Reactivalo desde el inventario antes de guardar la receta.`
        );
        return;
      }

      if (!(item.quantity > 0)) {
        setRecipeFormError(
          `Escribí una cantidad mayor que cero para ${ingredient.name}.`
        );
        return;
      }

      const ingredientUnit = resolveIngredientUnit(ingredient);

      if (!ingredientUnit) {
        setRecipeFormError(
          `La unidad de ${ingredient.name} no es válida. Revisá el ingrediente.`
        );
        return;
      }

      const converted = toInventoryQuantity(
        item.quantity,
        getRecipeEntryUnit(ingredientUnit),
        ingredientUnit,
        ingredient.gramsPerUnit
      );

      if (!converted.ok) {
        setRecipeFormError(`${ingredient.name}: ${converted.error.message}`);
        return;
      }

      ingredientsToSave.push({
        ingredientId: item.ingredientId,
        quantity: converted.quantity,
      });
    }

    const isEditing = editingRecipeId !== null;
    setSavingRecipe(true);

    try {
      const response = await fetch(
        isEditing ? `/api/recipes/${editingRecipeId}` : "/api/recipes",
        {
          method: isEditing ? "PUT" : "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name,
            description: recipeData.description.trim(),
            portions: recipeData.portions,
            ingredients: ingredientsToSave,
          }),
        }
      );

      if (!response.ok) {
        const errorData = (await response
          .json()
          .catch(() => null)) as { error?: string } | null;
        throw new Error(
          errorData?.error ||
            (isEditing
              ? "No se pudo actualizar la receta."
              : "No se pudo guardar la receta.")
        );
      }

      await reloadRecipes();

      // El detalle abierto se refresca con los datos y costos actualizados.
      if (editingRecipeId !== null) {
        await loadRecipeDetail(editingRecipeId);
      }

      closeRecipeForm();
      alert(
        isEditing
          ? "Receta actualizada correctamente."
          : "Receta guardada correctamente."
      );
    } catch (error) {
      setRecipeFormError(
        error instanceof Error
          ? error.message
          : "Ocurrió un error al guardar la receta."
      );
    } finally {
      setSavingRecipe(false);
    }
  };

  /**
   * Baja lógica: la receta queda inactiva y se conserva el historial. Se pide
   * confirmación porque deja de estar disponible para producir.
   */
  const handleDeactivateRecipe = async () => {
    if (!recipeDetail || !recipeDetail.active) return;

    const confirmed = window.confirm(
      `Vas a desactivar la receta "${recipeDetail.name}".\n\n` +
        "Deja de estar disponible para producir, pero se conserva el historial y podés seguir consultándola.\n\n" +
        "¿Confirmás la desactivación?"
    );

    if (!confirmed) return;

    setDeactivatingRecipe(true);
    setRecipeActionError(null);

    try {
      const response = await fetch(`/api/recipes/${recipeDetail.id}`, {
        method: "DELETE",
      });

      if (!response.ok) {
        const errorData = (await response
          .json()
          .catch(() => null)) as { error?: string } | null;
        throw new Error(errorData?.error || "No se pudo desactivar la receta.");
      }

      await reloadRecipes();
      await loadRecipeDetail(recipeDetail.id);
      alert("Receta desactivada correctamente.");
    } catch (error) {
      setRecipeActionError(
        error instanceof Error
          ? error.message
          : "No se pudo desactivar la receta."
      );
    } finally {
      setDeactivatingRecipe(false);
    }
  };

  /**
   * Reactivación: la receta vuelve a estar disponible para producir. Envía
   * solo `{ active: true }` y el backend conserva ingredientes, costos e
   * historial.
   */
  const handleReactivateRecipe = async () => {
    if (!recipeDetail || recipeDetail.active) return;

    setReactivatingRecipe(true);
    setRecipeActionError(null);

    try {
      const response = await fetch(`/api/recipes/${recipeDetail.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: true }),
      });

      if (!response.ok) {
        const errorData = (await response
          .json()
          .catch(() => null)) as { error?: string } | null;
        throw new Error(errorData?.error || "No se pudo reactivar la receta.");
      }

      await reloadRecipes();
      await loadRecipeDetail(recipeDetail.id);
      alert("Receta reactivada correctamente.");
    } catch (error) {
      setRecipeActionError(
        error instanceof Error
          ? error.message
          : "No se pudo reactivar la receta."
      );
    } finally {
      setReactivatingRecipe(false);
    }
  };

  /**
   * Vista previa del costo de la receta que se está cargando.
   * Usa las mismas funciones que el servidor, así la pantalla y los datos
   * guardados no pueden decir cosas distintas. Si una cantidad no se puede
   * convertir, se muestra el motivo en vez de un costo en cero.
   */
  const recipeCostPreview:
    | { ok: true; totalCost: number; costPerPortion: number }
    | { ok: false; message: string }
    | null = (() => {
    if (recipeData.ingredients.length === 0) {
      return null;
    }

    const items: RecipeCostItem[] = [];

    for (const item of recipeData.ingredients) {
      const ingredient = ingredients.find(
        (current) => current.id === item.ingredientId
      );

      if (!ingredient || !(item.quantity > 0)) {
        return null;
      }

      const ingredientUnit = resolveIngredientUnit(ingredient);

      if (!ingredientUnit) {
        return {
          ok: false,
          message: `La unidad de ${ingredient.name} no es válida. Revisá el ingrediente.`,
        };
      }

      const converted = toInventoryQuantity(
        item.quantity,
        getRecipeEntryUnit(ingredientUnit),
        ingredientUnit,
        ingredient.gramsPerUnit
      );

      if (!converted.ok) {
        return {
          ok: false,
          message: `${ingredient.name}: ${converted.error.message}`,
        };
      }

      items.push({
        ingredientId: ingredient.id,
        name: ingredient.name,
        quantity: converted.quantity,
        averageUnitCost: getAverageCost(ingredient),
      });
    }

    if (items.length === 0) {
      return null;
    }

    if (!Number.isInteger(recipeData.portions) || recipeData.portions <= 0) {
      return {
        ok: false,
        message:
          "La cantidad de viandas tiene que ser un número entero mayor que cero.",
      };
    }

    const cost = computeRecipeCost(items, recipeData.portions);

    return {
      ok: true,
      totalCost: cost.totalCost,
      costPerPortion: cost.costPerPortion,
    };
  })();

  /**
   * Ingredientes del detalle abierto que todavía no tienen compras con stock:
   * son los que impiden calcular el costo. Se nombran para que el usuario sepa
   * qué cargar en vez de ver un "$0" engañoso.
   */
  const missingRecipeCostIngredients =
    recipeDetail === null
      ? []
      : recipeDetail.ingredients
          .filter((item) => {
            const ingredient = ingredients.find(
              (current) => current.id === item.ingredientId
            );

            return (
              !ingredient ||
              !ingredient.lots.some((lot) => getRemaining(lot) > 0)
            );
          })
          .map((item) => item.ingredientName);

  /* =================================
     PRODUCCIÓN
  ================================= */

  const activeRecipes = recipes.filter((recipe) => recipe.active);

  const selectedProductionRecipe =
    activeRecipes.find(
      (recipe) => String(recipe.id) === productionForm.recipeId
    ) ?? null;

  /**
   * Vista previa de la producción: cantidades necesarias, stock disponible y
   * costo FIFO estimado. Usa los mismos módulos compartidos que el backend para
   * no prometer en pantalla algo distinto de lo que se guarda.
   */
  const productionPreview: ProductionPreview | null = (() => {
    if (!selectedProductionRecipe) return null;

    const recipe = selectedProductionRecipe;
    const portions = Number(productionForm.portions);

    if (!Number.isInteger(portions) || portions <= 0) {
      return null;
    }

    const today = todayInArgentina();
    const rows: ProductionPreviewRow[] = [];
    const shortages: ProductionPreviewRow[] = [];
    const inactiveIngredients: string[] = [];
    const consumed: FifoConsumption[] = [];
    let hasIssues = recipe.ingredients.length === 0;

    for (const item of recipe.ingredients) {
      const ingredient = ingredients.find(
        (current) => current.id === item.ingredientId
      );

      if (!ingredient) {
        hasIssues = true;
        rows.push({
          ingredientId: item.ingredientId,
          name: `Ingrediente sin datos (#${item.ingredientId})`,
          unit: "",
          required: 0,
          available: 0,
          missing: 0,
          inactive: false,
          tooSmall: false,
          unknownIngredient: true,
        });
        continue;
      }

      let required = 0;
      let tooSmall = false;

      try {
        required = requiredIngredientQuantity(
          item.quantity,
          recipe.portions,
          portions
        );
        tooSmall = required <= 0;
      } catch {
        tooSmall = true;
      }

      const entries = toStockEntries(ingredient);
      const available = sumRemainingAvailable(entries, today);
      let missing = 0;

      if (!tooSmall) {
        try {
          const allocation = allocateFifo(entries, required, today);

          if (allocation.ok) {
            consumed.push(...allocation.consumed);
          } else {
            missing = allocation.missing;
          }
        } catch {
          tooSmall = true;
        }
      }

      const inactive = !ingredient.active;
      const row: ProductionPreviewRow = {
        ingredientId: ingredient.id,
        name: ingredient.name,
        unit: ingredient.unit,
        required,
        available,
        missing,
        inactive,
        tooSmall,
        unknownIngredient: false,
      };

      rows.push(row);

      if (missing > 0 || tooSmall || inactive) {
        hasIssues = true;
      }

      if (missing > 0) {
        shortages.push(row);
      }

      if (inactive) {
        inactiveIngredients.push(ingredient.name);
      }
    }

    const shelfLifeDays = Number(productionForm.shelfLifeDays);
    const expirationDate =
      Number.isInteger(shelfLifeDays) &&
      shelfLifeDays > 0 &&
      productionForm.producedAt.length >= 10
        ? safeAddDays(productionForm.producedAt.slice(0, 10), shelfLifeDays)
        : null;

    let cost: ProductionPreview["cost"] = null;

    if (!hasIssues && consumed.length > 0) {
      try {
        cost = computeProductionCost(consumed, portions);
      } catch {
        cost = null;
      }
    }

    return {
      recipe,
      portions,
      shelfLifeDays,
      expirationDate,
      rows,
      shortages,
      inactiveIngredients,
      hasIssues,
      cost,
    };
  })();

  const refreshProductionData = async () => {
    await Promise.allSettled([
      loadProductions(),
      loadViandas(),
      reloadIngredients(),
      reloadRecipes(),
    ]);
  };

  const handleSelectProductionRecipe = (value: string) => {
    const recipe =
      activeRecipes.find((current) => String(current.id) === value) ?? null;

    setProductionForm((current) => ({
      ...current,
      recipeId: value,
      // La vida útil arranca con la de la receta y se puede cambiar acá.
      shelfLifeDays: recipe ? String(recipe.defaultShelfLifeDays) : "",
    }));
    setProductionFormError(null);
    setProductionSuccess(null);
  };

  const handleSubmitProduction = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (savingProduction || productionSubmitRef.current) return;

    setProductionFormError(null);
    setProductionSuccess(null);

    const recipe = selectedProductionRecipe;

    if (!recipe) {
      setProductionFormError("Elegí una receta activa para producir.");
      return;
    }

    const portions = Number(productionForm.portions);

    if (!Number.isInteger(portions) || portions <= 0) {
      setProductionFormError(
        "La cantidad de viandas tiene que ser un número entero mayor que cero."
      );
      return;
    }

    const shelfLifeDays = Number(productionForm.shelfLifeDays);

    if (!Number.isInteger(shelfLifeDays) || shelfLifeDays <= 0) {
      setProductionFormError(
        "La vida útil tiene que ser un número entero de días mayor que cero."
      );
      return;
    }

    if (!productionForm.producedAt) {
      setProductionFormError("Indicá la fecha y hora de producción.");
      return;
    }

    if (!productionPreview) {
      setProductionFormError(
        "Revisá la receta y la cantidad antes de confirmar la producción."
      );
      return;
    }

    if (productionPreview.hasIssues) {
      setProductionFormError(
        "No se puede confirmar: revisá los faltantes de stock o los ingredientes desactivados."
      );
      return;
    }

    const expirationText = productionPreview.expirationDate
      ? formatProductionDate(productionPreview.expirationDate)
      : "a confirmar al guardar";

    const costText = productionPreview.cost
      ? `Costo estimado: $${formatMoney(
          productionPreview.cost.totalCost
        )} ($${formatMoney(
          productionPreview.cost.costPerPortion
        )} por vianda)\n`
      : "";

    const confirmed = window.confirm(
      `Vas a registrar esta producción:\n\n` +
        `Receta: ${recipe.name}\n` +
        `Cantidad: ${portions} ${portions === 1 ? "vianda" : "viandas"}\n` +
        `Fecha y hora: ${formatProductionInput(productionForm.producedAt)}\n` +
        `Vencimiento estimado: ${expirationText}\n` +
        costText +
        `\nSe van a descontar los ingredientes del stock. ¿Confirmás?`
    );

    if (!confirmed) return;

    productionSubmitRef.current = true;
    setSavingProduction(true);

    try {
      const response = await fetch("/api/productions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipeId: recipe.id,
          portions,
          producedAt: productionForm.producedAt,
          shelfLifeDays,
          notes: productionForm.notes.trim(),
        }),
      });

      if (!response.ok) {
        const { message, details } = await readErrorBody(
          response,
          "No se pudo registrar la producción."
        );

        const shortfallText = details
          .map((detail) => {
            const ingredient = ingredients.find(
              (current) => current.id === detail.ingredientId
            );
            const unit = ingredient ? ` ${ingredient.unit}` : "";

            return `${detail.ingredientName}: faltan ${formatQuantity(
              detail.missing
            )}${unit} (hay ${formatQuantity(
              detail.available
            )}${unit})`;
          })
          .join("; ");

        throw new Error(
          shortfallText ? `${message} Faltantes: ${shortfallText}.` : message
        );
      }

      const data = (await response.json()) as {
        message?: string;
        production?: Production;
      };

      const saved = data.production;

      if (saved) {
        setProductionSuccess(
          `Producción registrada: ${saved.portions} ${
            saved.portions === 1 ? "vianda" : "viandas"
          } de ${saved.recipeName}. ${
            saved.portions === 1 ? "Vence" : "Vencen"
          } el ${formatProductionDate(saved.expirationDate)}.`
        );
      } else {
        setProductionSuccess(
          data.message || "Producción registrada correctamente."
        );
      }

      setProductionForm(emptyProductionForm());

      // El stock cambió: se refrescan ingredientes, historial y viandas.
      await Promise.allSettled([
        loadProductions(),
        loadViandas(),
        reloadIngredients(),
        reloadRecipes(),
      ]);
    } catch (error) {
      setProductionFormError(
        error instanceof Error
          ? error.message
          : "No se pudo registrar la producción."
      );
    } finally {
      productionSubmitRef.current = false;
      setSavingProduction(false);
    }
  };

  /* =================================
     DESCARTES
  ================================= */

  // Vencidas primero y luego por vencimiento ascendente: son las que más urge
  // sacar. `expirationDate` es `YYYY-MM-DD`, así que se comparan como texto.
  const discardableViandasSorted = [...discardableViandas].sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? -1 : 1;
    if (a.expirationDate !== b.expirationDate) {
      return a.expirationDate < b.expirationDate ? -1 : 1;
    }
    return a.id - b.id;
  });

  const selectedDiscardVianda =
    discardableViandasSorted.find(
      (vianda) => String(vianda.id) === discardForm.productionId
    ) ?? null;

  // Incluye ingredientes inactivos: descartar stock existente es un movimiento
  // histórico válido y la API lo permite (E5.3).
  const discardableIngredients = ingredients.filter((ingredient) =>
    ingredient.lots.some((lot) => getRemaining(lot) > 0)
  );

  const selectedDiscardIngredient =
    discardableIngredients.find(
      (ingredient) => String(ingredient.id) === discardForm.ingredientId
    ) ?? null;

  const discardableLots = selectedDiscardIngredient
    ? selectedDiscardIngredient.lots.filter((lot) => getRemaining(lot) > 0)
    : [];

  const selectedDiscardLot =
    discardableLots.find((lot) => String(lot.id) === discardForm.lotId) ?? null;

  const discardIsVianda = discardForm.itemType === "vianda";

  const selectedDiscardViandaStatus = selectedDiscardVianda
    ? getExpirationStatus(selectedDiscardVianda.expirationDate)
    : "";
  const selectedDiscardLotStatus = selectedDiscardLot
    ? getExpirationStatus(selectedDiscardLot.expirationDate)
    : "";

  /** Unidad explícita para etiquetas y mensajes. */
  const discardUnitLabel = discardIsVianda
    ? "viandas"
    : selectedDiscardIngredient?.unit ?? "";

  /** Stock disponible según lo elegido; `null` si todavía no hay selección. */
  const discardAvailableStock = discardIsVianda
    ? selectedDiscardVianda?.remainingPortions ?? null
    : selectedDiscardLot
      ? getRemaining(selectedDiscardLot)
      : null;

  /**
   * Costo histórico de lo que se descarta: `costPerPortion` de la producción o
   * `unitCost` del lote. Nunca el promedio actual del ingrediente.
   */
  const discardUnitCost = discardIsVianda
    ? selectedDiscardVianda?.costPerPortion ?? null
    : selectedDiscardLot?.unitCost ?? null;

  const hasNumericDiscardQuantity =
    discardForm.quantity.trim() !== "" &&
    Number.isFinite(Number(discardForm.quantity));

  const discardQuantityValue = hasNumericDiscardQuantity
    ? Number(discardForm.quantity)
    : 0;

  // Igual que el backend: la cantidad de ingrediente se redondea a 3 decimales
  // antes de comparar y valorizar; si redondea a cero, no es una cantidad real.
  const discardEffectiveQuantity = hasNumericDiscardQuantity
    ? discardIsVianda
      ? discardQuantityValue
      : roundQuantity(discardQuantityValue)
    : 0;

  const discardQuantityValid =
    hasNumericDiscardQuantity &&
    discardEffectiveQuantity > 0 &&
    (discardIsVianda ? Number.isInteger(discardEffectiveQuantity) : true);

  const discardExceedsStock =
    discardQuantityValid &&
    discardAvailableStock !== null &&
    discardEffectiveQuantity > discardAvailableStock;

  /** Aviso junto al campo de cantidad; `null` si no hay nada que corregir. */
  let discardQuantityError: string | null = null;

  if (discardForm.quantity.trim() !== "") {
    if (!hasNumericDiscardQuantity) {
      discardQuantityError = "La cantidad tiene que ser un número.";
    } else if (discardQuantityValue <= 0) {
      discardQuantityError = "La cantidad tiene que ser mayor que cero.";
    } else if (discardIsVianda && !discardQuantityValid) {
      discardQuantityError =
        "La cantidad de viandas tiene que ser un número entero.";
    } else if (!discardIsVianda && !discardQuantityValid) {
      discardQuantityError =
        "La cantidad es demasiado chica: se redondea a cero. Cargá una cantidad mayor.";
    } else if (discardExceedsStock && discardAvailableStock !== null) {
      discardQuantityError = `Solo quedan ${formatQuantity(
        discardAvailableStock
      )} ${discardUnitLabel} en stock.`;
    }
  }

  const discardReasonText =
    discardForm.reason === DISCARD_OTHER_REASON
      ? discardForm.customReason.trim()
      : discardForm.reason;

  const discardSelectionMissing = discardIsVianda
    ? selectedDiscardVianda === null
    : selectedDiscardIngredient === null || selectedDiscardLot === null;

  const discardSelectionLabel = discardIsVianda
    ? selectedDiscardVianda?.recipeName ?? ""
    : selectedDiscardIngredient?.name ?? "";

  const canSubmitDiscard =
    !savingDiscard &&
    !discardSelectionMissing &&
    discardQuantityValid &&
    !discardExceedsStock &&
    discardReasonText !== "" &&
    discardForm.discardedAt !== "";

  /** Vista previa en vivo con el costo histórico y el stock que quedaría. */
  const discardPreview: {
    quantity: number;
    unitCost: number;
    totalLoss: number;
    remaining: number;
    exceeds: boolean;
    unitLabel: string;
    label: string;
  } | null = (() => {
    if (
      discardSelectionMissing ||
      !discardQuantityValid ||
      discardAvailableStock === null ||
      discardUnitCost === null
    ) {
      return null;
    }

    return {
      quantity: discardEffectiveQuantity,
      unitCost: discardUnitCost,
      totalLoss: multiplyMoney(discardEffectiveQuantity, discardUnitCost),
      remaining: roundQuantity(
        discardAvailableStock - discardEffectiveQuantity
      ),
      exceeds: discardEffectiveQuantity > discardAvailableStock,
      unitLabel: discardUnitLabel,
      label: discardSelectionLabel,
    };
  })();

  const displayedViandasDiscarded = discards.reduce(
    (total, discard) =>
      discard.itemType === "vianda" ? total + discard.quantity : total,
    0
  );

  const displayedLossTotal = sumMoney(
    discards.map((discard) => discard.totalLoss)
  );

  const handleSubmitDiscard = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    if (savingDiscard || discardSubmitRef.current) return;

    setDiscardFormError(null);
    setDiscardSuccess(null);

    const isVianda = discardForm.itemType === "vianda";
    const vianda = selectedDiscardVianda;
    const ingredient = selectedDiscardIngredient;
    const lot = selectedDiscardLot;

    // Unión discriminada: deja el tipo y el stock a la vista sin repetir guardas.
    const selection = isVianda
      ? vianda
        ? { kind: "vianda" as const, vianda }
        : null
      : ingredient && lot
        ? { kind: "ingredient" as const, ingredient, lot }
        : null;

    if (selection === null) {
      setDiscardFormError(
        isVianda
          ? "Elegí la producción de la que vas a descartar viandas."
          : selectedDiscardIngredient === null
            ? "Elegí el ingrediente que vas a descartar."
            : "Elegí el lote del que vas a descartar."
      );
      return;
    }

    if (!discardQuantityValid) {
      setDiscardFormError(
        isVianda
          ? "La cantidad de viandas tiene que ser un número entero mayor que cero."
          : "La cantidad a descartar tiene que ser un número mayor que cero."
      );
      return;
    }

    const availableStock =
      selection.kind === "vianda"
        ? selection.vianda.remainingPortions
        : getRemaining(selection.lot);

    if (discardEffectiveQuantity > availableStock) {
      setDiscardFormError(
        `No se puede descartar más de lo que hay: quedan ${formatQuantity(
          availableStock
        )} ${selection.kind === "vianda" ? "viandas" : selection.ingredient.unit}.`
      );
      return;
    }

    if (discardReasonText === "") {
      setDiscardFormError(
        discardForm.reason === DISCARD_OTHER_REASON
          ? "Escribí el motivo del descarte."
          : "Elegí el motivo del descarte."
      );
      return;
    }

    if (discardReasonText.length > 200) {
      setDiscardFormError("El motivo no puede superar los 200 caracteres.");
      return;
    }

    if (!discardForm.discardedAt) {
      setDiscardFormError("Indicá la fecha y hora del descarte.");
      return;
    }

    const quantity = discardEffectiveQuantity;
    const unitLabel =
      selection.kind === "vianda" ? "viandas" : selection.ingredient.unit;
    const unitCost =
      selection.kind === "vianda"
        ? selection.vianda.costPerPortion
        : selection.lot.unitCost;
    const label =
      selection.kind === "vianda"
        ? selection.vianda.recipeName
        : selection.ingredient.name;
    const totalLoss = multiplyMoney(quantity, unitCost);
    const lossText =
      unitCost > 0 ? `$${formatMoney(totalLoss)}` : "sin costo registrado";
    const quantityText = `${formatQuantity(quantity)} ${
      selection.kind === "vianda"
        ? quantity === 1
          ? "vianda"
          : "viandas"
        : unitLabel
    }`;

    const detailText =
      selection.kind === "vianda"
        ? `Producción de ${selection.vianda.recipeName} (vence el ${formatProductionDate(
            selection.vianda.expirationDate
          )})`
        : `${selection.ingredient.name} del lote comprado el ${formatProductionDate(
            selection.lot.purchaseDate
          )}`;

    const confirmed = window.confirm(
      `Vas a registrar este descarte:\n\n` +
        `Tipo: ${selection.kind === "vianda" ? "Vianda" : "Ingrediente"}\n` +
        `Detalle: ${detailText}\n` +
        `Cantidad: ${quantityText}\n` +
        `Pérdida estimada: ${lossText}\n` +
        `Motivo: ${discardReasonText}\n` +
        `Fecha y hora: ${formatProductionInput(discardForm.discardedAt)}\n\n` +
        `Se va a descontar stock de forma definitiva y no se puede deshacer. ¿Confirmás?`
    );

    if (!confirmed) return;

    discardSubmitRef.current = true;
    setSavingDiscard(true);

    try {
      const body =
        selection.kind === "vianda"
          ? {
              itemType: "vianda" as const,
              productionId: selection.vianda.id,
              quantity,
              reason: discardReasonText,
              discardedAt: discardForm.discardedAt,
              notes: discardForm.notes.trim(),
            }
          : {
              itemType: "ingredient" as const,
              ingredientId: selection.ingredient.id,
              lotId: selection.lot.id,
              quantity,
              reason: discardReasonText,
              discardedAt: discardForm.discardedAt,
              notes: discardForm.notes.trim(),
            };

      const response = await fetch("/api/discards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const { message, detailsText } = await readDiscardErrorBody(
          response,
          "No se pudo registrar el descarte.",
          unitLabel
        );
        throw new Error(`${message}${detailsText}`);
      }

      const data = (await response.json()) as {
        message?: string;
        discard?: Discard & { remainingStock?: number };
      };

      const remainingStock = data.discard?.remainingStock;

      const remainingText =
        typeof remainingStock === "number"
          ? selection.kind === "vianda"
            ? ` Quedan ${formatQuantity(remainingStock)} ${
                remainingStock === 1 ? "vianda" : "viandas"
              } de esa producción.`
            : ` Quedan ${formatQuantity(remainingStock)} ${unitLabel} en ese lote.`
          : "";

      setDiscardSuccess(
        `Descarte registrado: ${quantityText} de ${label}. Pérdida: ${lossText}.${remainingText}`
      );

      // Se mantiene el tipo elegido para poder descartar otra cosa igual.
      setDiscardForm(emptyDiscardForm(discardForm.itemType));

      // El stock cambió: se refrescan historial, descartables, stock vendible
      // y lotes de ingredientes para que la pantalla no muestre datos viejos.
      await Promise.allSettled([
        loadDiscards(discardFilters),
        loadDiscardableViandas(),
        loadViandas(),
        reloadIngredients(),
      ]);
    } catch (error) {
      setDiscardFormError(
        error instanceof Error
          ? error.message
          : "No se pudo registrar el descarte."
      );
    } finally {
      discardSubmitRef.current = false;
      setSavingDiscard(false);
    }
  };

  return (
    <div className="app-layout">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Leaf size={23} />
          </div>
          <div>
            <h2>Viandas Pro</h2>
            <span>GESTIÓN GASTRONÓMICA</span>
          </div>
        </div>

        <div className="sidebar-section">
          <span className="section-label">MENÚ PRINCIPAL</span>

          <nav className="navigation">
            {menuItems.map((item) => {
              const Icon = item.icon;

              return (
                <a
                  href="#"
                  key={item.label}
                  aria-disabled={!item.available}
                  className={`nav-item ${
                    activeSection === item.label ? "active" : ""
                  } ${!item.available ? "nav-item-disabled" : ""}`}
                  onClick={(e) => {
                    e.preventDefault();

                    if (item.available) {
                      setActiveSection(item.label);
                    }
                  }}
                >
                  <Icon size={19} />
                  <span>{item.label}</span>
                  {!item.available && (
                    <small className="nav-badge">Pronto</small>
                  )}
                </a>
              );
            })}
          </nav>
        </div>

        <div className="sidebar-bottom">
          <div className="user-profile">
            <div className="user-avatar">VP</div>
            <div className="user-info">
              <strong>Administrador</strong>
              <span>Gestión del negocio</span>
            </div>
          </div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumb">
            <span>Inicio</span>
            <span>/</span>
            <strong>{activeSection}</strong>
          </div>

          <div className="topbar-actions">
            <div className="topbar-date">Panel de gestión</div>
          </div>
        </header>

        <section className="dashboard">
          {loading && !loadError && (
            <div className="status-banner" role="status">
              Cargando datos del negocio…
            </div>
          )}

          {loadError && (
            <div className="status-banner error" role="alert">
              <div>
                <strong>No pudimos cargar los datos.</strong>
                <p>{loadError}</p>
              </div>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void loadData()}
              >
                Reintentar
              </button>
            </div>
          )}

          {!loading && !loadError && (
            <>
          {activeSection === "Dashboard" && (
            <>
              <div className="welcome-section">
                <div>
                  <span className="eyebrow">RESUMEN GENERAL</span>
                  <h1>{activeSection}</h1>
                  <p>Bienvenido a tu centro de gestión gastronómica.</p>
                </div>
              </div>

              <div className="welcome-card">
                <div>
                  <span>VIANDAS PRO</span>
                  <h2>Todo tu negocio, en un solo lugar.</h2>
                  <p>
                    Gestioná ingredientes, recetas y producción desde una única
                    plataforma.
                  </p>
                </div>

                <div className="welcome-decoration">
                  <Leaf size={75} />
                </div>
              </div>

              <div className="section-heading">
                <h2>Resumen del negocio</h2>
                <span>Indicadores principales</span>
              </div>

              <div className="stats-grid">
                <div className="stat-card">
                  <div className="stat-icon green">
                    <Package size={21} />
                  </div>
                  <span>Ingredientes registrados</span>
                  <strong>{ingredients.length}</strong>
                  <small>Ingredientes cargados</small>
                </div>

                <div className="stat-card">
                  <div className="stat-icon orange">
                    <Package size={21} />
                  </div>
                  <span>Stock bajo</span>
                  <strong>{lowStockCount}</strong>
                  <small>Requieren atención</small>
                </div>

                <div className="stat-card">
                  <div className="stat-icon purple">
                    <ChefHat size={21} />
                  </div>
                  <span>Recetas cargadas</span>
                  <strong>{recipes.length}</strong>
                  <small>Recetas registradas</small>
                </div>

                <div className="stat-card">
                  <div className="stat-icon blue">
                    <Package size={21} />
                  </div>
                  <span>Valor del inventario</span>
                  <strong>
                    ${formatMoney(totalInventoryValue)}
                  </strong>
                  <small>Stock valorizado</small>
                </div>
              </div>
            </>
          )}

          {activeSection === "Ingredientes" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>Inventario de ingredientes</h2>
                  <span>
                    Administrá tus materias primas y controlá el stock
                  </span>
                </div>

                <div className="inventory-actions">
  <button
    className="primary-button"
    onClick={() => {
      setFormError(null);
      setShowIngredientForm(true);
    }}
  >
    + Nuevo ingrediente
  </button>

  <button
    className="secondary-button"
    onClick={() => setShowPurchaseForm(true)}
  >
    + Registrar compra
  </button>
</div>
              </div>

              <div className="stats-grid">
                <div className="stat-card">
                  <h3>{ingredients.length}</h3>
                  <small>Ingredientes registrados</small>
                </div>

                <div className="stat-card">
                  <h3>{lowStockCount}</h3>
                  <small>Con stock bajo</small>
                </div>

                <div className="stat-card">
  <h3>
    {ingredients.reduce(
      (total, ingredient) =>
        total +
        ingredient.lots.filter(
          (lot) => getExpirationStatus(lot.expirationDate) === "Vencido"
        ).length,
      0
    )}
  </h3>
  <small>Lotes vencidos</small>
</div>

<div className="stat-card">
  <h3>
    {ingredients.reduce(
      (total, ingredient) =>
        total +
        ingredient.lots.filter(
          (lot) => getExpirationStatus(lot.expirationDate) === "Por vencer"
        ).length,
      0
    )}
  </h3>
  <small>Lotes por vencer</small>
</div>

                <div className="stat-card">
                  <h3>${formatMoney(totalInventoryValue)}</h3>
                  <small>Valor del inventario</small>
                </div>
              </div>

              <div className="inventory-toolbar">
                <div className="inventory-search">
                  <Search size={17} />
                  <input
                    type="text"
                    placeholder="Buscar ingrediente..."
                    value={ingredientSearch}
                    onChange={(e) => setIngredientSearch(e.target.value)}
                  />
                </div>
              </div>

              <div className="inventory-table-container">
                <table className="inventory-table">
                  <thead>
                    <tr>
                      <th>Ingrediente</th>
                      <th>Categoría</th>
                      <th>Stock actual</th>
                      <th>Costo por unidad</th>
                      <th>Valor del stock</th>
                      <th>Proveedor</th>
                      <th>Estado del stock</th>
                    </tr>
                  </thead>

                  <tbody>
                    {filteredIngredients.length > 0 ? (
                      filteredIngredients.map((ingredient) => {
  const stock = getStock(ingredient);

  const expiredStock = getExpirationStock(ingredient, "Vencido");
  const availableStock = stock - expiredStock;

                        return (
                          <tr
  key={ingredient.id}
  onClick={() => setSelectedIngredient(ingredient)}
  className="clickable-row"
>
                            <td>
                              {ingredient.name}
                              <span
                                className={`ingredient-status ${
                                  ingredient.active ? "active" : "inactive"
                                }`}
                              >
                                {ingredient.active ? "Activo" : "Inactivo"}
                              </span>
                            </td>
                            <td>{ingredient.category}</td>
                            <td>
  <strong>
    {stock} {ingredient.unit}
  </strong>
  <div style={{ fontSize: "12px", color: "#16a34a" }}>
    Disponible: {availableStock} {ingredient.unit}
  </div>
  {expiredStock > 0 && (
    <div style={{ fontSize: "12px", color: "#dc2626" }}>
      Vencido: {expiredStock} {ingredient.unit}
    </div>
  )}
</td>
                            <td>
                              ${getAverageCost(ingredient).toLocaleString(
                                "es-AR",
                                { maximumFractionDigits: 2 }
                              )}
                            </td>
                            <td>
                              ${formatMoney(inventoryValue(toCostLots(ingredient)))}
                            </td>
                            <td>
                              {getLatestSupplier(ingredient) || "Sin proveedor"}
                            </td>
                            <td>
                              <span
                                className={`stock-status ${
                                  availableStock <= ingredient.minStock
                                    ? "low"
                                    : "available"
                                }`}
                              >
                                {availableStock <= ingredient.minStock
                                  ? "Stock bajo"
                                  : "Disponible"}
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={7}>
                          <div className="inventory-empty">
                            {ingredientSearch
                              ? "No se encontraron ingredientes."
                              : "Todavía no hay ingredientes registrados."}
                          </div>
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
                    {activeSection === "Recetas" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>Mis recetas</h2>
                  <span>
                    Creá recetas, revisá sus ingredientes y cuánto cuesta
                    producirlas.
                  </span>
                </div>

                <button
                  type="button"
                  className="primary-button"
                  onClick={openNewRecipeForm}
                >
                  + Nueva receta
                </button>
              </div>

              {recipes.length === 0 ? (
                <div className="expiry-empty">
                  <div className="expiry-empty-icon">🍲</div>
                  <h3>Todavía no hay recetas registradas</h3>
                  <p>
                    Cuando crees tu primera receta, vas a poder consultar
                    sus ingredientes y calcular cuánto cuesta producirla.
                  </p>
                </div>
              ) : (
                <>
                  <div className="inventory-table-container">
                    <table className="inventory-table">
                      <thead>
                        <tr>
                          <th>Receta</th>
                          <th>Rinde</th>
                          <th>Ingredientes</th>
                          <th>Costo total</th>
                          <th>Costo por vianda</th>
                        </tr>
                      </thead>

                      <tbody>
                        {recipes.map((recipe) => (
                          <tr
                            key={recipe.id}
                            className="clickable-row"
                            onClick={() => openRecipeDetail(recipe.id)}
                          >
                            <td>
                              {recipe.name}
                              <span
                                className={`ingredient-status ${
                                  recipe.active ? "active" : "inactive"
                                }`}
                              >
                                {recipe.active ? "Activa" : "Inactiva"}
                              </span>
                            </td>
                            <td>
                              {recipe.portions === 1
                                ? "1 vianda"
                                : `${recipe.portions} viandas`}
                            </td>
                            <td>{recipe.ingredients.length}</td>
                            <td>
                              {recipe.costCalculable ? (
                                `$${formatMoney(recipe.totalCost)}`
                              ) : (
                                <span
                                  className="recipe-cost-unavailable"
                                  title="Falta cargar compras de uno o más ingredientes."
                                >
                                  No se puede calcular
                                </span>
                              )}
                            </td>
                            <td>
                              {recipe.costCalculable ? (
                                `$${formatMoney(recipe.costPerPortion)}`
                              ) : (
                                <span className="recipe-cost-unavailable">
                                  No se puede calcular
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <p className="table-note">
                    El costo se calcula con el precio promedio de tu stock. Si
                    una receta no se puede calcular, es porque alguno de sus
                    ingredientes todavía no tiene compras registradas.
                  </p>
                </>
              )}
            </>
          )}

          {activeSection === "Producción" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>Producción</h2>
                  <span>
                    Registrá lo que cocinaste: los ingredientes se descuentan
                    solos y las viandas quedan disponibles para vender.
                  </span>
                </div>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void refreshProductionData()}
                  disabled={productionsLoading || viandasLoading}
                >
                  {productionsLoading || viandasLoading
                    ? "Actualizando..."
                    : "Actualizar"}
                </button>
              </div>

              {productionSuccess && (
                <div className="status-banner success" role="status">
                  <div>
                    <strong>¡Listo!</strong>
                    <p>{productionSuccess}</p>
                  </div>
                </div>
              )}

              <div className="production-card">
                <h3>Nueva producción</h3>

                {activeRecipes.length === 0 ? (
                  <div className="expiry-empty">
                    <div className="expiry-empty-icon">🍲</div>
                    <h3>No hay recetas activas para producir</h3>
                    <p>
                      Creá una receta nueva o reactivá una existente desde la
                      sección Recetas para poder registrar producciones.
                    </p>
                  </div>
                ) : (
                  <form
                    className="ingredient-form"
                    onSubmit={handleSubmitProduction}
                  >
                    {productionFormError && (
                      <div className="form-error-banner" role="alert">
                        {productionFormError}
                      </div>
                    )}

                    <div className="form-grid">
                      <div>
                        <label htmlFor="production-recipe">Receta</label>
                        <select
                          id="production-recipe"
                          value={productionForm.recipeId}
                          onChange={(e) =>
                            handleSelectProductionRecipe(e.target.value)
                          }
                          required
                        >
                          <option value="" disabled>
                            Elegí una receta
                          </option>
                          {activeRecipes.map((recipe) => (
                            <option key={recipe.id} value={recipe.id}>
                              {recipe.name} — rinde {recipe.portions}{" "}
                              {recipe.portions === 1 ? "vianda" : "viandas"}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label htmlFor="production-portions">
                          Cantidad de viandas a producir
                        </label>
                        <input
                          id="production-portions"
                          type="number"
                          min="1"
                          step="1"
                          placeholder={
                            selectedProductionRecipe
                              ? `Ej: ${selectedProductionRecipe.portions}`
                              : "Ej: 10"
                          }
                          value={productionForm.portions}
                          onChange={(e) => {
                            setProductionForm({
                              ...productionForm,
                              portions: e.target.value,
                            });
                            setProductionFormError(null);
                            setProductionSuccess(null);
                          }}
                          required
                        />
                        {selectedProductionRecipe && (
                          <small className="form-hint">
                            Esta receta rinde{" "}
                            {selectedProductionRecipe.portions}{" "}
                            {selectedProductionRecipe.portions === 1
                              ? "vianda"
                              : "viandas"}
                            . Podés producir más o menos cantidad.
                          </small>
                        )}
                      </div>

                      <div>
                        <label htmlFor="production-produced-at">
                          Fecha y hora de producción
                        </label>
                        <input
                          id="production-produced-at"
                          type="datetime-local"
                          value={productionForm.producedAt}
                          onChange={(e) => {
                            setProductionForm({
                              ...productionForm,
                              producedAt: e.target.value,
                            });
                            setProductionSuccess(null);
                          }}
                          required
                        />
                      </div>

                      <div>
                        <label htmlFor="production-shelf-life">
                          Vida útil (días)
                        </label>
                        <input
                          id="production-shelf-life"
                          type="number"
                          min="1"
                          step="1"
                          value={productionForm.shelfLifeDays}
                          onChange={(e) => {
                            setProductionForm({
                              ...productionForm,
                              shelfLifeDays: e.target.value,
                            });
                            setProductionFormError(null);
                            setProductionSuccess(null);
                          }}
                          required
                        />
                        <small className="form-hint">
                          El vencimiento se calcula desde la fecha de
                          producción. Viene con la vida útil de la receta y lo
                          podés cambiar.
                        </small>
                      </div>
                    </div>

                    <label htmlFor="production-notes">Notas (opcional)</label>
                    <input
                      id="production-notes"
                      type="text"
                      placeholder="Ej: para el pedido de Juan"
                      value={productionForm.notes}
                      onChange={(e) =>
                        setProductionForm({
                          ...productionForm,
                          notes: e.target.value,
                        })
                      }
                    />

                    <div className="production-preview">
                      <h3>Vista previa</h3>

                      {!selectedProductionRecipe ? (
                        <p className="table-note">
                          Elegí una receta para ver los ingredientes, el stock
                          disponible y el costo estimado.
                        </p>
                      ) : !productionPreview ? (
                        <p className="table-note">
                          Escribí la cantidad de viandas, un número entero mayor
                          que cero, para ver la vista previa.
                        </p>
                      ) : (
                        <>
                          <div className="production-summary">
                            <div>
                              <span>Receta</span>
                              <strong>{productionPreview.recipe.name}</strong>
                            </div>
                            <div>
                              <span>Cantidad</span>
                              <strong>
                                {productionPreview.portions}{" "}
                                {productionPreview.portions === 1
                                  ? "vianda"
                                  : "viandas"}
                              </strong>
                            </div>
                            <div>
                              <span>Vencimiento estimado</span>
                              <strong>
                                {productionPreview.expirationDate
                                  ? formatProductionDate(
                                      productionPreview.expirationDate
                                    )
                                  : "—"}
                              </strong>
                            </div>
                          </div>

                          {productionPreview.expirationDate === null && (
                            <p className="table-note">
                              Revisá la fecha de producción y la vida útil para
                              calcular el vencimiento.
                            </p>
                          )}

                          {productionPreview.recipe.ingredients.length ===
                            0 && (
                            <p className="form-error">
                              Esta receta no tiene ingredientes. Editala antes
                              de producir.
                            </p>
                          )}

                          {productionPreview.inactiveIngredients.length >
                            0 && (
                            <p className="form-error">
                              Ingredientes desactivados:{" "}
                              {productionPreview.inactiveIngredients.join(", ")}
                              . Reactivalos desde Ingredientes antes de
                              producir.
                            </p>
                          )}

                          {productionPreview.rows.length > 0 && (
                            <div className="inventory-table-container">
                              <table className="inventory-table">
                                <thead>
                                  <tr>
                                    <th>Ingrediente</th>
                                    <th>Necesitás</th>
                                    <th>Stock disponible</th>
                                    <th>Estado</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {productionPreview.rows.map((row) => (
                                    <tr key={row.ingredientId}>
                                      <td>{row.name}</td>
                                      <td>
                                        {row.unknownIngredient
                                          ? "—"
                                          : `${formatQuantity(row.required)} ${
                                              row.unit
                                            }`}
                                      </td>
                                      <td>
                                        {row.unknownIngredient
                                          ? "—"
                                          : `${formatQuantity(row.available)} ${
                                              row.unit
                                            }`}
                                      </td>
                                      <td>
                                        {row.unknownIngredient ? (
                                          <span className="production-missing">
                                            Falta el dato del ingrediente
                                          </span>
                                        ) : row.inactive ? (
                                          <span className="production-missing">
                                            Desactivado
                                          </span>
                                        ) : row.tooSmall ? (
                                          <span className="production-missing">
                                            Cantidad demasiado chica
                                          </span>
                                        ) : row.missing > 0 ? (
                                          <span className="production-missing">
                                            Faltan{" "}
                                            {formatQuantity(row.missing)}{" "}
                                            {row.unit}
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
                          )}

                          {productionPreview.hasIssues ? (
                            <p className="table-note">
                              No vas a poder confirmar hasta resolver los
                              faltantes o reactivar los ingredientes. Registrá
                              una compra o producí una cantidad menor.
                            </p>
                          ) : (
                            <div className="recipe-cost-summary">
                              <h3>Costo estimado de esta producción</h3>

                              {productionPreview.cost ? (
                                <>
                                  <p>
                                    Costo total:
                                    <strong>
                                      $
                                      {formatMoney(
                                        productionPreview.cost.totalCost
                                      )}
                                    </strong>
                                  </p>
                                  <p>
                                    Costo por vianda:
                                    <strong>
                                      $
                                      {formatMoney(
                                        productionPreview.cost.costPerPortion
                                      )}
                                    </strong>
                                  </p>
                                </>
                              ) : (
                                <p className="form-error">
                                  No se pudo calcular el costo con los datos
                                  actuales.
                                </p>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    <div className="form-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => {
                          setProductionForm(emptyProductionForm());
                          setProductionFormError(null);
                          setProductionSuccess(null);
                        }}
                        disabled={savingProduction}
                      >
                        Limpiar
                      </button>

                      <button
                        type="submit"
                        className="primary-button"
                        disabled={
                          savingProduction ||
                          !productionPreview ||
                          productionPreview.hasIssues ||
                          productionPreview.expirationDate === null
                        }
                      >
                        {savingProduction
                          ? "Registrando..."
                          : "Registrar producción"}
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div className="section-heading">
                <div>
                  <h2>Viandas disponibles</h2>
                  <span>
                    Stock listo para vender, de lo más antiguo a lo más nuevo.
                  </span>
                </div>
              </div>

              {viandasLoading && viandas.length === 0 && !viandasError && (
                <div className="status-banner" role="status">
                  Cargando el stock de viandas…
                </div>
              )}

              {viandasError && (
                <div className="status-banner error" role="alert">
                  <div>
                    <strong>No pudimos cargar el stock de viandas.</strong>
                    <p>{viandasError}</p>
                  </div>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void loadViandas()}
                  >
                    Reintentar
                  </button>
                </div>
              )}

              {!viandasLoading && !viandasError && viandas.length === 0 && (
                <div className="expiry-empty">
                  <div className="expiry-empty-icon">🍱</div>
                  <h3>Todavía no hay viandas disponibles</h3>
                  <p>
                    Cuando registres una producción, las viandas van a aparecer
                    acá listas para vender.
                  </p>
                </div>
              )}

              {!viandasError && viandas.length > 0 && (
                <div className="inventory-table-container">
                  <table className="inventory-table">
                    <thead>
                      <tr>
                        <th>Receta</th>
                        <th>Viandas disponibles</th>
                        <th>Producidas</th>
                        <th>Vencen</th>
                        <th>Costo por vianda</th>
                      </tr>
                    </thead>

                    <tbody>
                      {viandas.map((vianda) => (
                        <tr key={vianda.id}>
                          <td>{vianda.recipeName}</td>
                          <td>
                            <strong>
                              {formatQuantity(vianda.remainingPortions)}
                            </strong>
                          </td>
                          <td>
                            {formatProductionDateTime(vianda.producedAt)}
                          </td>
                          <td>{formatProductionDate(vianda.expirationDate)}</td>
                          <td>${formatMoney(vianda.costPerPortion)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="section-heading">
                <div>
                  <h2>Historial de producciones</h2>
                  <span>Las producciones más recientes aparecen primero.</span>
                </div>
              </div>

              {productionsLoading &&
                productions.length === 0 &&
                !productionsError && (
                  <div className="status-banner" role="status">
                    Cargando el historial de producciones…
                  </div>
                )}

              {productionsError && (
                <div className="status-banner error" role="alert">
                  <div>
                    <strong>
                      No pudimos cargar el historial de producciones.
                    </strong>
                    <p>{productionsError}</p>
                  </div>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void loadProductions()}
                  >
                    Reintentar
                  </button>
                </div>
              )}

              {!productionsLoading &&
                !productionsError &&
                productions.length === 0 && (
                  <div className="expiry-empty">
                    <div className="expiry-empty-icon">📋</div>
                    <h3>Todavía no registraste producciones</h3>
                    <p>
                      Cuando confirmes una producción, va a quedar guardada acá
                      con su costo y su vencimiento.
                    </p>
                  </div>
                )}

              {!productionsError && productions.length > 0 && (
                <div className="inventory-table-container">
                  <table className="inventory-table">
                    <thead>
                      <tr>
                        <th>Fecha de producción</th>
                        <th>Receta</th>
                        <th>Producidas</th>
                        <th>Restantes</th>
                        <th>Vence</th>
                        <th>Costo total</th>
                        <th>Costo por vianda</th>
                        <th>Notas</th>
                      </tr>
                    </thead>

                    <tbody>
                      {productions.map((production) => (
                        <tr key={production.id}>
                          <td>
                            {formatProductionDateTime(production.producedAt)}
                          </td>
                          <td>{production.recipeName}</td>
                          <td>{formatQuantity(production.portions)}</td>
                          <td>{formatQuantity(production.remainingPortions)}</td>
                          <td>
                            {formatProductionDate(production.expirationDate)}
                          </td>
                          <td>${formatMoney(production.totalCost)}</td>
                          <td>${formatMoney(production.costPerPortion)}</td>
                          <td>{production.notes || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {activeSection === "Descartes" && (
            <>
              <div className="section-heading">
                <div>
                  <h2>Descartes</h2>
                  <span>
                    Registrá pérdidas de viandas o ingredientes y consultá el
                    historial. El stock se descuenta al guardar.
                  </span>
                </div>

                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    void loadDiscards(discardFilters);
                    void loadDiscardableViandas();
                    void reloadIngredients().catch(() => {
                      // Si falla, el stock ya cargado sigue sirviendo.
                    });
                  }}
                  disabled={discardsLoading || discardableViandasLoading}
                >
                  {discardsLoading || discardableViandasLoading
                    ? "Actualizando..."
                    : "Actualizar"}
                </button>
              </div>

              {discardSuccess && (
                <div className="status-banner success" role="status">
                  <div>
                    <strong>¡Listo!</strong>
                    <p>{discardSuccess}</p>
                  </div>
                </div>
              )}

              <div className="production-card">
                <h3>Registrar descarte</h3>

                <form
                  className="ingredient-form"
                  onSubmit={handleSubmitDiscard}
                >
                  {discardFormError && (
                    <div className="form-error-banner" role="alert">
                      {discardFormError}
                    </div>
                  )}

                  <div className="form-grid">
                    <div>
                      <label htmlFor="discard-type">Qué vas a descartar</label>
                      <select
                        id="discard-type"
                        value={discardForm.itemType}
                        onChange={(e) => {
                          const itemType =
                            e.target.value === "ingredient"
                              ? "ingredient"
                              : "vianda";

                          setDiscardForm({
                            ...discardForm,
                            itemType,
                            productionId: "",
                            ingredientId: "",
                            lotId: "",
                            quantity: "",
                          });
                          setDiscardFormError(null);
                          setDiscardSuccess(null);
                        }}
                      >
                        <option value="vianda">Vianda</option>
                        <option value="ingredient">Ingrediente</option>
                      </select>
                    </div>

                    {discardIsVianda ? (
                      <div>
                        <label htmlFor="discard-production">
                          Producción de la que descartás
                        </label>
                        <select
                          id="discard-production"
                          value={discardForm.productionId}
                          onChange={(e) => {
                            setDiscardForm({
                              ...discardForm,
                              productionId: e.target.value,
                              quantity: "",
                            });
                            setDiscardFormError(null);
                            setDiscardSuccess(null);
                          }}
                          required
                        >
                          <option value="" disabled>
                            Elegí una producción
                          </option>

                          {discardableViandasSorted.map((vianda) => {
                            const status = getExpirationStatus(
                              vianda.expirationDate
                            );
                            const statusLabel =
                              status === "Vencido" ? "Vencida" : status;

                            return (
                              <option key={vianda.id} value={vianda.id}>
                                {vianda.recipeName} — vence{" "}
                                {formatProductionDate(vianda.expirationDate)} —
                                quedan {formatQuantity(vianda.remainingPortions)}{" "}
                                — ${formatMoney(vianda.costPerPortion)} por
                                vianda — {statusLabel}
                              </option>
                            );
                          })}
                        </select>

                        {discardableViandasLoading && (
                          <small className="form-hint">
                            Cargando viandas disponibles…
                          </small>
                        )}

                        {discardableViandasError && (
                          <small className="form-error">
                            {discardableViandasError}{" "}
                            <button
                              type="button"
                              className="secondary-button"
                              onClick={() => void loadDiscardableViandas()}
                            >
                              Reintentar
                            </button>
                          </small>
                        )}

                        {!discardableViandasLoading &&
                          !discardableViandasError &&
                          discardableViandasSorted.length === 0 && (
                            <small className="form-hint">
                              No hay viandas con stock para descartar. Solo
                              aparecen las producciones con porciones
                              restantes, incluidas las vencidas.
                            </small>
                          )}

                        {selectedDiscardVianda && (
                          <small className="form-hint">
                            <span
                              className={`stock-status ${getExpirationStatusClass(
                                selectedDiscardViandaStatus
                              )}`}
                            >
                              {selectedDiscardViandaStatus === "Vencido"
                                ? "Vencida"
                                : selectedDiscardViandaStatus}
                            </span>{" "}
                            Quedan{" "}
                            {formatQuantity(
                              selectedDiscardVianda.remainingPortions
                            )}{" "}
                            viandas · $
                            {formatMoney(selectedDiscardVianda.costPerPortion)}{" "}
                            por vianda.
                          </small>
                        )}
                      </div>
                    ) : (
                      <>
                        <div>
                          <label htmlFor="discard-ingredient">
                            Ingrediente
                          </label>
                          <select
                            id="discard-ingredient"
                            value={discardForm.ingredientId}
                            onChange={(e) => {
                              setDiscardForm({
                                ...discardForm,
                                ingredientId: e.target.value,
                                lotId: "",
                                quantity: "",
                              });
                              setDiscardFormError(null);
                              setDiscardSuccess(null);
                            }}
                            required
                          >
                            <option value="" disabled>
                              Elegí un ingrediente
                            </option>

                            {discardableIngredients.map((ingredient) => (
                              <option key={ingredient.id} value={ingredient.id}>
                                {ingredient.name}
                                {ingredient.active ? "" : " (inactivo)"}
                              </option>
                            ))}
                          </select>

                          {discardableIngredients.length === 0 && (
                            <small className="form-hint">
                              No hay ingredientes con stock para descartar.
                            </small>
                          )}

                          {selectedDiscardIngredient &&
                            !selectedDiscardIngredient.active && (
                              <small className="form-hint">
                                Este ingrediente está inactivo. Igual podés
                                descartar el stock que le queda.
                              </small>
                            )}
                        </div>

                        <div>
                          <label htmlFor="discard-lot">Lote</label>
                          <select
                            id="discard-lot"
                            value={discardForm.lotId}
                            onChange={(e) => {
                              setDiscardForm({
                                ...discardForm,
                                lotId: e.target.value,
                                quantity: "",
                              });
                              setDiscardFormError(null);
                              setDiscardSuccess(null);
                            }}
                            disabled={!selectedDiscardIngredient}
                            required
                          >
                            <option value="" disabled>
                              Elegí un lote
                            </option>

                            {discardableLots.map((lot) => (
                              <option key={lot.id} value={lot.id}>
                                Lote #{lot.id} — compra{" "}
                                {formatProductionDate(lot.purchaseDate)} —
                                vence{" "}
                                {lot.expirationDate
                                  ? formatProductionDate(lot.expirationDate)
                                  : "sin vencimiento"}{" "}
                                — quedan {formatQuantity(getRemaining(lot))}{" "}
                                {selectedDiscardIngredient?.unit ?? ""} — $
                                {formatMoney(lot.unitCost)} por{" "}
                                {selectedDiscardIngredient?.unit ?? ""} —{" "}
                                {getExpirationStatus(lot.expirationDate)}
                              </option>
                            ))}
                          </select>

                          {selectedDiscardIngredient &&
                            discardableLots.length === 0 && (
                              <small className="form-hint">
                                Este ingrediente no tiene lotes con stock.
                              </small>
                            )}

                          {selectedDiscardLot &&
                            selectedDiscardIngredient && (
                              <small className="form-hint">
                                <span
                                  className={`stock-status ${getExpirationStatusClass(
                                    selectedDiscardLotStatus
                                  )}`}
                                >
                                  {selectedDiscardLotStatus}
                                </span>{" "}
                                Quedan{" "}
                                {formatQuantity(
                                  getRemaining(selectedDiscardLot)
                                )}{" "}
                                {selectedDiscardIngredient.unit} · $
                                {formatMoney(selectedDiscardLot.unitCost)} por{" "}
                                {selectedDiscardIngredient.unit}.
                              </small>
                            )}
                        </div>
                      </>
                    )}

                    <div>
                      <label htmlFor="discard-quantity">
                        {discardIsVianda
                          ? "Cantidad de viandas"
                          : `Cantidad a descartar${
                              discardUnitLabel
                                ? ` (${discardUnitLabel})`
                                : ""
                            }`}
                      </label>
                      <input
                        id="discard-quantity"
                        type="number"
                        min={discardIsVianda ? "1" : "0.001"}
                        step={discardIsVianda ? "1" : "0.001"}
                        placeholder={discardIsVianda ? "Ej: 2" : "Ej: 1,5"}
                        value={discardForm.quantity}
                        onChange={(e) => {
                          setDiscardForm({
                            ...discardForm,
                            quantity: e.target.value,
                          });
                          setDiscardFormError(null);
                          setDiscardSuccess(null);
                        }}
                        required
                      />

                      {discardAvailableStock !== null && (
                        <small className="form-hint">
                          {discardIsVianda
                            ? `Quedan ${formatQuantity(
                                discardAvailableStock
                              )} viandas de esta producción.`
                            : `Quedan ${formatQuantity(
                                discardAvailableStock
                              )} ${discardUnitLabel} en este lote.`}
                        </small>
                      )}

                      {discardQuantityError && (
                        <small className="form-error">
                          {discardQuantityError}
                        </small>
                      )}
                    </div>

                    <div>
                      <label htmlFor="discard-reason">Motivo</label>
                      <select
                        id="discard-reason"
                        value={discardForm.reason}
                        onChange={(e) => {
                          setDiscardForm({
                            ...discardForm,
                            reason: e.target.value,
                            customReason:
                              e.target.value === DISCARD_OTHER_REASON
                                ? discardForm.customReason
                                : "",
                          });
                          setDiscardFormError(null);
                          setDiscardSuccess(null);
                        }}
                        required
                      >
                        <option value="" disabled>
                          Elegí un motivo
                        </option>
                        {DISCARD_REASONS.map((reason) => (
                          <option key={reason} value={reason}>
                            {reason}
                          </option>
                        ))}
                      </select>
                    </div>

                    {discardForm.reason === DISCARD_OTHER_REASON && (
                      <div>
                        <label htmlFor="discard-custom-reason">
                          Motivo (detalle)
                        </label>
                        <input
                          id="discard-custom-reason"
                          type="text"
                          maxLength={200}
                          placeholder="Ej: se cayó al transportarlo"
                          value={discardForm.customReason}
                          onChange={(e) => {
                            setDiscardForm({
                              ...discardForm,
                              customReason: e.target.value,
                            });
                            setDiscardFormError(null);
                            setDiscardSuccess(null);
                          }}
                          required
                        />
                        <small className="form-hint">
                          Escribí el motivo: es obligatorio si elegís «Otro».
                        </small>
                      </div>
                    )}

                    <div>
                      <label htmlFor="discard-datetime">
                        Fecha y hora del descarte
                      </label>
                      <input
                        id="discard-datetime"
                        type="datetime-local"
                        value={discardForm.discardedAt}
                        onChange={(e) => {
                          setDiscardForm({
                            ...discardForm,
                            discardedAt: e.target.value,
                          });
                          setDiscardFormError(null);
                          setDiscardSuccess(null);
                        }}
                        required
                      />
                    </div>
                  </div>

                  <label htmlFor="discard-notes">Notas (opcional)</label>
                  <input
                    id="discard-notes"
                    type="text"
                    maxLength={500}
                    placeholder="Ej: se rompió el envase"
                    value={discardForm.notes}
                    onChange={(e) =>
                      setDiscardForm({
                        ...discardForm,
                        notes: e.target.value,
                      })
                    }
                  />

                  <div className="production-preview">
                    <h3>Vista previa</h3>

                    {discardPreview === null ? (
                      <p className="table-note">
                        Elegí qué vas a descartar y la cantidad para ver la
                        pérdida estimada y cuánto va a quedar.
                      </p>
                    ) : (
                      <>
                        <div className="production-summary">
                          <div>
                            <span>Tipo</span>
                            <strong>
                              {discardIsVianda ? "Vianda" : "Ingrediente"}
                            </strong>
                          </div>

                          <div>
                            <span>Se descarta</span>
                            <strong>
                              {formatQuantity(discardPreview.quantity)}{" "}
                              {discardPreview.unitLabel} de{" "}
                              {discardPreview.label}
                            </strong>
                          </div>

                          <div>
                            <span>Costo unitario</span>
                            <strong>
                              {discardPreview.unitCost > 0
                                ? `$${formatMoney(
                                    discardPreview.unitCost
                                  )}${
                                    discardIsVianda
                                      ? " por vianda"
                                      : ` por ${discardUnitLabel}`
                                  }`
                                : "Sin costo registrado"}
                            </strong>
                          </div>

                          <div>
                            <span>Pérdida estimada</span>
                            <strong>
                              {discardPreview.unitCost > 0
                                ? `$${formatMoney(discardPreview.totalLoss)}`
                                : "Sin costo registrado"}
                            </strong>
                          </div>

                          <div>
                            <span>Quedarán</span>
                            <strong>
                              {discardPreview.exceeds
                                ? "No alcanza el stock"
                                : `${formatQuantity(
                                    discardPreview.remaining
                                  )} ${discardPreview.unitLabel}`}
                            </strong>
                          </div>
                        </div>

                        <p className="table-note">
                          Vas a descartar{" "}
                          {formatQuantity(discardPreview.quantity)}{" "}
                          {discardPreview.unitLabel} de {discardPreview.label}.{" "}
                          {discardPreview.unitCost > 0
                            ? `Pérdida estimada: $${formatMoney(
                                discardPreview.totalLoss
                              )}. `
                            : "No hay costo registrado para lo que elegiste: la pérdida se guarda sin valor. "}
                          {discardPreview.exceeds
                            ? `Faltan ${formatQuantity(
                                Math.abs(discardPreview.remaining)
                              )} ${discardPreview.unitLabel} para poder descartar esa cantidad.`
                            : `Quedarán ${formatQuantity(
                                discardPreview.remaining
                              )} ${discardPreview.unitLabel}.`}
                        </p>
                      </>
                    )}
                  </div>

                  <div className="form-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setDiscardForm(emptyDiscardForm(discardForm.itemType));
                        setDiscardFormError(null);
                        setDiscardSuccess(null);
                      }}
                      disabled={savingDiscard}
                    >
                      Limpiar
                    </button>

                    <button
                      type="submit"
                      className="primary-button"
                      disabled={!canSubmitDiscard}
                    >
                      {savingDiscard ? "Registrando..." : "Registrar descarte"}
                    </button>
                  </div>
                </form>
              </div>

              <div className="section-heading">
                <div>
                  <h2>Historial de descartes</h2>
                  <span>Las pérdidas más recientes aparecen primero.</span>
                </div>
              </div>

              <div className="production-card">
                <h3>Filtros</h3>

                <div className="ingredient-form">
                  <div className="form-grid">
                    <div>
                      <label htmlFor="discard-filter-type">Tipo</label>
                      <select
                        id="discard-filter-type"
                        value={discardFilters.itemType}
                        onChange={(e) => {
                          const value = e.target.value;
                          const itemType: DiscardFilters["itemType"] =
                            value === "vianda" || value === "ingredient"
                              ? value
                              : "";

                          setDiscardFilters({ ...discardFilters, itemType });
                        }}
                      >
                        <option value="">Todos</option>
                        <option value="vianda">Viandas</option>
                        <option value="ingredient">Ingredientes</option>
                      </select>
                    </div>

                    <div>
                      <label htmlFor="discard-filter-from">Desde</label>
                      <input
                        id="discard-filter-from"
                        type="date"
                        value={discardFilters.from}
                        onChange={(e) =>
                          setDiscardFilters({
                            ...discardFilters,
                            from: e.target.value,
                          })
                        }
                      />
                    </div>

                    <div>
                      <label htmlFor="discard-filter-to">Hasta</label>
                      <input
                        id="discard-filter-to"
                        type="date"
                        value={discardFilters.to}
                        onChange={(e) =>
                          setDiscardFilters({
                            ...discardFilters,
                            to: e.target.value,
                          })
                        }
                      />
                    </div>
                  </div>

                  {discardFilterError && (
                    <div className="form-error-banner" role="alert">
                      {discardFilterError}
                    </div>
                  )}

                  <p className="table-note">
                    Los filtros se aplican al cambiarlos. El rango de fechas usa
                    días de Argentina.
                  </p>
                </div>
              </div>

              <div className="stats-grid">
                <div className="stat-card">
                  <h3>{discards.length}</h3>
                  <small>Descartes mostrados</small>
                </div>

                <div className="stat-card">
                  <h3>{formatQuantity(displayedViandasDiscarded)}</h3>
                  <small>Viandas descartadas</small>
                </div>

                <div className="stat-card">
                  <h3>${formatMoney(displayedLossTotal)}</h3>
                  <small>Pérdida total mostrada</small>
                </div>
              </div>

              {discardsLoading && discards.length === 0 && !discardsError && (
                <div className="status-banner" role="status">
                  Cargando el historial de descartes…
                </div>
              )}

              {discardsError && (
                <div className="status-banner error" role="alert">
                  <div>
                    <strong>No pudimos cargar el historial de descartes.</strong>
                    <p>{discardsError}</p>
                  </div>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void loadDiscards(discardFilters)}
                  >
                    Reintentar
                  </button>
                </div>
              )}

              {!discardsLoading &&
                !discardsError &&
                discards.length === 0 && (
                  <div className="expiry-empty">
                    <div className="expiry-empty-icon">🗑️</div>
                    <h3>Todavía no hay descartes</h3>
                    <p>
                      Cuando registres una pérdida de viandas o ingredientes, va
                      a quedar guardada acá con su costo y su motivo.
                    </p>
                  </div>
                )}

              {!discardsError && discards.length > 0 && (
                <>
                  <div className="inventory-table-container">
                    <table className="inventory-table">
                      <thead>
                        <tr>
                          <th>Fecha y hora</th>
                          <th>Tipo</th>
                          <th>Receta o ingrediente</th>
                          <th>Cantidad</th>
                          <th>Costo unitario</th>
                          <th>Pérdida</th>
                          <th>Motivo</th>
                          <th>Notas</th>
                        </tr>
                      </thead>

                      <tbody>
                        {discards.map((discard) => (
                          <tr key={discard.id}>
                            <td>
                              {formatProductionDateTime(discard.discardedAt)}
                            </td>
                            <td>
                              {discard.itemType === "vianda"
                                ? "Vianda"
                                : "Ingrediente"}
                            </td>
                            <td>
                              {discard.itemType === "vianda"
                                ? discard.recipeName || "Receta sin nombre"
                                : discard.ingredientName ||
                                  "Ingrediente sin nombre"}
                              {discard.itemType === "ingredient" &&
                                discard.lotId !== null && (
                                  <small className="form-hint">
                                    {" "}
                                    · Lote #{discard.lotId}
                                  </small>
                                )}
                            </td>
                            <td>
                              {formatQuantity(discard.quantity)}{" "}
                              {discard.itemType === "vianda"
                                ? discard.quantity === 1
                                  ? "vianda"
                                  : "viandas"
                                : discard.unit ?? ""}
                            </td>
                            <td>
                              ${formatMoney(discard.unitCost)}
                              {discard.itemType === "vianda"
                                ? " por vianda"
                                : discard.unit
                                  ? ` por ${discard.unit}`
                                  : ""}
                            </td>
                            <td>${formatMoney(discard.totalLoss)}</td>
                            <td>{discard.reason}</td>
                            <td>{discard.notes || "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <p className="table-note">
                    Los descartes no se pueden editar ni borrar: quedan como
                    historial de pérdidas. La pérdida usa el costo que tenía el
                    lote o la producción al momento del descarte.
                  </p>
                </>
              )}
            </>
          )}

          {selectedRecipeId !== null && (
            <div className="modal-overlay" onClick={closeRecipeDetail}>
              <div
                className="ingredient-modal recipe-detail-modal"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="modal-header">
                  <div>
                    <h2>
                      {recipeDetail ? recipeDetail.name : "Receta"}
                      {recipeDetail && (
                        <span
                          className={`ingredient-status ${
                            recipeDetail.active ? "active" : "inactive"
                          }`}
                        >
                          {recipeDetail.active ? "Activa" : "Inactiva"}
                        </span>
                      )}
                    </h2>
                    <p>
                      {recipeDetail?.description ||
                        "Detalle de la receta y sus costos"}
                    </p>
                  </div>

                  <div className="modal-header-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        if (recipeDetail) openEditRecipeForm(recipeDetail);
                      }}
                      disabled={!recipeDetail || recipeDetailLoading}
                    >
                      Editar receta
                    </button>

                    {recipeDetail?.active && (
                      <button
                        type="button"
                        className="secondary-button danger-button"
                        onClick={() => void handleDeactivateRecipe()}
                        disabled={deactivatingRecipe}
                      >
                        {deactivatingRecipe
                          ? "Desactivando..."
                          : "Desactivar receta"}
                      </button>
                    )}

                    {recipeDetail && !recipeDetail.active && (
                      <button
                        type="button"
                        className="primary-button"
                        onClick={() => void handleReactivateRecipe()}
                        disabled={reactivatingRecipe}
                      >
                        {reactivatingRecipe
                          ? "Reactivando..."
                          : "Reactivar receta"}
                      </button>
                    )}

                    <button
                      type="button"
                      className="modal-close"
                      onClick={closeRecipeDetail}
                    >
                      ×
                    </button>
                  </div>
                </div>

                {recipeActionError && (
                  <div className="form-error-banner" role="alert">
                    {recipeActionError}
                  </div>
                )}

                {recipeDetailLoading && !recipeDetail && (
                  <div className="status-banner" role="status">
                    Cargando el detalle de la receta…
                  </div>
                )}

                {recipeDetailError && (
                  <div className="status-banner error" role="alert">
                    <div>
                      <strong>No pudimos cargar la receta.</strong>
                      <p>{recipeDetailError}</p>
                    </div>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        if (selectedRecipeId !== null) {
                          void loadRecipeDetail(selectedRecipeId);
                        }
                      }}
                    >
                      Reintentar
                    </button>
                  </div>
                )}

                {recipeDetail && (
                  <>
                    <div className="recipe-detail-meta">
                      <div>
                        <span>Rinde</span>
                        <strong>
                          {recipeDetail.portions === 1
                            ? "1 vianda"
                            : `${recipeDetail.portions} viandas`}
                        </strong>
                      </div>

                      <div>
                        <span>Vida útil por defecto</span>
                        <strong>
                          {recipeDetail.defaultShelfLifeDays === 1
                            ? "1 día"
                            : `${recipeDetail.defaultShelfLifeDays} días`}
                        </strong>
                      </div>

                      <div>
                        <span>Ingredientes</span>
                        <strong>{recipeDetail.ingredients.length}</strong>
                      </div>
                    </div>

                    <h3>Ingredientes de la receta</h3>

                    <div className="inventory-table-container">
                      <table className="inventory-table">
                        <thead>
                          <tr>
                            <th>Ingrediente</th>
                            <th>Cantidad</th>
                            <th>Equivale a</th>
                            <th>Costo promedio</th>
                            <th>Costo</th>
                          </tr>
                        </thead>

                        <tbody>
                          {recipeDetail.ingredients.map((item) => {
                            const ingredient = ingredients.find(
                              (current) => current.id === item.ingredientId
                            );
                            const unit = isIngredientUnit(item.unit)
                              ? item.unit
                              : null;
                            const hasStock =
                              ingredient !== undefined &&
                              ingredient.lots.some(
                                (lot) => getRemaining(lot) > 0
                              );

                            let equivalence = "—";

                            if (unit) {
                              const entryUnit = getRecipeEntryUnit(unit);

                              if (entryUnit !== unit) {
                                const converted = fromInventoryQuantity(
                                  item.quantity,
                                  unit,
                                  ingredient?.gramsPerUnit ?? null
                                );

                                if (converted.ok) {
                                  equivalence = `${formatQuantity(
                                    converted.quantity
                                  )} ${getRecipeEntryUnitLabel(entryUnit)}`;
                                }
                              }
                            }

                            return (
                              <tr key={item.ingredientId}>
                                <td>
                                  {item.ingredientName}
                                  {ingredient && !ingredient.active && (
                                    <span className="ingredient-status inactive">
                                      Inactivo
                                    </span>
                                  )}
                                </td>
                                <td>
                                  {formatQuantity(item.quantity)} {item.unit}
                                </td>
                                <td>{equivalence}</td>
                                <td>
                                  {hasStock
                                    ? `$${formatMoney(
                                        item.averageUnitCost
                                      )} por ${item.unit}`
                                    : "Sin compras"}
                                </td>
                                <td>
                                  {hasStock
                                    ? `$${formatMoney(item.cost)}`
                                    : "No se puede calcular"}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {!recipeDetail.costCalculable &&
                      missingRecipeCostIngredients.length > 0 && (
                        <p className="table-note">
                          No se puede calcular el costo porque falta cargar
                          compras de: {missingRecipeCostIngredients.join(", ")}.
                          Registrá una compra de esos ingredientes y volvé a
                          consultar.
                        </p>
                      )}

                    <div className="recipe-cost-summary">
                      <h3>Costos de la receta</h3>

                      {recipeDetail.costCalculable ? (
                        <>
                          <p>
                            Costo total de preparación:
                            <strong>
                              ${formatMoney(recipeDetail.totalCost)}
                            </strong>
                          </p>

                          <p>
                            Costo por vianda:
                            <strong>
                              ${formatMoney(recipeDetail.costPerPortion)}
                            </strong>
                          </p>
                        </>
                      ) : (
                        <p className="form-error">
                          No se puede calcular con los datos actuales.
                        </p>
                      )}
                    </div>

                    {!recipeDetail.active && (
                      <p className="table-note">
                        Esta receta está desactivada: no se puede usar para
                        producir y se conserva para no perder el historial.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
          {showRecipeForm && (
            <div className="modal-overlay">
              <div className="ingredient-modal">
                <div className="modal-header">
                  <div>
                    <h2>
                      {editingRecipeId === null
                        ? "Nueva receta"
                        : "Editar receta"}
                    </h2>
                    <p>
                      {editingRecipeId === null
                        ? "Registrá una preparación y sus ingredientes"
                        : "Actualizá los datos y los ingredientes de la receta"}
                    </p>
                  </div>

                  <button
                    type="button"
                    className="modal-close"
                    onClick={closeRecipeForm}
                    aria-label="Cerrar"
                  >
                    ×
                  </button>
                </div>

                <form className="ingredient-form" onSubmit={handleSaveRecipe}>
                  {recipeFormError && (
                    <div className="form-error-banner" role="alert">
                      {recipeFormError}
                    </div>
                  )}

                  <h3>Datos de la receta</h3>

                  <label htmlFor="recipe-name">Nombre de la receta</label>
                  <input
                    id="recipe-name"
                    type="text"
                    placeholder="Ej: Pollo con arroz"
                    value={recipeData.name}
                    onChange={(e) =>
                      setRecipeData({ ...recipeData, name: e.target.value })
                    }
                    required
                  />

                  <label htmlFor="recipe-description">Descripción</label>
                  <input
                    id="recipe-description"
                    type="text"
                    placeholder="Descripción opcional"
                    value={recipeData.description}
                    onChange={(e) =>
                      setRecipeData({
                        ...recipeData,
                        description: e.target.value,
                      })
                    }
                  />

                  <label htmlFor="recipe-portions">
                    Cantidad de viandas que rinde
                  </label>
                  <input
                    id="recipe-portions"
                    type="number"
                    min="1"
                    step="1"
                    value={recipeData.portions}
                    onChange={(e) =>
                      setRecipeData({
                        ...recipeData,
                        portions: Number(e.target.value),
                      })
                    }
                    required
                  />
                  <small className="form-hint">
                    Es la cantidad de viandas que sale de esta preparación.
                  </small>

                  <h3>Ingredientes de la receta</h3>

                  <div className="form-group">
                    <label htmlFor="recipe-ingredient-select">
                      Seleccionar ingrediente del inventario
                    </label>

                    <select
                      id="recipe-ingredient-select"
                      value={selectedRecipeIngredientId}
                      onChange={(e) =>
                        setSelectedRecipeIngredientId(e.target.value)
                      }
                    >
                      <option value="">Elegí un ingrediente</option>

                      {availableRecipeIngredients.map((ingredient) => (
                        <option key={ingredient.id} value={ingredient.id}>
                          {ingredient.name}
                        </option>
                      ))}
                    </select>

                    {activeIngredients.length === 0 && (
                      <small className="form-hint">
                        No hay ingredientes activos. Reactivá uno desde el
                        inventario para crear recetas.
                      </small>
                    )}

                    {activeIngredients.length > 0 &&
                      availableRecipeIngredients.length === 0 && (
                        <small className="form-hint">
                          Ya agregaste todos los ingredientes activos a esta
                          receta.
                        </small>
                      )}

                    <button
                      type="button"
                      className="secondary-button"
                      disabled={!selectedRecipeIngredientId}
                      onClick={() => {
                        const ingredientId = Number(
                          selectedRecipeIngredientId
                        );

                        setRecipeData({
                          ...recipeData,
                          ingredients: [
                            ...recipeData.ingredients,
                            { ingredientId, quantity: 0 },
                          ],
                        });

                        setSelectedRecipeIngredientId("");
                      }}
                    >
                      + Agregar ingrediente
                    </button>
                  </div>

                  <div className="recipe-ingredients-list">
                    <h4>Ingredientes agregados</h4>

                    {recipeData.ingredients.length === 0 ? (
                      <p>Todavía no agregaste ingredientes.</p>
                    ) : (
                      recipeData.ingredients.map((item) => {
                        const ingredient = ingredients.find(
                          (current) => current.id === item.ingredientId
                        );

                        if (!ingredient) return null;

                        const ingredientUnit =
                          resolveIngredientUnit(ingredient);
                        const recipeUnit = ingredientUnit
                          ? getRecipeEntryUnitLabel(
                              getRecipeEntryUnit(ingredientUnit)
                            )
                          : "cantidad";
                        const quantityInputId = `recipe-ingredient-${item.ingredientId}`;

                        return (
                          <div
                            key={item.ingredientId}
                            className="form-group"
                          >
                            <label htmlFor={quantityInputId}>
                              {ingredient.name} ({recipeUnit})
                            </label>

                            <input
                              id={quantityInputId}
                              type="number"
                              min="0"
                              step="0.001"
                              placeholder={`Cantidad en ${recipeUnit}`}
                              value={item.quantity || ""}
                              onChange={(e) => {
                                setRecipeData({
                                  ...recipeData,
                                  ingredients: recipeData.ingredients.map(
                                    (current) =>
                                      current.ingredientId ===
                                      item.ingredientId
                                        ? {
                                            ...current,
                                            quantity: Number(e.target.value),
                                          }
                                        : current
                                  ),
                                });
                              }}
                            />

                            {!ingredient.active && (
                              <small className="form-hint">
                                Este ingrediente está desactivado. Reactivalo
                                desde el inventario para poder guardar la
                                receta.
                              </small>
                            )}

                            <button
                              type="button"
                              className="secondary-button"
                              onClick={() => {
                                setRecipeData({
                                  ...recipeData,
                                  ingredients:
                                    recipeData.ingredients.filter(
                                      (current) =>
                                        current.ingredientId !==
                                        item.ingredientId
                                    ),
                                });
                              }}
                            >
                              Quitar ingrediente
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="recipe-cost-summary">
                    <h3>Costos de la receta</h3>

                    {recipeCostPreview === null ? (
                      <p>
                        Cargá las cantidades para ver el costo estimado con el
                        precio promedio de tu stock.
                      </p>
                    ) : recipeCostPreview.ok ? (
                      <>
                        <p>
                          Costo total de preparación:
                          <strong>
                            ${formatMoney(recipeCostPreview.totalCost)}
                          </strong>
                        </p>

                        <p>
                          Costo por vianda:
                          <strong>
                            ${formatMoney(recipeCostPreview.costPerPortion)}
                          </strong>
                        </p>
                      </>
                    ) : (
                      <p className="form-error">{recipeCostPreview.message}</p>
                    )}
                  </div>

                  <div className="form-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={closeRecipeForm}
                      disabled={savingRecipe}
                    >
                      Cancelar
                    </button>

                    <button
                      type="submit"
                      className="primary-button"
                      disabled={savingRecipe}
                    >
                      {savingRecipe
                        ? "Guardando..."
                        : editingRecipeId === null
                          ? "Guardar receta"
                          : "Guardar cambios"}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}

          {showIngredientForm && (
            <div className="modal-overlay">
              <div className="ingredient-modal">
                <div className="modal-header">
                  <div>
                    <h2>Nuevo ingrediente</h2>
                    <p>Registrá un ingrediente y su primera compra</p>
                  </div>

                  <button
                    type="button"
                    className="modal-close"
                    onClick={() => {
                      setFormError(null);
                      setShowIngredientForm(false);
                    }}
                  >
                    ×
                  </button>
                </div>

                <form
                  className="ingredient-form"
                  onSubmit={handleSaveIngredient}
                >
                  {formError && (
                    <div className="form-error-banner" role="alert">
                      {formError}
                    </div>
                  )}

                  <h3>Datos del ingrediente</h3>

                  <label>Nombre del ingrediente</label>
                  <input
                    type="text"
                    placeholder="Ej: Pechuga de pollo"
                    value={formData.name}
                    onChange={(e) =>
                      setFormData({ ...formData, name: e.target.value })
                    }
                    required
                  />

                  <label>Categoría</label>
                  <select
                    value={formData.category}
                    onChange={(e) =>
                      setFormData({ ...formData, category: e.target.value })
                    }
                    required
                  >
                    <option value="" disabled>
                      Seleccionar categoría
                    </option>
                    <option>Almacén</option>
                    <option>Carnes</option>
                    <option>Verduras</option>
                    <option>Lácteos</option>
                    <option>Condimentos</option>
                    <option>Otros</option>
                  </select>

                  <div className="form-divider"></div>

                  <h3>Datos de la compra inicial</h3>

                  <div className="form-grid">
                    <div>
                      <label>Cantidad comprada</label>
                      <input
                        type="number"
                        min="0.01"
                        step="any"
                        placeholder="Ej: 10"
                        value={formData.quantity}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            quantity: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
  <label>Unidad</label>
  <select
    value={formData.unit}
    onChange={(e) =>
      setFormData({ ...formData, unit: e.target.value })
    }
  >
    <option value="kg">Kilogramos</option>
    <option value="g">Gramos</option>
    <option value="l">Litros</option>
    <option value="ml">Mililitros</option>
    <option value="unidades">Unidades</option>
  </select>

  {formData.unit === "unidades" && (
    <div className="form-group">
      <label>Peso por unidad (en gramos)</label>
      <input
        type="number"
        min="0.01"
        step="0.01"
        placeholder="Ej: 50"
        value={formData.gramsPerUnit}
        onChange={(e) =>
          setFormData({
            ...formData,
            gramsPerUnit: e.target.value,
          })
        }
      />
      <small>Ejemplo: si cada huevo pesa 50 gramos, ingresá 50.</small>
    </div>
  )}
</div>

                    <div>
                      <label>Costo total de compra ($)</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        placeholder="Ej: 80000"
                        value={formData.totalCost}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            totalCost: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
                      <label>Proveedor</label>
                      <input
                        type="text"
                        placeholder="Nombre del proveedor"
                        value={formData.supplier}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            supplier: e.target.value,
                          })
                        }
                      />
                    </div>

                    <div>
                      <label>Fecha de compra</label>
                      <input
                        type="date"
                        value={formData.purchaseDate}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            purchaseDate: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
                      <label>Fecha de vencimiento</label>
                      <input
                        type="date"
                        value={formData.expirationDate}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            expirationDate: e.target.value,
                          })
                        }
                      />
                    </div>

                    <div>
                      <label>Stock mínimo</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        placeholder="Ej: 2"
                        value={formData.minStock}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            minStock: e.target.value,
                          })
                        }
                        required
                      />
                    </div>
                  </div>

                  <div className="form-divider"></div>

                  <h3>Nutrición por 100 g</h3>

                  <div className="form-grid">
                    <div>
                      <label>Calorías (kcal)</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={formData.kcalPer100g}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            kcalPer100g: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
                      <label>Proteínas (g)</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={formData.proteinGPer100g}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            proteinGPer100g: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
                      <label>Carbohidratos (g)</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={formData.carbsGPer100g}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            carbsGPer100g: e.target.value,
                          })
                        }
                        required
                      />
                    </div>

                    <div>
                      <label>Grasas (g)</label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={formData.fatGPer100g}
                        onChange={(e) =>
                          setFormData({
                            ...formData,
                            fatGPer100g: e.target.value,
                          })
                        }
                        required
                      />
                    </div>
                  </div>

                  <div className="modal-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        setFormData({
                          ...emptyForm,
                          purchaseDate: todayInArgentina(),
                        });
                        setFormError(null);
                        setShowIngredientForm(false);
                      }}
                    >
                      Cancelar
                    </button>

                    <button type="submit" className="primary-button">
                      Guardar ingrediente
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
          {showPurchaseForm && (
  <div className="modal-overlay">
    <div className="ingredient-modal">
      <div className="modal-header">
        <div>
          <h2>Registrar compra</h2>
          <p>Agregá stock a un ingrediente existente</p>
        </div>

        <button
          type="button"
          className="modal-close"
          onClick={() => setShowPurchaseForm(false)}
        >
          ×
        </button>
      </div>

      <form
        className="ingredient-form"
        onSubmit={handleSavePurchase}
      >
        <h3>Datos de la compra</h3>

        <label>Ingrediente</label>
        <select
          value={purchaseData.ingredientId}
          onChange={(e) =>
            setPurchaseData({
              ...purchaseData,
              ingredientId: e.target.value,
            })
            
          }
          required
        >
          <option value="" disabled>
            Seleccionar ingrediente
          </option>

          {activeIngredients.map((ingredient) => (
            <option key={ingredient.id} value={ingredient.id}>
              {ingredient.name}
            </option>
          ))}
        </select>

        {activeIngredients.length === 0 && (
          <small className="form-hint">
            No hay ingredientes activos. Reactivá uno desde el inventario para
            registrar compras.
          </small>
        )}

        <div className="form-grid">
          <div>
            <label>Cantidad comprada</label>
            <input
              type="number"
              min="0.01"
              step="any"
              placeholder="Ej: 10"
              value={purchaseData.quantity}
              onChange={(e) =>
                setPurchaseData({
                  ...purchaseData,
                  quantity: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Costo total de compra ($)</label>
            <input
              type="number"
              min="0"
              step="any"
              placeholder="Ej: 80000"
              value={purchaseData.totalCost}
              onChange={(e) =>
                setPurchaseData({
                  ...purchaseData,
                  totalCost: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Proveedor</label>
            <input
              type="text"
              placeholder="Nombre del proveedor"
              value={purchaseData.supplier}
              onChange={(e) =>
                setPurchaseData({
                  ...purchaseData,
                  supplier: e.target.value,
                })
              }
            />
          </div>

          <div>
            <label>Fecha de compra</label>
            <input
              type="date"
              value={purchaseData.purchaseDate}
              onChange={(e) =>
                setPurchaseData({
                  ...purchaseData,
                  purchaseDate: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Fecha de vencimiento</label>
            <input
              type="date"
              value={purchaseData.expirationDate}
              onChange={(e) =>
                setPurchaseData({
                  ...purchaseData,
                  expirationDate: e.target.value,
                })
              }
            />
          </div>
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => setShowPurchaseForm(false)}
          >
            Cancelar
          </button>

          <button type="submit" className="primary-button">
            Registrar compra
          </button>
        </div>
      </form>
    </div>
  </div>
)}
{selectedIngredient && (
  <div
    className="modal-overlay"
    onClick={() => setSelectedIngredient(null)}
  >
    <div
      className="ingredient-modal"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="modal-header">
        <div>
          <h2>
            {selectedIngredient.name}
            <span
              className={`ingredient-status ${
                selectedIngredient.active ? "active" : "inactive"
              }`}
            >
              {selectedIngredient.active ? "Activo" : "Inactivo"}
            </span>
          </h2>
          <p>Historial de compras</p>
        </div>

        <div className="modal-header-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => openEditIngredient(selectedIngredient)}
          >
            Editar
          </button>

          {!selectedIngredient.active && (
            <button
              type="button"
              className="primary-button"
              onClick={handleReactivateIngredient}
              disabled={reactivating}
            >
              {reactivating ? "Reactivando..." : "Reactivar"}
            </button>
          )}

          <button
            type="button"
            className="modal-close"
            onClick={() => setSelectedIngredient(null)}
          >
            ×
          </button>
        </div>
      </div>

      <div className="stats-grid">
        <div className="stat-card">
          <h3>
            {getStock(selectedIngredient)} {selectedIngredient.unit}
          </h3>
          <small>Stock actual</small>
        </div>

        <div className="stat-card">
          <h3>
            ${getAverageCost(selectedIngredient).toLocaleString("es-AR", {
              maximumFractionDigits: 2,
            })}
          </h3>
          <small>Costo promedio por unidad</small>
        </div>
      </div>
<div className="stats-grid">
  <div className="stat-card">
    <h3>
      {getExpirationStock(selectedIngredient, "Vencido")}{" "}
      {selectedIngredient.unit}
    </h3>
    <small>Stock vencido</small>
  </div>

  <div className="stat-card">
    <h3>
      {getExpirationStock(selectedIngredient, "Por vencer")}{" "}
      {selectedIngredient.unit}
    </h3>
    <small>Stock por vencer</small>
  </div>

  <div className="stat-card">
    <h3>
      {getExpirationStock(selectedIngredient, "Vigente")}{" "}
      {selectedIngredient.unit}
    </h3>
    <small>Stock vigente</small>
  </div>
</div>
      <h3>Compras registradas</h3>

      <div className="inventory-table-container">
        <table className="inventory-table">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Cantidad</th>
              <th>Costo por unidad</th>
              <th>Costo total</th>
              <th>Proveedor</th>
              <th>Vencimiento</th>
              <th>Estado</th>
            </tr>
          </thead>

          <tbody>
            {selectedIngredient.lots.map((lot) => (
              <tr key={lot.id}>
                <td>{lot.purchaseDate}</td>
                <td>
                  {lot.quantity} {selectedIngredient.unit}
                </td>
                <td>
                  ${lot.unitCost.toLocaleString("es-AR", {
                    maximumFractionDigits: 2,
                  })}
                </td>
                <td>
                  ${(lot.quantity * lot.unitCost).toLocaleString("es-AR", {
                    maximumFractionDigits: 2,
                  })}
                </td>
                <td>{lot.supplier || "Sin proveedor"}</td>
                <td>{lot.expirationDate || "Sin vencimiento"}</td>
                <td>
  <span
    className={`stock-status ${
      getExpirationStatus(lot.expirationDate) === "Vencido"
        ? "low"
        : getExpirationStatus(lot.expirationDate) === "Por vencer"
          ? "warning"
          : "available"
    }`}
  >
    {getExpirationStatus(lot.expirationDate)}
  </span>
</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  </div>
)}
{editingIngredient && (
  <div className="modal-overlay">
    <div className="ingredient-modal">
      <div className="modal-header">
        <div>
          <h2>Editar ingrediente</h2>
          <p>Actualizá los datos de {editingIngredient.name}</p>
        </div>

        <button
          type="button"
          className="modal-close"
          onClick={() => setEditingIngredient(null)}
        >
          ×
        </button>
      </div>

      <form className="ingredient-form" onSubmit={handleUpdateIngredient}>
        {editError && (
          <div className="form-error-banner" role="alert">
            {editError}
          </div>
        )}

        <h3>Datos del ingrediente</h3>

        <label>Nombre del ingrediente</label>
        <input
          type="text"
          value={editForm.name}
          onChange={(e) =>
            setEditForm({ ...editForm, name: e.target.value })
          }
          required
        />

        <label>Categoría</label>
        <select
          value={editForm.category}
          onChange={(e) =>
            setEditForm({ ...editForm, category: e.target.value })
          }
          required
        >
          <option value="" disabled>
            Seleccionar categoría
          </option>
          <option>Almacén</option>
          <option>Carnes</option>
          <option>Verduras</option>
          <option>Lácteos</option>
          <option>Condimentos</option>
          <option>Otros</option>
        </select>

        <div className="form-grid">
          <div>
            <label>Unidad</label>
            <select
              value={editForm.unit}
              onChange={(e) =>
                setEditForm({ ...editForm, unit: e.target.value })
              }
              disabled={!canChangeIngredientUnit(editingIngredient)}
            >
              <option value="kg">Kilogramos</option>
              <option value="g">Gramos</option>
              <option value="l">Litros</option>
              <option value="ml">Mililitros</option>
              <option value="unidades">Unidades</option>
            </select>

            {!canChangeIngredientUnit(editingIngredient) && (
              <small className="form-hint">
                No se puede cambiar la unidad porque el ingrediente tiene
                compras o recetas asociadas.
              </small>
            )}
          </div>

          <div>
            <label>Stock mínimo</label>
            <input
              type="number"
              min="0"
              step="any"
              value={editForm.minStock}
              onChange={(e) =>
                setEditForm({ ...editForm, minStock: e.target.value })
              }
              required
            />
          </div>
        </div>

        {editForm.unit === "unidades" && (
          <div className="form-group">
            <label>Peso por unidad (en gramos)</label>
            <input
              type="number"
              min="0.01"
              step="0.01"
              placeholder="Ej: 50"
              value={editForm.gramsPerUnit}
              onChange={(e) =>
                setEditForm({
                  ...editForm,
                  gramsPerUnit: e.target.value,
                })
              }
            />
            <small>Ejemplo: si cada huevo pesa 50 gramos, ingresá 50.</small>
          </div>
        )}

        <div className="form-divider"></div>

        <h3>Nutrición por 100 g</h3>

        {editingIngredient.nutrition === null && (
          <small className="form-hint">
            Este ingrediente no tiene nutrición cargada. Completá los cuatro
            valores para poder guardar.
          </small>
        )}

        <div className="form-grid">
          <div>
            <label>Calorías (kcal)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={editForm.kcalPer100g}
              onChange={(e) =>
                setEditForm({
                  ...editForm,
                  kcalPer100g: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Proteínas (g)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={editForm.proteinGPer100g}
              onChange={(e) =>
                setEditForm({
                  ...editForm,
                  proteinGPer100g: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Carbohidratos (g)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={editForm.carbsGPer100g}
              onChange={(e) =>
                setEditForm({
                  ...editForm,
                  carbsGPer100g: e.target.value,
                })
              }
              required
            />
          </div>

          <div>
            <label>Grasas (g)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={editForm.fatGPer100g}
              onChange={(e) =>
                setEditForm({
                  ...editForm,
                  fatGPer100g: e.target.value,
                })
              }
              required
            />
          </div>
        </div>

        <div className="modal-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => setEditingIngredient(null)}
            disabled={savingEdit}
          >
            Cancelar
          </button>

          <button
            type="submit"
            className="primary-button"
            disabled={savingEdit}
          >
            {savingEdit ? "Guardando..." : "Guardar cambios"}
          </button>
        </div>
      </form>
    </div>
  </div>
)}
            </>
          )}
        </section>
      </main>
    </div>
  );
}

export default App;
