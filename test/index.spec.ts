import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import schema0001 from "../migrations/0001_initial_schema.sql";
import schema0002 from "../migrations/0002_recipes.sql";
import schema0003 from "../migrations/0003_ingredient_conversions.sql";
import schema0004 from "../migrations/0004_mvp_core.sql";
import schema0005 from "../migrations/0005_e2_ingredients.sql";
import schema0006 from "../migrations/0006_nutrition.sql";
import { addDaysToDate, todayInArgentina } from "../src/shared/dates";

const BASE_URL = "http://viandas-pro.test";

/**
 * Tablas del esquema, en orden inverso a sus dependencias (hijos antes que padres).
 *
 * Por qué el orden importa: D1 tiene las claves foráneas activas y `DROP TABLE`
 * hace un `DELETE FROM` implícito, así que borrar un padre con hijos vivos falla.
 * En particular `discards` referencia `productions`, por eso `discards` se borra
 * antes que `productions` (el orden del listado de dependencias no alcanza).
 * `_migration_guards` es la tabla centinela de 0004: puede quedar si una migración
 * abortó a mitad de camino.
 */
const TABLES_IN_DROP_ORDER = [
  "ingredient_nutrition",
  "_migration_guards",
  "sale_line_components",
  "sale_lines",
  "sales",
  "production_items",
  "discards",
  "productions",
  "recipe_ingredients",
  "recipes",
  "ingredient_lots",
  "ingredients",
] as const;

/**
 * Parte un archivo `.sql` en sentencias ejecutables.
 *
 * Por qué no `sql.split(";")`: un `;` dentro de un comentario `--` o dentro de un
 * literal entre comillas corta una sentencia al medio y deja trozos que D1 no
 * puede preparar. Este separador recorre el texto carácter por carácter, descarta
 * los comentarios (`--` y `/ * * /`) y respeta los literales `'...'`, `"..."` y
 * `` `...` `` (incluidos los escapes por comilla duplicada).
 */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const next = sql[index + 1];

    if (inLineComment) {
      // El comentario termina en el salto de línea; se conserva el salto para no
      // pegar dos tokens al quitar el comentario.
      if (char === "\n" || char === "\r") {
        inLineComment = false;
        current += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        current += " ";
        index += 1;
      }
      continue;
    }

    if (quote) {
      current += char;
      if (char === quote) {
        if (next === quote) {
          // Comilla duplicada ('' o ""): es un escape, no cierra el literal.
          current += next;
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (char === "-" && next === "-") {
      inLineComment = true;
      index += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }

    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      current += char;
      continue;
    }

    if (char === ";") {
      const statement = current.trim();
      if (statement) {
        statements.push(statement);
      }
      current = "";
      continue;
    }

    current += char;
  }

  const tail = current.trim();
  if (tail) {
    statements.push(tail);
  }

  return statements;
}

async function applySql(sql: string): Promise<void> {
  for (const statement of splitStatements(sql)) {
    await env.viandas_pro_db.prepare(statement).run();
  }
}

async function applySchema(): Promise<void> {
  await applySql(schema0001);
  await applySql(schema0002);
  await applySql(schema0003);
  await applySql(schema0004);
  await applySql(schema0005);
  await applySql(schema0006);
}

async function api(path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`${BASE_URL}${path}`, init);
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createIngredient(
  overrides: Record<string, unknown> = {}
): Promise<number> {
  const response = await postJson("/api/ingredients", {
    name: "Pechuga de pollo",
    category: "Carnes",
    quantity: 10,
    unit: "kg",
    totalCost: 80000,
    supplier: "Granja Sur",
    purchaseDate: "2026-12-01",
    expirationDate: "2026-12-10",
    minStock: 2,
    gramsPerUnit: null,
    nutrition: {
      kcalPer100g: 165,
      proteinGPer100g: 31,
      carbsGPer100g: 0,
      fatGPer100g: 3.6,
    },
    gramsPerMl: null,
    ...overrides,
  });

  expect(response.status).toBe(201);
  const body = (await response.json()) as { id: number };
  return body.id;
}

type IngredientLot = {
  id: number;
  quantity: number;
  remainingQuantity: number;
  unitCost: number;
};

type IngredientEntry = {
  id: number;
  name: string;
  unit: string;
  lots: IngredientLot[];
};

/** Lista de ingredientes ya tipada, para no repetir el cast en cada prueba. */
async function listIngredients(): Promise<IngredientEntry[]> {
  const response = await api("/api/ingredients");

  expect(response.status).toBe(200);
  return (await response.json()) as IngredientEntry[];
}

beforeEach(async () => {
  const drops = TABLES_IN_DROP_ORDER.map(
    (table) => `DROP TABLE IF EXISTS ${table};`
  ).join("\n");

  await env.viandas_pro_db.exec(drops);

  await applySchema();
});

describe("API de ingredientes", () => {
  it("devuelve una lista vacía cuando no hay ingredientes", async () => {
    const response = await api("/api/ingredients");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("crea un ingrediente con su primera compra y calcula el costo unitario", async () => {
    await createIngredient();

    const response = await api("/api/ingredients");
    const body = (await response.json()) as Array<{
      id: number;
      name: string;
      category: string;
      unit: string;
      minStock: number;
      gramsPerUnit: number | null;
      lots: Array<{
        quantity: number;
        unitCost: number;
        supplier: string;
        purchaseDate: string;
        expirationDate: string;
      }>;
    }>;

    expect(response.status).toBe(200);
    expect(body).toHaveLength(1);

    const ingredient = body[0];
    expect(ingredient.name).toBe("Pechuga de pollo");
    expect(ingredient.category).toBe("Carnes");
    expect(ingredient.unit).toBe("kg");
    expect(ingredient.minStock).toBe(2);
    expect(ingredient.gramsPerUnit).toBeNull();
    expect(ingredient.lots).toHaveLength(1);
    expect(ingredient.lots[0].quantity).toBe(10);
    expect(ingredient.lots[0].unitCost).toBe(8000);
    expect(ingredient.lots[0].supplier).toBe("Granja Sur");
    expect(ingredient.lots[0].purchaseDate).toBe("2026-12-01");
    expect(ingredient.lots[0].expirationDate).toBe("2026-12-10");
  });

  it("agrega una compra como lote nuevo a un ingrediente existente", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/ingredients", {
      ingredientId,
      quantity: 5,
      totalCost: 45000,
      supplier: "Otro proveedor",
      purchaseDate: "2026-12-02",
    });

    expect(response.status).toBe(201);

    const listResponse = await api("/api/ingredients");
    const body = (await listResponse.json()) as Array<{
      lots: Array<{ quantity: number; unitCost: number }>;
    }>;

    expect(body[0].lots).toHaveLength(2);
    expect(body[0].lots[1].quantity).toBe(5);
    expect(body[0].lots[1].unitCost).toBe(9000);
  });

  it("guarda el peso por unidad para ingredientes medidos en unidades", async () => {
    const ingredientId = await createIngredient({
      name: "Huevo",
      category: "Otros",
      quantity: 30,
      unit: "unidades",
      totalCost: 6000,
      minStock: 6,
      gramsPerUnit: 50,
    });

    const response = await api("/api/ingredients");
    const body = (await response.json()) as Array<{
      id: number;
      gramsPerUnit: number | null;
      lots: Array<{ unitCost: number }>;
    }>;

    expect(body[0].id).toBe(ingredientId);
    expect(body[0].gramsPerUnit).toBe(50);
    expect(body[0].lots[0].unitCost).toBe(200);
  });

  it("rechaza compras con cantidad inválida", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Arroz",
      category: "Almacén",
      quantity: 0,
      unit: "kg",
      totalCost: 1000,
      purchaseDate: "2026-12-01",
      minStock: 0,
      nutrition: {
        kcalPer100g: 165,
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      },
      gramsPerMl: null,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Revisá los datos de la compra.",
    });
  });

  it("rechaza una compra sin fecha", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Arroz",
      category: "Almacén",
      quantity: 1,
      unit: "kg",
      totalCost: 1000,
      minStock: 0,
      nutrition: {
        kcalPer100g: 165,
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      },
      gramsPerMl: null,
    });

    expect(response.status).toBe(400);
  });

  it("rechaza un peso por unidad igual a cero", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Huevo",
      category: "Otros",
      quantity: 30,
      unit: "unidades",
      totalCost: 6000,
      purchaseDate: "2026-12-01",
      minStock: 6,
      nutrition: {
        kcalPer100g: 165,
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      },
      gramsPerMl: null,
      gramsPerUnit: 0,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "El peso por unidad debe ser mayor que cero.",
    });
  });

  it("devuelve 404 para una ruta desconocida", async () => {
    const response = await api("/api/no-existe");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Ruta no encontrada." });
  });
});

describe("API de ingredientes: stock por lote y redondeo (etapa E1)", () => {
  it("la primera compra deja el lote con stock completo (remainingQuantity = quantity)", async () => {
    await createIngredient();

    const ingredients = await listIngredients();

    expect(ingredients).toHaveLength(1);
    const lot = ingredients[0].lots[0];
    // El DEFAULT 0 de `remaining_quantity` dejaría el lote sin stock. Este es el
    // caso que detecta ese bug: comprar 10 kg y que el stock quede en 0.
    expect(lot.quantity).toBe(10);
    expect(lot.remainingQuantity).toBe(10);
    expect(lot.remainingQuantity).toBe(lot.quantity);
  });

  it("una compra posterior a un ingrediente existente también nace con stock completo", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/ingredients", {
      ingredientId,
      quantity: 5,
      totalCost: 45000,
      purchaseDate: "2026-12-02",
    });
    expect(response.status).toBe(201);

    const ingredients = await listIngredients();
    const lots = ingredients[0].lots;

    expect(lots).toHaveLength(2);
    expect(lots[1].quantity).toBe(5);
    expect(lots[1].remainingQuantity).toBe(5);
  });

  it("guarda el costo unitario con precisión de 6 decimales", async () => {
    // 1000 / 3 kg = 333.333333... Con 2 decimales se perdería el costo real.
    await createIngredient({ quantity: 3, totalCost: 1000 });

    const ingredients = await listIngredients();
    const lot = ingredients[0].lots[0];

    expect(lot.quantity).toBe(3);
    expect(lot.remainingQuantity).toBe(3);
    expect(lot.unitCost).toBe(333.333333);
  });

  it("redondea la cantidad a 3 decimales y calcula el costo sobre la cantidad redondeada", async () => {
    // 0.0006 kg se guarda como 0.001 kg, y el costo unitario se calcula con ese
    // valor: 1 / 0.001 = 1000 $/kg.
    await createIngredient({ quantity: 0.0006, totalCost: 1 });

    const ingredients = await listIngredients();
    const lot = ingredients[0].lots[0];

    expect(lot.quantity).toBe(0.001);
    expect(lot.remainingQuantity).toBe(0.001);
    expect(lot.unitCost).toBe(1000);
  });

  it("rechaza una unidad desconocida y no crea el ingrediente", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Yerba",
      category: "Almacén",
      quantity: 1,
      unit: "oz",
      totalCost: 5000,
      purchaseDate: "2026-12-01",
      minStock: 0,
      nutrition: {
        kcalPer100g: 165,
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      },
      gramsPerMl: null,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "La unidad no es válida. Usá kg, g, l, ml o unidades.",
    });

    // Nada a medias: el ingrediente no se creó.
    expect(await listIngredients()).toEqual([]);
  });

  it("rechaza una cantidad que redondea a cero y no crea el ingrediente", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Azafrán",
      category: "Almacén",
      quantity: 0.0004,
      unit: "kg",
      totalCost: 500,
      purchaseDate: "2026-12-01",
      minStock: 0,
      nutrition: {
        kcalPer100g: 165,
        proteinGPer100g: 31,
        carbsGPer100g: 0,
        fatGPer100g: 3.6,
      },
      gramsPerMl: null,
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/demasiado chica/i);

    // Sin stock posible no debe quedar el ingrediente suelto ni el lote.
    expect(await listIngredients()).toEqual([]);
  });
});

describe("API de recetas", () => {
  it("devuelve una lista vacía cuando no hay recetas", async () => {
    const response = await api("/api/recipes");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("crea una receta con sus ingredientes y la devuelve en el listado", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/recipes", {
      name: "Pollo con arroz",
      description: "Receta base",
      portions: 10,
      ingredients: [{ ingredientId, quantity: 5 }],
    });

    expect(response.status).toBe(201);
    const created = (await response.json()) as {
      message: string;
      id: number;
    };
    expect(created.id).toBeGreaterThan(0);

    const listResponse = await api("/api/recipes");
    const body = (await listResponse.json()) as Array<{
      id: number;
      name: string;
      description: string;
      portions: number;
      ingredients: Array<{ ingredientId: number; quantity: number }>;
    }>;

    expect(body).toHaveLength(1);
    expect(body[0].name).toBe("Pollo con arroz");
    expect(body[0].description).toBe("Receta base");
    expect(body[0].portions).toBe(10);
    expect(body[0].ingredients).toEqual([{ ingredientId, quantity: 5 }]);
  });

  it("guarda las cantidades de receta redondeadas a 3 decimales", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/recipes", {
      name: "Receta con decimales",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 0.123456 }],
    });

    expect(response.status).toBe(201);

    const listResponse = await api("/api/recipes");
    const body = (await listResponse.json()) as Array<{
      ingredients: Array<{ ingredientId: number; quantity: number }>;
    }>;

    expect(body[0].ingredients).toEqual([
      { ingredientId, quantity: 0.123 },
    ]);
  });

  it("rechaza una cantidad de receta que se redondea a cero", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/recipes", {
      name: "Receta con cantidad invisible",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 0.0004 }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error:
        "Una de las cantidades es demasiado chica para la unidad del ingrediente. Revisala e intentá de nuevo.",
    });
  });

  it("rechaza una receta sin ingredientes", async () => {
    const response = await postJson("/api/recipes", {
      name: "Receta vacía",
      portions: 2,
      ingredients: [],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Revisá los datos de la receta.",
    });
  });

  it("rechaza una receta con porciones inválidas", async () => {
    const response = await postJson("/api/recipes", {
      name: "Receta inválida",
      portions: 0,
      ingredients: [{ ingredientId: 1, quantity: 1 }],
    });

    expect(response.status).toBe(400);
  });

  it("rechaza una receta con un ingrediente inexistente", async () => {
    const response = await postJson("/api/recipes", {
      name: "Receta fantasma",
      portions: 2,
      ingredients: [{ ingredientId: 999, quantity: 1 }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Uno de los ingredientes no existe.",
    });
  });

  it("rechaza métodos no permitidos", async () => {
    const response = await api("/api/recipes", { method: "PUT" });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({
      error: "Método no permitido.",
    });
  });
});

type NutritionApi = {
  kcalPer100g: number;
  proteinGPer100g: number;
  carbsGPer100g: number;
  fatGPer100g: number;
};

type IngredientApi = {
  id: number;
  name: string;
  category: string;
  unit: string;
  minStock: number;
  gramsPerUnit: number | null;
  nutrition: NutritionApi | null;
  gramsPerMl: number | null;
  nameKey: string | null;
  active: boolean;
  lots: Array<{
    id: number;
    quantity: number;
    remainingQuantity: number;
    unitCost: number;
    supplier: string;
    purchaseDate: string;
    expirationDate: string;
  }>;
};

/** Valores del fixture ya usado en el resto del archivo. No se inventan datos. */
const FIXTURE_NUTRITION: NutritionApi = {
  kcalPer100g: 165,
  proteinGPer100g: 31,
  carbsGPer100g: 0,
  fatGPer100g: 3.6,
};

const DUPLICATE_ERROR = "Ya existe un ingrediente con ese nombre.";

/** Payload base local: no se toca `createIngredient`, que exige 201. */
function ingredientBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name: "Pechuga de pollo",
    category: "Carnes",
    quantity: 10,
    unit: "kg",
    totalCost: 80000,
    supplier: "Granja Sur",
    purchaseDate: "2026-12-01",
    expirationDate: "2026-12-10",
    minStock: 2,
    gramsPerUnit: null,
    nutrition: { ...FIXTURE_NUTRITION },
    gramsPerMl: null,
    ...overrides,
  };
}

async function listIngredientsE2(): Promise<IngredientApi[]> {
  const response = await api("/api/ingredients");

  expect(response.status).toBe(200);
  return (await response.json()) as IngredientApi[];
}

function findIngredient(ingredients: IngredientApi[], id: number): IngredientApi {
  const found = ingredients.find((ingredient) => ingredient.id === id);

  if (!found) {
    throw new Error(`No se encontró el ingrediente ${id} en el listado.`);
  }

  return found;
}

async function countRows(
  table:
    | "ingredients"
    | "ingredient_lots"
    | "ingredient_nutrition"
    | "recipes"
    | "recipe_ingredients"
): Promise<number> {
  const row = await env.viandas_pro_db
    .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
    .first<{ count: number }>();

  return row?.count ?? -1;
}

/** Ingrediente al que apunta un lote concreto, leído directo de la base. */
async function lotIngredientId(lotId: number): Promise<number> {
  const row = await env.viandas_pro_db
    .prepare("SELECT ingredient_id FROM ingredient_lots WHERE id = ?")
    .bind(lotId)
    .first<{ ingredient_id: number }>();

  return row?.ingredient_id ?? -1;
}

