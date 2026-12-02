import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import schema0001 from "../migrations/0001_initial_schema.sql";
import schema0002 from "../migrations/0002_recipes.sql";
import schema0003 from "../migrations/0003_ingredient_conversions.sql";
import schema0004 from "../migrations/0004_mvp_core.sql";
import schema0005 from "../migrations/0005_e2_ingredients.sql";
import schema0006 from "../migrations/0006_nutrition.sql";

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
