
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
  computeRecipeCost,
  inventoryValue,
  weightedAverageUnitCost,
  type AverageCostLot,
  type RecipeCostItem,
} from "./shared/costs";
import { sumRemaining, type FifoStockEntry } from "./shared/fifo";
import { todayInArgentina } from "./shared/dates";
import { formatMoney, sumMoney } from "./shared/money";
import {
  fromInventoryQuantity,
  getRecipeEntryUnit,
  getRecipeEntryUnitLabel,
  isIngredientUnit,
  toInventoryQuantity,
  type IngredientUnit,
} from "./shared/units";

const menuItems = [
  { label: "Dashboard", icon: LayoutDashboard, available: true },
  { label: "Ingredientes", icon: Package, available: true },
  { label: "Recetas", icon: ChefHat, available: true },
  { label: "Producción", icon: ClipboardList, available: false },
  { label: "Ventas", icon: ShoppingCart, available: false },
  { label: "Descartes", icon: Trash2, available: false },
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
  const recipeDetailRequestRef = useRef(0);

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
                    Gestioná ingredientes, recetas y compras desde una única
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