describe("API de ingredientes: nutrición y clave de nombre (etapa E2)", () => {
  it("devuelve la nutrición, la clave de nombre y la densidad del ingrediente creado por API", async () => {
    const chickenId = await createIngredient();
    const milkId = await createIngredient({
      name: "Leche entera",
      category: "Lácteos",
      quantity: 5,
      unit: "l",
      totalCost: 7500,
      gramsPerMl: 1.03,
    });

    const ingredients = await listIngredientsE2();
    const chicken = findIngredient(ingredients, chickenId);
    const milk = findIngredient(ingredients, milkId);

    expect(chicken.nutrition).toEqual(FIXTURE_NUTRITION);
    expect(chicken.nameKey).toBe("pechuga de pollo");
    expect(chicken.active).toBe(true);
    expect(chicken.gramsPerMl).toBeNull();

    expect(milk.nutrition).toEqual(FIXTURE_NUTRITION);
    expect(milk.nameKey).toBe("leche entera");
    expect(milk.active).toBe(true);
    expect(milk.gramsPerMl).toBe(1.03);
  });

  it("devuelve nutrition null (nunca ceros) para un ingrediente insertado directo en la base", async () => {
    const inserted = await env.viandas_pro_db
      .prepare(
        `INSERT INTO ingredients (name, category, unit, min_stock)
         VALUES (?, ?, ?, ?)`
      )
      .bind("Lentejas", "Almacén", "kg", 1)
      .run();
    const directId = Number(inserted.meta.last_row_id);

    await env.viandas_pro_db
      .prepare(
        `INSERT INTO ingredient_lots
         (ingredient_id, quantity, remaining_quantity, unit_cost, purchase_date)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(directId, 4, 4, 1200, "2026-12-01")
      .run();

    const ingredients = await listIngredientsE2();

    expect(ingredients).toHaveLength(1);
    const ingredient = findIngredient(ingredients, directId);
    // La ausencia de fila significa "pendiente", no "0 kcal / 0 macros".
    expect(ingredient.nutrition).toBeNull();
    expect(ingredient.nameKey).toBeNull();
    expect(ingredient.active).toBe(true);
    expect(ingredient.gramsPerMl).toBeNull();
    expect(ingredient.lots).toHaveLength(1);
  });

  it("mantiene los campos previos del listado y ordena por nombre", async () => {
    await createIngredient({ name: "Zanahoria", category: "Verduras" });
    await createIngredient({
      name: "Aceite de oliva",
      category: "Almacén",
      quantity: 2,
      unit: "l",
      totalCost: 9000,
    });

    const ingredients = await listIngredientsE2();

    expect(ingredients.map((ingredient) => ingredient.name)).toEqual([
      "Aceite de oliva",
      "Zanahoria",
    ]);

    for (const ingredient of ingredients) {
      expect(Array.isArray(ingredient.lots)).toBe(true);
      expect(ingredient).toHaveProperty("minStock");
      expect(ingredient).toHaveProperty("gramsPerUnit");
      expect(ingredient).toHaveProperty("nutrition");
      expect(ingredient).toHaveProperty("gramsPerMl");
      expect(ingredient).toHaveProperty("nameKey");
      expect(ingredient).toHaveProperty("active");
    }

    expect(ingredients[0].unit).toBe("l");
    expect(ingredients[0].minStock).toBe(2);
    expect(ingredients[0].gramsPerUnit).toBeNull();
    expect(ingredients[0].lots).toHaveLength(1);
  });

  it("rechaza el alta sin nutrition y no escribe el ingrediente ni el lote", async () => {
    const response = await postJson(
      "/api/ingredients",
      ingredientBody({ nutrition: undefined })
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/datos nutricionales/i);

    expect(await listIngredientsE2()).toEqual([]);
    expect(await countRows("ingredients")).toBe(0);
    expect(await countRows("ingredient_lots")).toBe(0);
    expect(await countRows("ingredient_nutrition")).toBe(0);
  });

  it("rechaza nutrition con calorías negativas y no escribe nada", async () => {
    const response = await postJson(
      "/api/ingredients",
      ingredientBody({
        nutrition: { ...FIXTURE_NUTRITION, kcalPer100g: -1 },
      })
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/datos nutricionales/i);

    expect(await countRows("ingredients")).toBe(0);
    expect(await countRows("ingredient_lots")).toBe(0);
    expect(await countRows("ingredient_nutrition")).toBe(0);
  });

  it("rechaza nutrition incompleta (falta fatGPer100g)", async () => {
    const response = await postJson(
      "/api/ingredients",
      ingredientBody({
        nutrition: {
          kcalPer100g: 165,
          proteinGPer100g: 31,
          carbsGPer100g: 0,
        },
      })
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/datos nutricionales/i);

    expect(await listIngredientsE2()).toEqual([]);
  });

  it("rechaza nutrition con un string o un valor no finito", async () => {
    const cases: Array<Record<string, unknown>> = [
      { ...FIXTURE_NUTRITION, kcalPer100g: "Infinity" },
      // JSON.stringify convierte NaN en null: se manda como no numérico.
      { ...FIXTURE_NUTRITION, proteinGPer100g: Number.NaN },
    ];

    for (const nutrition of cases) {
      const response = await postJson(
        "/api/ingredients",
        ingredientBody({ nutrition })
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/datos nutricionales/i);
    }

    expect(await listIngredientsE2()).toEqual([]);
    expect(await countRows("ingredients")).toBe(0);
  });

  it("acepta los cuatro valores nutricionales en cero y los devuelve como ceros", async () => {
    const zeroNutrition: NutritionApi = {
      kcalPer100g: 0,
      proteinGPer100g: 0,
      carbsGPer100g: 0,
      fatGPer100g: 0,
    };

    const ingredientId = await createIngredient({ nutrition: zeroNutrition });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    // 0 es un dato válido y no debe confundirse con "sin cargar".
    expect(ingredient.nutrition).not.toBeNull();
    expect(ingredient.nutrition).toEqual(zeroNutrition);
  });

  it("rechaza un nombre vacío o formado solo por espacios", async () => {
    for (const name of ["", "   "]) {
      const response = await postJson(
        "/api/ingredients",
        ingredientBody({ name })
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toMatch(/Revisá los datos del ingrediente/i);
    }

    expect(await listIngredientsE2()).toEqual([]);
    expect(await countRows("ingredients")).toBe(0);
  });

  it("rechaza una densidad de cero y guarda la densidad válida", async () => {
    const rejected = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "Aceite", gramsPerMl: 0 })
    );

    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error: "La densidad debe ser mayor que cero (gramos por mililitro).",
    });
    expect(await listIngredientsE2()).toEqual([]);

    const accepted = await postJson(
      "/api/ingredients",
      ingredientBody({
        name: "Aceite",
        unit: "l",
        quantity: 2,
        totalCost: 5000,
        gramsPerMl: 0.92,
      })
    );

    expect(accepted.status).toBe(201);
    const created = (await accepted.json()) as { id: number };
    const ingredient = findIngredient(
      await listIngredientsE2(),
      created.id
    );

    expect(ingredient.gramsPerMl).toBe(0.92);
  });

  it("escribe el lote y la nutrición con el id del ingrediente creado", async () => {
    const ingredientId = await createIngredient();

    const lotRows = await env.viandas_pro_db
      .prepare("SELECT ingredient_id FROM ingredient_lots")
      .all<{ ingredient_id: number }>();
    const nutritionRows = await env.viandas_pro_db
      .prepare("SELECT ingredient_id FROM ingredient_nutrition")
      .all<{ ingredient_id: number }>();

    expect(lotRows.results).toHaveLength(1);
    expect(lotRows.results[0].ingredient_id).toBe(ingredientId);
    expect(nutritionRows.results).toHaveLength(1);
    expect(nutritionRows.results[0].ingredient_id).toBe(ingredientId);
  });

  it("no deja filas a medias cuando el alta falla", async () => {
    const withoutNutrition = await postJson(
      "/api/ingredients",
      ingredientBody({ nutrition: undefined })
    );
    const negativeKcal = await postJson(
      "/api/ingredients",
      ingredientBody({
        nutrition: { ...FIXTURE_NUTRITION, kcalPer100g: -1 },
      })
    );

    expect(withoutNutrition.status).toBe(400);
    expect(negativeKcal.status).toBe(400);

    expect(await countRows("ingredients")).toBe(0);
    expect(await countRows("ingredient_lots")).toBe(0);
    expect(await countRows("ingredient_nutrition")).toBe(0);
  });

  it("rechaza un duplicado que solo difiere en espacios y mayúsculas", async () => {
    const first = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "Pollo" })
    );
    expect(first.status).toBe(201);

    const second = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "  pollo  " })
    );

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: DUPLICATE_ERROR });

    expect(await countRows("ingredients")).toBe(1);
    expect(await countRows("ingredient_lots")).toBe(1);
    expect(await countRows("ingredient_nutrition")).toBe(1);
  });

  it("rechaza un duplicado escrito en mayúsculas", async () => {
    const first = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "pollo" })
    );
    expect(first.status).toBe(201);

    const second = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "POLLO" })
    );

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: DUPLICATE_ERROR });
    expect(await countRows("ingredients")).toBe(1);
  });

  it("rechaza un duplicado que solo difiere en tildes y ñ", async () => {
    const first = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "Ñandú" })
    );
    expect(first.status).toBe(201);

    const second = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "ñandu" })
    );

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: DUPLICATE_ERROR });

    // Este es el caso que justifica `name_key`: lower() de SQLite no quita tildes.
    const ingredients = await listIngredientsE2();
    expect(ingredients).toHaveLength(1);
    expect(ingredients[0].name).toBe("Ñandú");
    expect(ingredients[0].nameKey).toBe("nandu");
    expect(await countRows("ingredient_lots")).toBe(1);
  });

  it("guarda el nombre tal como lo escribió el usuario y la clave normalizada", async () => {
    const ingredientId = await createIngredient({ name: "  Pollo  " });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.name).toBe("Pollo");
    expect(ingredient.nameKey).toBe("pollo");
  });

  it("registra una compra sobre un ingrediente existente sin exigir nutrition", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/ingredients", {
      ingredientId,
      quantity: 5,
      totalCost: 45000,
      supplier: "Otro proveedor",
      purchaseDate: "2026-12-02",
    });

    expect(response.status).toBe(201);

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.lots).toHaveLength(2);
    expect(ingredient.lots[1].quantity).toBe(5);
    // La compra no crea ni pisa la fila de nutrición del ingrediente.
    expect(await countRows("ingredient_nutrition")).toBe(1);
    expect(ingredient.nutrition).toEqual(FIXTURE_NUTRITION);
  });
});

describe("API de ingredientes: regresión del alta atómica (etapa E2)", () => {
  it("asigna la nutrición al ingrediente y no al id del lote cuando los ids ya divergen", async () => {
    // Regresión: el alta usaba `last_insert_rowid()` para el `ingredient_id` del
    // lote y de la nutrición. Como el lote se inserta antes que la nutrición,
    // después de insertar el lote ese valor apunta al id DEL LOTE, no al del
    // ingrediente. Con la base vacía ambos ids coinciden y el bug queda oculto;
    // una compra previa los desincroniza y el alta fallaba con 500 por clave
    // foránea rota. La nutrición debe apuntar siempre al id del ingrediente.
    const ingredientA = await createIngredient();

    // Compra sobre A: crea un segundo lote y hace que `ingredient_lots.id` deje
    // de coincidir con `ingredients.id` en las altas siguientes.
    const purchase = await postJson("/api/ingredients", {
      ingredientId: ingredientA,
      quantity: 5,
      totalCost: 45000,
      purchaseDate: "2026-12-02",
    });
    expect(purchase.status).toBe(201);

    // B y C se crean con 201 (el helper exige 201). Con el bug, el alta de B ya
    // devolvía 500 y no llegaba a existir.
    const ingredientB = await createIngredient({
      name: "Zanahoria",
      category: "Verduras",
    });
    const ingredientC = await createIngredient({
      name: "Morrón rojo",
      category: "Verduras",
      quantity: 3,
      totalCost: 4500,
    });

    expect(new Set([ingredientA, ingredientB, ingredientC]).size).toBe(3);

    const ingredients = await listIngredientsE2();
    const lotB = findIngredient(ingredients, ingredientB).lots[0];
    const lotC = findIngredient(ingredients, ingredientC).lots[0];

    // Condición que disparaba el bug: el id del lote recién creado no coincide
    // con el id del ingrediente. Si coincidieran, el escenario no probaría nada.
    expect(lotB.id).not.toBe(ingredientB);
    expect(lotC.id).not.toBe(ingredientC);

    // El lote apunta al ingrediente correcto.
    expect(await lotIngredientId(lotB.id)).toBe(ingredientB);
    expect(await lotIngredientId(lotC.id)).toBe(ingredientC);

    // La nutrición apunta al ingrediente y no al id del lote.
    const nutritionRows = await env.viandas_pro_db
      .prepare(
        "SELECT ingredient_id FROM ingredient_nutrition ORDER BY ingredient_id"
      )
      .all<{ ingredient_id: number }>();

    expect(nutritionRows.results.map((row) => row.ingredient_id)).toEqual([
      ingredientA,
      ingredientB,
      ingredientC,
    ]);

    // El listado devuelve los tres con su nutrición completa y correcta.
    for (const id of [ingredientA, ingredientB, ingredientC]) {
      expect(findIngredient(ingredients, id).nutrition).toEqual(
        FIXTURE_NUTRITION
      );
    }
  });
});

// ---------------------------------------------------------------------------
// E2: edición, baja y compras
// ---------------------------------------------------------------------------

const NUTRITION_REQUIRED_ERROR =
  "Faltan o son inválidos los datos nutricionales del ingrediente. Cargá calorías, proteínas, carbohidratos y grasas por 100 g (pueden ser 0).";

/**
 * Payload de edición: a diferencia del alta, no lleva datos de compra y el
 * servidor exige el cuerpo completo (nombre, unidad, stock y nutrición).
 */
function editIngredientBody(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name: "Pechuga de pollo",
    category: "Carnes",
    unit: "kg",
    minStock: 2,
    gramsPerUnit: null,
    gramsPerMl: null,
    nutrition: { ...FIXTURE_NUTRITION },
    ...overrides,
  };
}

async function putIngredient(
  id: number | string,
  body: unknown
): Promise<Response> {
  return api(`/api/ingredients/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * Baja lógica por API. Se usa con un ingrediente que ya tiene al menos un lote
 * para que `DELETE` desactive en vez de borrar físicamente (N3).
 */
async function deactivateIngredient(id: number): Promise<void> {
  const response = await api(`/api/ingredients/${id}`, { method: "DELETE" });

  expect(response.status).toBe(200);
}

/** Inserta un ingrediente por SQL directo: sin lote y sin `name_key`. */
async function insertIngredientDirect(
  name: string,
  unit = "kg"
): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredients (name, category, unit, min_stock)
       VALUES (?, ?, ?, ?)`
    )
    .bind(name, "Almacén", unit, 1)
    .run();

  return Number(inserted.meta.last_row_id);
}

async function insertNutritionFixture(ingredientId: number): Promise<void> {
  await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredient_nutrition
       (ingredient_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(
      ingredientId,
      FIXTURE_NUTRITION.kcalPer100g,
      FIXTURE_NUTRITION.proteinGPer100g,
      FIXTURE_NUTRITION.carbsGPer100g,
      FIXTURE_NUTRITION.fatGPer100g
    )
    .run();
}

type PurchaseApi = {
  id: number;
  ingredientId: number;
  ingredientName: string;
  ingredientUnit: string;
  quantity: number;
  remainingQuantity: number;
  unitCost: number;
  totalCost: number;
  supplier: string;
  purchaseDate: string;
  expirationDate: string;
  active: boolean;
};

const PURCHASE_KEYS = [
  "active",
  "expirationDate",
  "id",
  "ingredientId",
  "ingredientName",
  "ingredientUnit",
  "purchaseDate",
  "quantity",
  "remainingQuantity",
  "supplier",
  "totalCost",
  "unitCost",
];

async function listPurchases(query = ""): Promise<PurchaseApi[]> {
  const response = await api(`/api/purchases${query}`);

  expect(response.status).toBe(200);
  return (await response.json()) as PurchaseApi[];
}

/** Registra una compra sobre un ingrediente existente (siempre exige 201). */
async function addPurchase(
  ingredientId: number,
  overrides: Record<string, unknown> = {}
): Promise<void> {
  const response = await postJson("/api/ingredients", {
    ingredientId,
    quantity: 5,
    totalCost: 45000,
    purchaseDate: "2026-12-02",
    ...overrides,
  });

  expect(response.status).toBe(201);
}

describe("API de ingredientes: edición (PUT, etapa E2)", () => {
  it("actualiza datos maestros, nutrición y clave de nombre", async () => {
    const ingredientId = await createIngredient();

    const zeroNutrition: NutritionApi = {
      kcalPer100g: 0,
      proteinGPer100g: 0,
      carbsGPer100g: 0,
      fatGPer100g: 0,
    };

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({
        name: "  Pechuga de pavo  ",
        category: "Aves",
        minStock: 7,
        gramsPerUnit: 250,
        gramsPerMl: 1.02,
        nutrition: zeroNutrition,
      })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Ingrediente actualizado correctamente.",
      id: ingredientId,
    });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.name).toBe("Pechuga de pavo");
    expect(ingredient.nameKey).toBe("pechuga de pavo");
    expect(ingredient.category).toBe("Aves");
    expect(ingredient.unit).toBe("kg");
    expect(ingredient.minStock).toBe(7);
    expect(ingredient.gramsPerUnit).toBe(250);
    expect(ingredient.gramsPerMl).toBe(1.02);
    expect(ingredient.nutrition).toEqual(zeroNutrition);
  });

  it("rechaza el nombre de otro ingrediente y no toca el original", async () => {
    const chickenId = await createIngredient();
    await createIngredient({
      name: "Zanahoria",
      category: "Verduras",
      quantity: 2,
      totalCost: 3000,
    });

    const response = await putIngredient(
      chickenId,
      editIngredientBody({ name: "Zanahoria" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: DUPLICATE_ERROR });

    const chicken = findIngredient(await listIngredientsE2(), chickenId);

    expect(chicken.name).toBe("Pechuga de pollo");
    expect(chicken.nameKey).toBe("pechuga de pollo");
    expect(chicken.category).toBe("Carnes");
    expect(chicken.nutrition).toEqual(FIXTURE_NUTRITION);
  });

  it("acepta su propio nombre con otros espacios y mayúsculas", async () => {
    const ingredientId = await createIngredient({ name: "Pollo" });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "  POLLO  " })
    );

    expect(response.status).toBe(200);

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.name).toBe("POLLO");
    expect(ingredient.nameKey).toBe("pollo");
  });

  it("rechaza un duplicado que solo difiere en tildes y ñ", async () => {
    await createIngredient({ name: "Ñandú" });
    const polloId = await createIngredient({ name: "Pollo" });

    const response = await putIngredient(
      polloId,
      editIngredientBody({ name: "ñandu" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: DUPLICATE_ERROR });

    const pollo = findIngredient(await listIngredientsE2(), polloId);

    expect(pollo.name).toBe("Pollo");
    expect(pollo.nameKey).toBe("pollo");
  });

  it("rechaza cambiar la unidad cuando el ingrediente ya tiene compras", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ unit: "g" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "No se puede cambiar la unidad de un ingrediente que ya tiene compras registradas.",
    });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.unit).toBe("kg");
  });

  it("permite cambiar la unidad cuando el ingrediente no tiene compras", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "Lentejas", unit: "g", category: "Almacén" })
    );

    expect(response.status).toBe(200);

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.unit).toBe("g");
    expect(ingredient.name).toBe("Lentejas");
    expect(ingredient.nameKey).toBe("lentejas");
    expect(ingredient.lots).toEqual([]);
  });

  it("rechaza una unidad inválida sin escribir cambios", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ unit: "lb" })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "La unidad no es válida. Usá kg, g, l, ml o unidades.",
    });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.unit).toBe("kg");
  });

  it("rechaza la edición sin nutrition y conserva nombre y nutrición", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({
        name: "Pechuga editada",
        nutrition: undefined,
      })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: NUTRITION_REQUIRED_ERROR,
    });

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.name).toBe("Pechuga de pollo");
    expect(ingredient.nameKey).toBe("pechuga de pollo");
    expect(ingredient.nutrition).toEqual(FIXTURE_NUTRITION);
  });

  it("rechaza nutrición negativa, densidad cero y stock mínimo negativo sin escribir", async () => {
    const ingredientId = await createIngredient();

    const invalidCases: Array<{
      body: Record<string, unknown>;
      error: RegExp;
    }> = [
      {
        body: { nutrition: { ...FIXTURE_NUTRITION, kcalPer100g: -1 } },
        error: /datos nutricionales/i,
      },
      {
        body: { gramsPerMl: 0 },
        error: /densidad/i,
      },
      {
        body: { minStock: -1 },
        error: /stock mínimo/i,
      },
    ];

    for (const invalidCase of invalidCases) {
      const response = await putIngredient(
        ingredientId,
        editIngredientBody({
          name: "Pechuga editada",
          ...invalidCase.body,
        })
      );

      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error: string };
      expect(payload.error).toMatch(invalidCase.error);
    }

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.name).toBe("Pechuga de pollo");
    expect(ingredient.nutrition).toEqual(FIXTURE_NUTRITION);
    expect(ingredient.minStock).toBe(2);
    expect(ingredient.gramsPerMl).toBeNull();
  });

  it("responde 404 sin el ingrediente, 400 con id 0 y 404 con id no numérico", async () => {
    const ingredientId = await createIngredient();

    const missing = await putIngredient(
      ingredientId + 1000,
      editIngredientBody()
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: "El ingrediente no existe.",
    });

    const zero = await putIngredient(0, editIngredientBody());
    expect(zero.status).toBe(400);
    expect(await zero.json()).toEqual({
      error: "ID de ingrediente inválido.",
    });

    const notANumber = await putIngredient("abc", editIngredientBody());
    expect(notANumber.status).toBe(404);
    expect(await notANumber.json()).toEqual({
      error: "Ruta no encontrada.",
    });
  });

  it("no altera los lotes ni el valor de inventario", async () => {
    const ingredientId = await createIngredient();
    const before = findIngredient(await listIngredientsE2(), ingredientId);
    const valueBefore = before.lots.reduce(
      (total, lot) => total + lot.remainingQuantity * lot.unitCost,
      0
    );

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({
        name: "Pechuga de pollo premium",
        minStock: 9,
        gramsPerUnit: 1200,
        gramsPerMl: 1.01,
      })
    );

    expect(response.status).toBe(200);

    const after = findIngredient(await listIngredientsE2(), ingredientId);
    const valueAfter = after.lots.reduce(
      (total, lot) => total + lot.remainingQuantity * lot.unitCost,
      0
    );

    expect(after.lots).toEqual(before.lots);
    expect(valueAfter).toBe(valueBefore);
  });
});

describe("API de ingredientes: reactivación (PUT, etapa E2)", () => {
  it("reactiva un ingrediente inactivo con lotes y conserva el stock", async () => {
    const ingredientId = await createIngredient();

    const deactivated = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });
    expect(deactivated.status).toBe(200);

    const before = findIngredient(await listIngredientsE2(), ingredientId);
    expect(before.active).toBe(false);

    const response = await putIngredient(ingredientId, { active: true });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Ingrediente reactivado correctamente.",
      id: ingredientId,
      active: true,
    });

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(true);
    expect(after.lots).toEqual(before.lots);
    expect(after.nutrition).toEqual(before.nutrition);
    expect(after.name).toBe(before.name);
    expect(after.unit).toBe(before.unit);
  });

  it("reactiva un ingrediente inactivo sin lotes asociado a una receta", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    const recipeResponse = await postJson("/api/recipes", {
      name: "Guiso de lentejas",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });
    expect(recipeResponse.status).toBe(201);

    const deactivated = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });
    expect(deactivated.status).toBe(200);
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(false);

    const response = await putIngredient(ingredientId, { active: true });

    expect(response.status).toBe(200);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(true);
    expect(after.lots).toEqual([]);
  });

  it("es idempotente: reactivar un ingrediente activo vuelve a responder 200", async () => {
    const ingredientId = await createIngredient();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await putIngredient(ingredientId, { active: true });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        message: "Ingrediente reactivado correctamente.",
        id: ingredientId,
        active: true,
      });
    }

    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(true);
  });

  it("responde 404 al reactivar un ingrediente inexistente", async () => {
    const response = await putIngredient(9999, { active: true });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "El ingrediente no existe.",
    });
  });

  it("rechaza un active que no sea booleano", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(ingredientId, { active: "true" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "El estado del ingrediente no es válido.",
    });
  });

  it("rechaza active:false porque la baja se hace con DELETE", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(ingredientId, { active: false });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Para desactivar un ingrediente usá la opción de baja.",
    });
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(true);
  });

  it("una edición completa sin active conserva el estado inactivo", async () => {
    const ingredientId = await createIngredient();

    await api(`/api/ingredients/${ingredientId}`, { method: "DELETE" });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "Pechuga editada" })
    );

    expect(response.status).toBe(200);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(false);
    expect(after.name).toBe("Pechuga editada");
  });

  it("una edición completa con active:true reactiva y actualiza los datos", async () => {
    const ingredientId = await createIngredient();

    await api(`/api/ingredients/${ingredientId}`, { method: "DELETE" });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "Pechuga reactivada", active: true })
    );

    expect(response.status).toBe(200);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(true);
    expect(after.name).toBe("Pechuga reactivada");
  });

  it("no reactiva si otra validación falla en el mismo PUT", async () => {
    const ingredientId = await createIngredient();

    await api(`/api/ingredients/${ingredientId}`, { method: "DELETE" });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ active: true, minStock: -1 })
    );

    expect(response.status).toBe(400);
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(false);
  });

  it("rechaza un body vacío como edición incompleta, no como reactivación", async () => {
    const ingredientId = await createIngredient();

    const response = await putIngredient(ingredientId, {});

    expect(response.status).toBe(400);
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(true);
  });
});

describe("API de ingredientes: cambio de unidad con recetas (PUT, etapa E2)", () => {
  it("rechaza cambiar la unidad si el ingrediente está asociado a una receta", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    const recipeResponse = await postJson("/api/recipes", {
      name: "Guiso de lentejas",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });
    expect(recipeResponse.status).toBe(201);

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "Lentejas", unit: "g", category: "Almacén" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "No se puede cambiar la unidad de un ingrediente que está asociado a recetas.",
    });

    expect(
      findIngredient(await listIngredientsE2(), ingredientId).unit
    ).toBe("kg");
  });

  it("rechaza el cambio de unidad sin modificar otros campos enviados", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    await postJson("/api/recipes", {
      name: "Guiso de lentejas",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({
        name: "Lentejas editadas",
        unit: "g",
        category: "Almacén",
        minStock: 9,
      })
    );

    expect(response.status).toBe(409);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.unit).toBe("kg");
    expect(after.name).toBe("Lentejas");
    expect(after.category).toBe("Almacén");
    expect(after.minStock).toBe(1);
  });

  it("permite guardar con la misma unidad aunque haya receta", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    await postJson("/api/recipes", {
      name: "Guiso de lentejas",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ name: "Lentejas", unit: "kg", category: "Almacén" })
    );

    expect(response.status).toBe(200);
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).unit
    ).toBe("kg");
  });

  it("si hay compras y recetas, prioriza el mensaje de compras", async () => {
    const ingredientId = await createIngredient();

    await postJson("/api/recipes", {
      name: "Pollo al horno",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    const response = await putIngredient(
      ingredientId,
      editIngredientBody({ unit: "g" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "No se puede cambiar la unidad de un ingrediente que ya tiene compras registradas.",
    });
  });
});

describe("API de ingredientes: baja (DELETE, etapa E2)", () => {
  it("borra físicamente un ingrediente sin referencias y sin nutrición huérfana", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");
    await insertNutritionFixture(ingredientId);

    expect(await countRows("ingredient_nutrition")).toBe(1);

    const response = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Ingrediente eliminado.",
      deleted: true,
      deactivated: false,
    });

    expect(await listIngredientsE2()).toEqual([]);
    expect(await countRows("ingredients")).toBe(0);
    expect(await countRows("ingredient_lots")).toBe(0);
    expect(await countRows("ingredient_nutrition")).toBe(0);
  });

  it("desactiva un ingrediente con lotes y conserva el stock", async () => {
    const ingredientId = await createIngredient();
    const before = findIngredient(await listIngredientsE2(), ingredientId);
    const remainingBefore = before.lots[0].remainingQuantity;

    const response = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      message: string;
      deleted: boolean;
      deactivated: boolean;
    };

    expect(body.deleted).toBe(false);
    expect(body.deactivated).toBe(true);
    expect(body.message).toMatch(/desactivado/i);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(false);
    expect(after.lots).toHaveLength(1);
    expect(after.lots[0].remainingQuantity).toBe(remainingBefore);
    expect(await countRows("ingredient_lots")).toBe(1);
  });

  it("desactiva sin borrar un ingrediente usado en una receta aunque no tenga lotes", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    const recipeResponse = await postJson("/api/recipes", {
      name: "Guiso de lentejas",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(recipeResponse.status).toBe(201);

    const response = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      deleted: boolean;
      deactivated: boolean;
    };

    expect(body.deleted).toBe(false);
    expect(body.deactivated).toBe(true);

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.active).toBe(false);
    expect(ingredient.lots).toEqual([]);

    const recipesResponse = await api("/api/recipes");
    const recipes = (await recipesResponse.json()) as Array<{
      name: string;
      ingredients: Array<{ ingredientId: number; quantity: number }>;
    }>;

    expect(recipes).toHaveLength(1);
    expect(recipes[0].name).toBe("Guiso de lentejas");
    expect(recipes[0].ingredients).toEqual([{ ingredientId, quantity: 1 }]);
  });

  it("devuelve 404 sin el ingrediente y es idempotente en la baja lógica", async () => {
    const missing = await api("/api/ingredients/9999", { method: "DELETE" });

    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: "El ingrediente no existe.",
    });

    const ingredientId = await createIngredient();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await api(`/api/ingredients/${ingredientId}`, {
        method: "DELETE",
      });

      expect(response.status).toBe(200);

      const body = (await response.json()) as {
        deleted: boolean;
        deactivated: boolean;
      };

      expect(body.deleted).toBe(false);
      expect(body.deactivated).toBe(true);
    }

    const ingredient = findIngredient(
      await listIngredientsE2(),
      ingredientId
    );

    expect(ingredient.active).toBe(false);
    expect(await countRows("ingredients")).toBe(1);
    expect(await countRows("ingredient_lots")).toBe(1);
  });

  it("mantiene reservado el nombre de un ingrediente dado de baja", async () => {
    const ingredientId = await createIngredient({ name: "Pollo" });

    const deleted = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(200);

    const response = await postJson(
      "/api/ingredients",
      ingredientBody({ name: "pollo" })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: DUPLICATE_ERROR });
    expect(await countRows("ingredients")).toBe(1);
  });
});

describe("API de compras (GET /api/purchases, etapa E2)", () => {
  it("devuelve una lista vacía cuando no hay compras", async () => {
    expect(await listPurchases()).toEqual([]);
  });

  it("ordena por fecha descendente y luego por id, con todos los campos", async () => {
    // Los dos ingredientes se crean ANTES de las compras extra: así el orden de
    // este test no depende del bug de alta tras una compra que se reporta aparte.
    const chickenId = await createIngredient();
    const carrotId = await createIngredient({
      name: "Zanahoria",
      category: "Verduras",
      quantity: 2,
      totalCost: 3000,
      supplier: "Verdulería",
      purchaseDate: "2026-12-03",
      expirationDate: "2026-12-18",
    });

    await addPurchase(chickenId, {
      quantity: 5,
      totalCost: 45000,
      supplier: "Otro proveedor",
      purchaseDate: "2026-12-05",
      expirationDate: "2026-12-20",
    });
    await addPurchase(carrotId, {
      quantity: 1,
      totalCost: 2000,
      purchaseDate: "2026-12-03",
    });

    const chicken = findIngredient(await listIngredientsE2(), chickenId);
    const carrot = findIngredient(await listIngredientsE2(), carrotId);

    const [chickenFirstLot, chickenSecondLot] = chicken.lots;
    const [carrotFirstLot, carrotSecondLot] = carrot.lots;

    const purchases = await listPurchases();

    expect(purchases.map((purchase) => purchase.id)).toEqual([
      chickenSecondLot.id,
      carrotSecondLot.id,
      carrotFirstLot.id,
      chickenFirstLot.id,
    ]);

    for (const purchase of purchases) {
      expect(Object.keys(purchase).sort()).toEqual([...PURCHASE_KEYS].sort());
    }

    expect(purchases[0]).toEqual({
      id: chickenSecondLot.id,
      ingredientId: chickenId,
      ingredientName: "Pechuga de pollo",
      ingredientUnit: "kg",
      quantity: 5,
      remainingQuantity: 5,
      unitCost: 9000,
      totalCost: 45000,
      supplier: "Otro proveedor",
      purchaseDate: "2026-12-05",
      expirationDate: "2026-12-20",
      active: true,
    });

    // Lote sin proveedor ni vencimiento: se completan con "" y no con null.
    expect(purchases[1]).toEqual({
      id: carrotSecondLot.id,
      ingredientId: carrotId,
      ingredientName: "Zanahoria",
      ingredientUnit: "kg",
      quantity: 1,
      remainingQuantity: 1,
      unitCost: 2000,
      totalCost: 2000,
      supplier: "",
      purchaseDate: "2026-12-03",
      expirationDate: "",
      active: true,
    });
  });

  it("reconstruye el total desde el costo unitario en compras con importes redondos", async () => {
    const ingredientId = await createIngredient();

    await addPurchase(ingredientId, {
      quantity: 3,
      totalCost: 1000,
      purchaseDate: "2026-12-02",
    });
    await addPurchase(ingredientId, {
      quantity: 2,
      totalCost: 5000,
      purchaseDate: "2026-12-03",
    });

    const purchases = await listPurchases(
      `?ingredientId=${ingredientId}`
    );

    const threeUnits = purchases.find(
      (purchase) => purchase.quantity === 3
    );
    const twoUnits = purchases.find((purchase) => purchase.quantity === 2);
    const initial = purchases.find((purchase) => purchase.quantity === 10);

    expect(threeUnits?.unitCost).toBe(333.333333);
    expect(threeUnits?.totalCost).toBe(1000);
    expect(twoUnits?.unitCost).toBe(2500);
    expect(twoUnits?.totalCost).toBe(5000);
    expect(initial?.totalCost).toBe(80000);
  });

  it("filtra por ingrediente y rechaza ids inválidos", async () => {
    const chickenId = await createIngredient();
    await createIngredient({
      name: "Zanahoria",
      category: "Verduras",
      quantity: 2,
      totalCost: 3000,
    });
    await addPurchase(chickenId, {
      quantity: 4,
      totalCost: 6000,
      purchaseDate: "2026-12-04",
    });
    const withoutLotsId = await insertIngredientDirect("Lentejas");

    const chickenPurchases = await listPurchases(
      `?ingredientId=${chickenId}`
    );

    expect(chickenPurchases).toHaveLength(2);
    expect(
      chickenPurchases.every(
        (purchase) => purchase.ingredientId === chickenId
      )
    ).toBe(true);

    expect(await listPurchases(`?ingredientId=${withoutLotsId}`)).toEqual([]);

    for (const value of ["abc", "0"]) {
      const response = await api(`/api/purchases?ingredientId=${value}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "ID de ingrediente inválido.",
      });
    }
  });

  it("sigue mostrando las compras de un ingrediente dado de baja", async () => {
    const ingredientId = await createIngredient();

    const deleted = await api(`/api/ingredients/${ingredientId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(200);

    const purchases = await listPurchases(
      `?ingredientId=${ingredientId}`
    );

    expect(purchases).toHaveLength(1);
    expect(purchases[0].ingredientName).toBe("Pechuga de pollo");
    expect(purchases[0].remainingQuantity).toBe(10);
    expect(purchases[0].active).toBe(false);
  });
});

describe("API de compras: ingredientes inactivos (N3)", () => {
  const purchaseBody = (ingredientId: number) => ({
    ingredientId,
    quantity: 5,
    totalCost: 45000,
    supplier: "Otro proveedor",
    purchaseDate: "2026-12-02",
  });

  it("P1: rechaza comprar un ingrediente inactivo y no crea el lote", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const before = findIngredient(await listIngredientsE2(), ingredientId);

    const response = await postJson(
      "/api/ingredients",
      purchaseBody(ingredientId)
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "El ingrediente está desactivado. Reactivalo antes de registrar una compra.",
    });

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.lots).toHaveLength(1);
    expect(after.lots).toEqual(before.lots);
    expect(await countRows("ingredient_lots")).toBe(1);
  });

  it("P2: tras reactivar, la compra vuelve a funcionar", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const reactivated = await putIngredient(ingredientId, { active: true });
    expect(reactivated.status).toBe(200);

    const response = await postJson(
      "/api/ingredients",
      purchaseBody(ingredientId)
    );

    expect(response.status).toBe(201);

    const after = findIngredient(await listIngredientsE2(), ingredientId);

    expect(after.active).toBe(true);
    expect(after.lots).toHaveLength(2);
  });

  it("P3: mantiene el 404 para un ingrediente inexistente", async () => {
    const response = await postJson("/api/ingredients", purchaseBody(9999));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "El ingrediente no existe.",
    });
  });

  it("P4: sigue registrando compras de ingredientes activos", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson(
      "/api/ingredients",
      purchaseBody(ingredientId)
    );

    expect(response.status).toBe(201);
    expect(await countRows("ingredient_lots")).toBe(2);
  });

  it("P5: un dato inválido gana sobre el estado inactivo", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const response = await postJson("/api/ingredients", {
      ...purchaseBody(ingredientId),
      quantity: 0,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Revisá los datos de la compra.",
    });
    expect(await countRows("ingredient_lots")).toBe(1);
  });

  it("P6: la creación de un ingrediente nuevo no se ve afectada", async () => {
    const response = await postJson("/api/ingredients", {
      name: "Arroz",
      category: "Almacén",
      quantity: 2,
      unit: "kg",
      totalCost: 3000,
      purchaseDate: "2026-12-02",
      minStock: 1,
      nutrition: { ...FIXTURE_NUTRITION },
      gramsPerMl: null,
    });

    expect(response.status).toBe(201);
    expect(await countRows("ingredients")).toBe(1);
    expect(await countRows("ingredient_lots")).toBe(1);
  });
});

describe("API de recetas: ingredientes inactivos (N3)", () => {
  it("R1: rechaza una receta con un ingrediente inactivo y no guarda nada", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const response = await postJson("/api/recipes", {
      name: "Guiso de pollo",
      portions: 4,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "El ingrediente Pechuga de pollo está desactivado. Reactivalo antes de guardar la receta.",
    });

    expect(await countRows("recipes")).toBe(0);
    expect(await countRows("recipe_ingredients")).toBe(0);
  });

  it("R2: una receta mixta no guarda absolutamente nada", async () => {
    const activeId = await createIngredient({ name: "Pollo" });
    const inactiveId = await createIngredient({
      name: "Lentejas",
      category: "Almacén",
    });
    await deactivateIngredient(inactiveId);

    const response = await postJson("/api/recipes", {
      name: "Pollo con lentejas",
      portions: 4,
      ingredients: [
        { ingredientId: activeId, quantity: 1 },
        { ingredientId: inactiveId, quantity: 1 },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "El ingrediente Lentejas está desactivado. Reactivalo antes de guardar la receta.",
    });

    expect(await countRows("recipes")).toBe(0);
    expect(await countRows("recipe_ingredients")).toBe(0);
  });

  it("R3: sigue creando recetas con ingredientes activos", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/recipes", {
      name: "Pollo al horno",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(response.status).toBe(201);
    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("R4: mantiene el 400 para un ingrediente inexistente", async () => {
    const response = await postJson("/api/recipes", {
      name: "Receta fantasma",
      portions: 2,
      ingredients: [{ ingredientId: 999, quantity: 1 }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Uno de los ingredientes no existe.",
    });
  });

  it("R5: una cantidad inválida gana sobre el estado inactivo", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const response = await postJson("/api/recipes", {
      name: "Receta con cantidad invisible",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 0.0004 }],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error:
        "Una de las cantidades es demasiado chica para la unidad del ingrediente. Revisala e intentá de nuevo.",
    });

    expect(await countRows("recipes")).toBe(0);
    expect(await countRows("recipe_ingredients")).toBe(0);
  });

  it("R6: tras reactivar, la receta vuelve a funcionar", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const reactivated = await putIngredient(ingredientId, { active: true });
    expect(reactivated.status).toBe(200);

    const response = await postJson("/api/recipes", {
      name: "Pollo reactivado",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(response.status).toBe(201);
    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("R7: las recetas históricas siguen visibles al desactivar el ingrediente", async () => {
    const ingredientId = await createIngredient();

    const created = await postJson("/api/recipes", {
      name: "Pollo al horno",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });
    expect(created.status).toBe(201);

    await deactivateIngredient(ingredientId);

    const listResponse = await api("/api/recipes");
    expect(listResponse.status).toBe(200);

    const recipes = (await listResponse.json()) as Array<{
      name: string;
      ingredients: Array<{ ingredientId: number; quantity: number }>;
    }>;

    expect(recipes).toHaveLength(1);
    expect(recipes[0].name).toBe("Pollo al horno");
    expect(recipes[0].ingredients).toEqual([{ ingredientId, quantity: 1 }]);
  });

  it("R8: rechaza el ingrediente inactivo aunque se repita en dos líneas", async () => {
    const ingredientId = await createIngredient();
    await deactivateIngredient(ingredientId);

    const response = await postJson("/api/recipes", {
      name: "Receta repetida",
      portions: 2,
      ingredients: [
        { ingredientId, quantity: 1 },
        { ingredientId, quantity: 2 },
      ],
    });

    expect(response.status).toBe(409);
    expect(await countRows("recipes")).toBe(0);
    expect(await countRows("recipe_ingredients")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E3: cierre de recetas (listado con costos, detalle, edición y baja lógica)
// ---------------------------------------------------------------------------

const RECIPE_DUPLICATE_NAME_ERROR = "Ya existe una receta con ese nombre.";

type RecipeListItemApi = {
  id: number;
  name: string;
  description: string;
  portions: number;
  active: boolean;
  defaultShelfLifeDays: number;
  ingredients: Array<{ ingredientId: number; quantity: number }>;
  totalCost: number;
  costPerPortion: number;
  costCalculable: boolean;
};

type RecipeDetailIngredientApi = {
  ingredientId: number;
  ingredientName: string;
  unit: string;
  quantity: number;
  averageUnitCost: number;
  cost: number;
};

type RecipeDetailApi = Omit<RecipeListItemApi, "ingredients"> & {
  ingredients: RecipeDetailIngredientApi[];
};

async function listRecipes(): Promise<RecipeListItemApi[]> {
  const response = await api("/api/recipes");

  expect(response.status).toBe(200);
  return (await response.json()) as RecipeListItemApi[];
}

async function getRecipeDetail(id: number): Promise<RecipeDetailApi> {
  const response = await api(`/api/recipes/${id}`);

  expect(response.status).toBe(200);
  return (await response.json()) as RecipeDetailApi;
}

async function putRecipe(
  id: number | string,
  body: unknown
): Promise<Response> {
  return api(`/api/recipes/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Alta por API de una receta válida; exige 201 y devuelve el id. */
async function createRecipe(
  name: string,
  portions: number,
  ingredients: Array<{ ingredientId: number; quantity: number }>,
  description?: string
): Promise<number> {
  const response = await postJson("/api/recipes", {
    name,
    portions,
    ingredients,
    ...(description === undefined ? {} : { description }),
  });

  expect(response.status).toBe(201);
  const body = (await response.json()) as { id: number };
  return body.id;
}

/**
 * Inserta una receta directo en la base para poder fijar valores que la API no
 * expone en el alta (vida útil distinta de 5 y estado inactivo) y comprobar que
 * la edición los conserva.
 */
async function insertRecipeDirect(
  name: string,
  portions: number,
  defaultShelfLifeDays: number,
  active: number
): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO recipes (name, portions, default_shelf_life_days, active)
       VALUES (?, ?, ?, ?)`
    )
    .bind(name, portions, defaultShelfLifeDays, active)
    .run();

  return Number(inserted.meta.last_row_id);
}

describe("API de recetas: listado con costos (etapa E3)", () => {
  it("devuelve los campos nuevos y el costo total y por porción", async () => {
    // 10 kg a 80000 -> 8000 $/kg; 5 kg a 50000 -> 10000 $/kg.
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    await createRecipe("Pollo con arroz", 4, [
      { ingredientId: chickenId, quantity: 2 },
      { ingredientId: riceId, quantity: 1 },
    ]);

    const recipes = await listRecipes();

    expect(recipes).toHaveLength(1);
    const recipe = recipes[0];

    expect(recipe.name).toBe("Pollo con arroz");
    expect(recipe.description).toBe("");
    expect(recipe.portions).toBe(4);
    expect(recipe.active).toBe(true);
    expect(recipe.defaultShelfLifeDays).toBe(5);
    expect(recipe.ingredients).toHaveLength(2);
    expect(recipe.ingredients).toEqual(
      expect.arrayContaining([
        { ingredientId: chickenId, quantity: 2 },
        { ingredientId: riceId, quantity: 1 },
      ])
    );

    // 2 kg * 8000 + 1 kg * 10000 = 26000; / 4 porciones = 6500.
    expect(recipe.totalCost).toBe(26000);
    expect(recipe.costPerPortion).toBe(6500);
    expect(recipe.costCalculable).toBe(true);
  });

  it("pondera todos los lotes con stock, incluso un lote vencido", async () => {
    const ingredientId = await createIngredient();

    // Segundo lote vencido (2020) con 10 kg a 4000 $/kg. §4.2: sigue siendo
    // stock físico, así que entra en el promedio ponderado.
    await addPurchase(ingredientId, {
      quantity: 10,
      totalCost: 40000,
      purchaseDate: "2026-12-02",
      expirationDate: "2020-01-01",
    });

    await createRecipe("Receta promedio", 2, [
      { ingredientId, quantity: 2 },
    ]);

    const recipe = (await listRecipes())[0];

    // Promedio (10 * 8000 + 10 * 4000) / 20 = 6000; 2 kg = 12000; / 2 = 6000.
    expect(recipe.totalCost).toBe(12000);
    expect(recipe.costPerPortion).toBe(6000);
    expect(recipe.costCalculable).toBe(true);
  });

  it("no es calculable y devuelve 0 cuando el ingrediente no tiene compras", async () => {
    const ingredientId = await insertIngredientDirect("Lentejas");

    await createRecipe("Guiso sin stock", 4, [
      { ingredientId, quantity: 1 },
    ]);

    const recipe = (await listRecipes())[0];

    // Promedio 0 porque no hay lotes: el costo queda en 0 y se avisa que no es
    // calculable en vez de mostrar un costo falso.
    expect(recipe.totalCost).toBe(0);
    expect(recipe.costPerPortion).toBe(0);
    expect(recipe.costCalculable).toBe(false);
  });

  it("incluye las recetas inactivas en el listado", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const deleted = await api(`/api/recipes/${recipeId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);

    const recipes = await listRecipes();

    expect(recipes).toHaveLength(1);
    expect(recipes[0].id).toBe(recipeId);
    expect(recipes[0].active).toBe(false);
  });
});

describe("API de recetas: detalle (GET, etapa E3)", () => {
  it("devuelve el detalle con nombres, unidades y costo por ingrediente", async () => {
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    const recipeId = await createRecipe(
      "Pollo con arroz",
      4,
      [
        { ingredientId: chickenId, quantity: 2 },
        { ingredientId: riceId, quantity: 1 },
      ],
      "Clásica"
    );

    const detail = await getRecipeDetail(recipeId);

    expect(detail).toMatchObject({
      id: recipeId,
      name: "Pollo con arroz",
      description: "Clásica",
      portions: 4,
      active: true,
      defaultShelfLifeDays: 5,
      totalCost: 26000,
      costPerPortion: 6500,
      costCalculable: true,
    });

    expect(detail.ingredients).toHaveLength(2);

    const chicken = detail.ingredients.find(
      (item) => item.ingredientId === chickenId
    );
    const rice = detail.ingredients.find(
      (item) => item.ingredientId === riceId
    );

    expect(chicken).toEqual({
      ingredientId: chickenId,
      ingredientName: "Pechuga de pollo",
      unit: "kg",
      quantity: 2,
      averageUnitCost: 8000,
      cost: 16000,
    });

    expect(rice).toEqual({
      ingredientId: riceId,
      ingredientName: "Arroz",
      unit: "kg",
      quantity: 1,
      averageUnitCost: 10000,
      cost: 10000,
    });
  });

  it("responde 404 si no existe, 400 con id 0 y 404 con id no numérico", async () => {
    const missing = await api("/api/recipes/9999");

    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "La receta no existe." });

    const zero = await api("/api/recipes/0");

    expect(zero.status).toBe(400);
    expect(await zero.json()).toEqual({ error: "ID de receta inválido." });

    const notANumber = await api("/api/recipes/abc");

    expect(notANumber.status).toBe(404);
    expect(await notANumber.json()).toEqual({ error: "Ruta no encontrada." });
  });
});

describe("API de recetas: alta (POST, etapa E3)", () => {
  it("rechaza un nombre duplicado aunque cambien espacios y mayúsculas", async () => {
    const ingredientId = await createIngredient();

    await createRecipe("Pollo con arroz", 4, [
      { ingredientId, quantity: 1 },
    ]);

    const duplicate = await postJson("/api/recipes", {
      name: "  POLLO CON ARROZ  ",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      error: RECIPE_DUPLICATE_NAME_ERROR,
    });
    expect(await countRows("recipes")).toBe(1);
  });

  it("reserva el nombre de una receta dada de baja", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo con arroz", 4, [
      { ingredientId, quantity: 1 },
    ]);

    await api(`/api/recipes/${recipeId}`, { method: "DELETE" });

    const duplicate = await postJson("/api/recipes", {
      name: "Pollo con arroz",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      error: RECIPE_DUPLICATE_NAME_ERROR,
    });
    expect(await countRows("recipes")).toBe(1);
  });

  it("rechaza el mismo ingrediente repetido y no guarda nada", async () => {
    const ingredientId = await createIngredient();

    const response = await postJson("/api/recipes", {
      name: "Receta repetida",
      portions: 2,
      ingredients: [
        { ingredientId, quantity: 1 },
        { ingredientId, quantity: 2 },
      ],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "No se puede repetir el mismo ingrediente en una misma receta.",
    });
    expect(await countRows("recipes")).toBe(0);
    expect(await countRows("recipe_ingredients")).toBe(0);
  });

  it("guarda la cabecera y todas las líneas en una sola operación", async () => {
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    const recipeId = await createRecipe("Pollo con arroz", 4, [
      { ingredientId: chickenId, quantity: 2 },
      { ingredientId: riceId, quantity: 1 },
    ]);

    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(2);

    const detail = await getRecipeDetail(recipeId);
    expect(detail.ingredients).toHaveLength(2);
  });
});

describe("API de recetas: edición (PUT, etapa E3)", () => {
  it("actualiza cabecera e ingredientes y no deja líneas viejas", async () => {
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    const recipeId = await createRecipe(
      "Pollo con arroz",
      4,
      [
        { ingredientId: chickenId, quantity: 2 },
        { ingredientId: riceId, quantity: 1 },
      ],
      "Original"
    );

    const response = await putRecipe(recipeId, {
      name: "Arroz con pollo",
      description: "Actualizada",
      portions: 8,
      ingredients: [{ ingredientId: riceId, quantity: 3 }],
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Receta actualizada correctamente.",
      id: recipeId,
    });

    const detail = await getRecipeDetail(recipeId);

    expect(detail.name).toBe("Arroz con pollo");
    expect(detail.description).toBe("Actualizada");
    expect(detail.portions).toBe(8);
    expect(detail.active).toBe(true);
    expect(detail.defaultShelfLifeDays).toBe(5);
    expect(detail.ingredients).toEqual([
      {
        ingredientId: riceId,
        ingredientName: "Arroz",
        unit: "kg",
        quantity: 3,
        averageUnitCost: 10000,
        cost: 30000,
      },
    ]);
    expect(detail.totalCost).toBe(30000);
    expect(detail.costPerPortion).toBe(3750);

    // El reemplazo es completo: la línea de pollo ya no existe.
    const rows = await env.viandas_pro_db
      .prepare(
        "SELECT ingredient_id FROM recipe_ingredients WHERE recipe_id = ?"
      )
      .bind(recipeId)
      .all<{ ingredient_id: number }>();

    expect(rows.results.map((row) => row.ingredient_id)).toEqual([riceId]);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("conserva el estado inactivo y la vida útil al editar", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await insertRecipeDirect("Receta vieja", 4, 7, 0);

    const response = await putRecipe(recipeId, {
      name: "Receta vieja editada",
      portions: 6,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(response.status).toBe(200);

    const detail = await getRecipeDetail(recipeId);

    // Una edición completa no revive la receta ni pisa la vida útil.
    expect(detail.active).toBe(false);
    expect(detail.defaultShelfLifeDays).toBe(7);
    expect(detail.name).toBe("Receta vieja editada");
    expect(detail.totalCost).toBe(8000);
  });

  it("rechaza el nombre de otra receta y acepta el propio", async () => {
    const ingredientId = await createIngredient();
    const firstId = await createRecipe("Pollo", 2, [
      { ingredientId, quantity: 1 },
    ]);
    const secondId = await createRecipe("Arroz", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const duplicate = await putRecipe(secondId, {
      name: "Pollo",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      error: RECIPE_DUPLICATE_NAME_ERROR,
    });
    expect((await getRecipeDetail(secondId)).name).toBe("Arroz");

    const ownName = await putRecipe(firstId, {
      name: "  POLLO  ",
      portions: 3,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(ownName.status).toBe(200);
    expect((await getRecipeDetail(firstId)).name).toBe("POLLO");
  });

  it("aplica las mismas validaciones de ingredientes y cantidades", async () => {
    const chickenId = await createIngredient();
    const recipeId = await createRecipe("Receta editable", 2, [
      { ingredientId: chickenId, quantity: 1 },
    ]);

    const duplicate = await putRecipe(recipeId, {
      name: "Receta editable",
      portions: 2,
      ingredients: [
        { ingredientId: chickenId, quantity: 1 },
        { ingredientId: chickenId, quantity: 2 },
      ],
    });
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({
      error: "No se puede repetir el mismo ingrediente en una misma receta.",
    });

    const inactiveId = await createIngredient({
      name: "Lentejas",
      category: "Almacén",
    });
    await deactivateIngredient(inactiveId);

    const inactive = await putRecipe(recipeId, {
      name: "Receta editable",
      portions: 2,
      ingredients: [{ ingredientId: inactiveId, quantity: 1 }],
    });
    expect(inactive.status).toBe(409);
    expect(await inactive.json()).toEqual({
      error:
        "El ingrediente Lentejas está desactivado. Reactivalo antes de guardar la receta.",
    });

    const tooSmall = await putRecipe(recipeId, {
      name: "Receta editable",
      portions: 2,
      ingredients: [{ ingredientId: chickenId, quantity: 0.0004 }],
    });
    expect(tooSmall.status).toBe(400);
    expect(await tooSmall.json()).toEqual({
      error:
        "Una de las cantidades es demasiado chica para la unidad del ingrediente. Revisala e intentá de nuevo.",
    });

    const missing = await putRecipe(recipeId, {
      name: "Receta editable",
      portions: 2,
      ingredients: [{ ingredientId: 9999, quantity: 1 }],
    });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({
      error: "Uno de los ingredientes no existe.",
    });

    // Ninguna validación fallida tocó la receta original.
    const detail = await getRecipeDetail(recipeId);
    expect(detail.ingredients).toEqual([
      {
        ingredientId: chickenId,
        ingredientName: "Pechuga de pollo",
        unit: "kg",
        quantity: 1,
        averageUnitCost: 8000,
        cost: 8000,
      },
    ]);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("responde 404 al editar una receta inexistente", async () => {
    const ingredientId = await createIngredient();

    const response = await putRecipe(9999, {
      name: "Receta fantasma",
      portions: 2,
      ingredients: [{ ingredientId, quantity: 1 }],
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "La receta no existe.",
    });
  });
});

describe("API de recetas: baja lógica (DELETE, etapa E3)", () => {
  it("desactiva sin borrar y es idempotente", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const first = await api(`/api/recipes/${recipeId}`, { method: "DELETE" });

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      message: "Receta desactivada correctamente.",
      id: recipeId,
      active: false,
    });

    // Nunca borrado físico: cabecera y líneas siguen en la base.
    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(1);

    const detail = await getRecipeDetail(recipeId);
    expect(detail.active).toBe(false);
    expect(detail.ingredients).toHaveLength(1);

    const second = await api(`/api/recipes/${recipeId}`, { method: "DELETE" });

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      message: "Receta desactivada correctamente.",
      id: recipeId,
      active: false,
    });
    expect((await getRecipeDetail(recipeId)).active).toBe(false);
    expect(await countRows("recipes")).toBe(1);
  });

  it("responde 404 si no existe y 400 con id 0", async () => {
    const missing = await api("/api/recipes/9999", { method: "DELETE" });

    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "La receta no existe." });

    const zero = await api("/api/recipes/0", { method: "DELETE" });

    expect(zero.status).toBe(400);
    expect(await zero.json()).toEqual({ error: "ID de receta inválido." });
  });
});

// ---------------------------------------------------------------------------
// E3: reactivación de recetas (PUT con active: true)
// ---------------------------------------------------------------------------

const RECIPE_REACTIVATED_MESSAGE = "Receta reactivada correctamente.";

describe("API de recetas: reactivación (PUT, etapa E3)", () => {
  it("reactiva con el body mínimo y conserva ingredientes, porciones y vida útil", async () => {
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    const recipeId = await createRecipe(
      "Pollo con arroz",
      4,
      [
        { ingredientId: chickenId, quantity: 2 },
        { ingredientId: riceId, quantity: 1 },
      ],
      "Clásica"
    );

    // Vida útil distinta de la de fábrica para probar que la reactivación no la
    // pisa (la vida útil se define al producir, §3.2).
    await env.viandas_pro_db
      .prepare("UPDATE recipes SET default_shelf_life_days = 7 WHERE id = ?")
      .bind(recipeId)
      .run();

    const deactivated = await api(`/api/recipes/${recipeId}`, {
      method: "DELETE",
    });
    expect(deactivated.status).toBe(200);
    expect((await getRecipeDetail(recipeId)).active).toBe(false);
    expect((await listRecipes())[0].active).toBe(false);

    const reactivated = await putRecipe(recipeId, { active: true });

    expect(reactivated.status).toBe(200);
    expect(await reactivated.json()).toEqual({
      message: RECIPE_REACTIVATED_MESSAGE,
      id: recipeId,
      active: true,
    });

    const detail = await getRecipeDetail(recipeId);

    expect(detail.active).toBe(true);
    expect(detail.name).toBe("Pollo con arroz");
    expect(detail.description).toBe("Clásica");
    expect(detail.portions).toBe(4);
    expect(detail.defaultShelfLifeDays).toBe(7);
    expect(detail.ingredients).toEqual([
      {
        ingredientId: chickenId,
        ingredientName: "Pechuga de pollo",
        unit: "kg",
        quantity: 2,
        averageUnitCost: 8000,
        cost: 16000,
      },
      {
        ingredientId: riceId,
        ingredientName: "Arroz",
        unit: "kg",
        quantity: 1,
        averageUnitCost: 10000,
        cost: 10000,
      },
    ]);
    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(2);
  });

  it("es idempotente: reactivar una receta ya activa devuelve 200 sin cambios", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const first = await putRecipe(recipeId, { active: true });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      message: RECIPE_REACTIVATED_MESSAGE,
      id: recipeId,
      active: true,
    });

    const second = await putRecipe(recipeId, { active: true });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({
      message: RECIPE_REACTIVATED_MESSAGE,
      id: recipeId,
      active: true,
    });

    const detail = await getRecipeDetail(recipeId);

    expect(detail.active).toBe(true);
    expect(detail.name).toBe("Pollo al horno");
    expect(detail.ingredients).toHaveLength(1);
    expect(await countRows("recipes")).toBe(1);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("rechaza active:false con 400 y no cambia el estado de la receta", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);
    await api(`/api/recipes/${recipeId}`, { method: "DELETE" });
    expect((await getRecipeDetail(recipeId)).active).toBe(false);

    const response = await putRecipe(recipeId, { active: false });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/baja/i);
    // La baja se hace con DELETE: la receta sigue inactiva y sin tocar.
    expect((await getRecipeDetail(recipeId)).active).toBe(false);
    expect(await countRows("recipes")).toBe(1);

    // Tampoco se puede desactivar una receta activa por PUT.
    const activeRecipeId = await createRecipe("Arroz con pollo", 2, [
      { ingredientId, quantity: 1 },
    ]);
    const onActive = await putRecipe(activeRecipeId, { active: false });

    expect(onActive.status).toBe(400);
    expect((await getRecipeDetail(activeRecipeId)).active).toBe(true);
  });

  it("rechaza un active que no es boolean con 400", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const response = await putRecipe(recipeId, { active: "sí" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "El estado de la receta no es válido.",
    });
    expect((await getRecipeDetail(recipeId)).active).toBe(true);
  });

  it("una edición completa sin active conserva el estado inactivo", async () => {
    const chickenId = await createIngredient();
    const riceId = await createIngredient({
      name: "Arroz",
      category: "Almacén",
      quantity: 5,
      unit: "kg",
      totalCost: 50000,
    });

    const recipeId = await createRecipe(
      "Pollo con arroz",
      4,
      [
        { ingredientId: chickenId, quantity: 2 },
        { ingredientId: riceId, quantity: 1 },
      ],
      "Original"
    );
    await api(`/api/recipes/${recipeId}`, { method: "DELETE" });

    const response = await putRecipe(recipeId, {
      name: "Arroz con pollo",
      description: "Editada",
      portions: 8,
      ingredients: [{ ingredientId: riceId, quantity: 3 }],
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Receta actualizada correctamente.",
      id: recipeId,
    });

    const detail = await getRecipeDetail(recipeId);

    // Se guardaron los cambios pero la receta sigue dada de baja.
    expect(detail.active).toBe(false);
    expect(detail.name).toBe("Arroz con pollo");
    expect(detail.description).toBe("Editada");
    expect(detail.portions).toBe(8);
    expect(detail.ingredients).toEqual([
      {
        ingredientId: riceId,
        ingredientName: "Arroz",
        unit: "kg",
        quantity: 3,
        averageUnitCost: 10000,
        cost: 30000,
      },
    ]);
    expect(await countRows("recipe_ingredients")).toBe(1);
  });

  it("una edición completa con active:true reactiva la receta", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);
    await api(`/api/recipes/${recipeId}`, { method: "DELETE" });
    expect((await getRecipeDetail(recipeId)).active).toBe(false);

    const response = await putRecipe(recipeId, {
      name: "Pollo al horno",
      portions: 3,
      ingredients: [{ ingredientId, quantity: 2 }],
      active: true,
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Receta actualizada correctamente.",
      id: recipeId,
    });

    const detail = await getRecipeDetail(recipeId);

    expect(detail.active).toBe(true);
    expect(detail.portions).toBe(3);
    expect(detail.ingredients).toHaveLength(1);
    expect(detail.ingredients[0].quantity).toBe(2);
  });

  it("tras reactivar, la receta vuelve al listado como activa", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);
    await api(`/api/recipes/${recipeId}`, { method: "DELETE" });

    const before = await listRecipes();
    expect(before).toHaveLength(1);
    expect(before[0].active).toBe(false);

    await putRecipe(recipeId, { active: true });

    const after = await listRecipes();

    // El listado es lo que alimenta el selector de Producción: la receta
    // reactivada vuelve a estar disponible.
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: recipeId,
      name: "Pollo al horno",
      active: true,
    });
  });

  it("responde 404 al reactivar una receta inexistente", async () => {
    const response = await putRecipe(9999, { active: true });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "La receta no existe." });
  });

  it("responde 400 ante un JSON mal formado sin romper la receta", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Pollo al horno", 2, [
      { ingredientId, quantity: 1 },
    ]);

    const response = await api(`/api/recipes/${recipeId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{ esto no es json",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Revisá los datos de la receta.",
    });
    const detail = await getRecipeDetail(recipeId);
    expect(detail.name).toBe("Pollo al horno");
    expect(detail.ingredients).toHaveLength(1);
  });
});

describe("Rutas y métodos (caracterización previa al refactor)", () => {
  it("responde OPTIONS con los métodos CORS permitidos", async () => {
    const response = await api("/api/ingredients", { method: "OPTIONS" });

    expect(response.status).toBe(200);
    const allowMethods = response.headers.get("Access-Control-Allow-Methods");

    expect(allowMethods).not.toBeNull();
    expect(allowMethods).toContain("GET");
    expect(allowMethods).toContain("POST");
    expect(allowMethods).toContain("PUT");
    expect(allowMethods).toContain("DELETE");
    expect(allowMethods).toContain("OPTIONS");
  });

  it("responde 405 a PUT /api/recipes", async () => {
    const response = await api("/api/recipes", { method: "PUT" });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
  });

  it("responde 405 a DELETE /api/purchases", async () => {
    const response = await api("/api/purchases", { method: "DELETE" });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
  });

  it("responde 405 a POST /api/ingredients/1", async () => {
    const response = await api("/api/ingredients/1", { method: "POST" });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
  });

  it("responde 404 a GET /api/ingredients/abc", async () => {
    const response = await api("/api/ingredients/abc");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Ruta no encontrada." });
  });

  it("responde 400 a GET /api/ingredients/0", async () => {
    const response = await api("/api/ingredients/0");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "ID de ingrediente inválido.",
    });
  });

  it("responde 405 a GET /api/ingredients/1", async () => {
    const response = await api("/api/ingredients/1");

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
  });

  it("responde 404 a GET /api/no-existe", async () => {
    const response = await api("/api/no-existe");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Ruta no encontrada." });
  });
});

// ---------------------------------------------------------------------------
// E4.2: alta de producción (POST /api/productions), FIFO, atomicidad y fechas
// ---------------------------------------------------------------------------

/**
 * Mensajes del contrato de E4.2. Se repiten textualmente a propósito: si el
 * backend los cambia sin actualizar el contrato, la prueba tiene que fallar.
 */
const PRODUCTION_SUCCESS_MESSAGE = "Producción registrada correctamente.";
const INSUFFICIENT_STOCK_ERROR =
  "No hay stock suficiente para registrar la producción.";
const STOCK_CHANGED_ERROR =
  "El stock cambió mientras se registraba la producción. Revisá el stock e intentá de nuevo.";
const INVALID_PRODUCTION_DATA_ERROR = "Revisá los datos de la producción.";
const INVALID_RECIPE_ID_ERROR = "ID de receta inválido.";
const INVALID_PRODUCTION_PORTIONS_ERROR =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const INVALID_PRODUCTION_DATE_ERROR =
  "La fecha y hora de producción no es válida. Usá una fecha con hora.";
const INVALID_SHELF_LIFE_ERROR =
  "La vida útil tiene que ser un número entero de días mayor a cero.";
const MISSING_RECIPE_ERROR = "La receta no existe.";
const INACTIVE_RECIPE_PRODUCTION_ERROR =
  "La receta está desactivada. Reactivala antes de registrar una producción.";
const INVALID_RECIPE_PORTIONS_ERROR =
  "La receta no tiene una cantidad de porciones válida. Editala antes de producir.";
const EMPTY_RECIPE_PRODUCTION_ERROR =
  "La receta no tiene ingredientes. Editala antes de producir.";
const INVALID_RECIPE_QUANTITIES_ERROR =
  "La receta tiene cantidades de ingredientes inválidas. Editala antes de producir.";

/** Claves del objeto `production` en orden alfabético, para fijar el contrato. */
const PRODUCTION_RESPONSE_KEYS = [
  "costPerPortion",
  "expirationDate",
  "id",
  "notes",
  "portions",
  "producedAt",
  "recipeId",
  "recipeName",
  "remainingPortions",
  "totalCost",
];

type ProductionApi = {
  message: string;
  production: {
    id: number;
    recipeId: number;
    recipeName: string;
    portions: number;
    remainingPortions: number;
    producedAt: string;
    expirationDate: string;
    totalCost: number;
    costPerPortion: number;
    notes: string | null;
  };
};

type ProductionListApi = {
  id: number;
  recipeId: number;
  recipeName: string;
  portions: number;
  remainingPortions: number;
  producedAt: string;
  expirationDate: string;
  totalCost: number;
  costPerPortion: number;
  notes: string | null;
};

type ViandaApi = {
  id: number;
  recipeId: number;
  recipeName: string;
  remainingPortions: number;
  producedAt: string;
  expirationDate: string;
  costPerPortion: number;
};

type ProductionDbRow = {
  id: number;
  recipe_id: number;
  portions: number;
  remaining_portions: number;
  produced_at: string;
  expiration_date: string;
  total_cost: number;
  cost_per_portion: number;
  notes: string | null;
};

type ProductionItemDbRow = {
  ingredient_id: number;
  lot_id: number;
  quantity: number;
  unit_cost: number;
  total_cost: number;
};

type LotStockDbRow = {
  id: number;
  remaining_quantity: number;
  unit_cost: number;
};

async function postProduction(body: unknown): Promise<Response> {
  return postJson("/api/productions", body);
}

/** Alta por API que debe responder 201; devuelve el cuerpo ya tipado. */
async function produce(body: Record<string, unknown>): Promise<ProductionApi> {
  const response = await postProduction(body);

  expect(response.status).toBe(201);

  return (await response.json()) as ProductionApi;
}

/** Alta que debe fallar con un estado y un mensaje exactos. */
async function expectProductionError(
  body: unknown,
  status: number,
  error: string
): Promise<void> {
  const response = await postProduction(body);

  expect(response.status).toBe(status);
  // `toEqual` sobre el cuerpo completo también detecta detalles/SQL filtrados.
  expect(await response.json()).toEqual({ error });
}

async function productionRow(id: number): Promise<ProductionDbRow | null> {
  return env.viandas_pro_db
    .prepare("SELECT * FROM productions WHERE id = ?")
    .bind(id)
    .first<ProductionDbRow>();
}

async function itemsOfProduction(
  productionId: number
): Promise<ProductionItemDbRow[]> {
  const { results } = await env.viandas_pro_db
    .prepare(
      `SELECT ingredient_id, lot_id, quantity, unit_cost, total_cost
         FROM production_items
        WHERE production_id = ?
        ORDER BY id ASC`
    )
    .bind(productionId)
    .all<ProductionItemDbRow>();

  return results;
}

/** Lotes de un ingrediente en orden FIFO (`purchase_date ASC, id ASC`). */
async function lotsInFifoOrder(ingredientId: number): Promise<LotStockDbRow[]> {
  const { results } = await env.viandas_pro_db
    .prepare(
      `SELECT id, remaining_quantity, unit_cost
         FROM ingredient_lots
        WHERE ingredient_id = ?
        ORDER BY purchase_date ASC, id ASC`
    )
    .bind(ingredientId)
    .all<LotStockDbRow>();

  return results;
}

async function countInTable(table: string): Promise<number> {
  const row = await env.viandas_pro_db
    .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
    .first<{ count: number }>();

  return row?.count ?? -1;
}

/**
 * Un alta rechazada no deja cabecera, items ni descuentos parciales. Se
 * comparan los `remaining_quantity` en orden FIFO para probar que ningún lote
 * cambió.
 */
async function expectProductionNotWritten(
  ingredientId: number,
  remaining: number[]
): Promise<void> {
  expect(await countInTable("productions")).toBe(0);
  expect(await countInTable("production_items")).toBe(0);

  const lots = await lotsInFifoOrder(ingredientId);
  expect(lots.map((lot) => lot.remaining_quantity)).toEqual(remaining);
}

/**
 * Inserta una receta por SQL directo con líneas arbitrarias (permite duplicar
 * un ingrediente o dejar cantidades inválidas, cosas que el alta por API
 * rechaza). Devuelve el id de la receta.
 */
async function insertRecipeWithLines(
  name: string,
  portions: number,
  lines: Array<{ ingredientId: number; quantity: number }>,
  defaultShelfLifeDays = 5,
  active = 1
): Promise<number> {
  const recipeId = await insertRecipeDirect(
    name,
    portions,
    defaultShelfLifeDays,
    active
  );

  for (const line of lines) {
    await env.viandas_pro_db
      .prepare(
        `INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity)
         VALUES (?, ?, ?)`
      )
      .bind(recipeId, line.ingredientId, line.quantity)
      .run();
  }

  return recipeId;
}

async function listProductions(): Promise<ProductionListApi[]> {
  const response = await api("/api/productions");

  expect(response.status).toBe(200);
  return (await response.json()) as ProductionListApi[];
}

async function listViandas(): Promise<ViandaApi[]> {
  const response = await api("/api/viandas");

  expect(response.status).toBe(200);
  return (await response.json()) as ViandaApi[];
}

/**
 * Escenario mínimo: un ingrediente con un único lote vigente de 5 kg a
 * 2000 $/kg y una receta de 1 porción que consume 1 kg.
 */
async function createSingleLotScenario(
  name = "Guiso de lentejas"
): Promise<{ ingredientId: number; recipeId: number }> {
  const ingredientId = await createIngredient({
    name,
    quantity: 5,
    totalCost: 10000,
    purchaseDate: "2026-11-01",
    expirationDate: "2099-12-31",
  });

  const recipeId = await createRecipe(name, 1, [{ ingredientId, quantity: 1 }]);

  return { ingredientId, recipeId };
}

describe("API de producción: alta con consumo FIFO (etapa E4.2)", () => {
  it("consume primero el lote más antiguo, toma parte del segundo y guarda el costo real", async () => {
    // Lote 1: 1 kg a 10000 $/kg (más viejo). Lote 2: 5 kg a 9000 $/kg.
    const ingredientId = await createIngredient({
      name: "Pollo FIFO",
      quantity: 1,
      totalCost: 10000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    await addPurchase(ingredientId, {
      quantity: 5,
      totalCost: 45000,
      purchaseDate: "2026-11-05",
      expirationDate: "2099-12-31",
    });

    // La receta rinde 2 porciones y usa 3 kg: producir 2 porciones pide 3 kg.
    const recipeId = await createRecipe("Pollo FIFO", 2, [
      { ingredientId, quantity: 3 },
    ]);

    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(created.message).toBe(PRODUCTION_SUCCESS_MESSAGE);
    expect(Object.keys(created.production).sort()).toEqual(
      PRODUCTION_RESPONSE_KEYS
    );
    expect(created.production.recipeId).toBe(recipeId);
    expect(created.production.recipeName).toBe("Pollo FIFO");
    expect(created.production.portions).toBe(2);
    expect(created.production.remainingPortions).toBe(2);
    expect(created.production.producedAt).toBe("2026-12-01T12:00:00.000Z");
    // 1/12 (hora argentina) + 5 días de vida útil por defecto.
    expect(created.production.expirationDate).toBe("2026-12-06");
    // 1 kg * 10000 + 2 kg * 9000 = 28000; / 2 porciones = 14000.
    expect(created.production.totalCost).toBe(28000);
    expect(created.production.costPerPortion).toBe(14000);
    expect(created.production.notes).toBeNull();

    const lots = await lotsInFifoOrder(ingredientId);
    expect(lots).toHaveLength(2);
    const [oldestLot, newestLot] = lots;
    expect(oldestLot.remaining_quantity).toBe(0);
    expect(newestLot.remaining_quantity).toBe(3);

    const items = await itemsOfProduction(created.production.id);
    expect(items).toEqual([
      {
        ingredient_id: ingredientId,
        lot_id: oldestLot.id,
        quantity: 1,
        unit_cost: 10000,
        total_cost: 10000,
      },
      {
        ingredient_id: ingredientId,
        lot_id: newestLot.id,
        quantity: 2,
        unit_cost: 9000,
        total_cost: 18000,
      },
    ]);

    const row = await productionRow(created.production.id);
    expect(row).toMatchObject({
      recipe_id: recipeId,
      portions: 2,
      remaining_portions: 2,
      produced_at: "2026-12-01T12:00:00.000Z",
      expiration_date: "2026-12-06",
      total_cost: 28000,
      cost_per_portion: 14000,
      notes: null,
    });
  });

  it("costea cada lote con su propio unit_cost en una producción de dos ingredientes", async () => {
    const chickenId = await createIngredient({
      name: "Pollo con arroz",
      quantity: 1,
      totalCost: 10000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    await addPurchase(chickenId, {
      quantity: 5,
      totalCost: 45000,
      purchaseDate: "2026-11-05",
      expirationDate: "2099-12-31",
    });

    const riceId = await createIngredient({
      name: "Arroz",
      quantity: 2,
      totalCost: 5000,
      purchaseDate: "2026-11-02",
      expirationDate: "2099-12-31",
    });

    const recipeId = await createRecipe("Pollo con arroz", 2, [
      { ingredientId: chickenId, quantity: 3 },
      { ingredientId: riceId, quantity: 1 },
    ]);

    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    const chickenLots = await lotsInFifoOrder(chickenId);
    const riceLots = await lotsInFifoOrder(riceId);

    // 1 kg * 10000 + 2 kg * 9000 + 1 kg * 2500 = 30500; / 2 = 15250.
    expect(created.production.totalCost).toBe(30500);
    expect(created.production.costPerPortion).toBe(15250);

    const items = await itemsOfProduction(created.production.id);
    expect(items).toEqual([
      {
        ingredient_id: chickenId,
        lot_id: chickenLots[0].id,
        quantity: 1,
        unit_cost: 10000,
        total_cost: 10000,
      },
      {
        ingredient_id: chickenId,
        lot_id: chickenLots[1].id,
        quantity: 2,
        unit_cost: 9000,
        total_cost: 18000,
      },
      {
        ingredient_id: riceId,
        lot_id: riceLots[0].id,
        quantity: 1,
        unit_cost: 2500,
        total_cost: 2500,
      },
    ]);

    expect(chickenLots.map((lot) => lot.remaining_quantity)).toEqual([0, 3]);
    expect(riceLots.map((lot) => lot.remaining_quantity)).toEqual([1]);
  });

  it("no usa un lote que una producción anterior dejó en cero", async () => {
    // Lote viejo de 1 kg a 1000 $/kg y lote nuevo de 2 kg a 2000 $/kg.
    const ingredientId = await createIngredient({
      name: "Harina",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    await addPurchase(ingredientId, {
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-02",
      expirationDate: "2099-12-31",
    });

    // La receta rinde 2 porciones con 2 kg: 1 kg por porción.
    const recipeId = await createRecipe("Tarta de harina", 2, [
      { ingredientId, quantity: 2 },
    ]);

    const first = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(first.production.totalCost).toBe(1000);

    const lotsAfterFirst = await lotsInFifoOrder(ingredientId);
    expect(lotsAfterFirst.map((lot) => lot.remaining_quantity)).toEqual([0, 2]);

    const second = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-02T12:00:00.000Z",
    });

    // El lote en 0 ya no está entre los candidatos: todo sale del segundo lote.
    expect(second.production.totalCost).toBe(4000);
    expect(second.production.costPerPortion).toBe(2000);

    const items = await itemsOfProduction(second.production.id);
    expect(items).toEqual([
      {
        ingredient_id: ingredientId,
        lot_id: lotsAfterFirst[1].id,
        quantity: 2,
        unit_cost: 2000,
        total_cost: 4000,
      },
    ]);

    expect(
      (await lotsInFifoOrder(ingredientId)).map((lot) => lot.remaining_quantity)
    ).toEqual([0, 0]);
  });

  it("excluye los lotes vencidos y consume solo los vigentes", async () => {
    // Lote vencido y más antiguo: 10 kg a 1000 $/kg. Nunca debe consumirse.
    const ingredientId = await createIngredient({
      name: "Manteca",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-01-01",
      expirationDate: "2020-01-01",
    });
    await addPurchase(ingredientId, {
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-12-02",
      expirationDate: "2099-12-31",
    });

    const recipeId = await createRecipe("Manteca usada", 1, [
      { ingredientId, quantity: 2 },
    ]);

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    const lots = await lotsInFifoOrder(ingredientId);
    expect(lots[0].remaining_quantity).toBe(10); // vencido, intacto
    expect(lots[1].remaining_quantity).toBe(0); // vigente, consumido

    expect(created.production.totalCost).toBe(4000);

    const items = await itemsOfProduction(created.production.id);
    expect(items).toEqual([
      {
        ingredient_id: ingredientId,
        lot_id: lots[1].id,
        quantity: 2,
        unit_cost: 2000,
        total_cost: 4000,
      },
    ]);
  });

  it("calcula el costo con la cantidad requerida redondeada a 3 decimales", async () => {
    const ingredientId = await createIngredient({
      name: "Cebolla",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });

    // 1 kg de receta para 3 porciones: producir 2 pide 0.667 kg (redondeado).
    const recipeId = await createRecipe("Cebolla salteada", 3, [
      { ingredientId, quantity: 1 },
    ]);

    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(created.production.totalCost).toBe(667);
    expect(created.production.costPerPortion).toBe(333.5);

    const items = await itemsOfProduction(created.production.id);
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe(0.667);
    expect(items[0].total_cost).toBe(667);

    const lots = await lotsInFifoOrder(ingredientId);
    expect(lots[0].remaining_quantity).toBe(0.333);
  });

  it("acepta la producción cuando el stock es exactamente el requerido", async () => {
    const ingredientId = await createIngredient({
      name: "Zapallo",
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const recipeId = await createRecipe("Zapallo asado", 1, [
      { ingredientId, quantity: 2 },
    ]);

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(created.production.totalCost).toBe(4000);
    expect(created.production.costPerPortion).toBe(4000);

    const lots = await lotsInFifoOrder(ingredientId);
    expect(lots[0].remaining_quantity).toBe(0);
  });
});

describe("API de producción: vencimiento, zona horaria y notas (etapa E4.2)", () => {
  it("usa la vida útil por defecto de la receta y vence al finalizar el día local", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    // 2026-12-01 en Argentina + 5 días = 2026-12-06 (el día de vencimiento aún sirve).
    expect(created.production.expirationDate).toBe("2026-12-06");
    expect(created.production.producedAt).toBe("2026-12-01T12:00:00.000Z");
  });

  it("respeta la vida útil elegida al producir", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      shelfLifeDays: 2,
    });

    expect(created.production.expirationDate).toBe("2026-12-03");
  });

  it("usa la vida útil configurada en la receta cuando no se envía", async () => {
    const ingredientId = await createIngredient({
      name: "Lentejas",
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const recipeId = await insertRecipeWithLines(
      "Receta de 7 días",
      1,
      [{ ingredientId, quantity: 1 }],
      7
    );

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(created.production.expirationDate).toBe("2026-12-08");

    // Un `shelfLifeDays` vacío equivale a "no enviado": se usa el de la receta.
    const emptyShelfLife = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      shelfLifeDays: "",
    });
    expect(emptyShelfLife.production.expirationDate).toBe("2026-12-08");
  });

  it("interpreta un datetime local sin zona como hora de Argentina", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T21:30",
    });

    // 21:30 en Argentina es 00:30 UTC del día siguiente.
    expect(created.production.producedAt).toBe("2026-12-02T00:30:00.000Z");
    // El vencimiento cuenta el día local (1/12), no el día UTC (2/12).
    expect(created.production.expirationDate).toBe("2026-12-06");

    const row = await productionRow(created.production.id);
    expect(row?.produced_at).toBe("2026-12-02T00:30:00.000Z");
  });

  it("acepta un ISO con desfase horario y lo guarda en UTC", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T21:30:00-03:00",
    });

    expect(created.production.producedAt).toBe("2026-12-02T00:30:00.000Z");
    expect(created.production.expirationDate).toBe("2026-12-06");
  });

  it("calcula el vencimiento por días calendario aunque cruce el año", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-29T23:30",
    });

    // 29/12/2026 (local) + 5 días = 03/01/2027.
    expect(created.production.expirationDate).toBe("2027-01-03");
  });

  it("recorta las notas y guarda null cuando vienen vacías o ausentes", async () => {
    const { recipeId } = await createSingleLotScenario();

    const withNotes = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      notes: "  Preparado el lunes  ",
    });
    expect(withNotes.production.notes).toBe("Preparado el lunes");
    expect((await productionRow(withNotes.production.id))?.notes).toBe(
      "Preparado el lunes"
    );

    const withEmptyNotes = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      notes: "",
    });
    expect(withEmptyNotes.production.notes).toBeNull();

    const withoutNotes = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(withoutNotes.production.notes).toBeNull();
  });
});

describe("API de producción: stock insuficiente y atomicidad (etapa E4.2)", () => {
  it("rechaza con 409 y no escribe nada cuando falta stock", async () => {
    const ingredientId = await createIngredient({
      quantity: 1,
      totalCost: 2000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const recipeId = await createRecipe("Pollo escaso", 1, [
      { ingredientId, quantity: 2 },
    ]);

    const response = await postProduction({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_STOCK_ERROR,
      details: [
        {
          ingredientId,
          ingredientName: "Pechuga de pollo",
          required: 2,
          available: 1,
          missing: 1,
        },
      ],
    });

    await expectProductionNotWritten(ingredientId, [1]);
  });

  it("rechaza cuando el único stock está vencido", async () => {
    const ingredientId = await createIngredient({
      name: "Queso vencido",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-01-01",
      expirationDate: "2020-01-01",
    });
    const recipeId = await createRecipe("Queso vencido", 1, [
      { ingredientId, quantity: 1 },
    ]);

    const response = await postProduction({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_STOCK_ERROR,
      details: [
        {
          ingredientId,
          ingredientName: "Queso vencido",
          required: 1,
          available: 0,
          missing: 1,
        },
      ],
    });

    // El lote vencido sigue intacto: solo un descarte explícito lo saca.
    await expectProductionNotWritten(ingredientId, [10]);
  });

  it("informa todos los faltantes juntos, no solo el primero", async () => {
    const lentilsId = await createIngredient({
      name: "Lentejas",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const riceId = await createIngredient({
      name: "Arroz",
      quantity: 0.5,
      totalCost: 500,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });

    const recipeId = await createRecipe("Guiso mixto", 1, [
      { ingredientId: lentilsId, quantity: 2 },
      { ingredientId: riceId, quantity: 1 },
    ]);

    const response = await postProduction({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_STOCK_ERROR,
      details: [
        {
          ingredientId: lentilsId,
          ingredientName: "Lentejas",
          required: 2,
          available: 1,
          missing: 1,
        },
        {
          ingredientId: riceId,
          ingredientName: "Arroz",
          required: 1,
          available: 0.5,
          missing: 0.5,
        },
      ],
    });

    expect(await countInTable("productions")).toBe(0);
    expect(await countInTable("production_items")).toBe(0);
    expect(
      (await lotsInFifoOrder(lentilsId)).map((lot) => lot.remaining_quantity)
    ).toEqual([1]);
    expect(
      (await lotsInFifoOrder(riceId)).map((lot) => lot.remaining_quantity)
    ).toEqual([0.5]);
  });

  it("rechaza cuando falta solo 0.001 y deja el lote intacto", async () => {
    const ingredientId = await createIngredient({
      name: "Papa",
      quantity: 1.999,
      totalCost: 3998,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const recipeId = await createRecipe("Puré", 1, [
      { ingredientId, quantity: 2 },
    ]);

    const response = await postProduction({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_STOCK_ERROR,
      details: [
        {
          ingredientId,
          ingredientName: "Papa",
          required: 2,
          available: 1.999,
          missing: 0.001,
        },
      ],
    });

    await expectProductionNotWritten(ingredientId, [1.999]);
  });

  /**
   * Carrera real por HTTP no es reproducible en un test secuencial: el
   * pre-chequeo y el `batch()` ocurren dentro del mismo request. Este caso
   * reproduce la misma condición de forma determinista: la receta tiene dos
   * líneas del mismo ingrediente (4 kg + 4 kg) sobre un solo lote de 5 kg, así
   * que el pre-chequeo ve 5 kg para cada línea y el segundo descuento del batch
   * encuentra stock insuficiente. Es exactamente el escenario de "el stock
   * cambió después de leerlo" que cubre la guarda de carrera.
   */
  it("revierte cabecera y descuentos si el stock cambia durante el consumo", async () => {
    const ingredientId = await createIngredient({
      name: "Queso cremoso",
      quantity: 5,
      totalCost: 5000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const recipeId = await insertRecipeWithLines("Receta con líneas repetidas", 1, [
      { ingredientId, quantity: 4 },
      { ingredientId, quantity: 4 },
    ]);

    const response = await postProduction({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    // Sin SQL interno ni detalles: solo el mensaje accionable del contrato.
    expect(await response.json()).toEqual({ error: STOCK_CHANGED_ERROR });

    // El batch es atómico: no queda cabecera, ni items, ni descuentos.
    await expectProductionNotWritten(ingredientId, [5]);
  });
});

describe("API de producción: validaciones de datos (etapa E4.2)", () => {
  const VALID_DATE = "2026-12-01T12:00:00.000Z";

  it("rechaza un JSON inválido y un cuerpo nulo", async () => {
    const invalidJson = await api("/api/productions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{ esto no es json",
    });

    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({
      error: INVALID_PRODUCTION_DATA_ERROR,
    });

    const nullBody = await api("/api/productions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    });

    expect(nullBody.status).toBe(400);
    expect(await nullBody.json()).toEqual({
      error: INVALID_PRODUCTION_DATA_ERROR,
    });

    expect(await countInTable("productions")).toBe(0);
  });

  it("rechaza un recipeId inválido", async () => {
    for (const recipeId of [0, -1, 1.5, "abc"]) {
      await expectProductionError(
        { recipeId, portions: 1, producedAt: VALID_DATE },
        400,
        INVALID_RECIPE_ID_ERROR
      );
    }

    await expectProductionError(
      { portions: 1, producedAt: VALID_DATE },
      400,
      INVALID_RECIPE_ID_ERROR
    );
  });

  it("rechaza porciones inválidas", async () => {
    for (const portions of [0, -2, 1.5, "dos"]) {
      await expectProductionError(
        { recipeId: 1, portions, producedAt: VALID_DATE },
        400,
        INVALID_PRODUCTION_PORTIONS_ERROR
      );
    }

    await expectProductionError(
      { recipeId: 1, producedAt: VALID_DATE },
      400,
      INVALID_PRODUCTION_PORTIONS_ERROR
    );
  });

  it("rechaza una fecha de producción inválida o sin hora", async () => {
    const invalidProducedAt = [
      "",
      "2026-12-01",
      "2026-12-01T25:00",
      "2026-02-30T10:00",
      "hoy",
      123,
    ];

    for (const producedAt of invalidProducedAt) {
      await expectProductionError(
        { recipeId: 1, portions: 1, producedAt },
        400,
        INVALID_PRODUCTION_DATE_ERROR
      );
    }

    await expectProductionError(
      { recipeId: 1, portions: 1 },
      400,
      INVALID_PRODUCTION_DATE_ERROR
    );
  });

  it("rechaza una vida útil inválida", async () => {
    for (const shelfLifeDays of [0, -1, 1.5, "dos"]) {
      await expectProductionError(
        { recipeId: 1, portions: 1, producedAt: VALID_DATE, shelfLifeDays },
        400,
        INVALID_SHELF_LIFE_ERROR
      );
    }
  });

  it("responde 404 si la receta no existe", async () => {
    await expectProductionError(
      { recipeId: 9999, portions: 1, producedAt: VALID_DATE },
      404,
      MISSING_RECIPE_ERROR
    );

    expect(await countInTable("productions")).toBe(0);
  });

  it("responde 409 si la receta está inactiva", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Receta dada de baja", 1, [
      { ingredientId, quantity: 1 },
    ]);

    const deleted = await api(`/api/recipes/${recipeId}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);

    await expectProductionError(
      { recipeId, portions: 1, producedAt: VALID_DATE },
      409,
      INACTIVE_RECIPE_PRODUCTION_ERROR
    );

    expect(await countInTable("productions")).toBe(0);
    expect(await countInTable("production_items")).toBe(0);
    expect(
      (await lotsInFifoOrder(ingredientId)).map((lot) => lot.remaining_quantity)
    ).toEqual([10]);
  });

  it("responde 409 si un ingrediente de la receta está inactivo", async () => {
    const ingredientId = await createIngredient();
    const recipeId = await createRecipe("Receta con ingrediente inactivo", 1, [
      { ingredientId, quantity: 1 },
    ]);

    await deactivateIngredient(ingredientId);

    await expectProductionError(
      { recipeId, portions: 1, producedAt: VALID_DATE },
      409,
      "El ingrediente Pechuga de pollo está desactivado. Reactivalo antes de registrar la producción."
    );

    expect(await countInTable("productions")).toBe(0);
    expect(await countInTable("production_items")).toBe(0);
    expect(
      (await lotsInFifoOrder(ingredientId)).map((lot) => lot.remaining_quantity)
    ).toEqual([10]);
  });

  it("rechaza una receta sin ingredientes", async () => {
    const recipeId = await insertRecipeDirect("Receta vacía", 2, 5, 1);

    await expectProductionError(
      { recipeId, portions: 1, producedAt: VALID_DATE },
      400,
      EMPTY_RECIPE_PRODUCTION_ERROR
    );

    expect(await countInTable("productions")).toBe(0);
  });

  it("rechaza una receta con porciones históricas inválidas", async () => {
    const recipeId = await insertRecipeDirect("Receta sin porciones", 0, 5, 1);

    await expectProductionError(
      { recipeId, portions: 1, producedAt: VALID_DATE },
      400,
      INVALID_RECIPE_PORTIONS_ERROR
    );
  });

  it("rechaza cantidades de receta en cero o negativas", async () => {
    const ingredientId = await createIngredient();

    const zeroQuantityRecipe = await insertRecipeWithLines(
      "Receta en cero",
      2,
      [{ ingredientId, quantity: 0 }]
    );

    await expectProductionError(
      { recipeId: zeroQuantityRecipe, portions: 1, producedAt: VALID_DATE },
      400,
      INVALID_RECIPE_QUANTITIES_ERROR
    );

    const negativeQuantityRecipe = await insertRecipeWithLines(
      "Receta negativa",
      2,
      [{ ingredientId, quantity: -1 }]
    );

    await expectProductionError(
      { recipeId: negativeQuantityRecipe, portions: 1, producedAt: VALID_DATE },
      400,
      INVALID_RECIPE_QUANTITIES_ERROR
    );

    expect(await countInTable("productions")).toBe(0);
    expect(await countInTable("production_items")).toBe(0);
    expect(
      (await lotsInFifoOrder(ingredientId)).map((lot) => lot.remaining_quantity)
    ).toEqual([10]);
  });

  it("responde 405 a los métodos no permitidos", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const response = await api("/api/productions", { method });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: "Método no permitido.",
      });
    }
  });
});

describe("API de producción: listados (etapa E4.2)", () => {
  it("lista la producción creada y ordena por fecha descendente", async () => {
    const { recipeId } = await createSingleLotScenario();

    const first = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const second = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-02T12:00:00.000Z",
    });

    const productions = await listProductions();

    expect(productions).toHaveLength(2);
    expect(productions[0].id).toBe(second.production.id);
    expect(productions[0].producedAt).toBe("2026-12-02T12:00:00.000Z");
    expect(productions[0].remainingPortions).toBe(2);
    expect(productions[0].totalCost).toBe(4000);

    expect(productions[1].id).toBe(first.production.id);
    expect(productions[1].producedAt).toBe("2026-12-01T12:00:00.000Z");
    expect(productions[1].remainingPortions).toBe(1);
    expect(productions[1].totalCost).toBe(2000);
  });

  it("incluye en /api/viandas la producción no vencida con stock", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      shelfLifeDays: 3650,
    });

    const viandas = await listViandas();

    expect(viandas).toHaveLength(1);
    expect(viandas[0].id).toBe(created.production.id);
    expect(viandas[0].recipeId).toBe(recipeId);
    expect(viandas[0].recipeName).toBe("Guiso de lentejas");
    expect(viandas[0].remainingPortions).toBe(1);
    expect(viandas[0].producedAt).toBe("2026-12-01T12:00:00.000Z");
    expect(viandas[0].expirationDate).toBe(
      created.production.expirationDate
    );
    expect(viandas[0].costPerPortion).toBe(2000);
  });

  it("no lista en /api/viandas una producción vencida, pero sí en el historial", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2020-01-01T12:00:00.000Z",
    });

    expect(created.production.expirationDate).toBe("2020-01-06");

    const viandas = await listViandas();
    expect(viandas).toEqual([]);

    const productions = await listProductions();
    expect(productions.map((production) => production.id)).toEqual([
      created.production.id,
    ]);
  });
});

/**
 * Inserta una producción por SQL directo (E4.4). El alta por API siempre deja
 * `remaining_portions = portions`; para simular porciones ya consumidas
 * (ventas/descartes de E5/E6 todavía no las descuentan) o para fijar el
 * vencimiento sin depender del reloj del runner, se escribe la fila tal cual.
 * Devuelve el id creado.
 */
async function insertProductionDirect(input: {
  recipeId: number;
  portions: number;
  remainingPortions: number;
  producedAt: string;
  expirationDate: string;
  totalCost?: number;
  costPerPortion?: number;
}): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO productions
         (recipe_id, portions, remaining_portions, produced_at,
          expiration_date, total_cost, cost_per_portion, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`
    )
    .bind(
      input.recipeId,
      input.portions,
      input.remainingPortions,
      input.producedAt,
      input.expirationDate,
      input.totalCost ?? 0,
      input.costPerPortion ?? 0
    )
    .run();

  return Number(inserted.meta.last_row_id);
}

describe("API de producción: cobertura E4.4 (huecos)", () => {
  it("responde 405 en /api/viandas a métodos que no son GET", async () => {
    for (const method of ["PUT", "DELETE", "POST"]) {
      const response = await api("/api/viandas", { method });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: "Método no permitido.",
      });
    }
  });

  it("ordena /api/viandas de la producción más vieja a la más nueva y refleja remaining_portions", async () => {
    const { recipeId } = await createSingleLotScenario();

    const older = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      shelfLifeDays: 3650,
    });
    const newer = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-02T12:00:00.000Z",
      shelfLifeDays: 3650,
    });

    const viandas = await listViandas();

    expect(viandas.map((vianda) => vianda.id)).toEqual([
      older.production.id,
      newer.production.id,
    ]);
    expect(viandas.map((vianda) => vianda.remainingPortions)).toEqual([1, 2]);
  });

  it("desempata /api/viandas por id ascendente cuando comparten produced_at", async () => {
    const { recipeId } = await createSingleLotScenario();

    // Insertadas fuera de orden a propósito: el orden de salida debe seguir
    // `produced_at ASC, id ASC`, no el orden de inserción.
    const tieHigherId = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
    });
    const oldest = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-30T12:00:00.000Z",
      expirationDate: "2099-12-31",
    });
    const tieLowerId = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 3,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
    });

    const viandas = await listViandas();

    // oldest (11-30) primero; luego los del 12-01 por id ascendente.
    expect(viandas.map((vianda) => vianda.id)).toEqual([
      oldest,
      tieHigherId,
      tieLowerId,
    ]);
    expect(viandas.map((vianda) => vianda.remainingPortions)).toEqual([1, 2, 3]);
  });

  it("mantiene en /api/viandas una producción que vence hoy (borde D4)", async () => {
    const { recipeId } = await createSingleLotScenario();
    const today = todayInArgentina();
    const yesterday = addDaysToDate(today, -1);

    // Fila insertada por SQL para fijar `expiration_date` respecto de "hoy" sin
    // depender del reloj del runner ni de la zona del servidor.
    const expiresToday = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: today,
    });
    const expiredYesterday = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-01-02T12:00:00.000Z",
      expirationDate: yesterday,
    });

    const viandas = await listViandas();
    expect(viandas.map((vianda) => vianda.id)).toEqual([expiresToday]);

    // La vencida sigue existiendo en el historial, solo se excluye del stock.
    const productions = await listProductions();
    expect(
      productions.map((production) => production.id).sort((a, b) => a - b)
    ).toEqual([expiresToday, expiredYesterday].sort((a, b) => a - b));
  });

  it("no recalcula el costo histórico de una producción al subir el precio del ingrediente", async () => {
    const { ingredientId, recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(created.production.totalCost).toBe(2000);
    expect(created.production.costPerPortion).toBe(2000);

    // Compra más cara: 5 kg a 50000 => 10000 $/kg. El promedio sube, pero la
    // producción ya guardada conserva su costo real (snapshot).
    await addPurchase(ingredientId, {
      quantity: 5,
      totalCost: 50000,
      purchaseDate: "2026-12-03",
      expirationDate: "2099-12-31",
    });

    const productions = await listProductions();
    const stored = productions.find(
      (production) => production.id === created.production.id
    );

    expect(stored?.totalCost).toBe(2000);
    expect(stored?.costPerPortion).toBe(2000);
  });

  it("excluye de /api/viandas las producciones sin porciones restantes", async () => {
    const { recipeId } = await createSingleLotScenario();

    // E5 ya descuenta porciones de viandas e ingredientes vía `/api/discards`;
    // acá se simula el consumo por SQL para fijar `remaining_portions` en 0.
    const soldOut = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 0,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
    });
    const available = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 1,
      producedAt: "2026-12-02T12:00:00.000Z",
      expirationDate: "2099-12-31",
    });

    const viandas = await listViandas();

    expect(viandas.map((vianda) => vianda.id)).toEqual([available]);
    expect(viandas.map((vianda) => vianda.id)).not.toContain(soldOut);
  });
});

// ---------------------------------------------------------------------------
// E5.2: descartes de viandas (POST /api/discards, GET /api/discards,
// GET /api/viandas?includeExpired=true)
// ---------------------------------------------------------------------------

/**
 * Mensajes del contrato de E5.2. Se repiten textualmente a propósito: si el
 * backend los cambia sin actualizar el contrato, la prueba tiene que fallar.
 * No se cubre el stub de `itemType: "ingredient"` (lo reemplaza E5.3).
 */
const DISCARD_SUCCESS_MESSAGE = "Descarte registrado correctamente.";
const INVALID_DISCARD_DATA_ERROR = "Revisá los datos del descarte.";
const INVALID_DISCARD_ITEM_TYPE_ERROR =
  "El tipo de descarte no es válido. Elegí vianda o ingrediente.";
const INVALID_DISCARD_PRODUCTION_ID_ERROR =
  "Elegí una producción válida para descartar.";
const MISSING_DISCARD_PRODUCTION_ERROR = "La producción no existe.";
const INVALID_DISCARD_QUANTITY_ERROR =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const INVALID_DISCARD_REASON_ERROR = "Indicá el motivo del descarte.";
const DISCARD_REASON_TOO_LONG_ERROR =
  "El motivo no puede superar los 200 caracteres.";
const DISCARD_NOTES_TOO_LONG_ERROR =
  "Las notas no pueden superar los 500 caracteres.";
const INVALID_DISCARD_DISCARDED_AT_ERROR =
  "La fecha y hora del descarte no es válida. Usá una fecha con hora.";
const INSUFFICIENT_DISCARD_STOCK_ERROR =
  "No hay suficientes viandas disponibles para descartar.";
const DISCARD_STOCK_CHANGED_ERROR =
  "El stock cambió mientras se registraba el descarte. Revisá el stock e intentá de nuevo.";
const DISCARD_METHOD_NOT_ALLOWED_ERROR = "Método no permitido.";
const INVALID_DISCARD_FILTER_DATE_ERROR =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_DISCARD_DATE_RANGE_ERROR =
  "La fecha desde no puede ser posterior a la fecha hasta.";

/**
 * Claves del objeto `discard` de la respuesta 201, en orden alfabético, para
 * fijar el contrato. El alta NO incluye `unit` (solo el historial de GET lo
 * trae, resuelto por join contra `ingredients`) y sí agrega `remainingStock`.
 */
const DISCARD_RESPONSE_KEYS = [
  "discardedAt",
  "id",
  "ingredientId",
  "ingredientName",
  "itemType",
  "lotId",
  "notes",
  "productionId",
  "quantity",
  "reason",
  "recipeId",
  "recipeName",
  "remainingStock",
  "totalLoss",
  "unitCost",
];

/**
 * Claves de una fila del historial (`toDiscardResponse`), en orden alfabético.
 * A diferencia del alta, incluye `unit` (null en un descarte de vianda) y no
 * incluye `remainingStock` (es un dato instantáneo del alta, no del historial).
 */
const DISCARD_HISTORY_KEYS = [
  "discardedAt",
  "id",
  "ingredientId",
  "ingredientName",
  "itemType",
  "lotId",
  "notes",
  "productionId",
  "quantity",
  "reason",
  "recipeId",
  "recipeName",
  "totalLoss",
  "unit",
  "unitCost",
];

type DiscardCreateApi = {
  message: string;
  discard: {
    id: number;
    itemType: string;
    productionId: number;
    recipeId: number;
    recipeName: string;
    ingredientId: number | null;
    ingredientName: string | null;
    lotId: number | null;
    quantity: number;
    unitCost: number;
    totalLoss: number;
    reason: string;
    discardedAt: string;
    notes: string | null;
    remainingStock: number;
  };
};

type DiscardHistoryApi = {
  id: number;
  itemType: string;
  productionId: number | null;
  recipeId: number | null;
  recipeName: string | null;
  ingredientId: number | null;
  ingredientName: string | null;
  unit: string | null;
  lotId: number | null;
  quantity: number;
  unitCost: number;
  totalLoss: number;
  reason: string;
  discardedAt: string;
  notes: string | null;
};

type DiscardDbRow = {
  id: number;
  item_type: string;
  production_id: number | null;
  ingredient_id: number | null;
  lot_id: number | null;
  quantity: number;
  unit_cost: number;
  total_loss: number;
  reason: string;
  discarded_at: string;
  notes: string | null;
};

type ViandaWithExpiredApi = ViandaApi & { expired: boolean };

async function postDiscard(body: unknown): Promise<Response> {
  return postJson("/api/discards", body);
}

/** Alta por API que debe responder 201; devuelve el cuerpo ya tipado. */
async function discardVianda(
  body: Record<string, unknown>
): Promise<DiscardCreateApi> {
  const response = await postDiscard(body);

  expect(response.status).toBe(201);

  return (await response.json()) as DiscardCreateApi;
}

/** Alta que debe fallar con un estado y un mensaje exactos. */
async function expectDiscardError(
  body: unknown,
  status: number,
  error: string
): Promise<void> {
  const response = await postDiscard(body);

  expect(response.status).toBe(status);
  // `toEqual` sobre el cuerpo completo también detecta detalles/SQL filtrados.
  expect(await response.json()).toEqual({ error });
}

async function listDiscardsApi(query = ""): Promise<DiscardHistoryApi[]> {
  const response = await api(`/api/discards${query}`);

  expect(response.status).toBe(200);
  return (await response.json()) as DiscardHistoryApi[];
}

/** Última fila de `discards` tal cual quedó en la base. */
async function lastDiscardRow(): Promise<DiscardDbRow> {
  const row = await env.viandas_pro_db
    .prepare("SELECT * FROM discards ORDER BY id DESC LIMIT 1")
    .first<DiscardDbRow>();

  expect(row).not.toBeNull();
  return row as DiscardDbRow;
}

/**
 * Inserta un descarte por SQL directo para fijar `discarded_at` exacto o crear
 * una fila de ingrediente (el alta por API de ingrediente todavía es un stub de
 * E5.3 y no se prueba acá). El CHECK de la tabla exige las FKs coherentes.
 */
async function insertDiscardDirect(input: {
  itemType: "ingredient" | "vianda";
  ingredientId?: number | null;
  lotId?: number | null;
  productionId?: number | null;
  quantity: number;
  unitCost: number;
  totalLoss: number;
  reason: string;
  discardedAt: string;
  notes?: string | null;
}): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO discards
         (item_type, ingredient_id, lot_id, production_id, quantity,
          unit_cost, total_loss, reason, discarded_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      input.itemType,
      input.ingredientId ?? null,
      input.lotId ?? null,
      input.productionId ?? null,
      input.quantity,
      input.unitCost,
      input.totalLoss,
      input.reason,
      input.discardedAt,
      input.notes ?? null
    )
    .run();

  return Number(inserted.meta.last_row_id);
}

/** `/api/viandas` con vencidas incluidas y la bandera `expired` por fila. */
async function listViandasExtended(): Promise<ViandaWithExpiredApi[]> {
  const response = await api("/api/viandas?includeExpired=true");

  expect(response.status).toBe(200);
  return (await response.json()) as ViandaWithExpiredApi[];
}

describe("API de descartes: alta de viandas (etapa E5.2)", () => {
  it("registra un descarte parcial, descuenta stock y fija el contrato de la respuesta", async () => {
    const { recipeId } = await createSingleLotScenario();

    const created = await produce({
      recipeId,
      portions: 3,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const productionId = created.production.id;
    // Snapshot antes del descarte: los ítems de producción no se tocan.
    const itemsBefore = await itemsOfProduction(productionId);

    const discarded = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Se rompió la vianda",
      notes: "  Se cayó al envasar  ",
    });

    expect(discarded.message).toBe(DISCARD_SUCCESS_MESSAGE);
    expect(Object.keys(discarded.discard).sort()).toEqual(
      DISCARD_RESPONSE_KEYS
    );
    expect(discarded.discard.id).toBeGreaterThan(0);
    expect(discarded.discard.itemType).toBe("vianda");
    expect(discarded.discard.productionId).toBe(productionId);
    expect(discarded.discard.recipeId).toBe(recipeId);
    expect(discarded.discard.recipeName).toBe("Guiso de lentejas");
    expect(discarded.discard.ingredientId).toBeNull();
    expect(discarded.discard.ingredientName).toBeNull();
    expect(discarded.discard.lotId).toBeNull();
    expect(discarded.discard.quantity).toBe(1);
    // Costo snapshot de la producción (1 kg de un lote a 2000 $/kg).
    expect(discarded.discard.unitCost).toBe(2000);
    expect(discarded.discard.totalLoss).toBe(2000);
    expect(discarded.discard.reason).toBe("Se rompió la vianda");
    expect(discarded.discard.notes).toBe("Se cayó al envasar");
    expect(discarded.discard.remainingStock).toBe(2);

    // La fila guardada replica el snapshot y deja NULLs en el tipo que no toca.
    const row = await lastDiscardRow();
    expect(row.id).toBe(discarded.discard.id);
    expect(row.item_type).toBe("vianda");
    expect(row.production_id).toBe(productionId);
    expect(row.ingredient_id).toBeNull();
    expect(row.lot_id).toBeNull();
    expect(row.quantity).toBe(1);
    expect(row.unit_cost).toBe(2000);
    expect(row.total_loss).toBe(2000);
    expect(row.reason).toBe("Se rompió la vianda");
    expect(row.notes).toBe("Se cayó al envasar");

    // Stock descontado en productions, sin tocar el resto de la producción.
    const after = await productionRow(productionId);
    expect(after?.remaining_portions).toBe(2);
    expect(after?.portions).toBe(3);
    expect(after?.total_cost).toBe(created.production.totalCost);
    expect(after?.cost_per_portion).toBe(created.production.costPerPortion);
    expect(await itemsOfProduction(productionId)).toEqual(itemsBefore);
  });

  it("descuenta todo el stock en un descarte total y saca la producción de /api/viandas", async () => {
    const { recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const productionId = created.production.id;

    const discarded = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 2,
      reason: "Vencida",
    });

    expect(discarded.discard.remainingStock).toBe(0);

    const after = await productionRow(productionId);
    expect(after?.remaining_portions).toBe(0);

    // Sin stock ya no es vendible…
    expect(await listViandas()).toEqual([]);

    // …pero sigue en el historial de producciones con 0 restantes.
    const productions = await listProductions();
    const stored = productions.find((production) => production.id === productionId);
    expect(stored?.remainingPortions).toBe(0);
    expect(stored?.portions).toBe(2);
  });

  it("usa el costo snapshot de la producción aunque después suba el precio del ingrediente", async () => {
    const { ingredientId, recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(created.production.costPerPortion).toBe(2000);

    // Compra posterior mucho más cara: 5 kg a 50000 => 10000 $/kg. El promedio
    // actual sube, pero el descarte debe valorizar con el costo de la producción.
    await addPurchase(ingredientId, {
      quantity: 5,
      totalCost: 50000,
      purchaseDate: "2026-12-03",
      expirationDate: "2099-12-31",
    });

    const discarded = await discardVianda({
      itemType: "vianda",
      productionId: created.production.id,
      quantity: 1,
      reason: "Error de producción",
    });

    expect(discarded.discard.unitCost).toBe(2000);
    expect(discarded.discard.totalLoss).toBe(2000);

    const after = await productionRow(created.production.id);
    expect(after?.cost_per_portion).toBe(2000);
    expect(after?.total_cost).toBe(2000);
  });

  it("excluye una vianda vencida de /api/viandas y la incluye con expired: true al pedir includeExpired", async () => {
    const { recipeId } = await createSingleLotScenario();

    const expired = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2020-01-01T12:00:00.000Z",
      expirationDate: "2020-01-06",
      totalCost: 3000,
      costPerPortion: 1500,
    });
    const current = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 2000,
    });

    const vendibles = await listViandas();
    expect(vendibles.map((vianda) => vianda.id)).toEqual([current]);
    // Sin el flag la forma es la de siempre: no aparece `expired`.
    expect(vendibles[0]).not.toHaveProperty("expired");

    const extended = await listViandasExtended();
    expect(extended.map((vianda) => vianda.id)).toEqual([expired, current]);
    const expiredRow = extended.find((vianda) => vianda.id === expired);
    const currentRow = extended.find((vianda) => vianda.id === current);
    expect(expiredRow?.expired).toBe(true);
    expect(expiredRow?.remainingPortions).toBe(2);
    expect(currentRow?.expired).toBe(false);
  });

  it("permite descartar una vianda vencida (201) y descuenta su stock", async () => {
    const { recipeId } = await createSingleLotScenario();
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2020-01-01T12:00:00.000Z",
      expirationDate: "2020-01-06",
      totalCost: 3000,
      costPerPortion: 1500,
    });

    const discarded = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Vencida",
      discardedAt: "2026-12-08T12:00:00.000Z",
    });

    expect(discarded.discard.unitCost).toBe(1500);
    expect(discarded.discard.totalLoss).toBe(1500);
    expect(discarded.discard.remainingStock).toBe(1);

    const after = await productionRow(productionId);
    expect(after?.remaining_portions).toBe(1);
  });

  it("permite descartar una vianda de una receta inactiva", async () => {
    const ingredientId = await createIngredient({
      name: "Ingrediente receta vieja",
      expirationDate: "2099-12-31",
    });

    // Receta inactiva por SQL directo: el alta por API la crearía activa.
    const recipeId = await insertRecipeWithLines(
      "Receta discontinuada",
      2,
      [{ ingredientId, quantity: 0.5 }],
      5,
      0
    );
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 4000,
      costPerPortion: 2000,
    });

    const discarded = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Sobrante",
    });

    expect(discarded.discard.recipeId).toBe(recipeId);
    expect(discarded.discard.recipeName).toBe("Receta discontinuada");
    expect(discarded.discard.remainingStock).toBe(1);
  });

  it("usa la fecha y hora actual (ISO UTC) cuando no se envía discardedAt", async () => {
    const { recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    const before = Date.now();
    const discarded = await discardVianda({
      itemType: "vianda",
      productionId: created.production.id,
      quantity: 1,
      reason: "Sobrante",
    });
    const after = Date.now();

    const parsed = Date.parse(discarded.discard.discardedAt);
    expect(Number.isNaN(parsed)).toBe(false);
    expect(discarded.discard.discardedAt.endsWith("Z")).toBe(true);
    // Tolerancia de ±5 minutos para no depender del reloj exacto del runner.
    expect(parsed).toBeGreaterThanOrEqual(before - 5 * 60 * 1000);
    expect(parsed).toBeLessThanOrEqual(after + 5 * 60 * 1000);

    const row = await lastDiscardRow();
    expect(row.discarded_at).toBe(discarded.discard.discardedAt);
  });

  it("rechaza descartar más viandas de las disponibles (409) sin escribir nada", async () => {
    const { recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const productionId = created.production.id;

    const response = await postDiscard({
      itemType: "vianda",
      productionId,
      quantity: 3,
      reason: "Vencida",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_DISCARD_STOCK_ERROR,
      details: {
        productionId,
        recipeName: "Guiso de lentejas",
        requested: 3,
        available: 2,
        missing: 1,
      },
    });

    // Cero escrituras: ni descarte ni descuento parcial.
    expect(await countInTable("discards")).toBe(0);
    const after = await productionRow(productionId);
    expect(after?.remaining_portions).toBe(2);
  });

  it("con dos descartes concurrentes sobre stock 1 nunca deja stock negativo ni filas duplicadas", async () => {
    const { recipeId } = await createSingleLotScenario();
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 2000,
    });

    // ATENCIÓN: Miniflare puede serializar las escrituras de D1 y no siempre
    // reproducir la carrera real. Por eso no se exige un ganador concreto: se
    // verifica la invariante (stock final = inicial − aceptado, nunca negativo y
    // como máximo una fila aceptada por cada 201).
    const body = {
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Vencida",
    };
    const responses = await Promise.all([postDiscard(body), postDiscard(body)]);

    let acceptedQuantity = 0;
    let acceptedCount = 0;

    for (const response of responses) {
      if (response.status === 201) {
        const payload = (await response.json()) as DiscardCreateApi;
        acceptedQuantity += payload.discard.quantity;
        acceptedCount += 1;
        continue;
      }

      expect(response.status).toBe(409);
      const payload = (await response.json()) as { error: string };
      expect([
        INSUFFICIENT_DISCARD_STOCK_ERROR,
        DISCARD_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    expect(acceptedCount).toBeLessThanOrEqual(1);

    const after = await productionRow(productionId);
    expect(after?.remaining_portions).toBeGreaterThanOrEqual(0);
    expect(after?.remaining_portions).toBe(1 - acceptedQuantity);
    expect(await countInTable("discards")).toBe(acceptedCount);
  });

  it("rechaza cuerpos inválidos con 400 (JSON malformado, null y no objeto)", async () => {
    const malformed = await api("/api/discards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{ "itemType": "vianda"',
    });

    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: INVALID_DISCARD_DATA_ERROR,
    });

    await expectDiscardError(null, 400, INVALID_DISCARD_DATA_ERROR);
    await expectDiscardError(42, 400, INVALID_DISCARD_DATA_ERROR);
  });

  it("rechaza itemType inválido y productionId inválido con 400", async () => {
    await expectDiscardError(
      { itemType: "otro", productionId: 1, quantity: 1, reason: "x" },
      400,
      INVALID_DISCARD_ITEM_TYPE_ERROR
    );

    for (const productionId of [undefined, null, 0, -5, 1.5, "abc"]) {
      await expectDiscardError(
        { itemType: "vianda", productionId, quantity: 1, reason: "x" },
        400,
        INVALID_DISCARD_PRODUCTION_ID_ERROR
      );
    }
  });

  it("rechaza ingredientId o lotId en un descarte de vianda con 400", async () => {
    await expectDiscardError(
      {
        itemType: "vianda",
        productionId: 1,
        ingredientId: 5,
        quantity: 1,
        reason: "x",
      },
      400,
      INVALID_DISCARD_DATA_ERROR
    );
    await expectDiscardError(
      { itemType: "vianda", productionId: 1, lotId: 5, quantity: 1, reason: "x" },
      400,
      INVALID_DISCARD_DATA_ERROR
    );
  });

  it("valida el motivo: ausente, vacío, no string o de más de 200 caracteres", async () => {
    const base = { itemType: "vianda", productionId: 1, quantity: 1 };

    await expectDiscardError(base, 400, INVALID_DISCARD_REASON_ERROR);
    await expectDiscardError(
      { ...base, reason: "   " },
      400,
      INVALID_DISCARD_REASON_ERROR
    );
    await expectDiscardError(
      { ...base, reason: 5 },
      400,
      INVALID_DISCARD_REASON_ERROR
    );
    await expectDiscardError(
      { ...base, reason: "a".repeat(201) },
      400,
      DISCARD_REASON_TOO_LONG_ERROR
    );
  });

  it("valida notas (no string o de más de 500 caracteres) y discardedAt inválida", async () => {
    const base = {
      itemType: "vianda",
      productionId: 1,
      quantity: 1,
      reason: "Vencida",
    };

    await expectDiscardError(
      { ...base, notes: 42 },
      400,
      INVALID_DISCARD_DATA_ERROR
    );
    await expectDiscardError(
      { ...base, notes: "n".repeat(501) },
      400,
      DISCARD_NOTES_TOO_LONG_ERROR
    );
    await expectDiscardError(
      { ...base, discardedAt: "ayer" },
      400,
      INVALID_DISCARD_DISCARDED_AT_ERROR
    );
  });

  it("responde 404 si la producción no existe", async () => {
    await expectDiscardError(
      {
        itemType: "vianda",
        productionId: 9999,
        quantity: 1,
        reason: "Vencida",
      },
      404,
      MISSING_DISCARD_PRODUCTION_ERROR
    );
  });

  it("rechaza cantidades no enteras o no positivas con 400", async () => {
    const { recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 3,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    for (const quantity of [0, -1, 1.5, "abc", null, undefined]) {
      await expectDiscardError(
        {
          itemType: "vianda",
          productionId: created.production.id,
          quantity,
          reason: "Vencida",
        },
        400,
        INVALID_DISCARD_QUANTITY_ERROR
      );
    }

    // El rechazo no descuenta stock.
    const after = await productionRow(created.production.id);
    expect(after?.remaining_portions).toBe(3);
    expect(await countInTable("discards")).toBe(0);
  });

  it("responde 405 a PUT, DELETE y PATCH", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const response = await api("/api/discards", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemType: "vianda", productionId: 1 }),
      });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: DISCARD_METHOD_NOT_ALLOWED_ERROR,
      });
    }
  });
});

describe("API de descartes: historial y filtros (etapa E5.2)", () => {
  it("devuelve un array vacío cuando no hay descartes", async () => {
    expect(await listDiscardsApi()).toEqual([]);
  });

  it("ordena el historial por discardedAt DESC, filtra por tipo y por día argentino", async () => {
    const { ingredientId, recipeId } = await createSingleLotScenario();
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 2000,
    });

    // 2026-12-08T02:30Z = 7/12 23:30 ART (día argentino anterior).
    const first = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Primera",
      discardedAt: "2026-12-08T02:30:00.000Z",
    });
    // 2026-12-09T02:30Z = 8/12 23:30 ART (todavía el día 8 en Argentina).
    const second = await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Segunda",
      discardedAt: "2026-12-09T02:30:00.000Z",
    });

    // Fila de ingrediente insertada por SQL: el stub de E5.3 no se prueba, pero
    // sirve para comprobar que el filtro itemType separa los tipos.
    const lots = await lotsInFifoOrder(ingredientId);
    const ingredientDiscard = await insertDiscardDirect({
      itemType: "ingredient",
      ingredientId,
      lotId: lots[0].id,
      quantity: 1,
      unitCost: 2000,
      totalLoss: 2000,
      reason: "Roto",
      // 2026-12-09T03:00Z = 9/12 00:00 ART: ya cae fuera del día 8.
      discardedAt: "2026-12-09T03:00:00.000Z",
    });

    const all = await listDiscardsApi();
    expect(all.map((discard) => discard.id)).toEqual([
      ingredientDiscard,
      second.discard.id,
      first.discard.id,
    ]);

    // Forma exacta de una fila del historial de vianda.
    const viandaRow = all.find((discard) => discard.id === second.discard.id);
    expect(viandaRow).toBeDefined();
    expect(Object.keys(viandaRow as DiscardHistoryApi).sort()).toEqual(
      DISCARD_HISTORY_KEYS
    );
    expect(viandaRow?.itemType).toBe("vianda");
    expect(viandaRow?.productionId).toBe(productionId);
    expect(viandaRow?.recipeId).toBe(recipeId);
    expect(viandaRow?.recipeName).toBe("Guiso de lentejas");
    expect(viandaRow?.ingredientId).toBeNull();
    expect(viandaRow?.ingredientName).toBeNull();
    expect(viandaRow?.unit).toBeNull();
    expect(viandaRow?.lotId).toBeNull();
    expect(viandaRow?.discardedAt).toBe("2026-12-09T02:30:00.000Z");

    // La fila de ingrediente resuelve sus nombres y deja la receta en null.
    const ingredientRow = all.find(
      (discard) => discard.id === ingredientDiscard
    );
    expect(ingredientRow?.itemType).toBe("ingredient");
    expect(ingredientRow?.productionId).toBeNull();
    expect(ingredientRow?.recipeName).toBeNull();
    expect(ingredientRow?.ingredientId).toBe(ingredientId);
    expect(ingredientRow?.ingredientName).toBe("Guiso de lentejas");
    expect(ingredientRow?.unit).toBe("kg");

    const onlyViandas = await listDiscardsApi("?itemType=vianda");
    expect(onlyViandas.map((discard) => discard.id)).toEqual([
      second.discard.id,
      first.discard.id,
    ]);

    // Borde de día argentino: el descarte de las 02:30Z del 9/12 es del día 8.
    const day8 = await listDiscardsApi("?from=2026-12-08&to=2026-12-08");
    expect(day8.map((discard) => discard.id)).toEqual([second.discard.id]);
  });

  it("responde 400 con fechas de filtro inválidas, rango invertido o itemType inválido", async () => {
    const expectFilterError = async (query: string, error: string) => {
      const response = await api(`/api/discards${query}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error });
    };

    await expectFilterError(
      "?from=2026-12-32&to=2026-12-08",
      INVALID_DISCARD_FILTER_DATE_ERROR
    );
    await expectFilterError(
      "?from=2026-12-08&to=ayer",
      INVALID_DISCARD_FILTER_DATE_ERROR
    );
    await expectFilterError(
      "?from=2026-12-09&to=2026-12-08",
      INVALID_DISCARD_DATE_RANGE_ERROR
    );
    await expectFilterError(
      "?itemType=otro",
      INVALID_DISCARD_ITEM_TYPE_ERROR
    );
  });
});

// ---------------------------------------------------------------------------
// E5.4: descarte de ingredientes por lote (POST /api/discards con
// itemType: "ingredient", E5.3)
// ---------------------------------------------------------------------------

/**
 * Mensajes del contrato de E5.4. Se repiten textualmente a propósito, como en
 * E5.2: si el backend los cambia sin actualizar el contrato, la prueba tiene
 * que fallar. Motivo, fecha y notas reusán las constantes ya declaradas arriba
 * (`INVALID_DISCARD_REASON_ERROR`, `DISCARD_REASON_TOO_LONG_ERROR`,
 * `INVALID_DISCARD_DATA_ERROR`, `DISCARD_NOTES_TOO_LONG_ERROR`,
 * `INVALID_DISCARD_DISCARDED_AT_ERROR`) porque ambas ramas comparten esos
 * mensajes.
 */
const INVALID_DISCARD_INGREDIENT_ID_ERROR =
  "Elegí un ingrediente válido para descartar.";
const INVALID_DISCARD_LOT_ID_ERROR = "Elegí un lote válido para descartar.";
const MISSING_DISCARD_INGREDIENT_ERROR = "El ingrediente no existe.";
const MISSING_DISCARD_LOT_ERROR = "El lote no existe.";
const DISCARD_LOT_INGREDIENT_MISMATCH_ERROR =
  "El lote no pertenece al ingrediente elegido.";
const INVALID_DISCARD_INGREDIENT_QUANTITY_ERROR =
  "La cantidad a descartar tiene que ser mayor a cero.";
const DISCARD_QUANTITY_TOO_SMALL_ERROR =
  "La cantidad es demasiado chica: se redondea a cero. Cargá una cantidad mayor.";
const INSUFFICIENT_DISCARD_LOT_STOCK_ERROR =
  "No hay suficiente stock en ese lote para descartar.";

/**
 * Claves del objeto `discard` de la respuesta 201 de un descarte de
 * ingrediente, en orden alfabético, para fijar el contrato: son 16 claves,
 * las 15 de viandas más `unit` (la unidad del ingrediente, del lote
 * descartado).
 */
const INGREDIENT_DISCARD_RESPONSE_KEYS = [
  "discardedAt",
  "id",
  "ingredientId",
  "ingredientName",
  "itemType",
  "lotId",
  "notes",
  "productionId",
  "quantity",
  "reason",
  "recipeId",
  "recipeName",
  "remainingStock",
  "totalLoss",
  "unit",
  "unitCost",
];

type IngredientDiscardCreateApi = {
  message: string;
  discard: {
    id: number;
    itemType: string;
    productionId: null;
    recipeId: null;
    recipeName: null;
    ingredientId: number;
    ingredientName: string;
    unit: string;
    lotId: number;
    quantity: number;
    unitCost: number;
    totalLoss: number;
    reason: string;
    discardedAt: string;
    notes: string | null;
    remainingStock: number;
  };
};

/** Alta de ingrediente por API que debe responder 201; devuelve el cuerpo tipado. */
async function discardIngredient(
  body: Record<string, unknown>
): Promise<IngredientDiscardCreateApi> {
  const response = await postDiscard(body);

  expect(response.status).toBe(201);

  return (await response.json()) as IngredientDiscardCreateApi;
}

/** Stock y costo de un lote concreto, leídos directo de la base. */
async function lotStockById(
  ingredientId: number,
  lotId: number
): Promise<LotStockDbRow> {
  const lot = (await lotsInFifoOrder(ingredientId)).find(
    (candidate) => candidate.id === lotId
  );

  if (!lot) {
    throw new Error(`No se encontró el lote ${lotId} del ingrediente ${ingredientId}.`);
  }

  return lot;
}

describe("API de descartes: alta de ingredientes (etapa E5.4)", () => {
  it("registra un descarte parcial de un lote, descuenta ese lote y no toca producciones ni otros lotes", async () => {
    const ingredientId = await createIngredient({
      name: "Pollo descarte parcial",
      quantity: 10,
      totalCost: 80000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    // Segundo lote: 5 kg a 9000 $/kg. El descarte va sobre este lote.
    await addPurchase(ingredientId, {
      quantity: 5,
      totalCost: 45000,
      purchaseDate: "2026-12-02",
      expirationDate: "2099-12-31",
    });
    const recipeId = await createRecipe("Pollo descarte parcial", 1, [
      { ingredientId, quantity: 1 },
    ]);
    // Una producción previa consume 1 kg FIFO del primer lote y deja ítems
    // que el descarte de ingredientes no debe tocar.
    const created = await produce({
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const productionId = created.production.id;
    const itemsBefore = await itemsOfProduction(productionId);

    const lotsBefore = await lotsInFifoOrder(ingredientId);
    const firstLotId = lotsBefore[0].id;
    const secondLotId = lotsBefore[1].id;

    const discarded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: secondLotId,
      quantity: 1.234,
      reason: "  Se humedeció en el estante  ",
      discardedAt: "2026-12-08T12:00:00.000Z",
      notes: "  Bolsa rota  ",
    });

    expect(discarded.message).toBe(DISCARD_SUCCESS_MESSAGE);
    expect(Object.keys(discarded.discard).sort()).toEqual(
      INGREDIENT_DISCARD_RESPONSE_KEYS
    );
    expect(discarded.discard.id).toBeGreaterThan(0);
    expect(discarded.discard.itemType).toBe("ingredient");
    expect(discarded.discard.productionId).toBeNull();
    expect(discarded.discard.recipeId).toBeNull();
    expect(discarded.discard.recipeName).toBeNull();
    expect(discarded.discard.ingredientId).toBe(ingredientId);
    expect(discarded.discard.ingredientName).toBe("Pollo descarte parcial");
    expect(discarded.discard.unit).toBe("kg");
    expect(discarded.discard.lotId).toBe(secondLotId);
    expect(discarded.discard.quantity).toBe(1.234);
    // Snapshot del lote elegido: 9000 $/kg; pérdida 1.234 × 9000 = 11106.
    expect(discarded.discard.unitCost).toBe(9000);
    expect(discarded.discard.totalLoss).toBe(11106);
    expect(discarded.discard.reason).toBe("Se humedeció en el estante");
    expect(discarded.discard.discardedAt).toBe("2026-12-08T12:00:00.000Z");
    expect(discarded.discard.notes).toBe("Bolsa rota");
    expect(discarded.discard.remainingStock).toBe(3.766);

    // La fila guardada lleva ingrediente y lote, y producción en NULL (CHECK).
    const row = await lastDiscardRow();
    expect(row.id).toBe(discarded.discard.id);
    expect(row.item_type).toBe("ingredient");
    expect(row.ingredient_id).toBe(ingredientId);
    expect(row.lot_id).toBe(secondLotId);
    expect(row.production_id).toBeNull();
    expect(row.quantity).toBe(1.234);
    expect(row.unit_cost).toBe(9000);
    expect(row.total_loss).toBe(11106);
    expect(row.reason).toBe("Se humedeció en el estante");
    expect(row.notes).toBe("Bolsa rota");

    // Solo se descontó el lote elegido; el otro conserva stock y costo.
    expect(await lotStockById(ingredientId, secondLotId)).toEqual({
      id: secondLotId,
      remaining_quantity: 3.766,
      unit_cost: 9000,
    });
    expect(await lotStockById(ingredientId, firstLotId)).toEqual({
      id: firstLotId,
      remaining_quantity: 9,
      unit_cost: 8000,
    });

    // La misma lectura se ve vía GET /api/ingredients.
    const listed = findIngredient(await listIngredientsE2(), ingredientId);
    expect(
      listed.lots.find((lot) => lot.id === secondLotId)?.remainingQuantity
    ).toBe(3.766);
    expect(
      listed.lots.find((lot) => lot.id === firstLotId)?.remainingQuantity
    ).toBe(9);

    // Producciones e ítems de producción quedan intactos.
    const production = await productionRow(productionId);
    expect(production?.remaining_portions).toBe(1);
    expect(production?.portions).toBe(1);
    expect(production?.total_cost).toBe(created.production.totalCost);
    expect(production?.cost_per_portion).toBe(created.production.costPerPortion);
    expect(await itemsOfProduction(productionId)).toEqual(itemsBefore);
  });

  it("descuenta todo el lote en un descarte total y conserva la fila del lote y el descarte", async () => {
    const ingredientId = await createIngredient({
      name: "Arroz descarte total",
      quantity: 2,
      totalCost: 10000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    const discarded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 2,
      reason: "Vencido por humedad",
    });

    expect(discarded.discard.remainingStock).toBe(0);
    expect(discarded.discard.unitCost).toBe(5000);
    expect(discarded.discard.totalLoss).toBe(10000);

    // El lote queda en 0 pero su fila (y su costo) permanecen en la base.
    expect(await lotsInFifoOrder(ingredientId)).toEqual([
      { id: lot.id, remaining_quantity: 0, unit_cost: 5000 },
    ]);
    expect(await countInTable("ingredient_lots")).toBe(1);

    // Vía API el lote histórico sigue listado con 0: ya no aporta al stock
    // disponible, cuya suma de restantes vigentes queda en 0.
    const listed = findIngredient(await listIngredientsE2(), ingredientId);
    expect(listed.lots).toHaveLength(1);
    expect(listed.lots[0].remainingQuantity).toBe(0);
    expect(listed.lots[0].quantity).toBe(2);
    expect(
      listed.lots.reduce((total, current) => total + current.remainingQuantity, 0)
    ).toBe(0);

    // Y el descarte permanece en el historial.
    const row = await lastDiscardRow();
    expect(row.id).toBe(discarded.discard.id);
    expect(row.lot_id).toBe(lot.id);
    expect(row.quantity).toBe(2);
    expect(await countInTable("discards")).toBe(1);
  });

  it("conserva el costo snapshot del lote aunque después entre una compra más cara", async () => {
    const ingredientId = await createIngredient({
      name: "Pollo descarte snapshot",
      quantity: 4,
      totalCost: 8000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    const discarded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 0.5,
      reason: "Se derramó",
    });

    expect(discarded.discard.unitCost).toBe(2000);
    expect(discarded.discard.totalLoss).toBe(1000);
    expect(discarded.discard.remainingStock).toBe(3.5);

    // Compra posterior mucho más cara: 2 kg a 20000 => 10000 $/kg. No debe
    // revalorizar ni el descarte ya registrado ni el lote descartado.
    await addPurchase(ingredientId, {
      quantity: 2,
      totalCost: 20000,
      purchaseDate: "2026-12-03",
      expirationDate: "2099-12-31",
    });

    const history = await listDiscardsApi();
    const stored = history.find((entry) => entry.id === discarded.discard.id);
    expect(stored?.unitCost).toBe(2000);
    expect(stored?.totalLoss).toBe(1000);

    const row = await lastDiscardRow();
    expect(row.unit_cost).toBe(2000);
    expect(row.total_loss).toBe(1000);

    expect(await lotsInFifoOrder(ingredientId)).toEqual([
      { id: lot.id, remaining_quantity: 3.5, unit_cost: 2000 },
      { id: expect.any(Number), remaining_quantity: 2, unit_cost: 10000 },
    ]);
    // El lote original no cambió de costo por la compra nueva.
    expect((await lotStockById(ingredientId, lot.id)).unit_cost).toBe(2000);
  });

  it("redondea el costo unitario a 6 decimales, la pérdida a 2 y la cantidad a 3", async () => {
    // 10000 / 3 kg no es exacto: el alta guarda el costo a 6 decimales.
    const ingredientId = await createIngredient({
      name: "Queso descarte redondeo",
      quantity: 3,
      totalCost: 10000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);
    expect(lot.unit_cost).toBe(3333.333333);

    const half = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 0.5,
      reason: "Enmohecido",
    });

    expect(half.discard.quantity).toBe(0.5);
    expect(half.discard.unitCost).toBe(3333.333333);
    // multiplyMoney(0.5, 3333.333333) = 1666.67 a 2 decimales.
    expect(half.discard.totalLoss).toBe(1666.67);
    expect(half.discard.remainingStock).toBe(2.5);

    // La cantidad se persiste ya redondeada a 3 decimales: 0.1234 => 0.123,
    // y es esa cantidad redondeada la que se descuenta y se valoriza.
    const rounded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 0.1234,
      reason: "Enmohecido",
    });

    expect(rounded.discard.quantity).toBe(0.123);
    expect(rounded.discard.unitCost).toBe(3333.333333);
    expect(rounded.discard.totalLoss).toBe(410);
    expect(rounded.discard.remainingStock).toBe(2.377);

    const row = await lastDiscardRow();
    expect(row.id).toBe(rounded.discard.id);
    expect(row.quantity).toBe(0.123);
    expect(row.unit_cost).toBe(3333.333333);
    expect(row.total_loss).toBe(410);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(
      2.377
    );
  });

  it("permite descartar un lote vencido (201) y descuenta su stock físico", async () => {
    const ingredientId = await createIngredient({
      name: "Crema vencida descarte",
      quantity: 3,
      totalCost: 6000,
      purchaseDate: "2020-01-01",
      expirationDate: "2020-01-06",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    const discarded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 1.25,
      reason: "Vencida",
    });

    expect(discarded.discard.unitCost).toBe(2000);
    expect(discarded.discard.totalLoss).toBe(2500);
    expect(discarded.discard.remainingStock).toBe(1.75);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(
      1.75
    );
  });

  it("permite descartar un lote de un ingrediente inactivo (201)", async () => {
    const ingredientId = await createIngredient({
      name: "Pollo inactivo descarte",
      quantity: 3,
      totalCost: 6000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    await deactivateIngredient(ingredientId);
    expect(
      findIngredient(await listIngredientsE2(), ingredientId).active
    ).toBe(false);

    const discarded = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 1,
      reason: "Baja por cierre",
    });

    expect(discarded.discard.ingredientId).toBe(ingredientId);
    expect(discarded.discard.remainingStock).toBe(2);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(2);
  });

  it("rechaza descartar más que el stock del lote (409 con details) sin escribir nada", async () => {
    const ingredientId = await createIngredient({
      name: "Harina stock insuficiente",
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    const response = await postDiscard({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 2.5,
      reason: "Vencida",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_DISCARD_LOT_STOCK_ERROR,
      details: {
        ingredientId,
        ingredientName: "Harina stock insuficiente",
        lotId: lot.id,
        requested: 2.5,
        available: 2,
        missing: 0.5,
      },
    });

    // Cero escrituras: ni fila de descarte ni descuento parcial del lote.
    expect(await countInTable("discards")).toBe(0);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(2);
  });

  it("rechaza ingredientId o lotId inválidos y productionId presente con 400, sin escribir", async () => {
    const ingredientId = await createIngredient({
      name: "Pasta ids descarte",
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    for (const invalidIngredientId of [undefined, null, 0, -5, 1.5, "abc"]) {
      await expectDiscardError(
        {
          itemType: "ingredient",
          ingredientId: invalidIngredientId,
          lotId: lot.id,
          quantity: 1,
          reason: "Vencida",
        },
        400,
        INVALID_DISCARD_INGREDIENT_ID_ERROR
      );
    }

    for (const invalidLotId of [undefined, null, 0, -5, 1.5, "abc"]) {
      await expectDiscardError(
        {
          itemType: "ingredient",
          ingredientId,
          lotId: invalidLotId,
          quantity: 1,
          reason: "Vencida",
        },
        400,
        INVALID_DISCARD_LOT_ID_ERROR
      );
    }

    // Un descarte de ingrediente no lleva producción: su presencia se rechaza
    // como dato cruzado inválido, antes de validar motivo/fecha/notas.
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId,
        lotId: lot.id,
        productionId: 5,
        quantity: 1,
        reason: "Vencida",
      },
      400,
      INVALID_DISCARD_DATA_ERROR
    );
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId,
        lotId: lot.id,
        productionId: 5,
        quantity: 1,
      },
      400,
      INVALID_DISCARD_DATA_ERROR
    );

    // Orden: los ids se validan antes que el dato cruzado.
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId: 0,
        lotId: lot.id,
        productionId: 5,
        quantity: 1,
        reason: "Vencida",
      },
      400,
      INVALID_DISCARD_INGREDIENT_ID_ERROR
    );

    // Ningún rechazo escribió nada.
    expect(await countInTable("discards")).toBe(0);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(2);
  });

  it("valida motivo, notas y fecha del descarte de ingrediente con los mensajes de E5.2, sin escribir", async () => {
    const ingredientId = await createIngredient({
      name: "Salsa motivo descarte",
      quantity: 2,
      totalCost: 4000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    // Orden: motivo/fecha/notas se validan antes de la existencia en la base.
    await expectDiscardError(
      { itemType: "ingredient", ingredientId: 9999, lotId: 9999, quantity: 1 },
      400,
      INVALID_DISCARD_REASON_ERROR
    );

    const base = { itemType: "ingredient", ingredientId, lotId: lot.id, quantity: 1 };

    await expectDiscardError(base, 400, INVALID_DISCARD_REASON_ERROR);
    await expectDiscardError(
      { ...base, reason: "   " },
      400,
      INVALID_DISCARD_REASON_ERROR
    );
    await expectDiscardError(
      { ...base, reason: 5 },
      400,
      INVALID_DISCARD_REASON_ERROR
    );
    await expectDiscardError(
      { ...base, reason: "a".repeat(201) },
      400,
      DISCARD_REASON_TOO_LONG_ERROR
    );
    await expectDiscardError(
      { ...base, reason: "Vencida", notes: 42 },
      400,
      INVALID_DISCARD_DATA_ERROR
    );
    await expectDiscardError(
      { ...base, reason: "Vencida", notes: "n".repeat(501) },
      400,
      DISCARD_NOTES_TOO_LONG_ERROR
    );
    await expectDiscardError(
      { ...base, reason: "Vencida", discardedAt: "ayer" },
      400,
      INVALID_DISCARD_DISCARDED_AT_ERROR
    );

    expect(await countInTable("discards")).toBe(0);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(2);
  });

  it("responde 404 por ingrediente o lote inexistente, 400 por pertenencia y por cantidad inválida o demasiado chica, sin escribir", async () => {
    const ingredientId = await createIngredient({
      name: "Tomate existencia descarte",
      quantity: 4,
      totalCost: 8000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);
    const otherIngredientId = await createIngredient({
      name: "Cebolla existencia descarte",
      quantity: 6,
      totalCost: 12000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [otherLot] = await lotsInFifoOrder(otherIngredientId);

    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId: 9999,
        lotId: lot.id,
        quantity: 1,
        reason: "Vencida",
      },
      404,
      MISSING_DISCARD_INGREDIENT_ERROR
    );
    // `productionId: null` sí está permitido: no dispara el rechazo cruzado y
    // el alta sigue su curso (acá corta en la existencia del ingrediente).
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId: 9999,
        lotId: lot.id,
        productionId: null,
        quantity: 1,
        reason: "Vencida",
      },
      404,
      MISSING_DISCARD_INGREDIENT_ERROR
    );
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId,
        lotId: 9999,
        quantity: 1,
        reason: "Vencida",
      },
      404,
      MISSING_DISCARD_LOT_ERROR
    );
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId,
        lotId: otherLot.id,
        quantity: 1,
        reason: "Vencida",
      },
      400,
      DISCARD_LOT_INGREDIENT_MISMATCH_ERROR
    );

    for (const quantity of [
      undefined,
      null,
      0,
      -1,
      "abc",
      Number.POSITIVE_INFINITY,
    ]) {
      await expectDiscardError(
        {
          itemType: "ingredient",
          ingredientId,
          lotId: lot.id,
          quantity,
          reason: "Vencida",
        },
        400,
        INVALID_DISCARD_INGREDIENT_QUANTITY_ERROR
      );
    }

    // 0.0004 es positivo pero redondea a 0.000 a 3 decimales.
    await expectDiscardError(
      {
        itemType: "ingredient",
        ingredientId,
        lotId: lot.id,
        quantity: 0.0004,
        reason: "Vencida",
      },
      400,
      DISCARD_QUANTITY_TOO_SMALL_ERROR
    );

    // Ningún rechazo escribió nada ni descontó stock de ninguno de los lotes.
    expect(await countInTable("discards")).toBe(0);
    expect((await lotStockById(ingredientId, lot.id)).remaining_quantity).toBe(4);
    expect(
      (await lotStockById(otherIngredientId, otherLot.id)).remaining_quantity
    ).toBe(6);
  });

  it("con dos descartes concurrentes sobre stock 1 nunca deja stock negativo ni filas duplicadas", async () => {
    const ingredientId = await createIngredient({
      name: "Sal descarte concurrente",
      quantity: 1,
      totalCost: 2000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    // ATENCIÓN: Miniflare puede serializar las escrituras de D1 y no siempre
    // reproducir la carrera real. Por eso no se exige un ganador concreto: se
    // verifica la invariante (stock final = inicial − aceptado, nunca negativo
    // y como máximo una fila aceptada por cada 201).
    const body = {
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 1,
      reason: "Vencida",
    };
    const responses = await Promise.all([postDiscard(body), postDiscard(body)]);

    let acceptedQuantity = 0;
    let acceptedCount = 0;

    for (const response of responses) {
      if (response.status === 201) {
        const payload = (await response.json()) as IngredientDiscardCreateApi;
        acceptedQuantity += payload.discard.quantity;
        acceptedCount += 1;
        continue;
      }

      expect(response.status).toBe(409);
      const payload = (await response.json()) as { error: string };
      expect([
        INSUFFICIENT_DISCARD_LOT_STOCK_ERROR,
        DISCARD_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    expect(acceptedCount).toBeLessThanOrEqual(1);

    const after = await lotStockById(ingredientId, lot.id);
    expect(after.remaining_quantity).toBeGreaterThanOrEqual(0);
    expect(after.remaining_quantity).toBe(1 - acceptedQuantity);
    expect(await countInTable("discards")).toBe(acceptedCount);
  });
});

describe("API de descartes de ingredientes: historial y filtros (etapa E5.4)", () => {
  it("muestra el descarte de ingrediente creado por API en el historial con su unidad y lo separa por itemType", async () => {
    const ingredientId = await createIngredient({
      name: "Aceite descarte historial",
      quantity: 4,
      totalCost: 8000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    const ingredientDiscard = await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 1,
      reason: "Se derramó",
      discardedAt: "2026-12-08T12:00:00.000Z",
    });

    // Descarte de vianda por API, para probar que el filtro por tipo separa.
    const { recipeId } = await createSingleLotScenario();
    const created = await produce({
      recipeId,
      portions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    const viandaDiscard = await discardVianda({
      itemType: "vianda",
      productionId: created.production.id,
      quantity: 1,
      reason: "Sobrante",
      discardedAt: "2026-12-08T13:00:00.000Z",
    });

    const all = await listDiscardsApi();
    expect(all.map((discard) => discard.id).sort((a, b) => a - b)).toEqual(
      [ingredientDiscard.discard.id, viandaDiscard.discard.id].sort(
        (a, b) => a - b
      )
    );

    const ingredientRow = all.find(
      (discard) => discard.id === ingredientDiscard.discard.id
    );
    expect(ingredientRow).toBeDefined();
    expect(Object.keys(ingredientRow as DiscardHistoryApi).sort()).toEqual(
      DISCARD_HISTORY_KEYS
    );
    expect(ingredientRow?.itemType).toBe("ingredient");
    expect(ingredientRow?.productionId).toBeNull();
    expect(ingredientRow?.recipeId).toBeNull();
    expect(ingredientRow?.recipeName).toBeNull();
    expect(ingredientRow?.ingredientId).toBe(ingredientId);
    expect(ingredientRow?.ingredientName).toBe("Aceite descarte historial");
    expect(ingredientRow?.unit).toBe("kg");
    expect(ingredientRow?.lotId).toBe(lot.id);
    expect(ingredientRow?.quantity).toBe(1);
    expect(ingredientRow?.unitCost).toBe(2000);
    expect(ingredientRow?.totalLoss).toBe(2000);
    expect(ingredientRow?.reason).toBe("Se derramó");
    expect(ingredientRow?.discardedAt).toBe("2026-12-08T12:00:00.000Z");
    expect(ingredientRow?.notes).toBeNull();

    // Con fila creada por API (no solo por SQL como en E5.2): aparece solo en
    // su filtro y no en el de viandas.
    const onlyIngredients = await listDiscardsApi("?itemType=ingredient");
    expect(onlyIngredients.map((discard) => discard.id)).toEqual([
      ingredientDiscard.discard.id,
    ]);

    const onlyViandas = await listDiscardsApi("?itemType=vianda");
    expect(onlyViandas.map((discard) => discard.id)).toEqual([
      viandaDiscard.discard.id,
    ]);
    expect(onlyViandas.map((discard) => discard.id)).not.toContain(
      ingredientDiscard.discard.id
    );
  });
});
