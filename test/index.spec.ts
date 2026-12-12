import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import schema0001 from "../migrations/0001_initial_schema.sql";
import schema0002 from "../migrations/0002_recipes.sql";
import schema0003 from "../migrations/0003_ingredient_conversions.sql";
import schema0004 from "../migrations/0004_mvp_core.sql";
import schema0005 from "../migrations/0005_e2_ingredients.sql";
import schema0006 from "../migrations/0006_nutrition.sql";
import schema0007 from "../migrations/0007_multi_tenant_foundation.sql";
import { addDaysToDate, todayInArgentina } from "../src/shared/dates";
import { buildPasswordResetLink } from "../src/server/auth";
import { NO_BUSINESS_MESSAGE } from "../src/server/errors";
import { isResendConfigured, isValidAppBaseUrl } from "../src/server/mailer";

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
  // E8.1.2 — tablas de autenticación de la 0007. Se borran DESPUÉS de las
  // operativas porque todas ellas referencian `businesses(id)`; `businesses`
  // referencia `users(id)`, y `sessions`/`password_resets` también. Orden
  // FK-seguro: operativas → businesses → sessions/password_resets → users.
  "sessions",
  "password_resets",
  "businesses",
  "users",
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
  // E8.1.2: la 0007 agrega las tablas de auth y `business_id` (nullable) a las
  // tablas operativas. Va al final porque depende de 0005 y 0006.
  await applySql(schema0007);
}

// ---------------------------------------------------------------------------
// E8.1.2 — sesión de prueba para la suite
// ---------------------------------------------------------------------------

/**
 * La API exige sesión en todo `/api/*` salvo las rutas públicas de auth. Para no
 * repetir login en cada test, el setup crea un usuario + negocio + sesión con un
 * token conocido y `api()` adjunta su cookie por defecto. En la base solo queda
 * el SHA-256 del token, igual que en producción (`sessions.token_hash`).
 */
const TEST_SESSION_TOKEN = "test-session-token-e812";
const TEST_SESSION_COOKIE = `viandas_session=${TEST_SESSION_TOKEN}`;
const TEST_USER_EMAIL = "sesion-prueba@viandas.test";
const TEST_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Código de invitación inyectado por `vitest.config.mts` (valor ficticio). */
const TEST_INVITE_CODE = "test-invite-code-e812";

/**
 * Id del negocio del fixture principal. Lo captura `seedDefaultSession` en cada
 * `beforeEach`. Los helpers que siembran filas por SQL directo lo usan como
 * `business_id` por defecto para que el listado de la API —ya scopeado por
 * negocio en E8.1.3— vea esas filas.
 */
let TEST_BUSINESS_ID = 0;

/** SHA-256 en hex: mismo formato que `sessions.token_hash` en `auth.ts`. */
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  let hex = "";

  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

/**
 * Inserta la sesión por defecto: usuario + negocio + sesión vigente.
 *
 * `expires_at` queda a 30 días, por encima del umbral de renovación deslizante
 * (15 días) de `auth.ts`, así que ninguna request normal la extiende ni cambia
 * fechas que los tests puedan observar. La contraseña del fixture es inerte:
 * ningún test loguea con este usuario (los de login crean el suyo con
 * `/api/auth/register`).
 */
async function seedDefaultSession(): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + TEST_SESSION_TTL_MS).toISOString();
  const tokenHash = await sha256Hex(TEST_SESSION_TOKEN);

  await env.viandas_pro_db.batch([
    env.viandas_pro_db
      .prepare(
        "INSERT INTO users (email, password_hash, password_salt, last_login_at) VALUES (?, ?, ?, ?)"
      )
      .bind(
        TEST_USER_EMAIL,
        "hash-inerte-de-prueba",
        "sal-inerte-de-prueba",
        nowIso
      ),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO businesses (owner_user_id, name) SELECT id, ? FROM users WHERE email = ?"
      )
      .bind("Negocio de prueba", TEST_USER_EMAIL),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO sessions (user_id, token_hash, created_at, expires_at) SELECT id, ?, ?, ? FROM users WHERE email = ?"
      )
      .bind(tokenHash, nowIso, expiresAt, TEST_USER_EMAIL),
  ]);

  // E8.1.3: captura del negocio fixture. `business_id` es lo que hace visibles
  // las filas sembradas por SQL directo a las lecturas ya scopeadas por negocio.
  const business = await env.viandas_pro_db
    .prepare(
      "SELECT id FROM businesses WHERE owner_user_id = (SELECT id FROM users WHERE email = ?)"
    )
    .bind(TEST_USER_EMAIL)
    .first<{ id: number }>();

  TEST_BUSINESS_ID = Number(business?.id ?? 0);
}

/** Métodos que el router trata como mutación (guarda CSRF de E8.1.2). */
const MUTATING_METHODS = new Set(["POST", "PUT", "DELETE"]);

/**
 * Completa un `RequestInit` con la cookie de la sesión de prueba.
 *
 * - La cookie se agrega solo si el test no pasó una propia, para que los tests
 *   de token basura/revocado puedan mandar la suya.
 * - En mutaciones sin `Content-Type` (casos de 405/404 que no mandan cuerpo) se
 *   agrega `application/json`: con cookie el router exige ese tipo por CSRF, y
 *   sin él los 405 históricos se convertirían en 403.
 * - El resto de los headers propios del test se respetan tal cual.
 */
function withTestSession(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  const method = (init?.method ?? "GET").toUpperCase();

  if (!headers.has("Cookie")) {
    headers.set("Cookie", TEST_SESSION_COOKIE);
  }

  if (MUTATING_METHODS.has(method) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return { ...init, headers };
}

/** Request autenticada con la sesión de prueba (comportamiento por defecto). */
async function api(path: string, init?: RequestInit): Promise<Response> {
  return SELF.fetch(`${BASE_URL}${path}`, withTestSession(init));
}

/**
 * Request SIN sesión. Se usa en los tests de auth (gating y rutas públicas):
 * no manda cookie y no agrega `Content-Type` por su cuenta.
 */
async function apiWithoutSession(
  path: string,
  init?: RequestInit
): Promise<Response> {
  return SELF.fetch(`${BASE_URL}${path}`, init);
}

/** Request con una cookie de sesión explícita (logs de auth de un usuario). */
async function apiWithCookie(
  cookie: string,
  path: string,
  init?: RequestInit
): Promise<Response> {
  const headers = new Headers(init?.headers);
  const method = (init?.method ?? "GET").toUpperCase();

  if (cookie !== "") {
    headers.set("Cookie", cookie);
  }

  if (MUTATING_METHODS.has(method) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  return SELF.fetch(`${BASE_URL}${path}`, { ...init, headers });
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return api(path, {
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
  // E8.1.2: sesión vigente por defecto para todo `/api/*` de negocio.
  await seedDefaultSession();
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
        `INSERT INTO ingredients (name, category, unit, min_stock, business_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind("Lentejas", "Almacén", "kg", 1, TEST_BUSINESS_ID)
      .run();
    const directId = Number(inserted.meta.last_row_id);

    await env.viandas_pro_db
      .prepare(
        `INSERT INTO ingredient_lots
         (ingredient_id, business_id, quantity, remaining_quantity, unit_cost, purchase_date)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(directId, TEST_BUSINESS_ID, 4, 4, 1200, "2026-12-01")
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
  unit = "kg",
  businessId: number = TEST_BUSINESS_ID
): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredients (name, category, unit, min_stock, business_id)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(name, "Almacén", unit, 1, businessId)
    .run();

  return Number(inserted.meta.last_row_id);
}

async function insertNutritionFixture(
  ingredientId: number,
  businessId: number = TEST_BUSINESS_ID
): Promise<void> {
  await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredient_nutrition
       (ingredient_id, business_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      ingredientId,
      businessId,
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
  active: number,
  businessId: number = TEST_BUSINESS_ID
): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO recipes (name, portions, default_shelf_life_days, active, business_id)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(name, portions, defaultShelfLifeDays, active, businessId)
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
  active = 1,
  businessId: number = TEST_BUSINESS_ID
): Promise<number> {
  const recipeId = await insertRecipeDirect(
    name,
    portions,
    defaultShelfLifeDays,
    active,
    businessId
  );

  for (const line of lines) {
    await env.viandas_pro_db
      .prepare(
        `INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, business_id)
         VALUES (?, ?, ?, ?)`
      )
      .bind(recipeId, line.ingredientId, line.quantity, businessId)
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
  businessId?: number;
}): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO productions
         (recipe_id, portions, remaining_portions, produced_at,
          expiration_date, total_cost, cost_per_portion, notes, business_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(
      input.recipeId,
      input.portions,
      input.remainingPortions,
      input.producedAt,
      input.expirationDate,
      input.totalCost ?? 0,
      input.costPerPortion ?? 0,
      input.businessId ?? TEST_BUSINESS_ID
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
  businessId?: number;
}): Promise<number> {
  const inserted = await env.viandas_pro_db
    .prepare(
      `INSERT INTO discards
         (item_type, ingredient_id, lot_id, production_id, quantity,
          unit_cost, total_loss, reason, discarded_at, notes, business_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      input.notes ?? null,
      input.businessId ?? TEST_BUSINESS_ID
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

// ---------------------------------------------------------------------------
// E6.2: ventas de viandas (POST /api/sales, GET /api/sales, GET /api/sales/:id)
// sobre el backend de E6.1. La venta es inmutable y descuenta stock FIFO de
// producciones no vencidas. Los packs (kind: "pack") llegan en E6.3.
// ---------------------------------------------------------------------------

/**
 * Mensajes del contrato de E6.1 tomados textualmente de `src/server/sales.ts`.
 * Se repiten a propósito: si el backend los cambia sin actualizar el contrato,
 * la prueba tiene que fallar.
 */
const SALE_SUCCESS_MESSAGE = "Venta registrada correctamente.";
const INVALID_SALE_DATA_ERROR = "Revisá los datos de la venta.";
const EMPTY_LINES_ERROR = "Agregá al menos una vianda a la venta.";
const INVALID_SALE_LINE_ERROR = "Revisá los datos de cada línea de la venta.";
const INVALID_SALE_QUANTITY_ERROR =
  "La cantidad de viandas tiene que ser un número entero mayor a cero.";
const NEGATIVE_PRICE_ERROR = "El precio unitario no puede ser negativo.";
const DUPLICATE_VARIETY_ERROR =
  "La misma variedad no puede repetirse en líneas distintas de una venta. Sumá las cantidades en una sola línea.";
const SALE_CUSTOMER_NAME_TOO_LONG_ERROR =
  "El nombre del cliente no puede superar los 120 caracteres.";
const SALE_PAYMENT_METHOD_TOO_LONG_ERROR =
  "La forma de pago no puede superar los 60 caracteres.";
const SALE_CHANNEL_TOO_LONG_ERROR =
  "El canal de venta no puede superar los 60 caracteres.";
const SALE_NOTES_TOO_LONG_ERROR =
  "Las notas no pueden superar los 500 caracteres.";
const INVALID_SOLD_AT_ERROR =
  "La fecha y hora de la venta no es válida. Usá una fecha con hora.";
const MISSING_SALE_RECIPE_ERROR = "Una de las variedades elegidas no existe.";
const INSUFFICIENT_VIANDAS_ERROR =
  "No hay suficientes viandas disponibles para vender.";
const SALE_STOCK_CHANGED_ERROR =
  "El stock cambió mientras se registraba la venta. Revisá el stock e intentá de nuevo.";
const SALE_METHOD_NOT_ALLOWED_ERROR = "Método no permitido.";
const INVALID_SALE_FILTER_DATE_ERROR =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const INVALID_SALE_DATE_RANGE_ERROR =
  "La fecha desde no puede ser posterior a la fecha hasta.";
const MISSING_SALE_ERROR = "La venta no existe.";

/**
 * Claves exactas de la respuesta. `sale` del 201 y el detalle de GET comparten
 * forma; el listado agrega `linesCount` y no trae `lines`.
 */
const SALE_KEYS = [
  "channel",
  "customerName",
  "gain",
  "id",
  "lines",
  "notes",
  "paymentMethod",
  "soldAt",
  "totalAmount",
  "totalCost",
] as const;

const SALE_LINE_KEYS = [
  "components",
  "description",
  "id",
  "kind",
  "quantity",
  "totalCost",
  "totalPrice",
  "unitPrice",
] as const;

const SALE_COMPONENT_KEYS = [
  "productionId",
  "quantity",
  "recipeId",
  "recipeName",
  "totalCost",
  "unitCost",
] as const;

const SALE_LIST_KEYS = [
  "channel",
  "customerName",
  "gain",
  "id",
  "linesCount",
  "notes",
  "paymentMethod",
  "soldAt",
  "totalAmount",
  "totalCost",
] as const;

type SaleComponentApi = {
  productionId: number;
  recipeId: number;
  recipeName: string;
  quantity: number;
  unitCost: number;
  totalCost: number;
};

type SaleLineApi = {
  id: number;
  kind: string;
  description: string | null;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  totalCost: number;
  components: SaleComponentApi[];
};

type SaleApi = {
  id: number;
  soldAt: string;
  customerName: string | null;
  paymentMethod: string | null;
  channel: string | null;
  notes: string | null;
  totalAmount: number;
  totalCost: number;
  gain: number;
  lines: SaleLineApi[];
};

type SaleCreateApi = { message: string; sale: SaleApi };

type SaleListApi = {
  id: number;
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

type SaleDbRow = {
  id: number;
  sold_at: string;
  customer_name: string | null;
  payment_method: string | null;
  channel: string | null;
  notes: string | null;
  total_amount: number;
  total_cost: number;
  created_at: string;
};

type SaleLineDbRow = {
  id: number;
  sale_id: number;
  kind: string;
  description: string | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  total_cost: number;
};

type SaleComponentDbRow = {
  id: number;
  sale_line_id: number;
  production_id: number;
  quantity: number;
  unit_cost: number;
  total_cost: number;
};

async function postSale(body: unknown): Promise<Response> {
  return postJson("/api/sales", body);
}

/** Alta por API que debe responder 201; devuelve el cuerpo ya tipado. */
async function sellVianda(
  body: Record<string, unknown>
): Promise<SaleCreateApi> {
  const response = await postSale(body);

  expect(response.status).toBe(201);

  return (await response.json()) as SaleCreateApi;
}

/** Alta que debe fallar con un estado y un mensaje exactos. */
async function expectSaleError(
  body: unknown,
  status: number,
  error: string
): Promise<void> {
  const response = await postSale(body);

  expect(response.status).toBe(status);
  // `toEqual` sobre el cuerpo completo también detecta detalles/SQL filtrados.
  expect(await response.json()).toEqual({ error });
}

async function listSalesApi(query = ""): Promise<SaleListApi[]> {
  const response = await api(`/api/sales${query}`);

  expect(response.status).toBe(200);
  return (await response.json()) as SaleListApi[];
}

async function saleDetailResponse(id: number | string): Promise<Response> {
  return api(`/api/sales/${id}`);
}

async function readSaleDetail(id: number): Promise<SaleApi> {
  const response = await saleDetailResponse(id);

  expect(response.status).toBe(200);
  return (await response.json()) as SaleApi;
}

/** Fila de `sales` tal cual quedó en la base. */
async function saleRow(id: number): Promise<SaleDbRow | null> {
  return env.viandas_pro_db
    .prepare("SELECT * FROM sales WHERE id = ?")
    .bind(id)
    .first<SaleDbRow>();
}

/** Líneas de una venta en orden de id (que es el orden de respuesta del alta). */
async function linesOfSale(saleId: number): Promise<SaleLineDbRow[]> {
  const { results } = await env.viandas_pro_db
    .prepare("SELECT * FROM sale_lines WHERE sale_id = ? ORDER BY id ASC")
    .bind(saleId)
    .all<SaleLineDbRow>();

  return results;
}

/** Componentes de una línea en orden de id. */
async function componentsOfLine(lineId: number): Promise<SaleComponentDbRow[]> {
  const { results } = await env.viandas_pro_db
    .prepare(
      "SELECT * FROM sale_line_components WHERE sale_line_id = ? ORDER BY id ASC"
    )
    .bind(lineId)
    .all<SaleComponentDbRow>();

  return results;
}

describe("API de ventas: alta de viandas (etapa E6.1)", () => {
  it("registra una venta simple y fija el contrato, los ids reales y el stock", async () => {
    const recipeId = await insertRecipeWithLines(
      "Guiso de lentejas",
      1,
      [],
      5,
      1
    );
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 2000,
    });

    const created = await sellVianda({
      soldAt: "2026-12-02T12:00:00.000Z",
      customerName: "  Ana  ",
      paymentMethod: "efectivo",
      channel: "mostrador",
      notes: "  Sin sal  ",
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 5000 }],
    });

    expect(Object.keys(created).sort()).toEqual(["message", "sale"]);
    expect(created.message).toBe(SALE_SUCCESS_MESSAGE);

    const sale = created.sale;
    expect(Object.keys(sale).sort()).toEqual([...SALE_KEYS]);
    // RETURNING en batch: el id de la venta y de la línea son enteros > 0.
    expect(typeof sale.id).toBe("number");
    expect(sale.id).toBeGreaterThan(0);
    expect(sale.soldAt).toBe("2026-12-02T12:00:00.000Z");
    expect(sale.customerName).toBe("Ana");
    expect(sale.paymentMethod).toBe("efectivo");
    expect(sale.channel).toBe("mostrador");
    expect(sale.notes).toBe("Sin sal");
    expect(sale.totalAmount).toBe(10000);
    expect(sale.totalCost).toBe(4000);
    expect(sale.gain).toBe(6000);
    expect(sale.lines).toHaveLength(1);

    const line = sale.lines[0];
    expect(Object.keys(line).sort()).toEqual([...SALE_LINE_KEYS]);
    expect(typeof line.id).toBe("number");
    expect(line.id).toBeGreaterThan(0);
    expect(line.kind).toBe("vianda");
    expect(line.description).toBeNull();
    expect(line.quantity).toBe(2);
    expect(line.unitPrice).toBe(5000);
    expect(line.totalPrice).toBe(10000);
    expect(line.totalCost).toBe(4000);
    expect(line.components).toHaveLength(1);

    const component = line.components[0];
    expect(Object.keys(component).sort()).toEqual([...SALE_COMPONENT_KEYS]);
    expect(component.productionId).toBe(productionId);
    expect(component.recipeId).toBe(recipeId);
    expect(component.recipeName).toBe("Guiso de lentejas");
    // 2 porciones sobre una línea de 2 => proporción 1.
    expect(component.quantity).toBe(1);
    expect(component.unitCost).toBe(2000);
    expect(component.totalCost).toBe(4000);

    // Los ids de la respuesta corresponden a filas reales de la base.
    const storedSale = await saleRow(sale.id);
    expect(storedSale).not.toBeNull();
    expect(storedSale?.total_amount).toBe(10000);
    expect(storedSale?.total_cost).toBe(4000);
    expect(storedSale?.customer_name).toBe("Ana");
    expect(storedSale?.payment_method).toBe("efectivo");
    expect(storedSale?.channel).toBe("mostrador");
    expect(storedSale?.notes).toBe("Sin sal");
    expect(storedSale?.sold_at).toBe("2026-12-02T12:00:00.000Z");

    const lines = await linesOfSale(sale.id);
    expect(lines.map((row) => row.id)).toEqual([line.id]);
    expect(lines[0].sale_id).toBe(sale.id);
    expect(lines[0].kind).toBe("vianda");
    expect(lines[0].quantity).toBe(2);
    expect(lines[0].unit_price).toBe(5000);
    expect(lines[0].total_price).toBe(10000);
    expect(lines[0].total_cost).toBe(4000);

    const components = await componentsOfLine(line.id);
    expect(components).toHaveLength(1);
    expect(components[0].production_id).toBe(productionId);
    expect(components[0].quantity).toBe(1);
    expect(components[0].unit_cost).toBe(2000);
    expect(components[0].total_cost).toBe(4000);

    // Stock descontado exacto.
    expect((await productionRow(productionId))?.remaining_portions).toBe(3);
  });

  it("vende entre dos producciones FIFO y reparte el costo por componente", async () => {
    const recipeId = await insertRecipeWithLines("Milanesas", 1, [], 5, 1);
    const older = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 1000,
    });
    const newer = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-05T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 7500,
      costPerPortion: 1500,
    });

    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 3, unitPrice: 5000 }],
    });

    const line = created.sale.lines[0];
    expect(line.components).toHaveLength(2);
    const [first, second] = line.components;

    // Orden FIFO: primero la producción más antigua.
    expect(first.productionId).toBe(older);
    expect(second.productionId).toBe(newer);

    // La proporción se guarda SIN redondear: 2/3 y 1/3 de la línea.
    expect(first.quantity).toBeCloseTo(2 / 3, 12);
    expect(second.quantity).toBeCloseTo(1 / 3, 12);
    // Reconstrucción: proporción × cantidad de la línea ≈ porciones consumidas.
    expect(first.quantity * line.quantity).toBeCloseTo(2, 9);
    expect(second.quantity * line.quantity).toBeCloseTo(1, 9);

    expect(first.unitCost).toBe(1000);
    expect(first.totalCost).toBe(2000);
    expect(second.unitCost).toBe(1500);
    expect(second.totalCost).toBe(1500);

    expect(line.totalCost).toBe(3500);
    expect(created.sale.totalAmount).toBe(15000);
    expect(created.sale.totalCost).toBe(3500);
    expect(created.sale.gain).toBe(11500);

    expect((await productionRow(older))?.remaining_portions).toBe(0);
    expect((await productionRow(newer))?.remaining_portions).toBe(4);

    const storedComponents = await componentsOfLine(line.id);
    expect(storedComponents.map((row) => row.production_id)).toEqual([
      older,
      newer,
    ]);
    expect(storedComponents[0].quantity).toBeCloseTo(2 / 3, 12);
    expect(storedComponents[1].quantity).toBeCloseTo(1 / 3, 12);
    expect(storedComponents.map((row) => row.total_cost)).toEqual([2000, 1500]);
  });

  it("registra una venta mixta sin cruzar líneas ni producciones", async () => {
    const polloRecipe = await insertRecipeWithLines(
      "Pollo al horno",
      1,
      [],
      5,
      1
    );
    const arrozRecipe = await insertRecipeWithLines(
      "Arroz primavera",
      1,
      [],
      5,
      1
    );
    const polloProd = await insertProductionDirect({
      recipeId: polloRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 6000,
      costPerPortion: 1200,
    });
    const arrozProd = await insertProductionDirect({
      recipeId: arrozRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-02T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 3000,
      costPerPortion: 600,
    });

    // Pedido invertido respecto del FIFO global: la línea de arroz va primero.
    const created = await sellVianda({
      lines: [
        { kind: "vianda", recipeId: arrozRecipe, quantity: 2, unitPrice: 3000 },
        { kind: "vianda", recipeId: polloRecipe, quantity: 3, unitPrice: 4000 },
      ],
    });

    const sale = created.sale;
    expect(sale.lines).toHaveLength(2);
    const [arrozLine, polloLine] = sale.lines;

    expect(arrozLine.components).toHaveLength(1);
    expect(arrozLine.components[0].productionId).toBe(arrozProd);
    expect(arrozLine.components[0].recipeId).toBe(arrozRecipe);
    expect(arrozLine.components[0].unitCost).toBe(600);
    expect(arrozLine.components[0].totalCost).toBe(1200);
    expect(arrozLine.totalCost).toBe(1200);

    expect(polloLine.components).toHaveLength(1);
    expect(polloLine.components[0].productionId).toBe(polloProd);
    expect(polloLine.components[0].recipeId).toBe(polloRecipe);
    expect(polloLine.components[0].unitCost).toBe(1200);
    expect(polloLine.components[0].totalCost).toBe(3600);
    expect(polloLine.totalCost).toBe(3600);

    expect(sale.totalAmount).toBe(6000 + 12000);
    expect(sale.totalCost).toBe(1200 + 3600);
    expect(sale.gain).toBe(18000 - 4800);

    // Cada componente queda asociado a su propia línea y producción en la base.
    const dbLines = await linesOfSale(sale.id);
    expect(dbLines.map((row) => row.id)).toEqual([arrozLine.id, polloLine.id]);

    const arrozComponents = await componentsOfLine(arrozLine.id);
    expect(arrozComponents.map((row) => row.production_id)).toEqual([
      arrozProd,
    ]);
    expect(arrozComponents.map((row) => row.unit_cost)).toEqual([600]);

    const polloComponents = await componentsOfLine(polloLine.id);
    expect(polloComponents.map((row) => row.production_id)).toEqual([
      polloProd,
    ]);
    expect(polloComponents.map((row) => row.unit_cost)).toEqual([1200]);

    expect((await productionRow(arrozProd))?.remaining_portions).toBe(3);
    expect((await productionRow(polloProd))?.remaining_portions).toBe(2);
  });

  it("acepta precio 0 (cortesía) y guarda una ganancia negativa con precio bajo", async () => {
    const recipeId = await insertRecipeWithLines(
      "Vianda cortesía",
      1,
      [],
      5,
      1
    );
    await insertProductionDirect({
      recipeId,
      portions: 4,
      remainingPortions: 4,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 4000,
      costPerPortion: 2000,
    });

    const zero = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 0 }],
    });
    expect(zero.sale.totalAmount).toBe(0);
    expect(zero.sale.totalCost).toBe(2000);
    expect(zero.sale.gain).toBe(-2000);
    expect((await saleRow(zero.sale.id))?.total_amount).toBe(0);
    expect((await saleRow(zero.sale.id))?.total_cost).toBe(2000);

    const cheap = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 500 }],
    });
    expect(cheap.sale.totalAmount).toBe(1000);
    expect(cheap.sale.totalCost).toBe(4000);
    expect(cheap.sale.gain).toBe(-3000);

    const history = await listSalesApi();
    const storedCheap = history.find((row) => row.id === cheap.sale.id);
    expect(storedCheap?.gain).toBe(-3000);
  });

  it("vende una vianda de una receta que luego se desactivó", async () => {
    const recipeId = await insertRecipeWithLines(
      "Receta desactivada",
      1,
      [],
      5,
      0
    );
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 1000,
    });

    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 3000 }],
    });

    expect(created.sale.lines[0].components[0].recipeId).toBe(recipeId);
    expect(created.sale.lines[0].components[0].recipeName).toBe(
      "Receta desactivada"
    );
    expect((await productionRow(productionId))?.remaining_portions).toBe(1);
  });

  it("excluye producciones vencidas del stock vendible y no las consume", async () => {
    const recipeId = await insertRecipeWithLines("Receta vencida", 1, [], 5, 1);
    const valid = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });
    const expired = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-10-01T12:00:00.000Z",
      expirationDate: "2020-01-01",
      totalCost: 10000,
      costPerPortion: 2000,
    });

    // La porción vigente se vende; la vencida (más vieja) no se consume.
    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 5000 }],
    });
    expect(created.sale.lines[0].components).toHaveLength(1);
    expect(created.sale.lines[0].components[0].productionId).toBe(valid);
    expect((await productionRow(valid))?.remaining_portions).toBe(0);
    expect((await productionRow(expired))?.remaining_portions).toBe(5);

    // Queda solo stock vencido: la venta se rechaza e informa available 0.
    const response = await postSale({
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 5000 }],
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId,
          recipeName: "Receta vencida",
          requested: 1,
          available: 0,
          missing: 1,
        },
      ],
    });
    expect(await countInTable("sales")).toBe(1);
    expect((await productionRow(expired))?.remaining_portions).toBe(5);
  });

  it("conserva el costo y la ganancia aunque después aparezca una producción más cara", async () => {
    const recipeId = await insertRecipeWithLines("Snapshot", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 4000 }],
    });
    expect(created.sale.totalCost).toBe(2000);
    expect(created.sale.gain).toBe(6000);

    // Producción posterior mucho más cara: 8 porciones a 5000.
    const expensive = await insertProductionDirect({
      recipeId,
      portions: 8,
      remainingPortions: 8,
      producedAt: "2026-12-05T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 40000,
      costPerPortion: 5000,
    });

    const detail = await readSaleDetail(created.sale.id);
    expect(detail.totalCost).toBe(2000);
    expect(detail.gain).toBe(6000);
    expect(detail.lines[0].components[0].unitCost).toBe(1000);
    expect(detail.lines[0].components[0].productionId).toBe(productionId);
    expect((await saleRow(created.sale.id))?.total_cost).toBe(2000);

    expect((await productionRow(productionId))?.remaining_portions).toBe(3);
    expect((await productionRow(expensive))?.remaining_portions).toBe(8);
  });
});

describe("API de ventas: validaciones de stock y rollback (etapa E6.1)", () => {
  it("responde 409 con details y no escribe cuando falta stock en una variedad", async () => {
    const recipeId = await insertRecipeWithLines("Faltante", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 5, unitPrice: 3000 }],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId,
          recipeName: "Faltante",
          requested: 5,
          available: 2,
          missing: 3,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
    expect((await productionRow(productionId))?.remaining_portions).toBe(2);
  });

  it("informa todas las variedades faltantes sin escribir nada", async () => {
    const a = await insertRecipeWithLines("Variedad A", 1, [], 5, 1);
    const b = await insertRecipeWithLines("Variedad B", 1, [], 5, 1);
    const prodA = await insertProductionDirect({
      recipeId: a,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });
    const prodB = await insertProductionDirect({
      recipeId: b,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      lines: [
        { kind: "vianda", recipeId: a, quantity: 3, unitPrice: 1000 },
        { kind: "vianda", recipeId: b, quantity: 4, unitPrice: 1000 },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: a,
          recipeName: "Variedad A",
          requested: 3,
          available: 1,
          missing: 2,
        },
        {
          recipeId: b,
          recipeName: "Variedad B",
          requested: 4,
          available: 1,
          missing: 3,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(0);
    expect((await productionRow(prodA))?.remaining_portions).toBe(1);
    expect((await productionRow(prodB))?.remaining_portions).toBe(1);
  });

  it("revierte la venta completa cuando la segunda línea no tiene stock", async () => {
    const ok = await insertRecipeWithLines("Con stock", 1, [], 5, 1);
    const missing = await insertRecipeWithLines("Sin stock", 1, [], 5, 1);
    const okProd = await insertProductionDirect({
      recipeId: ok,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });
    const missingProd = await insertProductionDirect({
      recipeId: missing,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      lines: [
        { kind: "vianda", recipeId: ok, quantity: 2, unitPrice: 5000 },
        { kind: "vianda", recipeId: missing, quantity: 5, unitPrice: 5000 },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: missing,
          recipeName: "Sin stock",
          requested: 5,
          available: 1,
          missing: 4,
        },
      ],
    });

    // Rollback total: ni cabecera, ni líneas, ni componentes, ni stock tocado.
    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
    expect((await productionRow(okProd))?.remaining_portions).toBe(5);
    expect((await productionRow(missingProd))?.remaining_portions).toBe(1);
  });
});

describe("API de ventas: validaciones de entrada (etapa E6.1)", () => {
  it("rechaza JSON malformado o un cuerpo que no es objeto", async () => {
    // E8.1.2: `/api/sales` es ruta de negocio y exige sesión. La request pasa
    // por `api()` (cookie de la sesión de prueba) para que el caso siga
    // ejercitando el parseo del cuerpo del handler y no el gating (401).
    // La aserción de 400 no cambia.
    const malformed = await api("/api/sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{no es json",
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: INVALID_SALE_DATA_ERROR });

    for (const body of [null, [], "texto", 42]) {
      await expectSaleError(body, 400, INVALID_SALE_DATA_ERROR);
    }

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza una venta sin líneas o con lines que no es un array", async () => {
    const base = { soldAt: "2026-12-02T12:00:00.000Z" };

    await expectSaleError({ ...base, lines: [] }, 400, EMPTY_LINES_ERROR);
    await expectSaleError({ ...base }, 400, EMPTY_LINES_ERROR);
    await expectSaleError({ ...base, lines: "no" }, 400, EMPTY_LINES_ERROR);
    await expectSaleError({ ...base, lines: null }, 400, EMPTY_LINES_ERROR);

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza una línea que no es objeto, un kind inválido y el pack de esta etapa", async () => {
    const recipeId = await insertRecipeWithLines("Receta línea", 1, [], 5, 1);

    await expectSaleError({ lines: [42] }, 400, INVALID_SALE_LINE_ERROR);
    await expectSaleError({ lines: [null] }, 400, INVALID_SALE_LINE_ERROR);
    await expectSaleError({ lines: [[]] }, 400, INVALID_SALE_LINE_ERROR);
    await expectSaleError(
      { lines: [{ kind: "otro", recipeId, quantity: 1, unitPrice: 1000 }] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [{ kind: "pack", recipeId, quantity: 1, unitPrice: 1000 }] },
      400,
      INVALID_SALE_LINE_ERROR
    );

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza recipeId inválido (0, negativo, decimal o no numérico)", async () => {
    for (const recipeId of [0, -1, 1.5, "1", null, undefined]) {
      await expectSaleError(
        { lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza quantity inválida (0, negativa, decimal o no numérica)", async () => {
    for (const quantity of [0, -1, 1.5, "2", null, undefined]) {
      await expectSaleError(
        { lines: [{ kind: "vianda", recipeId: 1, quantity, unitPrice: 1000 }] },
        400,
        INVALID_SALE_QUANTITY_ERROR
      );
    }

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza unitPrice negativo o no numérico", async () => {
    await expectSaleError(
      { lines: [{ kind: "vianda", recipeId: 1, quantity: 1, unitPrice: -1 }] },
      400,
      NEGATIVE_PRICE_ERROR
    );

    for (const unitPrice of ["1000", null, undefined, Number.NaN]) {
      await expectSaleError(
        { lines: [{ kind: "vianda", recipeId: 1, quantity: 1, unitPrice }] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza la misma variedad repetida en líneas distintas sin escribir", async () => {
    const recipeId = await insertRecipeWithLines("Repetida", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    await expectSaleError(
      {
        lines: [
          { kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 },
          { kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 },
        ],
      },
      400,
      DUPLICATE_VARIETY_ERROR
    );

    expect(await countInTable("sales")).toBe(0);
  });

  it("rechaza textos no-string o que superan los límites, y acepta el borde exacto", async () => {
    const recipeId = await insertRecipeWithLines("Texto", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });
    const line = [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }];

    await expectSaleError(
      { lines: line, customerName: 42 },
      400,
      SALE_CUSTOMER_NAME_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, customerName: "c".repeat(121) },
      400,
      SALE_CUSTOMER_NAME_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, paymentMethod: 42 },
      400,
      SALE_PAYMENT_METHOD_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, paymentMethod: "p".repeat(61) },
      400,
      SALE_PAYMENT_METHOD_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, channel: 42 },
      400,
      SALE_CHANNEL_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, channel: "x".repeat(61) },
      400,
      SALE_CHANNEL_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, notes: 42 },
      400,
      SALE_NOTES_TOO_LONG_ERROR
    );
    await expectSaleError(
      { lines: line, notes: "n".repeat(501) },
      400,
      SALE_NOTES_TOO_LONG_ERROR
    );

    // Borde válido: justo en el límite se acepta y se recorta el espacio.
    const boundary = await sellVianda({
      lines: line,
      customerName: "c".repeat(120),
      paymentMethod: "p".repeat(60),
      channel: "x".repeat(60),
      notes: "n".repeat(500),
    });
    expect(boundary.sale.customerName).toHaveLength(120);
    expect(boundary.sale.paymentMethod).toHaveLength(60);
    expect(boundary.sale.channel).toHaveLength(60);
    expect(boundary.sale.notes).toHaveLength(500);

    expect(await countInTable("sales")).toBe(1);
  });

  it("rechaza una soldAt inválida sin escribir", async () => {
    const line = [{ kind: "vianda", recipeId: 1, quantity: 1, unitPrice: 1000 }];

    for (const soldAt of ["ayer", "2026-13-40T99:99", 123, true]) {
      await expectSaleError({ soldAt, lines: line }, 400, INVALID_SOLD_AT_ERROR);
    }

    expect(await countInTable("sales")).toBe(0);
  });
});

describe("API de ventas: 404 y métodos no permitidos (etapa E6.1)", () => {
  it("responde 404 con una receta inexistente mezclada con una válida sin escribir", async () => {
    const recipeId = await insertRecipeWithLines("Existe", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      lines: [
        { kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 },
        { kind: "vianda", recipeId: 9999, quantity: 1, unitPrice: 1000 },
      ],
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_SALE_RECIPE_ERROR });
    expect(await countInTable("sales")).toBe(0);
    expect((await productionRow(productionId))?.remaining_portions).toBe(5);
  });

  it("responde 404 al consultar una venta inexistente", async () => {
    const response = await saleDetailResponse(9999);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_SALE_ERROR });
  });

  it("responde 405 a métodos no permitidos en /api/sales y /api/sales/:id", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const response = await api("/api/sales", { method });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: SALE_METHOD_NOT_ALLOWED_ERROR,
      });
    }

    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await api("/api/sales/1", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: SALE_METHOD_NOT_ALLOWED_ERROR,
      });
    }
  });
});

describe("API de ventas: soldAt (etapa E6.1)", () => {
  it("usa la hora actual en ISO UTC cuando soldAt no se envía", async () => {
    const recipeId = await insertRecipeWithLines("Ahora", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    const before = Date.now();
    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }],
    });
    const after = Date.now();

    const soldAtMs = Date.parse(created.sale.soldAt);
    expect(created.sale.soldAt.endsWith("Z")).toBe(true);
    expect(Number.isNaN(soldAtMs)).toBe(false);
    expect(soldAtMs).toBeGreaterThanOrEqual(before - 1000);
    expect(soldAtMs).toBeLessThanOrEqual(after + 1000);
  });

  it("interpreta datetime-local como hora argentina y convierte ISO con zona a UTC", async () => {
    const recipeId = await insertRecipeWithLines("Fechas", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    // 21:30 ART = 00:30 UTC del día siguiente.
    const local = await sellVianda({
      soldAt: "2026-12-01T21:30",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }],
    });
    expect(local.sale.soldAt).toBe("2026-12-02T00:30:00.000Z");

    // 14:35 -03:00 = 17:35 UTC (mismo instante, convertido a UTC).
    const zoned = await sellVianda({
      soldAt: "2026-12-01T14:35:00-03:00",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }],
    });
    expect(zoned.sale.soldAt).toBe("2026-12-01T17:35:00.000Z");
  });
});

describe("API de ventas: historial y detalle (etapa E6.1)", () => {
  it("lista las ventas de la más reciente a la más antigua con gain y linesCount", async () => {
    const recipeId = await insertRecipeWithLines("Historial", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    const older = await sellVianda({
      soldAt: "2026-12-01T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 3000 }],
    });
    const newer = await sellVianda({
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 3000 }],
    });

    const history = await listSalesApi();

    expect(history.map((row) => row.id)).toEqual([
      newer.sale.id,
      older.sale.id,
    ]);
    for (const row of history) {
      expect(Object.keys(row).sort()).toEqual([...SALE_LIST_KEYS]);
    }

    const newest = history[0];
    expect(newest.soldAt).toBe("2026-12-02T12:00:00.000Z");
    expect(newest.totalAmount).toBe(6000);
    expect(newest.totalCost).toBe(2000);
    expect(newest.gain).toBe(4000);
    expect(newest.linesCount).toBe(1);
  });

  it("filtra por día argentino inclusivo y valida fechas y rango", async () => {
    const recipeId = await insertRecipeWithLines("Filtros", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    // 02:30Z del 2/12 es 23:30 ART del 1/12 (día argentino anterior).
    const lateNight = await sellVianda({
      soldAt: "2026-12-02T02:30:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }],
    });
    // 12:00Z del 2/12 es 09:00 ART del 2/12.
    const midday = await sellVianda({
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 1000 }],
    });

    const day1 = await listSalesApi("?from=2026-12-01&to=2026-12-01");
    expect(day1.map((row) => row.id)).toEqual([lateNight.sale.id]);

    const day2 = await listSalesApi("?from=2026-12-02&to=2026-12-02");
    expect(day2.map((row) => row.id)).toEqual([midday.sale.id]);

    const both = await listSalesApi("?from=2026-12-01&to=2026-12-02");
    expect(both.map((row) => row.id)).toEqual([
      midday.sale.id,
      lateNight.sale.id,
    ]);

    for (const query of ["?from=2026-13-01", "?to=ayer", "?from=2026-12-32"]) {
      const response = await api(`/api/sales${query}`);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: INVALID_SALE_FILTER_DATE_ERROR,
      });
    }

    const inverted = await api("/api/sales?from=2026-12-09&to=2026-12-08");
    expect(inverted.status).toBe(400);
    expect(await inverted.json()).toEqual({
      error: INVALID_SALE_DATE_RANGE_ERROR,
    });
  });

  it("devuelve [] sin ventas y el detalle coincide con la respuesta del alta", async () => {
    expect(await listSalesApi()).toEqual([]);

    const recipeId = await insertRecipeWithLines("Detalle", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    const created = await sellVianda({
      soldAt: "2026-12-02T12:00:00.000Z",
      customerName: "Cliente",
      paymentMethod: "transferencia",
      channel: "WhatsApp",
      notes: "Retira 20hs",
      lines: [{ kind: "vianda", recipeId, quantity: 3, unitPrice: 2500 }],
    });

    const detail = await readSaleDetail(created.sale.id);

    expect(detail).toEqual(created.sale);
    expect(Object.keys(detail).sort()).toEqual([...SALE_KEYS]);
  });
});

describe("API de ventas: concurrencia e interacción con stock (etapa E6.1)", () => {
  it("dos ventas simultáneas por la última porción dejan como máximo un 201 y stock no negativo", async () => {
    const recipeId = await insertRecipeWithLines("Concurrente", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const body = {
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 3000 }],
    };

    // ATENCIÓN: Miniflare puede serializar las escrituras de D1 y no reproducir
    // la carrera real. Por eso no se exige un ganador concreto: se verifican las
    // invariantes (stock final = inicial − aceptado, nunca negativo y como máximo
    // una fila por 201).
    const responses = await Promise.all([postSale(body), postSale(body)]);

    let accepted = 0;

    for (const response of responses) {
      if (response.status === 201) {
        accepted += 1;
        continue;
      }

      expect(response.status).toBe(409);
      const payload = (await response.json()) as { error: string };
      expect([
        INSUFFICIENT_VIANDAS_ERROR,
        SALE_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    expect(accepted).toBeLessThanOrEqual(1);

    const remaining = (await productionRow(productionId))?.remaining_portions ?? -1;
    expect(remaining).toBeGreaterThanOrEqual(0);
    expect(remaining).toBe(1 - accepted);
    expect(await countInTable("sales")).toBe(accepted);
    expect(await countInTable("sale_lines")).toBe(accepted);
  });

  it("una venta y un descarte simultáneos sobre la misma producción no dejan stock negativo", async () => {
    const recipeId = await insertRecipeWithLines(
      "Venta vs descarte",
      1,
      [],
      5,
      1
    );
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const saleBody = {
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 3000 }],
    };
    const discardBody = {
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Roto",
    };

    const [saleResponse, discardResponse] = await Promise.all([
      postSale(saleBody),
      postDiscard(discardBody),
    ]);

    let acceptedSale = 0;
    if (saleResponse.status === 201) {
      acceptedSale = 1;
    } else {
      expect(saleResponse.status).toBe(409);
      const payload = (await saleResponse.json()) as { error: string };
      expect([
        INSUFFICIENT_VIANDAS_ERROR,
        SALE_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    let acceptedDiscard = 0;
    if (discardResponse.status === 201) {
      acceptedDiscard = 1;
    } else {
      expect(discardResponse.status).toBe(409);
      const payload = (await discardResponse.json()) as { error: string };
      expect([
        INSUFFICIENT_DISCARD_STOCK_ERROR,
        DISCARD_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    const remaining = (await productionRow(productionId))?.remaining_portions ?? -1;
    expect(remaining).toBeGreaterThanOrEqual(0);
    expect(remaining).toBe(1 - acceptedSale - acceptedDiscard);
    expect(await countInTable("sales")).toBe(acceptedSale);
    expect(await countInTable("discards")).toBe(acceptedDiscard);
  });

  it("tras vender todo, la producción sale de /api/viandas, sigue en el historial y no se puede descartar lo vendido", async () => {
    const recipeId = await insertRecipeWithLines("Se vende todo", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 4000,
      costPerPortion: 2000,
    });

    const created = await sellVianda({
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 5000 }],
    });
    expect((await productionRow(productionId))?.remaining_portions).toBe(0);
    expect(created.sale.totalAmount).toBe(10000);

    // Ya no está en el stock vendible, pero sigue en el historial de producción.
    const viandas = await listViandas();
    expect(viandas.map((vianda) => vianda.id)).not.toContain(productionId);

    const productions = await listProductions();
    expect(productions.map((production) => production.id)).toContain(
      productionId
    );

    // Lo vendido no se puede descartar: no queda stock en esa producción.
    const discardResponse = await postDiscard({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Intentar descartar lo vendido",
    });
    expect(discardResponse.status).toBe(409);
    const payload = (await discardResponse.json()) as { error: string };
    expect(payload.error).toBe(INSUFFICIENT_DISCARD_STOCK_ERROR);
    expect(await countInTable("discards")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E6.4: QA integral de packs (kind: "pack") sobre el backend E6.3. Reutiliza
// los mensajes y helpers de E6.2 (postSale, expectSaleError, saleRow,
// linesOfSale, componentsOfLine, productionRow, countInTable, postDiscard).
// Este bloque es un append PURO: no modifica ni debilita ninguna prueba previa.
// ---------------------------------------------------------------------------

/** Alta de venta con pack(es) que debe responder 201; devuelve el cuerpo tipado. */
async function sellPack(body: Record<string, unknown>): Promise<SaleCreateApi> {
  const response = await postSale(body);

  expect(response.status).toBe(201);

  return (await response.json()) as SaleCreateApi;
}

/**
 * Verifica contra la base las invariantes contables de una venta (pack simple o
 * mixta): Σ componentes de cada línea = `sale_lines.total_cost`; Σ líneas =
 * `sales.total_cost`; Σ `total_price` = `sales.total_amount`; y
 * `gain = totalAmount − totalCost`. Los importes son a 2 decimales, por eso las
 * sumas se comparan con `toBeCloseTo` (evita el ruido de coma flotante).
 */
async function expectSaleCoherent(sale: SaleApi): Promise<void> {
  const storedSale = await saleRow(sale.id);

  if (storedSale === null) {
    throw new Error("La venta no quedó guardada en la base.");
  }

  const dbLines = await linesOfSale(sale.id);
  expect(dbLines).toHaveLength(sale.lines.length);

  let sumLineCost = 0;
  let sumLinePrice = 0;

  for (const line of dbLines) {
    const components = await componentsOfLine(line.id);
    const sumComponentCost = components.reduce(
      (total, component) => total + component.total_cost,
      0
    );

    // Σ componentes de la línea = total_cost de la línea.
    expect(sumComponentCost).toBeCloseTo(line.total_cost, 9);
    sumLineCost += line.total_cost;
    sumLinePrice += line.total_price;
  }

  // Σ líneas = cabecera; Σ total_price = total_amount.
  expect(sumLineCost).toBeCloseTo(storedSale.total_cost, 9);
  expect(sumLinePrice).toBeCloseTo(storedSale.total_amount, 9);
  // La respuesta del alta coincide con la base y la ganancia es la diferencia.
  expect(storedSale.total_cost).toBeCloseTo(sale.totalCost, 9);
  expect(storedSale.total_amount).toBeCloseTo(sale.totalAmount, 9);
  expect(sale.gain).toBeCloseTo(sale.totalAmount - sale.totalCost, 9);
}

describe("API de ventas: packs — alta y precisión (etapa E6.4)", () => {
  it("registra un pack simple de dos variedades y descuenta el stock exacto", async () => {
    const recetaA = await insertRecipeWithLines("Pack Milanesa", 1, [], 5, 1);
    const recetaB = await insertRecipeWithLines("Pack Puré", 1, [], 5, 1);
    const prodA = await insertProductionDirect({
      recipeId: recetaA,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });
    const prodB = await insertProductionDirect({
      recipeId: recetaB,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-02T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 2000,
    });

    const created = await sellPack({
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 9000,
          description: "  Combo del día  ",
          components: [
            { recipeId: recetaA, quantity: 2 },
            { recipeId: recetaB, quantity: 1 },
          ],
        },
      ],
    });

    expect(created.message).toBe(SALE_SUCCESS_MESSAGE);
    const sale = created.sale;
    expect(Object.keys(sale).sort()).toEqual([...SALE_KEYS]);

    // IDs reales: enteros > 0, coincidentes con la base, sin null.
    expect(typeof sale.id).toBe("number");
    expect(Number.isInteger(sale.id)).toBe(true);
    expect(sale.id).toBeGreaterThan(0);
    expect(sale.totalAmount).toBe(9000);
    expect(sale.totalCost).toBe(4000);
    expect(sale.gain).toBe(5000);
    expect(sale.lines).toHaveLength(1);

    const line = sale.lines[0];
    expect(Object.keys(line).sort()).toEqual([...SALE_LINE_KEYS]);
    expect(typeof line.id).toBe("number");
    expect(Number.isInteger(line.id)).toBe(true);
    expect(line.id).toBeGreaterThan(0);
    expect(line.kind).toBe("pack");
    expect(line.description).toBe("Combo del día");
    expect(line.quantity).toBe(1);
    expect(line.unitPrice).toBe(9000);
    expect(line.totalPrice).toBe(9000);
    expect(line.totalCost).toBe(4000);
    expect(line.components).toHaveLength(2);

    const [compA, compB] = line.components;
    expect(Object.keys(compA).sort()).toEqual([...SALE_COMPONENT_KEYS]);
    // Proporción por pack = consumido / packs. Con 1 pack: 2 y 1 porciones.
    expect(compA.productionId).toBe(prodA);
    expect(compA.recipeId).toBe(recetaA);
    expect(compA.recipeName).toBe("Pack Milanesa");
    expect(compA.quantity).toBe(2);
    expect(compA.unitCost).toBe(1000);
    expect(compA.totalCost).toBe(2000);

    expect(compB.productionId).toBe(prodB);
    expect(compB.recipeId).toBe(recetaB);
    expect(compB.recipeName).toBe("Pack Puré");
    expect(compB.quantity).toBe(1);
    expect(compB.unitCost).toBe(2000);
    expect(compB.totalCost).toBe(2000);

    // Stock descontado exacto por variedad.
    expect((await productionRow(prodA))?.remaining_portions).toBe(3);
    expect((await productionRow(prodB))?.remaining_portions).toBe(4);

    // Filas reales en las tres tablas, con los ids de la respuesta.
    const storedSale = await saleRow(sale.id);
    expect(storedSale?.total_amount).toBe(9000);
    expect(storedSale?.total_cost).toBe(4000);

    const dbLines = await linesOfSale(sale.id);
    expect(dbLines.map((row) => row.id)).toEqual([line.id]);
    expect(dbLines[0].kind).toBe("pack");
    expect(dbLines[0].description).toBe("Combo del día");
    expect(dbLines[0].total_cost).toBe(4000);

    const dbComponents = await componentsOfLine(line.id);
    expect(dbComponents.map((row) => row.production_id)).toEqual([prodA, prodB]);
    expect(dbComponents.map((row) => row.quantity)).toEqual([2, 1]);
    expect(dbComponents.map((row) => row.total_cost)).toEqual([2000, 2000]);
  });

  it("divide un pack entre producciones con costos distintos sin redondear la proporción", async () => {
    const receta = await insertRecipeWithLines("Pack precisión", 1, [], 5, 1);
    const p1 = await insertProductionDirect({
      recipeId: receta,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 200,
      costPerPortion: 100,
    });
    const p2 = await insertProductionDirect({
      recipeId: receta,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-05T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2500,
      costPerPortion: 250,
    });

    // 3 packs con A×1 por pack => demanda 3: consume 2 de P1 (FIFO) y 1 de P2.
    const created = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 3,
          unitPrice: 1000,
          components: [{ recipeId: receta, quantity: 1 }],
        },
      ],
    });

    const line = created.sale.lines[0];
    expect(line.kind).toBe("pack");
    expect(line.quantity).toBe(3);
    expect(line.unitPrice).toBe(1000);
    expect(line.totalPrice).toBe(3000);
    expect(line.components).toHaveLength(2);

    const [c1, c2] = line.components;
    // FIFO: primero la producción más vieja (P1), luego P2.
    expect(c1.productionId).toBe(p1);
    expect(c1.quantity).toBeCloseTo(2 / 3, 12);
    expect(c1.quantity * line.quantity).toBeCloseTo(2, 9);
    expect(c1.unitCost).toBe(100);
    expect(c1.totalCost).toBe(200);

    expect(c2.productionId).toBe(p2);
    expect(c2.quantity).toBeCloseTo(1 / 3, 12);
    expect(c2.quantity * line.quantity).toBeCloseTo(1, 9);
    expect(c2.unitCost).toBe(250);
    expect(c2.totalCost).toBe(250);

    expect(line.totalCost).toBe(450);
    expect(created.sale.totalAmount).toBe(3000);
    expect(created.sale.totalCost).toBe(450);
    expect(created.sale.gain).toBe(2550);

    // Stock descontado exactamente 2 y 1.
    expect((await productionRow(p1))?.remaining_portions).toBe(0);
    expect((await productionRow(p2))?.remaining_portions).toBe(9);

    // Σ componentes = línea = venta contra la base.
    const dbComponents = await componentsOfLine(line.id);
    expect(dbComponents.map((row) => row.production_id)).toEqual([p1, p2]);
    expect(dbComponents[0].quantity).toBeCloseTo(2 / 3, 12);
    expect(dbComponents[1].quantity).toBeCloseTo(1 / 3, 12);
    expect(dbComponents.map((row) => row.total_cost)).toEqual([200, 250]);

    const componentsSum = dbComponents.reduce(
      (total, row) => total + row.total_cost,
      0
    );
    expect(componentsSum).toBeCloseTo(line.totalCost, 9);

    const dbLines = await linesOfSale(created.sale.id);
    expect(dbLines[0].total_cost).toBeCloseTo(componentsSum, 9);
    expect((await saleRow(created.sale.id))?.total_cost).toBeCloseTo(
      dbLines[0].total_cost,
      9
    );
  });

  it("registra una venta mixta (vianda + pack) con ids de línea reales y distintos", async () => {
    const recetaX = await insertRecipeWithLines("Mixta X", 1, [], 5, 1);
    const recetaY = await insertRecipeWithLines("Mixta Y", 1, [], 5, 1);
    const recetaZ = await insertRecipeWithLines("Mixta Z", 1, [], 5, 1);
    const prodX = await insertProductionDirect({
      recipeId: recetaX,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });
    const prodY = await insertProductionDirect({
      recipeId: recetaY,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 7500,
      costPerPortion: 1500,
    });
    const prodZ = await insertProductionDirect({
      recipeId: recetaZ,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 500,
    });

    const created = await sellPack({
      lines: [
        { kind: "vianda", recipeId: recetaX, quantity: 2, unitPrice: 4000 },
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 6000,
          components: [
            { recipeId: recetaY, quantity: 1 },
            { recipeId: recetaZ, quantity: 2 },
          ],
        },
      ],
    });

    const sale = created.sale;
    expect(sale.lines).toHaveLength(2);
    const [viandaLine, packLine] = sale.lines;
    expect(viandaLine.kind).toBe("vianda");
    expect(packLine.kind).toBe("pack");

    // IDs reales y distintos entre líneas.
    expect(Number.isInteger(viandaLine.id)).toBe(true);
    expect(Number.isInteger(packLine.id)).toBe(true);
    expect(viandaLine.id).toBeGreaterThan(0);
    expect(packLine.id).toBeGreaterThan(0);
    expect(viandaLine.id).not.toBe(packLine.id);

    // Línea vianda.
    expect(viandaLine.quantity).toBe(2);
    expect(viandaLine.totalPrice).toBe(8000);
    expect(viandaLine.totalCost).toBe(2000);
    expect(viandaLine.components).toHaveLength(1);
    expect(viandaLine.components[0].productionId).toBe(prodX);

    // Línea pack: cantidad por pack = consumido / packs.
    expect(packLine.quantity).toBe(2);
    expect(packLine.totalPrice).toBe(12000);
    expect(packLine.components).toHaveLength(2);
    const [compY, compZ] = packLine.components;
    expect(compY.productionId).toBe(prodY);
    expect(compY.quantity).toBe(1); // 2 consumidas / 2 packs
    expect(compY.totalCost).toBe(3000);
    expect(compZ.productionId).toBe(prodZ);
    expect(compZ.quantity).toBe(2); // 4 consumidas / 2 packs
    expect(compZ.totalCost).toBe(2000);
    expect(packLine.totalCost).toBe(5000);

    expect(sale.totalAmount).toBe(20000);
    expect(sale.totalCost).toBe(7000);
    expect(sale.gain).toBe(13000);

    // Descuentos exactos por variedad (la vianda y el pack no se cruzan).
    expect((await productionRow(prodX))?.remaining_portions).toBe(3);
    expect((await productionRow(prodY))?.remaining_portions).toBe(3);
    expect((await productionRow(prodZ))?.remaining_portions).toBe(6);

    const dbLines = await linesOfSale(sale.id);
    expect(dbLines.map((row) => row.id)).toEqual([viandaLine.id, packLine.id]);
    expect(dbLines.map((row) => row.kind)).toEqual(["vianda", "pack"]);
  });

  it("agrupa la misma variedad repetida dentro del pack como si viniera sumada", async () => {
    const receta = await insertRecipeWithLines("Pack agrupado", 1, [], 5, 1);
    const prod = await insertProductionDirect({
      recipeId: receta,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    // A×1 + A×2 por pack = A×3 por pack; 2 packs => 6 porciones (sin error).
    const created = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 5000,
          components: [
            { recipeId: receta, quantity: 1 },
            { recipeId: receta, quantity: 2 },
          ],
        },
      ],
    });

    const line = created.sale.lines[0];
    expect(line.kind).toBe("pack");
    // Un único componente por producción aunque la variedad viniera repetida.
    expect(line.components).toHaveLength(1);
    const component = line.components[0];
    expect(component.productionId).toBe(prod);
    expect(component.quantity).toBe(3); // 6 consumidas / 2 packs
    expect(component.unitCost).toBe(1000);
    expect(component.totalCost).toBe(6000);
    expect(line.totalCost).toBe(6000);
    expect(created.sale.totalAmount).toBe(10000);
    expect((await productionRow(prod))?.remaining_portions).toBe(4);

    // La base refleja el mismo componente agrupado.
    const dbComponents = await componentsOfLine(line.id);
    expect(dbComponents).toHaveLength(1);
    expect(dbComponents[0].quantity).toBe(3);
    expect(dbComponents[0].total_cost).toBe(6000);
  });
});

describe("API de ventas: packs — rechazos y rollback (etapa E6.4)", () => {
  it("rechaza la variedad repetida entre líneas (vianda+pack y pack+pack) sin escribir", async () => {
    const receta = await insertRecipeWithLines("Pack duplicado", 1, [], 5, 1);
    const prod = await insertProductionDirect({
      recipeId: receta,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    // (a) vianda X + pack que contiene X.
    await expectSaleError(
      {
        lines: [
          { kind: "vianda", recipeId: receta, quantity: 1, unitPrice: 1000 },
          {
            kind: "pack",
            quantity: 1,
            unitPrice: 5000,
            components: [{ recipeId: receta, quantity: 1 }],
          },
        ],
      },
      400,
      DUPLICATE_VARIETY_ERROR
    );

    // (b) dos packs que comparten una variedad.
    await expectSaleError(
      {
        lines: [
          {
            kind: "pack",
            quantity: 1,
            unitPrice: 5000,
            components: [{ recipeId: receta, quantity: 1 }],
          },
          {
            kind: "pack",
            quantity: 1,
            unitPrice: 5000,
            components: [{ recipeId: receta, quantity: 1 }],
          },
        ],
      },
      400,
      DUPLICATE_VARIETY_ERROR
    );

    // Cero filas en las tres tablas y stock intacto.
    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
    expect((await productionRow(prod))?.remaining_portions).toBe(10);
  });

  it("responde 409 con la demanda agregada del pack y no escribe nada", async () => {
    const receta = await insertRecipeWithLines("Pack sin stock", 1, [], 5, 1);
    const prod = await insertProductionDirect({
      recipeId: receta,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    // 2 packs × A×3 por pack = 6 porciones pedidas sobre 5 disponibles.
    const response = await postSale({
      lines: [
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 5000,
          components: [{ recipeId: receta, quantity: 3 }],
        },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: receta,
          recipeName: "Pack sin stock",
          requested: 6,
          available: 5,
          missing: 1,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
    expect((await productionRow(prod))?.remaining_portions).toBe(5);
  });

  it("informa solo la variedad que no alcanza en un pack de dos variedades", async () => {
    const recetaA = await insertRecipeWithLines("Pack A alcanza", 1, [], 5, 1);
    const recetaB = await insertRecipeWithLines("Pack B no alcanza", 1, [], 5, 1);
    const prodA = await insertProductionDirect({
      recipeId: recetaA,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });
    const prodB = await insertProductionDirect({
      recipeId: recetaB,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 5000,
          components: [
            { recipeId: recetaA, quantity: 1 },
            { recipeId: recetaB, quantity: 3 },
          ],
        },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: recetaB,
          recipeName: "Pack B no alcanza",
          requested: 3,
          available: 2,
          missing: 1,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(0);
    expect((await productionRow(prodA))?.remaining_portions).toBe(10);
    expect((await productionRow(prodB))?.remaining_portions).toBe(2);
  });

  it("no escribe nada cuando en una venta mixta el pack es el que excede", async () => {
    const recetaX = await insertRecipeWithLines("Mixto X", 1, [], 5, 1);
    const recetaY = await insertRecipeWithLines("Mixto Y", 1, [], 5, 1);
    const prodX = await insertProductionDirect({
      recipeId: recetaX,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });
    const prodY = await insertProductionDirect({
      recipeId: recetaY,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const response = await postSale({
      lines: [
        { kind: "vianda", recipeId: recetaX, quantity: 2, unitPrice: 3000 },
        {
          kind: "pack",
          quantity: 3,
          unitPrice: 5000,
          components: [{ recipeId: recetaY, quantity: 1 }],
        },
      ],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: recetaY,
          recipeName: "Mixto Y",
          requested: 3,
          available: 1,
          missing: 2,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
    expect((await productionRow(prodX))?.remaining_portions).toBe(10);
    expect((await productionRow(prodY))?.remaining_portions).toBe(1);
  });
});

describe("API de ventas: packs — validaciones de forma (etapa E6.4)", () => {
  it("rechaza packs malformados y respeta los bordes de description", async () => {
    const receta = await insertRecipeWithLines("Pack validaciones", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: receta,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    const pack = (overrides: Record<string, unknown> = {}) => ({
      kind: "pack",
      quantity: 1,
      unitPrice: 5000,
      components: [{ recipeId: receta, quantity: 1 }],
      ...overrides,
    });

    // `components` ausente / vacío / no-array.
    await expectSaleError(
      { lines: [{ kind: "pack", quantity: 1, unitPrice: 5000 }] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ components: [] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    for (const components of ["x", null, {}, 42]) {
      await expectSaleError(
        { lines: [pack({ components })] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    // Componente malformado: no-objeto, sin recipeId, sin quantity o quantity inválida.
    await expectSaleError(
      { lines: [pack({ components: [42] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ components: [null] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ components: [{}] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ components: [{ quantity: 1 }] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ components: [{ recipeId: receta }] })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    for (const quantity of [0, -1, 1.5, "2"]) {
      await expectSaleError(
        { lines: [pack({ components: [{ recipeId: receta, quantity }] })] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    // Cantidad de packs inválida.
    for (const quantity of [0, -1, 1.5, "2"]) {
      await expectSaleError(
        { lines: [pack({ quantity })] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    // Precio del pack inválido (el negativo usa el mensaje genérico, no el de vianda).
    await expectSaleError(
      { lines: [pack({ unitPrice: -1 })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    for (const unitPrice of ["1000", null, Number.NaN]) {
      await expectSaleError(
        { lines: [pack({ unitPrice })] },
        400,
        INVALID_SALE_LINE_ERROR
      );
    }

    // description no-string y demasiado larga.
    await expectSaleError(
      { lines: [pack({ description: 42 })] },
      400,
      INVALID_SALE_LINE_ERROR
    );
    await expectSaleError(
      { lines: [pack({ description: "d".repeat(201) })] },
      400,
      INVALID_SALE_LINE_ERROR
    );

    // Ningún rechazo escribió nada.
    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);

    // Borde válido: exactamente 200 caracteres (con espacios que se recortan).
    const boundary = await sellPack({
      lines: [pack({ description: "  " + "d".repeat(200) + "  " })],
    });
    expect(boundary.sale.lines[0].description).toBe("d".repeat(200));
    expect(boundary.sale.lines[0].description).toHaveLength(200);

    // description solo espacios => se guarda null.
    const blank = await sellPack({
      lines: [pack({ description: "   " })],
    });
    expect(blank.sale.lines[0].description).toBeNull();
    const blankDb = await linesOfSale(blank.sale.id);
    expect(blankDb[0].description).toBeNull();
  });
});

describe("API de ventas: packs — contabilidad, borde e historial (etapa E6.4)", () => {
  it("mantiene la coherencia contable contra la base y congela el snapshot del pack", async () => {
    const recetaA = await insertRecipeWithLines("Coherencia A", 1, [], 5, 1);
    const recetaB = await insertRecipeWithLines("Coherencia B", 1, [], 5, 1);
    const prodB = await insertProductionDirect({
      recipeId: recetaB,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-02T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 2000,
    });
    await insertProductionDirect({
      recipeId: recetaA,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    // Pack simple: Σ componentes = línea = venta.
    const simple = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 9000,
          components: [
            { recipeId: recetaA, quantity: 2 },
            { recipeId: recetaB, quantity: 1 },
          ],
        },
      ],
    });
    await expectSaleCoherent(simple.sale);

    // Venta mixta: Σ de todas las líneas = cabecera.
    const mixta = await sellPack({
      lines: [
        { kind: "vianda", recipeId: recetaA, quantity: 1, unitPrice: 4000 },
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 6000,
          components: [{ recipeId: recetaB, quantity: 1 }],
        },
      ],
    });
    await expectSaleCoherent(mixta.sale);

    // Snapshot: una producción posterior mucho más cara no altera la venta.
    const cara = await insertProductionDirect({
      recipeId: recetaB,
      portions: 20,
      remainingPortions: 20,
      producedAt: "2026-12-05T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 200000,
      costPerPortion: 10000,
    });

    const detail = await readSaleDetail(simple.sale.id);
    expect(detail.totalCost).toBe(simple.sale.totalCost);
    const componentB = detail.lines[0].components.find(
      (component) => component.recipeId === recetaB
    );
    expect(componentB?.productionId).toBe(prodB);
    expect(componentB?.unitCost).toBe(2000);
    // La producción cara no fue consumida por la venta previa.
    expect((await productionRow(cara))?.remaining_portions).toBe(20);
  });

  it("acepta un pack con precio 0 y vende una variedad de receta inactiva", async () => {
    const recetaPrecio = await insertRecipeWithLines("Pack cortesía", 1, [], 5, 1);
    const prodPrecio = await insertProductionDirect({
      recipeId: recetaPrecio,
      portions: 4,
      remainingPortions: 4,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 4000,
      costPerPortion: 1000,
    });

    const gratis = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 0,
          description: "Cortesía",
          components: [{ recipeId: recetaPrecio, quantity: 1 }],
        },
      ],
    });
    expect(gratis.sale.totalAmount).toBe(0);
    expect(gratis.sale.totalCost).toBe(2000);
    expect(gratis.sale.gain).toBe(-2000);
    expect((await productionRow(prodPrecio))?.remaining_portions).toBe(2);

    // Receta inactiva (active = 0) con stock vigente: no se bloquea la venta.
    const recetaInactiva = await insertRecipeWithLines(
      "Pack receta inactiva",
      1,
      [],
      5,
      0
    );
    const prodInactiva = await insertProductionDirect({
      recipeId: recetaInactiva,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1200,
    });

    const inactiva = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 3000,
          components: [{ recipeId: recetaInactiva, quantity: 1 }],
        },
      ],
    });
    const componente = inactiva.sale.lines[0].components[0];
    expect(componente.recipeId).toBe(recetaInactiva);
    expect(componente.recipeName).toBe("Pack receta inactiva");
    expect(componente.unitCost).toBe(1200);
    expect((await productionRow(prodInactiva))?.remaining_portions).toBe(4);
  });

  it("nunca consume una producción vencida dentro de un pack", async () => {
    const receta = await insertRecipeWithLines("Pack vencida", 1, [], 5, 1);
    const vencida = await insertProductionDirect({
      recipeId: receta,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-10-01T12:00:00.000Z",
      expirationDate: "2020-01-01",
      totalCost: 10000,
      costPerPortion: 2000,
    });

    // Solo hay stock vencido: el pack se rechaza y no se escribe nada.
    const response = await postSale({
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 5000,
          components: [{ recipeId: receta, quantity: 1 }],
        },
      ],
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: receta,
          recipeName: "Pack vencida",
          requested: 1,
          available: 0,
          missing: 1,
        },
      ],
    });
    expect(await countInTable("sales")).toBe(0);
    expect((await productionRow(vencida))?.remaining_portions).toBe(5);

    // Con una producción vigente, el pack consume esa y deja la vencida intacta.
    const vigente = await insertProductionDirect({
      recipeId: receta,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });
    const ok = await sellPack({
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 5000,
          components: [{ recipeId: receta, quantity: 1 }],
        },
      ],
    });
    expect(ok.sale.lines[0].components[0].productionId).toBe(vigente);
    expect((await productionRow(vigente))?.remaining_portions).toBe(0);
    expect((await productionRow(vencida))?.remaining_portions).toBe(5);
  });

  it("expone el pack en el historial y el detalle e interactúa con los filtros de fecha", async () => {
    const recetaA = await insertRecipeWithLines("Historial A", 1, [], 5, 1);
    const recetaB = await insertRecipeWithLines("Historial B", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: recetaA,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });
    await insertProductionDirect({
      recipeId: recetaB,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 20000,
      costPerPortion: 2000,
    });

    const pack = await sellPack({
      soldAt: "2026-12-01T12:00:00.000Z",
      customerName: "Cliente pack",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 8000,
          description: "Pack fecha 1",
          components: [
            { recipeId: recetaA, quantity: 2 },
            { recipeId: recetaB, quantity: 1 },
          ],
        },
      ],
    });

    const mixta = await sellPack({
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: recetaA, quantity: 1, unitPrice: 3000 },
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 6000,
          components: [{ recipeId: recetaB, quantity: 1 }],
        },
      ],
    });

    const history = await listSalesApi();
    expect(history.map((row) => row.id)).toEqual([mixta.sale.id, pack.sale.id]);
    for (const row of history) {
      expect(Object.keys(row).sort()).toEqual([...SALE_LIST_KEYS]);
    }
    const packHistory = history.find((row) => row.id === pack.sale.id);
    expect(packHistory?.linesCount).toBe(1);
    const mixtaHistory = history.find((row) => row.id === mixta.sale.id);
    expect(mixtaHistory?.linesCount).toBe(2);

    // El detalle del pack coincide con la respuesta del alta (description y
    // componentes expresados por pack).
    const detail = await readSaleDetail(pack.sale.id);
    expect(detail).toEqual(pack.sale);
    expect(detail.lines[0].kind).toBe("pack");
    expect(detail.lines[0].description).toBe("Pack fecha 1");
    expect(detail.lines[0].components.map((component) => component.quantity)).toEqual(
      [2, 1]
    );

    // Filtros por día argentino, con ventas de pack.
    const day1 = await listSalesApi("?from=2026-12-01&to=2026-12-01");
    expect(day1.map((row) => row.id)).toEqual([pack.sale.id]);
    const day2 = await listSalesApi("?from=2026-12-02&to=2026-12-02");
    expect(day2.map((row) => row.id)).toEqual([mixta.sale.id]);
    const both = await listSalesApi("?from=2026-12-01&to=2026-12-02");
    expect(both.map((row) => row.id)).toEqual([mixta.sale.id, pack.sale.id]);
  });
});

describe("API de ventas: packs — concurrencia (etapa E6.4)", () => {
  it("dos ventas simultáneas (una con pack) por la última porción dejan a lo sumo un 201", async () => {
    const receta = await insertRecipeWithLines("Pack concurrente", 1, [], 5, 1);
    const prod = await insertProductionDirect({
      recipeId: receta,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const viandaBody = {
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId: receta, quantity: 1, unitPrice: 3000 }],
    };
    const packBody = {
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 5000,
          components: [{ recipeId: receta, quantity: 1 }],
        },
      ],
    };

    // Miniflare puede serializar las escrituras de D1 y no reproducir la carrera
    // real: no se exige un ganador concreto, solo las invariantes.
    const responses = await Promise.all([
      postSale(viandaBody),
      postSale(packBody),
    ]);

    let accepted = 0;

    for (const response of responses) {
      if (response.status === 201) {
        accepted += 1;
        continue;
      }

      expect(response.status).toBe(409);
      const payload = (await response.json()) as { error: string };
      expect([
        INSUFFICIENT_VIANDAS_ERROR,
        SALE_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    expect(accepted).toBeLessThanOrEqual(1);

    const remaining = (await productionRow(prod))?.remaining_portions ?? -1;
    expect(remaining).toBeGreaterThanOrEqual(0);
    expect(remaining).toBe(1 - accepted);
    expect(await countInTable("sales")).toBe(accepted);
  });

  it("una venta con pack y un descarte simultáneos de la misma producción no dejan stock negativo", async () => {
    const receta = await insertRecipeWithLines("Pack vs descarte", 1, [], 5, 1);
    const prod = await insertProductionDirect({
      recipeId: receta,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 1000,
    });

    const packBody = {
      soldAt: "2026-12-02T12:00:00.000Z",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 5000,
          components: [{ recipeId: receta, quantity: 1 }],
        },
      ],
    };
    const discardBody = {
      itemType: "vianda",
      productionId: prod,
      quantity: 1,
      reason: "Roto",
    };

    // Igual que en E6.1: si Miniflare serializa, no hay ganador garantizado.
    const [saleResponse, discardResponse] = await Promise.all([
      postSale(packBody),
      postDiscard(discardBody),
    ]);

    let acceptedSale = 0;
    if (saleResponse.status === 201) {
      acceptedSale = 1;
    } else {
      expect(saleResponse.status).toBe(409);
      const payload = (await saleResponse.json()) as { error: string };
      expect([
        INSUFFICIENT_VIANDAS_ERROR,
        SALE_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    let acceptedDiscard = 0;
    if (discardResponse.status === 201) {
      acceptedDiscard = 1;
    } else {
      expect(discardResponse.status).toBe(409);
      const payload = (await discardResponse.json()) as { error: string };
      expect([
        INSUFFICIENT_DISCARD_STOCK_ERROR,
        DISCARD_STOCK_CHANGED_ERROR,
      ]).toContain(payload.error);
    }

    const remaining = (await productionRow(prod))?.remaining_portions ?? -1;
    expect(remaining).toBeGreaterThanOrEqual(0);
    expect(remaining).toBe(1 - acceptedSale - acceptedDiscard);
    expect(await countInTable("sales")).toBe(acceptedSale);
    expect(await countInTable("discards")).toBe(acceptedDiscard);
  });
});

// ---------------------------------------------------------------------------
// DASHBOARD (E7.2): pruebas del backend de E7.1 (`GET /api/dashboard`).
//
// Contrato probado (leído de `src/server/dashboard.ts`):
// - Período `from`/`to` inclusivo por día argentino. Si falta cualquiera de los
//   dos, ambos toman el defecto "mes actual" (`from` = día 01, `to` = hoy).
// - `from`/`to` inválidos o `from > to` → 400; más de 366 días inclusivos
//   (`daysBetween > 365`) → 400; método distinto de GET → 405.
// - Históricos por snapshot (`sales`, `productions`, `discards`,
//   `ingredient_lots`) y estado actual (`stock`, `alerts`, `counts`).
// ---------------------------------------------------------------------------

const DASHBOARD_METHOD_NOT_ALLOWED_ERROR = "Método no permitido.";
const DASHBOARD_INVALID_FILTER_DATE_ERROR =
  "La fecha del filtro no es válida. Usá el formato AAAA-MM-DD.";
const DASHBOARD_INVALID_DATE_RANGE_ERROR =
  "La fecha desde no puede ser posterior a la fecha hasta.";
const DASHBOARD_RANGE_TOO_LONG_ERROR =
  "El rango no puede superar los 366 días.";

/** Claves de la respuesta, en orden alfabético, para fijar el contrato. */
const DASHBOARD_KEYS = [
  "afterDiscards",
  "alerts",
  "counts",
  "dailySeries",
  "discards",
  "period",
  "production",
  "purchases",
  "sales",
  "stock",
  "topVarieties",
  "varietyCosts",
] as const;

const DASHBOARD_SALES_KEYS = [
  "count",
  "grossProfit",
  "marginPct",
  "totalAmount",
  "totalCost",
  "unitsSold",
] as const;

const DASHBOARD_PRODUCTION_KEYS = ["count", "portions", "totalCost"] as const;

const DASHBOARD_DISCARD_KEYS = [
  "count",
  "discardedViandas",
  "ingredientLoss",
  "totalLoss",
  "viandaLoss",
] as const;

const DASHBOARD_STOCK_KEYS = [
  "inventoryValue",
  "varietiesWithStock",
  "viandasAvailable",
  "viandasValue",
] as const;

const DASHBOARD_ALERTS_KEYS = [
  "expiredViandasWithStock",
  "expiringIngredients",
  "expiringViandas",
  "lowStock",
] as const;

const DASHBOARD_COUNTS_KEYS = [
  "ingredients",
  "lowStockCount",
  "recipes",
] as const;

type DashboardDailyEntry = {
  date: string;
  totalAmount: number;
  totalCost: number;
  gain: number;
  salesCount: number;
};

type DashboardLowStockItem = {
  ingredientId: number;
  name: string;
  availableStock: number;
  minStock: number;
  unit: string;
};

type DashboardExpiringIngredientItem = {
  ingredientId: number;
  name: string;
  lotId: number;
  remainingQuantity: number;
  unit: string;
  expirationDate: string;
};

type DashboardViandaAlertItem = {
  productionId: number;
  recipeId: number;
  recipeName: string;
  remainingPortions: number;
  expirationDate: string;
};

type DashboardApi = {
  period: { from: string; to: string };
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
    lowStock: DashboardLowStockItem[];
    expiringIngredients: DashboardExpiringIngredientItem[];
    expiringViandas: DashboardViandaAlertItem[];
    expiredViandasWithStock: DashboardViandaAlertItem[];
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
  dailySeries: DashboardDailyEntry[];
  counts: { ingredients: number; recipes: number; lowStockCount: number };
};

async function dashboardResponse(query = ""): Promise<Response> {
  return api(`/api/dashboard${query}`);
}

/** Dashboard por API que debe responder 200; devuelve el cuerpo ya tipado. */
async function getDashboard(query = ""): Promise<DashboardApi> {
  const response = await dashboardResponse(query);

  expect(response.status).toBe(200);

  return (await response.json()) as DashboardApi;
}

/** Dashboard que debe fallar con un estado y un mensaje exactos. */
async function expectDashboardError(
  query: string,
  status: number,
  error: string
): Promise<void> {
  const response = await dashboardResponse(query);

  expect(response.status).toBe(status);
  // `toEqual` sobre el cuerpo completo también detecta detalles/SQL filtrados.
  expect(await response.json()).toEqual({ error });
}

/**
 * Días inclusivos de un rango (`YYYY-MM-DD`), calculado con `Date.parse` para no
 * depender del módulo compartido: la prueba contrasta el largo de la serie.
 */
function dashboardRangeDays(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);

  return Math.round((end - start) / 86_400_000) + 1;
}

/** Primer día del mes argentino de `today` (`YYYY-MM-DD`). */
function monthStartOf(today: string): string {
  return `${today.slice(0, 7)}-01`;
}

/** Mes anterior completo, a partir de la fecha argentina de hoy. */
function previousMonthRange(today: string): { start: string; end: string } {
  const end = addDaysToDate(monthStartOf(today), -1);

  return { start: `${end.slice(0, 7)}-01`, end };
}

describe("API de dashboard: contrato de la respuesta (etapa E7.2)", () => {
  it("devuelve los bloques fijados con los históricos del período y el estado actual", async () => {
    const today = todayInArgentina();
    const from = monthStartOf(today);

    const recipeId = await insertRecipeWithLines("Contrato", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: `${today}T10:00:00.000Z`,
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    const created = await sellVianda({
      soldAt: `${today}T12:00:00.000Z`,
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 3000 }],
    });
    expect(created.sale.totalAmount).toBe(6000);

    // Descarte dentro del mismo período: 1 vianda a costo snapshot 1000.
    const productionId = created.sale.lines[0].components[0].productionId;
    await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Roto",
      discardedAt: `${today}T13:00:00.000Z`,
    });

    await createIngredient({
      name: "Harina contrato",
      quantity: 2,
      totalCost: 3000,
      purchaseDate: today,
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    const dashboard = await getDashboard(`?from=${from}&to=${today}`);

    // Claves exactas (en orden alfabético) de la respuesta y de cada bloque.
    expect(Object.keys(dashboard).sort()).toEqual([...DASHBOARD_KEYS]);
    expect(Object.keys(dashboard.sales).sort()).toEqual([
      ...DASHBOARD_SALES_KEYS,
    ]);
    expect(Object.keys(dashboard.production).sort()).toEqual([
      ...DASHBOARD_PRODUCTION_KEYS,
    ]);
    expect(Object.keys(dashboard.discards).sort()).toEqual([
      ...DASHBOARD_DISCARD_KEYS,
    ]);
    expect(Object.keys(dashboard.purchases).sort()).toEqual(["totalCost"]);
    expect(Object.keys(dashboard.stock).sort()).toEqual([...DASHBOARD_STOCK_KEYS]);
    expect(Object.keys(dashboard.alerts).sort()).toEqual([
      ...DASHBOARD_ALERTS_KEYS,
    ]);
    expect(Object.keys(dashboard.counts).sort()).toEqual([
      ...DASHBOARD_COUNTS_KEYS,
    ]);

    expect(dashboard.period).toEqual({ from, to: today });
    expect(dashboard.sales).toEqual({
      count: 1,
      totalAmount: 6000,
      totalCost: 2000,
      grossProfit: 4000,
      marginPct: 66.67,
      unitsSold: 2,
    });
    expect(dashboard.production).toEqual({
      count: 1,
      portions: 5,
      totalCost: 5000,
    });
    expect(dashboard.discards).toEqual({
      count: 1,
      totalLoss: 1000,
      viandaLoss: 1000,
      ingredientLoss: 0,
      discardedViandas: 1,
    });
    expect(dashboard.purchases).toEqual({ totalCost: 3000 });
    expect(dashboard.afterDiscards).toBe(3000);
    expect(dashboard.stock).toEqual({
      viandasAvailable: 2,
      viandasValue: 2000,
      varietiesWithStock: 1,
      inventoryValue: 3000,
    });
    expect(dashboard.alerts).toEqual({
      lowStock: [],
      expiringIngredients: [],
      expiringViandas: [],
      expiredViandasWithStock: [],
    });
    expect(dashboard.topVarieties).toEqual([
      { recipeId, recipeName: "Contrato", unitsSold: 2 },
    ]);
    expect(dashboard.varietyCosts).toEqual([
      { recipeId, recipeName: "Contrato", unitsSold: 2, totalCost: 2000 },
    ]);
    expect(dashboard.counts).toEqual({
      ingredients: 1,
      recipes: 1,
      lowStockCount: 0,
    });

    // Serie diaria: una entrada por día del rango; solo hoy acumula la venta.
    expect(dashboard.dailySeries).toHaveLength(dashboardRangeDays(from, today));
    expect(dashboard.dailySeries[0].date).toBe(from);
    expect(dashboard.dailySeries[dashboard.dailySeries.length - 1]).toEqual({
      date: today,
      totalAmount: 6000,
      totalCost: 2000,
      gain: 4000,
      salesCount: 1,
    });
    if (dashboard.dailySeries.length > 2) {
      expect(dashboard.dailySeries[1]).toEqual({
        date: addDaysToDate(from, 1),
        totalAmount: 0,
        totalCost: 0,
        gain: 0,
        salesCount: 0,
      });
    }
  });
});

describe("API de dashboard: período sin movimientos (etapa E7.2)", () => {
  it("devuelve históricos en cero, margen nulo y la serie diaria completa en cero", async () => {
    const dashboard = await getDashboard("?from=2020-01-01&to=2020-01-03");

    expect(dashboard.period).toEqual({ from: "2020-01-01", to: "2020-01-03" });
    expect(dashboard.sales).toEqual({
      count: 0,
      totalAmount: 0,
      totalCost: 0,
      grossProfit: 0,
      marginPct: null,
      unitsSold: 0,
    });
    expect(dashboard.production).toEqual({
      count: 0,
      portions: 0,
      totalCost: 0,
    });
    expect(dashboard.discards).toEqual({
      count: 0,
      totalLoss: 0,
      viandaLoss: 0,
      ingredientLoss: 0,
      discardedViandas: 0,
    });
    expect(dashboard.purchases).toEqual({ totalCost: 0 });
    expect(dashboard.afterDiscards).toBe(0);
    expect(dashboard.topVarieties).toEqual([]);
    expect(dashboard.varietyCosts).toEqual([]);
    expect(dashboard.dailySeries).toEqual([
      { date: "2020-01-01", totalAmount: 0, totalCost: 0, gain: 0, salesCount: 0 },
      { date: "2020-01-02", totalAmount: 0, totalCost: 0, gain: 0, salesCount: 0 },
      { date: "2020-01-03", totalAmount: 0, totalCost: 0, gain: 0, salesCount: 0 },
    ]);

    // Sin datos, el estado actual también arranca en cero.
    expect(dashboard.stock).toEqual({
      viandasAvailable: 0,
      viandasValue: 0,
      varietiesWithStock: 0,
      inventoryValue: 0,
    });
    expect(dashboard.counts).toEqual({
      ingredients: 0,
      recipes: 0,
      lowStockCount: 0,
    });
  });
});

describe("API de dashboard: período por defecto (etapa E7.2)", () => {
  it("sin parámetros, con from solo o con to solo toma el mes actual argentino completo", async () => {
    const today = todayInArgentina();
    const monthStart = monthStartOf(today);
    const previous = previousMonthRange(today);

    // Movimiento del mes actual.
    const currentRecipe = await insertRecipeWithLines("Actual", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: currentRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: `${today}T12:00:00.000Z`,
      expirationDate: "2099-12-31",
      totalCost: 2500,
      costPerPortion: 500,
    });
    await sellVianda({
      soldAt: `${today}T12:00:00.000Z`,
      lines: [
        { kind: "vianda", recipeId: currentRecipe, quantity: 1, unitPrice: 1000 },
      ],
    });
    await createIngredient({
      name: "Compra actual",
      quantity: 2,
      totalCost: 2000,
      purchaseDate: today,
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    // Movimiento del mes anterior (no debe entrar con el defecto).
    const previousRecipe = await insertRecipeWithLines("Anterior", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: previousRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: `${previous.end}T12:00:00.000Z`,
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });
    await sellVianda({
      soldAt: `${previous.end}T12:00:00.000Z`,
      lines: [
        {
          kind: "vianda",
          recipeId: previousRecipe,
          quantity: 1,
          unitPrice: 4000,
        },
      ],
    });
    await createIngredient({
      name: "Compra anterior",
      quantity: 4,
      totalCost: 4000,
      purchaseDate: previous.start,
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    // Un solo extremo presente: rige el defecto completo (ambos = mes actual).
    for (const query of ["", `?from=${today}`, `?to=${today}`]) {
      const dashboard = await getDashboard(query);

      expect(dashboard.period).toEqual({ from: monthStart, to: today });
      expect(dashboard.sales.count).toBe(1);
      expect(dashboard.sales.totalAmount).toBe(1000);
      expect(dashboard.sales.totalCost).toBe(500);
      expect(dashboard.production).toEqual({
        count: 1,
        portions: 5,
        totalCost: 2500,
      });
      expect(dashboard.purchases.totalCost).toBe(2000);
      expect(dashboard.counts.ingredients).toBe(2);
    }

    // Explícito del mes anterior: solo entra lo de ese mes.
    const previousDashboard = await getDashboard(
      `?from=${previous.start}&to=${previous.end}`
    );

    expect(previousDashboard.sales.count).toBe(1);
    expect(previousDashboard.sales.totalAmount).toBe(4000);
    expect(previousDashboard.sales.totalCost).toBe(1000);
    expect(previousDashboard.production).toEqual({
      count: 1,
      portions: 5,
      totalCost: 5000,
    });
    expect(previousDashboard.purchases.totalCost).toBe(4000);
  });
});

describe("API de dashboard: bordes de día argentino (etapa E7.2)", () => {
  it("asigna ventas y descartes al día argentino correcto y acumula la serie diaria", async () => {
    const recipeId = await insertRecipeWithLines("Borde horario", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    // 2026-12-08T02:30Z = 07/12 23:30 ART.
    await sellVianda({
      soldAt: "2026-12-08T02:30:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 2000 }],
    });
    // 2026-12-09T02:30Z = 08/12 23:30 ART.
    await sellVianda({
      soldAt: "2026-12-09T02:30:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 1500 }],
    });
    // Un descarte también el 07/12 a la noche (hora argentina).
    await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Roto",
      discardedAt: "2026-12-08T02:30:00.000Z",
    });

    const seventh = await getDashboard("?from=2026-12-07&to=2026-12-07");
    expect(seventh.sales).toEqual({
      count: 1,
      totalAmount: 2000,
      totalCost: 1000,
      grossProfit: 1000,
      marginPct: 50,
      unitsSold: 1,
    });
    expect(seventh.discards).toEqual({
      count: 1,
      totalLoss: 1000,
      viandaLoss: 1000,
      ingredientLoss: 0,
      discardedViandas: 1,
    });
    expect(seventh.dailySeries).toEqual([
      {
        date: "2026-12-07",
        totalAmount: 2000,
        totalCost: 1000,
        gain: 1000,
        salesCount: 1,
      },
    ]);

    const eighth = await getDashboard("?from=2026-12-08&to=2026-12-08");
    expect(eighth.sales).toEqual({
      count: 1,
      totalAmount: 3000,
      totalCost: 2000,
      grossProfit: 1000,
      marginPct: 33.33,
      unitsSold: 2,
    });
    expect(eighth.discards.count).toBe(0);
    expect(eighth.dailySeries).toEqual([
      {
        date: "2026-12-08",
        totalAmount: 3000,
        totalCost: 2000,
        gain: 1000,
        salesCount: 1,
      },
    ]);

    const both = await getDashboard("?from=2026-12-07&to=2026-12-08");
    expect(both.sales.count).toBe(2);
    expect(both.dailySeries.map((day) => day.date)).toEqual([
      "2026-12-07",
      "2026-12-08",
    ]);
    expect(both.dailySeries.map((day) => day.totalAmount)).toEqual([2000, 3000]);
  });
});

describe("API de dashboard: validación de rangos (etapa E7.2)", () => {
  it("rechaza fechas inválidas y rangos invertidos", async () => {
    await expectDashboardError(
      "?from=2026-13-01&to=2026-12-31",
      400,
      DASHBOARD_INVALID_FILTER_DATE_ERROR
    );
    await expectDashboardError(
      "?from=ayer&to=2026-12-31",
      400,
      DASHBOARD_INVALID_FILTER_DATE_ERROR
    );
    await expectDashboardError(
      "?from=2026-12-31&to=2026-02-30",
      400,
      DASHBOARD_INVALID_FILTER_DATE_ERROR
    );
    await expectDashboardError(
      "?from=2026-12-10&to=2026-12-01",
      400,
      DASHBOARD_INVALID_DATE_RANGE_ERROR
    );
  });

  it("acepta 366 días inclusivos y rechaza 367", async () => {
    // 2026-01-01 → 2027-01-01 son 365 días de diferencia: 366 inclusivos, el
    // borde exacto que acepta `daysBetween(from, to) > 365`.
    const accepted = await getDashboard("?from=2026-01-01&to=2027-01-01");

    expect(accepted.period).toEqual({
      from: "2026-01-01",
      to: "2027-01-01",
    });
    expect(accepted.dailySeries).toHaveLength(366);

    await expectDashboardError(
      "?from=2026-01-01&to=2027-01-02",
      400,
      DASHBOARD_RANGE_TOO_LONG_ERROR
    );
  });

  it("responde 405 a métodos que no son GET", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const response = await api("/api/dashboard", { method });

      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({
        error: DASHBOARD_METHOD_NOT_ALLOWED_ERROR,
      });
    }
  });
});

describe("API de dashboard: ventas con viandas y packs (etapa E7.2)", () => {
  it("suma los snapshots de las ventas sin contar dos veces los componentes", async () => {
    const milanesa = await insertRecipeWithLines("Milanesa", 1, [], 5, 1);
    const pure = await insertRecipeWithLines("Puré", 1, [], 5, 1);
    const flan = await insertRecipeWithLines("Flan", 1, [], 5, 1);

    await insertProductionDirect({
      recipeId: milanesa,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });
    await insertProductionDirect({
      recipeId: pure,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 25000,
      costPerPortion: 2500,
    });
    await insertProductionDirect({
      recipeId: flan,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 500,
    });

    // Mixta: 2 viandas de milanesa + 2 packs con 1 puré y 2 flanes cada uno.
    const created = await sellPack({
      soldAt: "2026-11-15T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: milanesa, quantity: 2, unitPrice: 3000 },
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 8000,
          description: "Combo",
          components: [
            { recipeId: pure, quantity: 1 },
            { recipeId: flan, quantity: 2 },
          ],
        },
      ],
    });
    expect(created.sale.totalAmount).toBe(22000);
    expect(created.sale.totalCost).toBe(9000);
    await expectSaleCoherent(created.sale);

    const dashboard = await getDashboard("?from=2026-11-01&to=2026-11-30");

    expect(dashboard.sales).toEqual({
      count: 1,
      totalAmount: 22000,
      totalCost: 9000,
      grossProfit: 13000,
      marginPct: 59.09,
      unitsSold: 8,
    });
    expect(dashboard.afterDiscards).toBe(13000);

    // Unidades reconstruidas desde los componentes (porción por vianda/pack).
    const unitsByRecipe = new Map(
      dashboard.topVarieties.map((row) => [row.recipeId, row.unitsSold])
    );
    expect(unitsByRecipe.get(milanesa)).toBe(2);
    expect(unitsByRecipe.get(pure)).toBe(2);
    expect(unitsByRecipe.get(flan)).toBe(4);
    expect(
      dashboard.topVarieties.reduce((total, row) => total + row.unitsSold, 0)
    ).toBe(8);

    // Costos por variedad = Σ `sale_line_components.total_cost` (no se duplica).
    const costByRecipe = new Map(
      dashboard.varietyCosts.map((row) => [row.recipeId, row.totalCost])
    );
    expect(costByRecipe.get(milanesa)).toBe(2000);
    expect(costByRecipe.get(pure)).toBe(5000);
    expect(costByRecipe.get(flan)).toBe(2000);
    expect(
      dashboard.varietyCosts.reduce((total, row) => total + row.totalCost, 0)
    ).toBe(9000);

    // Contraste con el historial: el dashboard refleja la venta guardada.
    const stored = await listSalesApi("?from=2026-11-01&to=2026-11-30");
    expect(stored).toHaveLength(1);
    expect(stored[0].totalAmount).toBe(dashboard.sales.totalAmount);
    expect(stored[0].totalCost).toBe(dashboard.sales.totalCost);
  });
});

describe("API de dashboard: snapshot histórico de ventas (etapa E7.2)", () => {
  it("no recalcula costos ni ganancias cuando después se produce más caro", async () => {
    const octoberRecipe = await insertRecipeWithLines("Octubre", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: octoberRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-10-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 1000,
    });

    const octoberSale = await sellVianda({
      soldAt: "2026-10-05T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: octoberRecipe, quantity: 2, unitPrice: 5000 },
      ],
    });
    expect(octoberSale.sale.totalCost).toBe(2000);

    const before = await getDashboard("?from=2026-10-01&to=2026-10-31");
    expect(before.sales.totalAmount).toBe(10000);
    expect(before.sales.totalCost).toBe(2000);
    expect(before.sales.grossProfit).toBe(8000);

    // Producción y venta posteriores y mucho más caras (otro período).
    const novemberRecipe = await insertRecipeWithLines("Noviembre", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId: novemberRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-11-02T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 40000,
      costPerPortion: 20000,
    });
    const novemberSale = await sellVianda({
      soldAt: "2026-11-05T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: novemberRecipe, quantity: 1, unitPrice: 5000 },
      ],
    });
    expect(novemberSale.sale.totalCost).toBe(20000);

    // Los históricos del período anterior quedan congelados (el stock y las
    // alertas sí son el estado actual y cambian por diseño).
    const after = await getDashboard("?from=2026-10-01&to=2026-10-31");
    expect(after.period).toEqual(before.period);
    expect(after.sales).toEqual(before.sales);
    expect(after.production).toEqual(before.production);
    expect(after.discards).toEqual(before.discards);
    expect(after.purchases).toEqual(before.purchases);
    expect(after.afterDiscards).toBe(before.afterDiscards);
    expect(after.topVarieties).toEqual(before.topVarieties);
    expect(after.varietyCosts).toEqual(before.varietyCosts);
    expect(after.dailySeries).toEqual(before.dailySeries);

    // La venta nueva usa el costo caro y puede dejar ganancia negativa.
    const novemberDashboard = await getDashboard(
      "?from=2026-11-01&to=2026-11-30"
    );
    expect(novemberDashboard.sales.totalCost).toBe(20000);
    expect(novemberDashboard.sales.grossProfit).toBe(-15000);
    expect(novemberDashboard.sales.marginPct).toBe(-300);
    expect(novemberDashboard.production).toEqual({
      count: 1,
      portions: 2,
      totalCost: 40000,
    });
  });
});

describe("API de dashboard: resultado tras descartes (etapa E7.2)", () => {
  it("resta solo las pérdidas del período y no las de fuera del rango", async () => {
    const recipeId = await insertRecipeWithLines("Descartes", 1, [], 5, 1);
    const productionId = await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-10-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    await sellVianda({
      soldAt: "2026-10-05T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 3000 }],
    });

    const ingredientId = await createIngredient({
      name: "Queso descarte",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-10-02",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    const [lot] = await lotsInFifoOrder(ingredientId);

    // Dentro del período: 1 vianda (1000) + 2,5 kg de queso (2500).
    await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Vencido",
      discardedAt: "2026-10-10T12:00:00.000Z",
    });
    await discardIngredient({
      itemType: "ingredient",
      ingredientId,
      lotId: lot.id,
      quantity: 2.5,
      reason: "Roto",
      discardedAt: "2026-10-12T12:00:00.000Z",
    });
    // Fuera del período: no debe sumar a las pérdidas de octubre.
    await discardVianda({
      itemType: "vianda",
      productionId,
      quantity: 1,
      reason: "Roto",
      discardedAt: "2026-09-01T12:00:00.000Z",
    });

    const dashboard = await getDashboard("?from=2026-10-01&to=2026-10-31");

    expect(dashboard.sales).toEqual({
      count: 1,
      totalAmount: 6000,
      totalCost: 2000,
      grossProfit: 4000,
      marginPct: 66.67,
      unitsSold: 2,
    });
    expect(dashboard.discards).toEqual({
      count: 2,
      totalLoss: 3500,
      viandaLoss: 1000,
      ingredientLoss: 2500,
      discardedViandas: 1,
    });
    expect(dashboard.afterDiscards).toBe(500);
  });
});

describe("API de dashboard: compras separadas de la ganancia (etapa E7.2)", () => {
  it("suma las compras del período sin alterar la ganancia ni el resultado tras descartes", async () => {
    const recipeId = await insertRecipeWithLines("Compras", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-10-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });
    await sellVianda({
      soldAt: "2026-10-06T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 3000 }],
    });

    // Compra dentro del período (2 × 2500) y compra fuera (3 × 3000).
    await createIngredient({
      name: "Compra dentro",
      quantity: 2,
      totalCost: 5000,
      purchaseDate: "2026-10-05",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    await createIngredient({
      name: "Compra fuera",
      quantity: 3,
      totalCost: 9000,
      purchaseDate: "2026-09-15",
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    const dashboard = await getDashboard("?from=2026-10-01&to=2026-10-31");

    expect(dashboard.purchases).toEqual({ totalCost: 5000 });
    expect(dashboard.sales.totalAmount).toBe(3000);
    expect(dashboard.sales.totalCost).toBe(1000);
    expect(dashboard.sales.grossProfit).toBe(2000);
    expect(dashboard.afterDiscards).toBe(2000);
  });
});

describe("API de dashboard: top de variedades y costos por variedad (etapa E7.2)", () => {
  it("ordena y limita a cinco, reconstruye unidades y no expone ingreso por variedad", async () => {
    const names = [
      "Variedad uno",
      "Variedad dos",
      "Variedad tres",
      "Variedad cuatro",
      "Variedad cinco",
      "Variedad seis",
    ];
    const portionCosts = [100, 200, 300, 400, 500, 700];
    const recipes: number[] = [];

    for (let index = 0; index < names.length; index += 1) {
      const recipeId = await insertRecipeWithLines(names[index], 1, [], 5, 1);
      recipes.push(recipeId);
      await insertProductionDirect({
        recipeId,
        portions: 10,
        remainingPortions: 10,
        producedAt: "2026-11-01T12:00:00.000Z",
        expirationDate: "2099-12-31",
        totalCost: portionCosts[index] * 10,
        costPerPortion: portionCosts[index],
      });
    }

    // Unidades: 6, 5, 4, 2 y 3 (viandas) + 1 (pack de la variedad seis).
    await sellPack({
      soldAt: "2026-11-20T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: recipes[0], quantity: 6, unitPrice: 1000 },
        { kind: "vianda", recipeId: recipes[1], quantity: 5, unitPrice: 1000 },
        {
          kind: "pack",
          quantity: 2,
          unitPrice: 3000,
          components: [
            { recipeId: recipes[2], quantity: 2 },
            { recipeId: recipes[3], quantity: 1 },
          ],
        },
        { kind: "vianda", recipeId: recipes[4], quantity: 3, unitPrice: 1000 },
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 500,
          components: [{ recipeId: recipes[5], quantity: 1 }],
        },
      ],
    });

    const dashboard = await getDashboard("?from=2026-11-01&to=2026-11-30");

    expect(dashboard.sales.totalAmount).toBe(20500);
    expect(dashboard.sales.totalCost).toBe(5800);
    expect(dashboard.sales.unitsSold).toBe(21);

    // Top por unidades DESC, máximo 5 y solo variedades con unidades > 0.
    expect(dashboard.topVarieties).toHaveLength(5);
    expect(dashboard.topVarieties.map((row) => row.recipeId)).toEqual([
      recipes[0],
      recipes[1],
      recipes[2],
      recipes[4],
      recipes[3],
    ]);
    expect(dashboard.topVarieties.map((row) => row.unitsSold)).toEqual([
      6, 5, 4, 3, 2,
    ]);
    expect(
      dashboard.topVarieties.some((row) => row.recipeId === recipes[5])
    ).toBe(false);
    // Sin ingreso ni margen por variedad: la forma queda fijada.
    expect(Object.keys(dashboard.topVarieties[0]).sort()).toEqual([
      "recipeId",
      "recipeName",
      "unitsSold",
    ]);

    // Costos por variedad = Σ `total_cost` de componentes, DESC y máximo 5.
    expect(dashboard.varietyCosts).toHaveLength(5);
    expect(dashboard.varietyCosts.map((row) => row.recipeId)).toEqual([
      recipes[4],
      recipes[2],
      recipes[1],
      recipes[3],
      recipes[5],
    ]);
    expect(dashboard.varietyCosts.map((row) => row.totalCost)).toEqual([
      1500, 1200, 1000, 800, 700,
    ]);
    expect(Object.keys(dashboard.varietyCosts[0]).sort()).toEqual([
      "recipeId",
      "recipeName",
      "totalCost",
      "unitsSold",
    ]);
    expect(
      dashboard.varietyCosts.some((row) => row.recipeId === recipes[0])
    ).toBe(false);
  });
});

describe("API de dashboard: producción del período (etapa E7.2)", () => {
  it("cuenta producciones y suma porciones y costo por produced_at inclusivo", async () => {
    const recipeId = await insertRecipeWithLines("Producción", 1, [], 5, 1);

    // Borde inferior exacto (01/12 00:00 ART) y borde superior del rango.
    await insertProductionDirect({
      recipeId,
      portions: 4,
      remainingPortions: 4,
      producedAt: "2026-12-01T03:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2000,
      costPerPortion: 500,
    });
    await insertProductionDirect({
      recipeId,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-12-31T23:59:59.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 500,
    });
    // Fuera del rango: un día antes y el 01/01 00:00 ART (borde exclusivo).
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-30T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 9999,
      costPerPortion: 999.9,
    });
    await insertProductionDirect({
      recipeId,
      portions: 7,
      remainingPortions: 7,
      producedAt: "2027-01-01T03:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 7000,
      costPerPortion: 1000,
    });

    const dashboard = await getDashboard("?from=2026-12-01&to=2026-12-31");

    expect(dashboard.production).toEqual({
      count: 2,
      portions: 6,
      totalCost: 3000,
    });
  });
});

describe("API de dashboard: stock y alertas de viandas (etapa E7.2)", () => {
  it("ignora el período y refleja el stock vendible, su valuación y los vencimientos actuales", async () => {
    const today = todayInArgentina();
    const yesterday = addDaysToDate(today, -1);
    const inSevenDays = addDaysToDate(today, 7);
    const inEightDays = addDaysToDate(today, 8);

    const todayRecipe = await insertRecipeWithLines("Vianda hoy", 1, [], 5, 1);
    const sevenRecipe = await insertRecipeWithLines("Vianda siete", 1, [], 5, 1);
    const eightRecipe = await insertRecipeWithLines("Vianda ocho", 1, [], 5, 1);
    const expiredRecipe = await insertRecipeWithLines(
      "Vianda vencida",
      1,
      [],
      5,
      1
    );
    const farRecipe = await insertRecipeWithLines("Vianda lejana", 1, [], 5, 1);

    // Vence hoy: todavía es vendible y entra en "por vencer" (D4).
    const todayProduction = await insertProductionDirect({
      recipeId: todayRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: today,
      totalCost: 1000,
      costPerPortion: 500,
    });
    const sevenProduction = await insertProductionDirect({
      recipeId: sevenRecipe,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: inSevenDays,
      totalCost: 300,
      costPerPortion: 300,
    });
    const eightProduction = await insertProductionDirect({
      recipeId: eightRecipe,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: inEightDays,
      totalCost: 300,
      costPerPortion: 300,
    });
    const expiredProduction = await insertProductionDirect({
      recipeId: expiredRecipe,
      portions: 3,
      remainingPortions: 3,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: yesterday,
      totalCost: 1200,
      costPerPortion: 400,
    });
    await insertProductionDirect({
      recipeId: farRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-01-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 5000,
      costPerPortion: 1000,
    });

    await createIngredient({
      name: "Inventario vigente",
      quantity: 2,
      totalCost: 2000,
      purchaseDate: "2026-01-01",
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    // Período histórico viejo: los bloques actuales no dependen de él.
    const dashboard = await getDashboard("?from=2020-01-01&to=2020-01-02");

    expect(dashboard.stock).toEqual({
      viandasAvailable: 9,
      viandasValue: 6600,
      varietiesWithStock: 4,
      inventoryValue: 2000,
    });
    expect(dashboard.alerts.expiringViandas.map((row) => row.productionId)).toEqual(
      [todayProduction, sevenProduction]
    );
    expect(
      dashboard.alerts.expiringViandas.map((row) => row.expirationDate)
    ).toEqual([today, inSevenDays]);
    expect(dashboard.alerts.expiredViandasWithStock).toEqual([
      {
        productionId: expiredProduction,
        recipeId: expiredRecipe,
        recipeName: "Vianda vencida",
        remainingPortions: 3,
        expirationDate: yesterday,
      },
    ]);
    expect(dashboard.alerts.lowStock).toEqual([]);
    expect(dashboard.alerts.expiringIngredients).toEqual([]);
    expect(dashboard.counts).toEqual({
      ingredients: 1,
      recipes: 5,
      lowStockCount: 0,
    });
    // La vianda que vence en 8 días no está "por vencer" ni vencida.
    expect(eightProduction).toBeGreaterThan(0);
    expect(
      dashboard.alerts.expiringViandas.some(
        (row) => row.productionId === eightProduction
      )
    ).toBe(false);
    expect(
      dashboard.alerts.expiredViandasWithStock.some(
        (row) => row.productionId === eightProduction
      )
    ).toBe(false);
  });
});

describe("API de dashboard: stock bajo y por vencer de ingredientes (etapa E7.2)", () => {
  it("aplica los bordes de stock bajo, vencidos, inactivos y la ventana de 7 días", async () => {
    const today = todayInArgentina();
    const yesterday = addDaysToDate(today, -1);
    const inSevenDays = addDaysToDate(today, 7);
    const inEightDays = addDaysToDate(today, 8);

    // Disponible == mínimo: cuenta como stock bajo.
    const atLimit = await createIngredient({
      name: "Aceite justo",
      quantity: 2,
      totalCost: 2000,
      purchaseDate: "2026-01-01",
      expirationDate: "2099-12-31",
      minStock: 2,
    });
    // 10 kg vencidos + 3 kg vigentes: el disponible (3) es el que se compara.
    const withExpired = await createIngredient({
      name: "Arroz con vencido",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-01-01",
      expirationDate: yesterday,
      minStock: 5,
    });
    await addPurchase(withExpired, {
      quantity: 3,
      totalCost: 3000,
      purchaseDate: "2026-01-02",
      expirationDate: "2099-12-31",
    });
    // Inactivo con bajo stock: no cuenta para la alerta pero sí para el total.
    const inactive = await createIngredient({
      name: "Café inactivo",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-01-01",
      expirationDate: "2099-12-31",
      minStock: 5,
    });
    await deactivateIngredient(inactive);

    const expiring7 = await createIngredient({
      name: "Dulce por vencer",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-01-01",
      expirationDate: inSevenDays,
      minStock: 0,
    });
    await createIngredient({
      name: "Especias fuera",
      quantity: 10,
      totalCost: 10000,
      purchaseDate: "2026-01-01",
      expirationDate: inEightDays,
      minStock: 0,
    });
    const expiresToday = await createIngredient({
      name: "Fideos hoy",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-01-01",
      expirationDate: today,
      minStock: 0,
    });

    const dashboard = await getDashboard("?from=2020-01-01&to=2020-01-02");

    expect(dashboard.alerts.lowStock).toEqual([
      {
        ingredientId: atLimit,
        name: "Aceite justo",
        availableStock: 2,
        minStock: 2,
        unit: "kg",
      },
      {
        ingredientId: withExpired,
        name: "Arroz con vencido",
        availableStock: 3,
        minStock: 5,
        unit: "kg",
      },
    ]);
    expect(dashboard.counts.lowStockCount).toBe(2);
    expect(dashboard.counts.ingredients).toBe(6);
    expect(dashboard.counts.recipes).toBe(0);

    // Hoy y hoy + 7 entran; hoy + 8 no. El lote vencido no está "por vencer".
    expect(
      dashboard.alerts.expiringIngredients.map((row) => row.ingredientId)
    ).toEqual([expiresToday, expiring7]);
    expect(
      dashboard.alerts.expiringIngredients.map((row) => row.expirationDate)
    ).toEqual([today, inSevenDays]);
    expect(
      dashboard.alerts.expiringIngredients.map((row) => row.remainingQuantity)
    ).toEqual([1, 10]);

    // Valor de inventario: incluye vencidos e inactivos (definición vigente).
    expect(dashboard.stock).toEqual({
      viandasAvailable: 0,
      viandasValue: 0,
      varietiesWithStock: 0,
      inventoryValue: 37000,
    });
    expect(dashboard.alerts.expiringViandas).toEqual([]);
    expect(dashboard.alerts.expiredViandasWithStock).toEqual([]);
  });
});

describe("API de dashboard: serie diaria (etapa E7.2)", () => {
  it("incluye todos los días del rango con ganancia cero en los días sin ventas", async () => {
    const recipeId = await insertRecipeWithLines("Serie", 1, [], 5, 1);
    await insertProductionDirect({
      recipeId,
      portions: 10,
      remainingPortions: 10,
      producedAt: "2026-11-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 10000,
      costPerPortion: 1000,
    });

    await sellVianda({
      soldAt: "2026-11-10T15:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 1, unitPrice: 4000 }],
    });
    await sellVianda({
      soldAt: "2026-11-12T15:00:00.000Z",
      lines: [{ kind: "vianda", recipeId, quantity: 2, unitPrice: 2500 }],
    });

    const dashboard = await getDashboard("?from=2026-11-10&to=2026-11-12");

    expect(dashboard.dailySeries).toEqual([
      {
        date: "2026-11-10",
        totalAmount: 4000,
        totalCost: 1000,
        gain: 3000,
        salesCount: 1,
      },
      {
        date: "2026-11-11",
        totalAmount: 0,
        totalCost: 0,
        gain: 0,
        salesCount: 0,
      },
      {
        date: "2026-11-12",
        totalAmount: 5000,
        totalCost: 2000,
        gain: 3000,
        salesCount: 1,
      },
    ]);
    expect(dashboard.sales).toEqual({
      count: 2,
      totalAmount: 9000,
      totalCost: 3000,
      grossProfit: 6000,
      marginPct: 66.67,
      unitsSold: 3,
    });
  });
});

// ===========================================================================
// E8.1.2 — Autenticación: correcciones de cierre (QA)
//
// Cubre las correcciones del backend de auth: consumo atómico del token de
// reset, login acotado antes de PBKDF2, lector de cuerpo limitado a 16 KiB,
// enlace de recupero por fragmento y validación de `APP_BASE_URL`.
//
// Los mensajes se copian LITERALMENTE de `src/server/auth.ts`: no se exportan y
// son parte del contrato visible para la persona usuaria, así que si cambian el
// test debe fallar.
// ===========================================================================

/** Mismo valor que inyecta `vitest.config.mts` (`miniflare.bindings`). */
const AUTH_TEST_INVITE_CODE = "test-invite-code-e812";
const AUTH_INVALID_BODY_MESSAGE = "Revisá los datos enviados.";
const AUTH_BODY_TOO_LARGE_MESSAGE = "La solicitud es demasiado grande.";
const AUTH_INVALID_CREDENTIALS_MESSAGE = "Email o contraseña inválidos.";
const AUTH_INVALID_RESET_LINK_MESSAGE =
  "El enlace no es válido o ya expiró. Pedí uno nuevo.";
const AUTH_PASSWORD_UPDATED_MESSAGE = "Contraseña actualizada. Iniciá sesión.";
const AUTH_SESSION_REQUIRED_MESSAGE =
  "No hay sesión iniciada. Iniciá sesión para continuar.";

/** POST público a `/api/auth/*`: sin cookie (las rutas probadas son públicas). */
async function postAuth(path: string, body: unknown): Promise<Response> {
  return postAuthRaw(path, JSON.stringify(body));
}

/** POST público con el cuerpo tal cual (para probar JSON inválido o enorme). */
async function postAuthRaw(path: string, body: string): Promise<Response> {
  return apiWithoutSession(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

type RegisteredTestUser = { id: number; email: string; cookie: string };

/** Extrae `viandas_session=<token>` del `Set-Cookie` de una respuesta. */
function sessionCookieFrom(response: Response): string {
  const setCookie = response.headers.get("Set-Cookie") ?? "";
  const match = /(?:^|;\s*)viandas_session=([^;]*)/.exec(setCookie);

  expect(match?.[1], "la respuesta debe traer la cookie de sesión").toBeTruthy();

  return `viandas_session=${match?.[1] ?? ""}`;
}

/**
 * Alta real por `POST /api/auth/register` (camino público, código de invitación
 * del binding de tests). Devuelve el id del usuario y su cookie de sesión.
 */
async function registerUser(
  email: string,
  password: string,
  businessName = "Negocio de prueba auth"
): Promise<RegisteredTestUser> {
  const response = await postAuth("/api/auth/register", {
    email,
    password,
    businessName,
    inviteCode: AUTH_TEST_INVITE_CODE,
  });

  expect(response.status, `registro de ${email}`).toBe(201);

  const body = (await response.json()) as { user: { id: number } };

  return {
    id: body.user.id,
    email,
    cookie: sessionCookieFrom(response),
  };
}

/** Inserta un reset con el SHA-256 del token, igual que `requestPasswordReset`. */
async function seedPasswordReset(
  userId: number,
  token: string,
  options: { expiresAt?: string; usedAt?: string | null } = {}
): Promise<string> {
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const expiresAt =
    options.expiresAt ??
    new Date(now.getTime() + 60 * 60 * 1000).toISOString();

  await env.viandas_pro_db
    .prepare(
      `INSERT INTO password_resets (user_id, token_hash, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(userId, tokenHash, now.toISOString(), expiresAt, options.usedAt ?? null)
    .run();

  return tokenHash;
}

type PasswordResetRow = {
  id: number;
  user_id: number;
  used_at: string | null;
  expires_at: string;
};

async function readPasswordReset(
  token: string
): Promise<PasswordResetRow | null> {
  return env.viandas_pro_db
    .prepare(
      "SELECT id, user_id, used_at, expires_at FROM password_resets WHERE token_hash = ?"
    )
    .bind(await sha256Hex(token))
    .first<PasswordResetRow>();
}

/** Filas del token y cuántas quedaron usadas (invariante del consumo único). */
async function countPasswordResetUsage(
  token: string
): Promise<{ total: number; used: number }> {
  const row = await env.viandas_pro_db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN used_at IS NOT NULL THEN 1 ELSE 0 END) AS used
         FROM password_resets
        WHERE token_hash = ?`
    )
    .bind(await sha256Hex(token))
    .first<{ total: number; used: number | null }>();

  return { total: row?.total ?? 0, used: row?.used ?? 0 };
}

async function loginRequest(
  email: unknown,
  password: unknown
): Promise<Response> {
  return postAuth("/api/auth/login", { email, password });
}

async function resetRequest(
  token: unknown,
  newPassword: unknown
): Promise<Response> {
  return postAuth("/api/auth/password/reset", { token, newPassword });
}

describe("API de auth: consumo atómico del reset de contraseña (E8.1.2)", () => {
  it("un token usado por dos POST simultáneos se consume una sola vez", async () => {
    const user = await registerUser("reset-concurrente@viandas.test", "inicial-123");
    const token = "reset-token-concurrente-e812";

    await seedPasswordReset(user.id, token);

    const passwordA = "reset-concurrente-aaa";
    const passwordB = "reset-concurrente-bbb";

    // Dos resets en paralelo con el mismo token y contraseñas nuevas distintas.
    // Si Miniflare serializa las requests, el orden no está garantizado: por eso
    // el test NO exige un ganador fijo, solo que haya EXACTAMENTE uno.
    const [first, second] = await Promise.all([
      resetRequest(token, passwordA),
      resetRequest(token, passwordB),
    ]);

    const responses = [first, second];
    const statuses = responses.map((response) => response.status).sort();

    expect(statuses).toEqual([200, 400]);

    const winnerIndex = responses.findIndex((response) => response.status === 200);
    const loserIndex = winnerIndex === 0 ? 1 : 0;

    expect(await responses[winnerIndex].json()).toEqual({
      message: AUTH_PASSWORD_UPDATED_MESSAGE,
    });
    expect(await responses[loserIndex].json()).toEqual({
      error: AUTH_INVALID_RESET_LINK_MESSAGE,
    });

    // La contraseña vigente es la del ganador; la del perdedor nunca se aplicó.
    const winningPassword = winnerIndex === 0 ? passwordA : passwordB;
    const losingPassword = winnerIndex === 0 ? passwordB : passwordA;

    const winningLogin = await loginRequest(user.email, winningPassword);
    expect(winningLogin.status).toBe(200);

    const losingLogin = await loginRequest(user.email, losingPassword);
    expect(losingLogin.status).toBe(401);
    expect(await losingLogin.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });

    // El token quedó usado una sola vez en la base.
    const row = await readPasswordReset(token);
    expect(row?.used_at).not.toBeNull();
    expect(row?.user_id).toBe(user.id);

    const usage = await countPasswordResetUsage(token);
    expect(usage).toEqual({ total: 1, used: 1 });
  });

  it("reutilizar un token ya consumido responde 400 y no cambia la contraseña", async () => {
    const user = await registerUser("reset-secuencial@viandas.test", "inicial-123");
    const token = "reset-token-secuencial-e812";

    await seedPasswordReset(user.id, token);

    const firstReset = await resetRequest(token, "primer-reset-123");
    expect(firstReset.status).toBe(200);

    const rowAfterFirst = await readPasswordReset(token);
    expect(rowAfterFirst?.used_at).not.toBeNull();

    const secondReset = await resetRequest(token, "segundo-reset-456");
    expect(secondReset.status).toBe(400);
    expect(await secondReset.json()).toEqual({
      error: AUTH_INVALID_RESET_LINK_MESSAGE,
    });

    // El intento repetido no reescribe la marca de uso ni la contraseña.
    const rowAfterSecond = await readPasswordReset(token);
    expect(rowAfterSecond?.used_at).toBe(rowAfterFirst?.used_at);
    expect(await countPasswordResetUsage(token)).toEqual({ total: 1, used: 1 });

    // La contraseña vigente sigue siendo la del primer reset.
    expect((await loginRequest(user.email, "primer-reset-123")).status).toBe(200);
    expect((await loginRequest(user.email, "segundo-reset-456")).status).toBe(401);

    // El reset revoca las sesiones abiertas: la cookie del registro ya no sirve.
    const meWithOldCookie = await apiWithCookie(user.cookie, "/api/auth/me");
    expect(meWithOldCookie.status).toBe(401);
    expect(await meWithOldCookie.json()).toEqual({
      error: AUTH_SESSION_REQUIRED_MESSAGE,
    });
  });
});

describe("API de auth: login acotado antes de PBKDF2 (E8.1.2)", () => {
  it("responde 401 genérico (nunca 500) con email o password fuera de rango", async () => {
    const user = await registerUser("login-limites@viandas.test", "clave-correcta-1");

    // 201 caracteres: por encima del máximo de 200 de la API, corta antes de
    // derivar el hash.
    const longPassword = await loginRequest(user.email, "a".repeat(201));
    expect(longPassword.status).toBe(401);
    expect(await longPassword.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });

    // 200 es el máximo válido: se procesa y falla por credencial, no por forma.
    const maxPassword = await loginRequest(user.email, "a".repeat(200));
    expect(maxPassword.status).toBe(401);
    expect(await maxPassword.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });

    const shortPassword = await loginRequest(user.email, "corta");
    expect(shortPassword.status).toBe(401);

    // 250 + "@b.com" = 256 caracteres: supera el tope de 254 del email.
    const longEmail = await loginRequest(
      `${"a".repeat(250)}@b.com`,
      "clave-correcta-1"
    );
    expect(longEmail.status).toBe(401);
    expect(await longEmail.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });

    // Los rechazos no tocaron la cuenta: la credencial correcta sigue entrando.
    const okLogin = await loginRequest(user.email, "clave-correcta-1");
    expect(okLogin.status).toBe(200);
  });

  it("responde 401 genérico ante tipos no-string, sin 500", async () => {
    const user = await registerUser("login-tipos@viandas.test", "clave-correcta-2");

    const cases: Array<[unknown, unknown]> = [
      [user.email, 12345678],
      [user.email, { password: "clave-correcta-2" }],
      [user.email, ["clave-correcta-2"]],
      [user.email, null],
      [user.email, true],
      [123, "clave-correcta-2"],
      [{ email: user.email }, "clave-correcta-2"],
      [null, "clave-correcta-2"],
    ];

    for (const [email, password] of cases) {
      const response = await loginRequest(email, password);

      expect(
        response.status,
        `login con email=${JSON.stringify(email)} password=${JSON.stringify(
          password
        )}`
      ).toBe(401);
      expect(await response.json()).toEqual({
        error: AUTH_INVALID_CREDENTIALS_MESSAGE,
      });
    }
  });

  it("una contraseña de longitud válida pero errónea sigue dando el 401 genérico", async () => {
    const user = await registerUser("login-erronea@viandas.test", "clave-correcta-3");

    const wrongPassword = await loginRequest(user.email, "otra-clave-99");
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });

    // Email inexistente: mismo mensaje y estado, sin 500 ni filtración.
    const unknownEmail = await loginRequest("no-existe@viandas.test", "otra-clave-99");
    expect(unknownEmail.status).toBe(401);
    expect(await unknownEmail.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });
  });
});

describe("API de auth: cuerpo acotado a 16 KiB (E8.1.2)", () => {
  it("rechaza con 413 y el mensaje fijado un cuerpo mayor a 16 KiB", async () => {
    // ~17 KiB de relleno en un único campo: el tope se aplica al leer el cuerpo,
    // antes de parsear JSON y de validar campos.
    const huge = "a".repeat(17 * 1024);

    const login = await postAuth("/api/auth/login", {
      email: "a@b.com",
      password: huge,
    });
    expect(login.status).toBe(413);
    expect(await login.json()).toEqual({ error: AUTH_BODY_TOO_LARGE_MESSAGE });

    const register = await postAuth("/api/auth/register", {
      email: "a@b.com",
      password: "clave-correcta-4",
      businessName: huge,
      inviteCode: AUTH_TEST_INVITE_CODE,
    });
    expect(register.status).toBe(413);
    expect(await register.json()).toEqual({ error: AUTH_BODY_TOO_LARGE_MESSAGE });

    const request = await postAuth("/api/auth/password/request", {
      email: `${huge}@b.com`,
    });
    expect(request.status).toBe(413);
    expect(await request.json()).toEqual({ error: AUTH_BODY_TOO_LARGE_MESSAGE });

    const reset = await postAuth("/api/auth/password/reset", {
      token: "token-cuerpo-grande",
      newPassword: huge,
    });
    expect(reset.status).toBe(413);
    expect(await reset.json()).toEqual({ error: AUTH_BODY_TOO_LARGE_MESSAGE });

    // Nada se escribió: el token de reset inventado no existe y no hay usuarios
    // nuevos (solo la sesión de prueba del `beforeEach`).
    expect(await countPasswordResetUsage("token-cuerpo-grande")).toEqual({
      total: 0,
      used: 0,
    });
  });

  it("mantiene el 400 de JSON inválido chico y no corta un cuerpo válido normal", async () => {
    const user = await registerUser("cuerpo@viandas.test", "clave-correcta-5");

    const malformed = await postAuthRaw("/api/auth/login", "{no es json");
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: AUTH_INVALID_BODY_MESSAGE });

    // Válido como JSON pero no un objeto: mismo 400 del contrato previo.
    for (const raw of ["", "null", "[]", '"texto"', "42"]) {
      const response = await postAuthRaw("/api/auth/login", raw);
      expect(response.status, `cuerpo ${JSON.stringify(raw)}`).toBe(400);
      expect(await response.json()).toEqual({ error: AUTH_INVALID_BODY_MESSAGE });
    }

    const okLogin = await loginRequest(user.email, "clave-correcta-5");
    expect(okLogin.status).toBe(200);

    // Justo debajo del tope: el cuerpo NO se corta (401 por credencial, no 413).
    // 16245 bytes < 16384 con este email.
    const nearLimit = await loginRequest(user.email, "a".repeat(16_200));
    expect(nearLimit.status).toBe(401);
    expect(await nearLimit.json()).toEqual({
      error: AUTH_INVALID_CREDENTIALS_MESSAGE,
    });
  });
});

describe("auth: enlace de recupero y base del enlace (E8.1.2)", () => {
  it("buildPasswordResetLink pone el token en el fragmento y nunca en la query", () => {
    const link = buildPasswordResetLink("https://viandas.test", "token-abc");

    expect(link).toBe("https://viandas.test/reset-password#token=token-abc");
    expect(link).not.toContain("?token=");

    const url = new URL(link);
    expect(url.pathname).toBe("/reset-password");
    expect(url.search).toBe("");
    expect(url.hash).toBe("#token=token-abc");

    // Barras finales y espacios externos se normalizan para no duplicar "/".
    expect(buildPasswordResetLink("https://viandas.test///", "t")).toBe(
      "https://viandas.test/reset-password#token=t"
    );
    expect(buildPasswordResetLink("  https://viandas.test/  ", "t")).toBe(
      "https://viandas.test/reset-password#token=t"
    );

    // El token se codifica como componente del fragmento (no rompe la URL).
    const encoded = buildPasswordResetLink("https://viandas.test", "a b&c=d#e");
    expect(encoded).toBe(
      "https://viandas.test/reset-password#token=a%20b%26c%3Dd%23e"
    );
    expect(new URL(encoded).search).toBe("");
    expect(new URL(encoded).hash).toBe("#token=a%20b%26c%3Dd%23e");
  });

  it("isValidAppBaseUrl acepta HTTPS y localhost/127.0.0.1 HTTP, y rechaza el resto", () => {
    const valid = [
      "https://viandas.test",
      "https://app.viandas.test/panel",
      "HTTPS://VIANDAS.TEST",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "  https://viandas.test  ",
    ];

    for (const value of valid) {
      expect(isValidAppBaseUrl(value), `debería aceptar ${JSON.stringify(value)}`).toBe(
        true
      );
    }

    const invalid = [
      // HTTP solo se admite para localhost/127.0.0.1.
      "http://viandas.test",
      "http://192.168.0.10:5173",
      "http://127.0.0.2:5173",
      // Protocolos no HTTP(S), esquemas raros y texto que no es URL.
      "ftp://viandas.test",
      "javascript:alert(1)",
      "localhost:5173",
      "viandas.test",
      "",
      "   ",
      "https://",
    ];

    for (const value of invalid) {
      expect(
        isValidAppBaseUrl(value),
        `debería rechazar ${JSON.stringify(value)}`
      ).toBe(false);
    }
  });
});

// ===========================================================================
// E8.1.2 — Correcciones M1/M2 y tests mínimos M4 del review de seguridad
//
// Fija con la API real (SELF.fetch) el gating de sesión, la guarda CSRF, el
// registro por invitación y la renovación deslizante que reemite `Set-Cookie`.
// La base del enlace (M2) se cubre con los helpers exportados de
// `src/server/mailer.ts` y, por integración, con el 200 genérico de
// `password/request` en un entorno SIN `APP_BASE_URL` ni Resend.
// ===========================================================================

const AUTH_REGISTRATION_CLOSED_MESSAGE =
  "El registro está cerrado por invitación.";
const AUTH_DUPLICATE_EMAIL_MESSAGE = "Ya existe una cuenta con ese email.";
const AUTH_CSRF_ERROR_MESSAGE = "La solicitud no es válida.";
const AUTH_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Inserta una sesión adicional del usuario fixture con el token indicado y un
 * `expires_at` cercano (por defecto +2 días, por debajo del umbral de 15 días de
 * la renovación deslizante). El test conoce el token en claro; en DB queda solo
 * su SHA-256, igual que `createSessionForUser`.
 */
async function seedNearExpirySession(
  token: string,
  daysFromNow = 2
): Promise<string> {
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + daysFromNow * AUTH_DAY_MS
  ).toISOString();
  const tokenHash = await sha256Hex(token);

  await env.viandas_pro_db
    .prepare(
      `INSERT INTO sessions (user_id, token_hash, created_at, expires_at)
       SELECT id, ?, ?, ? FROM users WHERE email = ?`
    )
    .bind(tokenHash, now.toISOString(), expiresAt, TEST_USER_EMAIL)
    .run();

  return expiresAt;
}

async function readSessionByToken(token: string): Promise<{
  id: number;
  expires_at: string;
  revoked_at: string | null;
} | null> {
  return env.viandas_pro_db
    .prepare(
      "SELECT id, expires_at, revoked_at FROM sessions WHERE token_hash = ?"
    )
    .bind(await sha256Hex(token))
    .first<{ id: number; expires_at: string; revoked_at: string | null }>();
}

/**
 * Verifica que la respuesta reemitió la cookie de sesión con el MISMO token y
 * los atributos exactos de `buildSessionCookie`, y devuelve el token emitido.
 */
function expectRenewedSessionCookie(response: Response, token: string): void {
  const setCookie = response.headers.get("Set-Cookie");

  expect(
    setCookie,
    "la renovación deslizante debe reemitir Set-Cookie"
  ).not.toBeNull();

  const value = setCookie ?? "";
  const match = /(?:^|;\s*)viandas_session=([^;]+)/.exec(value);

  expect(match?.[1]).toBe(token);
  expect(value).toContain("HttpOnly");
  expect(value).toContain("Secure");
  expect(value).toContain("SameSite=Lax");
  expect(value).toContain("Path=/");
  expect(value).toContain("Max-Age=2592000");
}

/** La sesión quedó extendida ~30 días desde la renovación (y más que antes). */
async function expectSessionExtended(
  token: string,
  previousExpiresAt: string
): Promise<void> {
  const row = await readSessionByToken(token);

  expect(row, "la sesión renovada debe seguir existiendo").not.toBeNull();
  expect(row?.revoked_at).toBeNull();

  const expiresAt = new Date(row?.expires_at ?? "").getTime();
  const now = Date.now();

  expect(expiresAt).toBeGreaterThan(now + 29 * AUTH_DAY_MS);
  expect(expiresAt).toBeLessThanOrEqual(now + 31 * AUTH_DAY_MS);
  expect(expiresAt).toBeGreaterThan(new Date(previousExpiresAt).getTime());
}

describe("API de auth: gating de sesión y CSRF (M4, E8.1.2)", () => {
  it("sin cookie, todas las rutas de negocio responden 401 de sesión", async () => {
    const businessRoutes: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/ingredients" },
      { method: "POST", path: "/api/productions" },
      { method: "GET", path: "/api/sales" },
      { method: "GET", path: "/api/sales/1" },
      { method: "GET", path: "/api/dashboard" },
    ];

    for (const route of businessRoutes) {
      const response = await apiWithoutSession(route.path, {
        method: route.method,
      });

      expect(
        response.status,
        `${route.method} ${route.path} sin sesión`
      ).toBe(401);
      expect(await response.json()).toEqual({
        error: AUTH_SESSION_REQUIRED_MESSAGE,
      });
    }
  });

  it("una ruta pública de auth responde su 401 de credenciales, no el de gating", async () => {
    const response = await postAuth("/api/auth/login", {
      email: "sin-cuenta@viandas.test",
      password: "clave-invalida-1",
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: string };

    expect(body).toEqual({ error: AUTH_INVALID_CREDENTIALS_MESSAGE });
    expect(body.error).not.toBe(AUTH_SESSION_REQUIRED_MESSAGE);
  });

  it("una mutación con cookie y Content-Type no-JSON responde 403 sin escribir", async () => {
    // Cuerpo JSON-válido pero enviado como text/plain: el navegador sí puede
    // mandarlo cross-site, por eso la guarda CSRF lo corta ANTES del handler.
    const payload = {
      name: "Ingrediente CSRF",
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
    };

    const blocked = await apiWithCookie(TEST_SESSION_COOKIE, "/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify(payload),
    });

    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: AUTH_CSRF_ERROR_MESSAGE });
    expect(await countInTable("ingredients")).toBe(0);
    expect(await countInTable("ingredient_lots")).toBe(0);

    // La MISMA mutación con JSON y la misma cookie sigue su flujo normal.
    const accepted = await api("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    expect(accepted.status).toBe(201);
    expect(await countInTable("ingredients")).toBe(1);
  });
});

describe("API de auth: registro por invitación (M4, E8.1.2)", () => {
  it("rechaza con 403 un código de invitación erróneo o ausente sin crear cuenta", async () => {
    const wrong = await postAuth("/api/auth/register", {
      email: "invitado@viandas.test",
      password: "clave-valida-1",
      businessName: "Negocio invitado",
      inviteCode: "codigo-incorrecto",
    });

    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({
      error: AUTH_REGISTRATION_CLOSED_MESSAGE,
    });

    const missing = await postAuth("/api/auth/register", {
      email: "invitado@viandas.test",
      password: "clave-valida-1",
      businessName: "Negocio invitado",
    });

    expect(missing.status).toBe(403);
    expect(await missing.json()).toEqual({
      error: AUTH_REGISTRATION_CLOSED_MESSAGE,
    });

    // Solo queda el usuario fixture del `beforeEach`: el 403 no escribió nada.
    expect(await countInTable("users")).toBe(1);
    expect(await countInTable("businesses")).toBe(1);
  });

  it("rechaza con 409 un email duplicado aunque cambie mayúsculas y espacios", async () => {
    const user = await registerUser(
      "duplicado-auth@viandas.test",
      "clave-valida-2"
    );

    const duplicate = await postAuth("/api/auth/register", {
      email: "  Duplicado-Auth@Viandas.Test  ",
      password: "otra-clave-3",
      businessName: "Otro negocio",
      inviteCode: AUTH_TEST_INVITE_CODE,
    });

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      error: AUTH_DUPLICATE_EMAIL_MESSAGE,
    });

    // Fixture + usuario registrado: el duplicado no creó nada.
    expect(await countInTable("users")).toBe(2);
    expect(await countInTable("businesses")).toBe(2);

    // La credencial original sigue funcionando; la del intento duplicado no.
    expect((await loginRequest(user.email, "clave-valida-2")).status).toBe(200);
    expect((await loginRequest(user.email, "otra-clave-3")).status).toBe(401);
  });
});

describe("API de auth: renovación deslizante reemite la cookie (M1, E8.1.2)", () => {
  it("GET /api/auth/me con sesión por vencer reemite la cookie y extiende la sesión", async () => {
    const token = "test-session-renew-me-e812";
    const previousExpiresAt = await seedNearExpirySession(token, 2);

    const response = await apiWithCookie(
      `viandas_session=${token}`,
      "/api/auth/me"
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      user: { email: TEST_USER_EMAIL },
    });

    expectRenewedSessionCookie(response, token);
    await expectSessionExtended(token, previousExpiresAt);
  });

  it("una ruta de negocio con sesión por vencer también reemite la cookie (router)", async () => {
    const token = "test-session-renew-business-e812";
    const previousExpiresAt = await seedNearExpirySession(token, 2);

    const response = await apiWithCookie(
      `viandas_session=${token}`,
      "/api/ingredients"
    );

    expect(response.status).toBe(200);
    expect(Array.isArray(await response.json())).toBe(true);

    // La reemisión de negocio la aplica `applyRenewedCookie` en el router.
    expectRenewedSessionCookie(response, token);
    await expectSessionExtended(token, previousExpiresAt);
  });

  it("una sesión normal (+30 días) NO reemite Set-Cookie ni se extiende", async () => {
    const before = await readSessionByToken(TEST_SESSION_TOKEN);

    expect(before).not.toBeNull();

    const me = await api("/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.headers.get("Set-Cookie")).toBeNull();

    const ingredients = await api("/api/ingredients");
    expect(ingredients.status).toBe(200);
    expect(ingredients.headers.get("Set-Cookie")).toBeNull();

    const after = await readSessionByToken(TEST_SESSION_TOKEN);
    expect(after?.expires_at).toBe(before?.expires_at);
    expect(after?.revoked_at).toBeNull();
  });
});

describe("auth: base del enlace fail-closed (M2, E8.1.2)", () => {
  it("isValidAppBaseUrl rechaza URLs con credenciales embebidas", () => {
    const withCredentials = [
      "https://user:pass@viandas.test",
      "https://user@viandas.test",
      "https://:pass@viandas.test",
      "https://user:pass@app.viandas.test/panel",
      "http://user:pass@localhost:5173",
      // Credenciales codificadas también cuentan: el parser las decodifica.
      "https://us%65r:pa%73s@viandas.test",
    ];

    for (const value of withCredentials) {
      expect(
        isValidAppBaseUrl(value),
        `debería rechazar credenciales embebidas en ${JSON.stringify(value)}`
      ).toBe(false);
    }

    // Control: la misma URL sin credenciales sí es válida.
    expect(isValidAppBaseUrl("https://viandas.test")).toBe(true);
  });

  it("isResendConfigured exige las dos variables presentes y no vacías", () => {
    expect(isResendConfigured({})).toBe(false);
    expect(isResendConfigured({ RESEND_API_KEY: "re_clave" })).toBe(false);
    expect(
      isResendConfigured({ RESEND_FROM_EMAIL: "no-reply@viandas.test" })
    ).toBe(false);
    expect(
      isResendConfigured({
        RESEND_API_KEY: "   ",
        RESEND_FROM_EMAIL: "no-reply@viandas.test",
      })
    ).toBe(false);
    expect(
      isResendConfigured({
        RESEND_API_KEY: "re_clave",
        RESEND_FROM_EMAIL: "   ",
      })
    ).toBe(false);
    expect(
      isResendConfigured({
        RESEND_API_KEY: "re_clave",
        RESEND_FROM_EMAIL: "no-reply@viandas.test",
      })
    ).toBe(true);
  });

  it("password/request sin APP_BASE_URL ni Resend mantiene el 200 genérico", async () => {
    // El entorno de tests no trae `APP_BASE_URL` ni credenciales de Resend:
    // `resolveAppBaseUrl` cae al origen del request (solo dev/test) y el mailer
    // es no-op. La respuesta es la misma exista o no el email.
    const existing = await postAuth("/api/auth/password/request", {
      email: TEST_USER_EMAIL,
    });

    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({
      message:
        "Si el email existe, te enviamos un enlace para restablecer tu contraseña.",
    });

    const unknown = await postAuth("/api/auth/password/request", {
      email: "no-existe@viandas.test",
    });

    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({
      message:
        "Si el email existe, te enviamos un enlace para restablecer tu contraseña.",
    });
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: ingredientes y compras
// ---------------------------------------------------------------------------
//
// Cada `it` arma un segundo tenant (usuario + negocio + sesión B) por SQL
// directo y verifica contra HTTP y contra la base que A y B no se filtran datos.
// El fixture principal (A) lo sigue creando el `beforeEach` global.

const TEST_B_USER_EMAIL = "sesion-b-e813@viandas.test";
const TEST_B_SESSION_TOKEN = "test-session-token-b-e813";
const TEST_B_SESSION_COOKIE = `viandas_session=${TEST_B_SESSION_TOKEN}`;

const TEST_NO_BUSINESS_EMAIL = "sin-negocio-e813@viandas.test";
const TEST_NO_BUSINESS_TOKEN = "test-session-token-sin-negocio-e813";
const TEST_NO_BUSINESS_COOKIE = `viandas_session=${TEST_NO_BUSINESS_TOKEN}`;

/**
 * Crea un segundo tenant completo por SQL directo, sin tocar el fixture
 * principal. Devuelve el id de su negocio y la cookie de su sesión.
 */
async function seedSecondBusiness(): Promise<{
  businessId: number;
  cookie: string;
}> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + TEST_SESSION_TTL_MS).toISOString();
  const tokenHash = await sha256Hex(TEST_B_SESSION_TOKEN);

  await env.viandas_pro_db.batch([
    env.viandas_pro_db
      .prepare(
        "INSERT INTO users (email, password_hash, password_salt, last_login_at) VALUES (?, ?, ?, ?)"
      )
      .bind(TEST_B_USER_EMAIL, "hash-b-e813", "sal-b-e813", nowIso),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO businesses (owner_user_id, name) SELECT id, ? FROM users WHERE email = ?"
      )
      .bind("Negocio B", TEST_B_USER_EMAIL),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO sessions (user_id, token_hash, created_at, expires_at) SELECT id, ?, ?, ? FROM users WHERE email = ?"
      )
      .bind(tokenHash, nowIso, expiresAt, TEST_B_USER_EMAIL),
  ]);

  const business = await env.viandas_pro_db
    .prepare(
      "SELECT id FROM businesses WHERE owner_user_id = (SELECT id FROM users WHERE email = ?)"
    )
    .bind(TEST_B_USER_EMAIL)
    .first<{ id: number }>();

  return {
    businessId: Number(business?.id ?? 0),
    cookie: TEST_B_SESSION_COOKIE,
  };
}

/** Crea un usuario + sesión vigente SIN negocio (caso 403 de E8.1.3). */
async function seedSessionWithoutBusiness(): Promise<string> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + TEST_SESSION_TTL_MS).toISOString();
  const tokenHash = await sha256Hex(TEST_NO_BUSINESS_TOKEN);

  await env.viandas_pro_db.batch([
    env.viandas_pro_db
      .prepare(
        "INSERT INTO users (email, password_hash, password_salt, last_login_at) VALUES (?, ?, ?, ?)"
      )
      .bind(TEST_NO_BUSINESS_EMAIL, "hash-nb-e813", "sal-nb-e813", nowIso),
    env.viandas_pro_db
      .prepare(
        "INSERT INTO sessions (user_id, token_hash, created_at, expires_at) SELECT id, ?, ?, ? FROM users WHERE email = ?"
      )
      .bind(tokenHash, nowIso, expiresAt, TEST_NO_BUSINESS_EMAIL),
  ]);

  return TEST_NO_BUSINESS_COOKIE;
}

/** Alta de ingrediente con la cookie indicada; exige 201 y devuelve el id. */
async function createIngredientAs(
  cookie: string,
  overrides: Record<string, unknown> = {}
): Promise<number> {
  const response = await apiWithCookie(cookie, "/api/ingredients", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ingredientBody(overrides)),
  });

  expect(response.status).toBe(201);
  const body = (await response.json()) as { id: number };
  return body.id;
}

/** Listado de ingredientes con la cookie indicada. */
async function listIngredientsAs(cookie: string): Promise<IngredientApi[]> {
  const response = await apiWithCookie(cookie, "/api/ingredients");

  expect(response.status).toBe(200);
  return (await response.json()) as IngredientApi[];
}

async function readIngredientBusinessId(id: number): Promise<number | null> {
  const row = await env.viandas_pro_db
    .prepare("SELECT business_id FROM ingredients WHERE id = ?")
    .bind(id)
    .first<{ business_id: number | null }>();

  return row?.business_id ?? null;
}

async function readLatestLotBusinessId(
  ingredientId: number
): Promise<number | null> {
  const row = await env.viandas_pro_db
    .prepare(
      "SELECT business_id FROM ingredient_lots WHERE ingredient_id = ? ORDER BY id DESC LIMIT 1"
    )
    .bind(ingredientId)
    .first<{ business_id: number | null }>();

  return row?.business_id ?? null;
}

type IngredientDbSnapshot = {
  name: string;
  category: string;
  unit: string;
  minStock: number;
  active: number;
  businessId: number | null;
};

async function readIngredientSnapshot(
  id: number
): Promise<IngredientDbSnapshot | null> {
  const row = await env.viandas_pro_db
    .prepare(
      "SELECT name, category, unit, min_stock AS minStock, active, business_id AS businessId FROM ingredients WHERE id = ?"
    )
    .bind(id)
    .first<IngredientDbSnapshot>();

  return row ?? null;
}

describe("API de ingredientes y compras: aislamiento entre negocios (E8.1.3)", () => {
  it("GET /api/ingredients de A no incluye el ingrediente de B y viceversa", async () => {
    const b = await seedSecondBusiness();

    const aId = await createIngredient({ name: "Ingrediente de A" });
    const bId = await createIngredientAs(b.cookie, {
      name: "Ingrediente de B",
    });

    const listA = await listIngredientsE2();
    const listB = await listIngredientsAs(b.cookie);

    expect(listA.map((ingredient) => ingredient.id)).toEqual([aId]);
    expect(listB.map((ingredient) => ingredient.id)).toEqual([bId]);
  });

  it("GET /api/purchases de A no incluye las compras de B ni siquiera con ?ingredientId= de B", async () => {
    const b = await seedSecondBusiness();

    const aId = await createIngredient({ name: "Ingrediente de A" });
    const bId = await createIngredientAs(b.cookie, {
      name: "Ingrediente de B",
    });

    const purchasesA = await api("/api/purchases");
    expect(purchasesA.status).toBe(200);
    const bodyA = (await purchasesA.json()) as PurchaseApi[];

    expect(bodyA).toHaveLength(1);
    expect(bodyA[0].ingredientId).toBe(aId);

    // Filtrar por el id de B con sesión de A no expone datos ajenos: lista vacía.
    const filterB = await api(`/api/purchases?ingredientId=${bId}`);
    expect(filterB.status).toBe(200);
    expect(await filterB.json()).toEqual([]);

    // Control: B sí ve su propia compra.
    const purchasesB = await apiWithCookie(b.cookie, "/api/purchases");
    expect(purchasesB.status).toBe(200);
    const bodyB = (await purchasesB.json()) as PurchaseApi[];

    expect(bodyB).toHaveLength(1);
    expect(bodyB[0].ingredientId).toBe(bId);
  });

  it("A y B pueden crear un ingrediente con el mismo nombre; el 409 es solo dentro del negocio", async () => {
    const b = await seedSecondBusiness();
    const name = "Pollo homónimo";

    const aId = await createIngredient({ name });
    const bId = await createIngredientAs(b.cookie, { name });

    expect(bId).not.toBe(aId);

    const duplicateInA = await api("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ingredientBody({ name })),
    });
    expect(duplicateInA.status).toBe(409);
    expect(await duplicateInA.json()).toEqual({ error: DUPLICATE_ERROR });

    const duplicateInB = await apiWithCookie(b.cookie, "/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ingredientBody({ name })),
    });
    expect(duplicateInB.status).toBe(409);
    expect(await duplicateInB.json()).toEqual({ error: DUPLICATE_ERROR });
  });

  it("PUT del ingrediente de B con sesión de A responde 404 y no toca la fila de B", async () => {
    const b = await seedSecondBusiness();
    const bId = await createIngredientAs(b.cookie, {
      name: "Solo en B",
      category: "Carnes",
      unit: "kg",
    });

    const before = await readIngredientSnapshot(bId);
    const countBefore = await countInTable("ingredients");

    const response = await api(`/api/ingredients/${bId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        ingredientBody({
          name: "Hackeado",
          category: "Otras",
          unit: "g",
          minStock: 99,
        })
      ),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "El ingrediente no existe.",
    });

    // La fila de B queda idéntica (nombre, unidad, categoría, stock, estado y
    // pertenencia) y no se creó ni borró ninguna otra.
    expect(before).not.toBeNull();
    expect(before?.businessId).toBe(b.businessId);
    expect(await readIngredientSnapshot(bId)).toEqual(before);
    expect(await countInTable("ingredients")).toBe(countBefore);
  });

  it("DELETE del ingrediente de B con sesión de A responde 404 y no lo borra ni lo desactiva", async () => {
    const b = await seedSecondBusiness();
    const bId = await createIngredientAs(b.cookie, { name: "Solo en B" });

    const before = await readIngredientSnapshot(bId);
    const countBefore = await countInTable("ingredients");

    const response = await api(`/api/ingredients/${bId}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "El ingrediente no existe.",
    });

    expect(before?.active).toBe(1);
    expect(await readIngredientSnapshot(bId)).toEqual(before);
    expect(await countInTable("ingredients")).toBe(countBefore);
  });

  it("no existe ruta de detalle GET por id: responde 405 sin exponer el ingrediente ajeno", async () => {
    const b = await seedSecondBusiness();
    const bId = await createIngredientAs(b.cookie, { name: "Solo en B" });

    const response = await api(`/api/ingredients/${bId}`);

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
  });

  it("POST /api/ingredients (compra sobre existente) con un ingrediente de B y sesión de A responde 404 sin crear lote", async () => {
    const b = await seedSecondBusiness();
    const bId = await createIngredientAs(b.cookie, { name: "Solo en B" });

    const lotsBefore = await countInTable("ingredient_lots");
    const ingredientsBefore = await countInTable("ingredients");

    const response = await api("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ingredientId: bId,
        quantity: 5,
        totalCost: 45000,
        purchaseDate: "2026-12-02",
      }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "El ingrediente no existe.",
    });
    expect(await countInTable("ingredient_lots")).toBe(lotsBefore);
    expect(await countInTable("ingredients")).toBe(ingredientsBefore);
  });

  it("POST /api/purchases no es la ruta de compra (GET-only): responde 405 y no escribe", async () => {
    const b = await seedSecondBusiness();
    const bId = await createIngredientAs(b.cookie, { name: "Solo en B" });

    const lotsBefore = await countInTable("ingredient_lots");

    const response = await api("/api/purchases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ingredientId: bId,
        quantity: 5,
        totalCost: 45000,
        purchaseDate: "2026-12-02",
      }),
    });

    expect(response.status).toBe(405);
    expect(await response.json()).toEqual({ error: "Método no permitido." });
    expect(await countInTable("ingredient_lots")).toBe(lotsBefore);
  });

  it("las filas creadas por API (ingrediente y lote) nacen con el business_id de la sesión", async () => {
    const b = await seedSecondBusiness();

    const aId = await createIngredient({ name: "Ingrediente de A" });
    const bId = await createIngredientAs(b.cookie, {
      name: "Ingrediente de B",
    });

    expect(await readIngredientBusinessId(aId)).toBe(TEST_BUSINESS_ID);
    expect(await readLatestLotBusinessId(aId)).toBe(TEST_BUSINESS_ID);
    expect(await readIngredientBusinessId(bId)).toBe(b.businessId);
    expect(await readLatestLotBusinessId(bId)).toBe(b.businessId);
  });

  it("un businessId/business_id falso en el body es ignorado: la fila nace en el negocio de la sesión", async () => {
    const b = await seedSecondBusiness();

    const spoofed = await api("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        ingredientBody({
          name: "Ingrediente spoof",
          businessId: b.businessId,
          business_id: b.businessId,
        })
      ),
    });

    expect(spoofed.status).toBe(201);
    const spoofedBody = (await spoofed.json()) as { id: number };

    // La fila y su lote nacen en el negocio de la sesión (A), no en el del body.
    expect(await readIngredientBusinessId(spoofedBody.id)).toBe(
      TEST_BUSINESS_ID
    );
    expect(await readLatestLotBusinessId(spoofedBody.id)).toBe(
      TEST_BUSINESS_ID
    );

    // Y no aparece en el negocio señalado por el body.
    const listB = await listIngredientsAs(b.cookie);
    expect(listB.map((ingredient) => ingredient.id)).not.toContain(
      spoofedBody.id
    );
  });

  it("desactivar el ingrediente de B no afecta al homónimo de A, que sigue visible y usable", async () => {
    const b = await seedSecondBusiness();
    const name = "Pollo cruzado";

    const aId = await createIngredient({ name });
    const bId = await createIngredientAs(b.cookie, { name });

    // El ingrediente de B tiene el lote del alta, así que la baja es lógica.
    const deactivated = await apiWithCookie(
      b.cookie,
      `/api/ingredients/${bId}`,
      { method: "DELETE" }
    );
    expect(deactivated.status).toBe(200);
    expect(await deactivated.json()).toMatchObject({ deactivated: true });

    const listB = await listIngredientsAs(b.cookie);
    expect(listB.find((ingredient) => ingredient.id === bId)?.active).toBe(
      false
    );

    // El homónimo de A sigue activo y visible para A, y B no se filtra.
    const listA = await listIngredientsE2();
    expect(listA.find((ingredient) => ingredient.id === aId)?.active).toBe(
      true
    );
    expect(listA.map((ingredient) => ingredient.id)).not.toContain(bId);

    // A puede seguir comprándolo: el inactivo de B no lo bloquea.
    const purchase = await api("/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ingredientId: aId,
        quantity: 3,
        totalCost: 15000,
        purchaseDate: "2026-12-03",
      }),
    });
    expect(purchase.status).toBe(201);
  });

  it("una sesión válida sin negocio responde 403 en rutas de negocio y no escribe", async () => {
    const cookie = await seedSessionWithoutBusiness();

    const get = await apiWithCookie(cookie, "/api/ingredients");
    expect(get.status).toBe(403);
    expect(await get.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    const purchases = await apiWithCookie(cookie, "/api/purchases");
    expect(purchases.status).toBe(403);
    expect(await purchases.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    const post = await apiWithCookie(cookie, "/api/ingredients", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ingredientBody()),
    });
    expect(post.status).toBe(403);
    expect(await post.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    expect(await countInTable("ingredients")).toBe(0);
    expect(await countInTable("ingredient_lots")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: recetas
// ---------------------------------------------------------------------------
//
// Reutiliza la infraestructura del bloque de ingredientes (arriba):
// `seedSecondBusiness()` arma el tenant B por SQL y `createIngredientAs()` /
// `listIngredientsAs()` permiten sembrar datos de B. Acá se agregan los
// helpers de recetas y se verifica contra HTTP y contra la base.

/** Body mínimo de alta/edición de receta con una sola línea. */
function recipeBody(
  name: string,
  ingredientId: number,
  quantity = 1,
  portions = 1
): Record<string, unknown> {
  return {
    name,
    portions,
    ingredients: [{ ingredientId, quantity }],
  };
}

/** Alta de receta con la cookie indicada; exige 201 y devuelve el id. */
async function createRecipeAs(
  cookie: string,
  body: Record<string, unknown>
): Promise<number> {
  const response = await apiWithCookie(cookie, "/api/recipes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  expect(response.status).toBe(201);
  return ((await response.json()) as { id: number }).id;
}

async function listRecipesAs(cookie: string): Promise<RecipeListItemApi[]> {
  const response = await apiWithCookie(cookie, "/api/recipes");

  expect(response.status).toBe(200);
  return (await response.json()) as RecipeListItemApi[];
}

async function getRecipeAs(
  cookie: string,
  id: number
): Promise<Response> {
  return apiWithCookie(cookie, `/api/recipes/${id}`);
}

async function putRecipeAs(
  cookie: string,
  id: number,
  body: unknown
): Promise<Response> {
  return apiWithCookie(cookie, `/api/recipes/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

type RecipeDbSnapshot = {
  name: string;
  portions: number;
  active: number;
  defaultShelfLifeDays: number;
  businessId: number | null;
};

async function readRecipeSnapshot(
  id: number
): Promise<RecipeDbSnapshot | null> {
  const row = await env.viandas_pro_db
    .prepare(
      `SELECT name, portions, active,
              default_shelf_life_days AS defaultShelfLifeDays,
              business_id AS businessId
         FROM recipes WHERE id = ?`
    )
    .bind(id)
    .first<RecipeDbSnapshot>();

  return row ?? null;
}

/** `business_id` de cada línea de la receta, en orden de id. */
async function readRecipeLineBusinessIds(
  recipeId: number
): Promise<Array<number | null>> {
  const result = await env.viandas_pro_db
    .prepare(
      "SELECT business_id FROM recipe_ingredients WHERE recipe_id = ? ORDER BY id ASC"
    )
    .bind(recipeId)
    .all<{ business_id: number | null }>();

  return result.results.map((row) => row.business_id);
}

const MISSING_RECIPE_INGREDIENT_ERROR = "Uno de los ingredientes no existe.";

describe("API de recetas: aislamiento entre negocios (E8.1.3)", () => {
  it("GET /api/recipes de A no incluye las recetas de B y los costos no se contaminan con lotes ajenos", async () => {
    const b = await seedSecondBusiness();

    // Homonimia de ingrediente a propósito: A caro-barato distinto para que un
    // cruce de lotes se note en el costo.
    const aIngredient = await createIngredient({
      name: "Pollo costos",
      quantity: 10,
      unit: "kg",
      totalCost: 80000, // 8000 $/kg
    });
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Pollo costos",
      quantity: 10,
      unit: "kg",
      totalCost: 8000000, // 800000 $/kg
    });

    const aRecipe = await createRecipe("Receta costos", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta costos", bIngredient, 1, 1)
    );

    const listA = await listRecipes();
    const listB = await listRecipesAs(b.cookie);

    expect(listA.map((recipe) => recipe.id)).toEqual([aRecipe]);
    expect(listB.map((recipe) => recipe.id)).toEqual([bRecipe]);

    // A costea solo con su lote (8000), nunca con el lote caro de B.
    expect(listA[0].totalCost).toBe(8000);
    expect(listA[0].costPerPortion).toBe(8000);
    // B costea solo con el suyo (800000 $/kg × 1 kg).
    expect(listB[0].totalCost).toBe(800000);

    // El detalle de B leído por B tampoco ve el lote barato de A.
    const detailB = await getRecipeAs(b.cookie, bRecipe);
    expect(detailB.status).toBe(200);
    expect(((await detailB.json()) as RecipeDetailApi).totalCost).toBe(800000);
  });

  it("GET /api/recipes/:id de B con sesión de A responde 404 y la receta de B queda intacta", async () => {
    const b = await seedSecondBusiness();
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta de B", bIngredient, 1, 3)
    );

    const before = await readRecipeSnapshot(bRecipe);

    const response = await api(`/api/recipes/${bRecipe}`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_RECIPE_ERROR });

    // La fila de B queda idéntica y B sigue viendo su receta.
    expect(before).not.toBeNull();
    expect(before?.businessId).toBe(b.businessId);
    expect(await readRecipeSnapshot(bRecipe)).toEqual(before);
    expect((await getRecipeAs(b.cookie, bRecipe)).status).toBe(200);
  });

  it("A y B pueden tener una receta con el mismo nombre; el 409 es solo dentro del negocio", async () => {
    const b = await seedSecondBusiness();
    const name = "Guiso homónimo";
    const aIngredient = await createIngredient({ name: "Ingrediente A" });
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });

    const aRecipe = await createRecipe(name, 4, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody(name, bIngredient, 1, 4)
    );

    expect(bRecipe).not.toBe(aRecipe);

    // El duplicado dentro de B da 409. (El duplicado dentro de A ya está
    // cubierto por los tests E3 preexistentes; no se duplica acá.)
    const duplicateInB = await apiWithCookie(b.cookie, "/api/recipes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(recipeBody(name, bIngredient, 1, 4)),
    });

    expect(duplicateInB.status).toBe(409);
    expect(await duplicateInB.json()).toEqual({
      error: RECIPE_DUPLICATE_NAME_ERROR,
    });
  });

  it("crear una receta en A con un ingrediente de B responde 400 sin crear cabecera ni líneas", async () => {
    const b = await seedSecondBusiness();
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente de B",
    });

    const recipesBefore = await countInTable("recipes");
    const linesBefore = await countInTable("recipe_ingredients");

    const response = await api("/api/recipes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(recipeBody("Receta cruzada", bIngredient)),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: MISSING_RECIPE_INGREDIENT_ERROR,
    });
    expect(await countInTable("recipes")).toBe(recipesBefore);
    expect(await countInTable("recipe_ingredients")).toBe(linesBefore);
  });

  it("PUT completo de la receta de B con sesión de A responde 404 y no la modifica", async () => {
    const b = await seedSecondBusiness();
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });
    const bIngredient2 = await createIngredientAs(b.cookie, {
      name: "Ingrediente B dos",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta de B", bIngredient, 1, 2)
    );

    const before = await readRecipeSnapshot(bRecipe);
    const linesBefore = await readRecipeLineBusinessIds(bRecipe);

    const response = await putRecipeAs(TEST_SESSION_COOKIE, bRecipe, {
      name: "Hackeada",
      portions: 9,
      ingredients: [{ ingredientId: bIngredient2, quantity: 5 }],
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_RECIPE_ERROR });

    // Nombre, porciones, estado y líneas de B intactos.
    expect(await readRecipeSnapshot(bRecipe)).toEqual(before);
    expect(await readRecipeLineBusinessIds(bRecipe)).toEqual(linesBefore);
  });

  it("DELETE de la receta de B con sesión de A responde 404 y no la desactiva", async () => {
    const b = await seedSecondBusiness();
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta de B", bIngredient)
    );

    const before = await readRecipeSnapshot(bRecipe);
    expect(before?.active).toBe(1);

    const response = await api(`/api/recipes/${bRecipe}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_RECIPE_ERROR });
    expect(await readRecipeSnapshot(bRecipe)).toEqual(before);
  });

  it("reactivar la receta de B con sesión de A responde 404 y la deja inactiva", async () => {
    const b = await seedSecondBusiness();
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta de B", bIngredient)
    );

    // B la desactiva con su propia sesión.
    const deactivated = await apiWithCookie(
      b.cookie,
      `/api/recipes/${bRecipe}`,
      { method: "DELETE" }
    );
    expect(deactivated.status).toBe(200);
    expect((await readRecipeSnapshot(bRecipe))?.active).toBe(0);

    const response = await putRecipeAs(TEST_SESSION_COOKIE, bRecipe, {
      active: true,
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_RECIPE_ERROR });
    expect((await readRecipeSnapshot(bRecipe))?.active).toBe(0);

    // Control: B sí puede reactivarla.
    const reactivated = await putRecipeAs(b.cookie, bRecipe, { active: true });
    expect(reactivated.status).toBe(200);
    expect((await readRecipeSnapshot(bRecipe))?.active).toBe(1);
  });

  it("las recetas y líneas creadas por API nacen con el business_id de la sesión", async () => {
    const b = await seedSecondBusiness();
    const aIngredient = await createIngredient({ name: "Ingrediente A" });
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B",
    });

    const aRecipe = await createRecipe("Receta A", 2, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta B", bIngredient, 1, 2)
    );

    expect((await readRecipeSnapshot(aRecipe))?.businessId).toBe(
      TEST_BUSINESS_ID
    );
    expect(await readRecipeLineBusinessIds(aRecipe)).toEqual([
      TEST_BUSINESS_ID,
    ]);
    expect((await readRecipeSnapshot(bRecipe))?.businessId).toBe(b.businessId);
    expect(await readRecipeLineBusinessIds(bRecipe)).toEqual([b.businessId]);
  });

  it("un businessId/business_id falso en el body es ignorado: la receta nace en el negocio de la sesión", async () => {
    const b = await seedSecondBusiness();
    const aIngredient = await createIngredient({ name: "Ingrediente A" });

    const spoofed = await api("/api/recipes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...recipeBody("Receta spoof", aIngredient),
        businessId: b.businessId,
        business_id: b.businessId,
      }),
    });

    expect(spoofed.status).toBe(201);
    const spoofId = ((await spoofed.json()) as { id: number }).id;

    // La cabecera y sus líneas nacen en A, no en el negocio del body.
    expect((await readRecipeSnapshot(spoofId))?.businessId).toBe(
      TEST_BUSINESS_ID
    );
    expect(await readRecipeLineBusinessIds(spoofId)).toEqual([
      TEST_BUSINESS_ID,
    ]);

    // Y no aparece para B.
    const listB = await listRecipesAs(b.cookie);
    expect(listB.map((recipe) => recipe.id)).not.toContain(spoofId);
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: producción y viandas
// ---------------------------------------------------------------------------
//
// Reutiliza la infraestructura de los bloques de ingredientes/recetas:
// `seedSecondBusiness()` arma el tenant B por SQL, `createIngredientAs()` /
// `createRecipeAs()` siembran datos de B con su cookie y `insertProductionDirect()`
// estampa el `business_id` indicado (por defecto el del negocio A). Cada prueba
// verifica contra HTTP y contra la base.

/** Producción de una sesión explícita: exige 201 y devuelve el cuerpo tipado. */
async function produceAs(
  cookie: string,
  body: Record<string, unknown>
): Promise<ProductionApi> {
  const response = await apiWithCookie(cookie, "/api/productions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  expect(response.status).toBe(201);

  return (await response.json()) as ProductionApi;
}

/** POST a /api/productions con una sesión explícita (para casos de error). */
async function postProductionAs(
  cookie: string,
  body: unknown
): Promise<Response> {
  return apiWithCookie(cookie, "/api/productions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function listProductionsAs(
  cookie: string
): Promise<ProductionListApi[]> {
  const response = await apiWithCookie(cookie, "/api/productions");

  expect(response.status).toBe(200);
  return (await response.json()) as ProductionListApi[];
}

async function listViandasExtendedAs(
  cookie: string
): Promise<ViandaWithExpiredApi[]> {
  const response = await apiWithCookie(
    cookie,
    "/api/viandas?includeExpired=true"
  );

  expect(response.status).toBe(200);
  return (await response.json()) as ViandaWithExpiredApi[];
}

async function readProductionBusinessId(id: number): Promise<number | null> {
  const row = await env.viandas_pro_db
    .prepare("SELECT business_id FROM productions WHERE id = ?")
    .bind(id)
    .first<{ business_id: number | null }>();

  return row?.business_id ?? null;
}

/** `business_id` de cada item de una producción, en orden de id. */
async function readProductionItemBusinessIds(
  productionId: number
): Promise<Array<number | null>> {
  const { results } = await env.viandas_pro_db
    .prepare(
      "SELECT business_id FROM production_items WHERE production_id = ? ORDER BY id ASC"
    )
    .bind(productionId)
    .all<{ business_id: number | null }>();

  return results.map((row) => row.business_id);
}

/** `remaining_quantity` de los lotes de un ingrediente en orden FIFO. */
async function lotRemainings(ingredientId: number): Promise<number[]> {
  const lots = await lotsInFifoOrder(ingredientId);
  return lots.map((lot) => lot.remaining_quantity);
}

describe("API de producción y viandas: aislamiento entre negocios (E8.1.3)", () => {
  it("producir en A con una receta de B responde 404 y no crea producción, items ni toca lotes", async () => {
    const b = await seedSecondBusiness();

    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente de B para producción",
      quantity: 10,
      unit: "kg",
      totalCost: 50000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta de B para producción", bIngredient, 1, 1)
    );

    const productionsBefore = await countInTable("productions");
    const itemsBefore = await countInTable("production_items");
    const bLotsBefore = await lotRemainings(bIngredient);

    // La sesión de A no puede resolver la receta de B: cae en "no existe".
    const response = await postProduction({
      recipeId: bRecipe,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_RECIPE_ERROR });

    // Nada se escribió en ningún negocio y el lote de B queda intacto.
    expect(await countInTable("productions")).toBe(productionsBefore);
    expect(await countInTable("production_items")).toBe(itemsBefore);
    expect(await lotRemainings(bIngredient)).toEqual(bLotsBefore);

    // Control: la receta de B sigue existiendo y siendo visible para B.
    expect((await getRecipeAs(b.cookie, bRecipe)).status).toBe(200);
  });

  it("producir en A consume solo lotes de A y costea con sus costos, no con el homónimo de B", async () => {
    const b = await seedSecondBusiness();
    const sharedName = "Pollo FIFO cruzado";

    // Homonimia de ingrediente a propósito, con costos muy distintos para que
    // un cruce de lotes se note en el snapshot de costo.
    const aIngredient = await createIngredient({
      name: sharedName,
      quantity: 10,
      unit: "kg",
      totalCost: 100000, // 10000 $/kg
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bIngredient = await createIngredientAs(b.cookie, {
      name: sharedName,
      quantity: 10,
      unit: "kg",
      totalCost: 20000, // 2000 $/kg
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });

    const aRecipe = await createRecipe("Receta FIFO cruzada", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);

    const bLotIdsBefore = (await lotsInFifoOrder(bIngredient)).map(
      (lot) => lot.id
    );
    const bLotsBefore = await lotRemainings(bIngredient);

    const created = await produce({
      recipeId: aRecipe,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    // El costo snapshot sale solo del lote de A (1 kg × 10000), nunca de B.
    expect(created.production.totalCost).toBe(10000);
    expect(created.production.costPerPortion).toBe(10000);

    // Se consumió 1 kg del lote de A; el lote de B queda idéntico.
    expect(await lotRemainings(aIngredient)).toEqual([9]);
    expect((await lotsInFifoOrder(bIngredient)).map((lot) => lot.id)).toEqual(
      bLotIdsBefore
    );
    expect(await lotRemainings(bIngredient)).toEqual(bLotsBefore);

    // El item apunta a un lote de A y estampa el costo de A.
    const items = await itemsOfProduction(created.production.id);
    expect(items).toHaveLength(1);
    const aLotIds = (await lotsInFifoOrder(aIngredient)).map((lot) => lot.id);
    expect(aLotIds).toContain(items[0].lot_id);
    expect(items[0].unit_cost).toBe(10000);
  });

  it("un faltante propio no se cubre con stock de B: 409 con details de A y sin escrituras", async () => {
    const b = await seedSecondBusiness();
    const sharedName = "Ensalada cruzada";

    const aIngredient = await createIngredient({
      name: sharedName,
      quantity: 1,
      unit: "kg",
      totalCost: 10000, // stock propio: 1 kg
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    // B tiene sobra del homónimo: no debe servir para cubrir el faltante de A.
    const bIngredient = await createIngredientAs(b.cookie, {
      name: sharedName,
      quantity: 100,
      unit: "kg",
      totalCost: 100000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });

    const aRecipe = await createRecipe("Receta ensalada cruzada", 1, [
      { ingredientId: aIngredient, quantity: 2 }, // necesita 2 kg, A tiene 1
    ]);

    const productionsBefore = await countInTable("productions");
    const itemsBefore = await countInTable("production_items");
    const aLotsBefore = await lotRemainings(aIngredient);
    const bLotsBefore = await lotRemainings(bIngredient);

    const response = await postProduction({
      recipeId: aRecipe,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: string;
      details: Array<{
        ingredientId: number;
        ingredientName: string;
        required: number;
        available: number;
        missing: number;
      }>;
    };

    expect(body.error).toBe(INSUFFICIENT_STOCK_ERROR);
    // El faltante refiere al ingrediente de A: su `available` es 1 (stock
    // propio), no 101 (si se hubiera filtrado el stock de B).
    expect(body.details).toEqual([
      {
        ingredientId: aIngredient,
        ingredientName: sharedName,
        required: 2,
        available: 1,
        missing: 1,
      },
    ]);

    // No se escribe nada y los saldos de ambos negocios quedan intactos.
    expect(await countInTable("productions")).toBe(productionsBefore);
    expect(await countInTable("production_items")).toBe(itemsBefore);
    expect(await lotRemainings(aIngredient)).toEqual(aLotsBefore);
    expect(await lotRemainings(bIngredient)).toEqual(bLotsBefore);
  });

  it("GET /api/productions y /api/viandas de A no incluyen filas de B; la vencida propia solo sale con el flag", async () => {
    const b = await seedSecondBusiness();

    // A: receta propia (por API) + una producción vigente y una vencida por SQL.
    const aIngredient = await createIngredient({
      name: "Ingrediente A viandas",
      quantity: 10,
      unit: "kg",
      totalCost: 80000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const aRecipe = await createRecipe("Receta A viandas", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);

    const aCurrent = await insertProductionDirect({
      recipeId: aRecipe,
      portions: 3,
      remainingPortions: 3,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 300,
      costPerPortion: 100,
    });
    const aExpired = await insertProductionDirect({
      recipeId: aRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2020-01-01T12:00:00.000Z",
      expirationDate: "2020-01-01",
      totalCost: 200,
      costPerPortion: 100,
    });

    // B: receta propia (por API) + una producción vigente y una vencida por SQL.
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente B viandas",
      quantity: 10,
      unit: "kg",
      totalCost: 50000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta B viandas", bIngredient, 1, 1)
    );

    const bExpired = await insertProductionDirect({
      recipeId: bRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2020-01-01T12:00:00.000Z",
      expirationDate: "2020-01-01",
      totalCost: 500,
      costPerPortion: 100,
      businessId: b.businessId,
    });
    const bCurrent = await insertProductionDirect({
      recipeId: bRecipe,
      portions: 4,
      remainingPortions: 4,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 400,
      costPerPortion: 100,
      businessId: b.businessId,
    });

    // Historial de A: ve sus dos producciones y ninguna de B.
    const historyA = await listProductions();
    const historyIds = historyA.map((production) => production.id);
    expect(historyIds).toEqual(expect.arrayContaining([aCurrent, aExpired]));
    expect(historyIds).not.toContain(bExpired);
    expect(historyIds).not.toContain(bCurrent);

    // Stock vendible de A sin flag: solo la producción vigente propia. La
    // vencida propia y todo lo de B quedan afuera.
    const viandasA = await listViandas();
    expect(viandasA.map((vianda) => vianda.id)).toEqual([aCurrent]);

    // Con includeExpired: la vigente + la vencida propia marcada `expired`; la
    // vencida ajena no aparece en ninguna variante.
    const viandasExtendedA = await listViandasExtended();
    const extendedIds = viandasExtendedA.map((vianda) => vianda.id);
    expect(extendedIds).toEqual(expect.arrayContaining([aCurrent, aExpired]));
    expect(extendedIds).not.toContain(bExpired);
    expect(extendedIds).not.toContain(bCurrent);
    expect(viandasExtendedA.find((v) => v.id === aExpired)?.expired).toBe(true);
    expect(viandasExtendedA.find((v) => v.id === aCurrent)?.expired).toBe(false);

    // Control: B sí ve las propias producciones y viandas.
    const historyB = await listProductionsAs(b.cookie);
    expect(historyB.map((production) => production.id)).toEqual(
      expect.arrayContaining([bExpired, bCurrent])
    );
    const viandasExtendedB = await listViandasExtendedAs(b.cookie);
    expect(viandasExtendedB.map((vianda) => vianda.id)).toEqual(
      expect.arrayContaining([bExpired, bCurrent])
    );
  });

  it("las producciones e items creados por API nacen con el business_id de su sesión (A y B)", async () => {
    const b = await seedSecondBusiness();

    // A produce con su sesión: cabecera e items quedan en A.
    const aScenario = await createSingleLotScenario("Receta sesión A");
    const aProduced = await produce({
      recipeId: aScenario.recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(await readProductionBusinessId(aProduced.production.id)).toBe(
      TEST_BUSINESS_ID
    );
    expect(
      await readProductionItemBusinessIds(aProduced.production.id)
    ).toEqual([TEST_BUSINESS_ID]);

    // B produce con su propia sesión: cabecera e items quedan en B.
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente sesión B",
      quantity: 10,
      unit: "kg",
      totalCost: 50000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Receta sesión B", bIngredient, 1, 1)
    );
    const bProduced = await produceAs(b.cookie, {
      recipeId: bRecipe,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(await readProductionBusinessId(bProduced.production.id)).toBe(
      b.businessId
    );
    expect(
      await readProductionItemBusinessIds(bProduced.production.id)
    ).toEqual([b.businessId]);
  });

  it("un businessId/business_id falso en el body es ignorado al producir: la fila nace en el negocio de la sesión", async () => {
    const b = await seedSecondBusiness();
    const { recipeId } = await createSingleLotScenario("Receta spoof producción");

    const spoofed = await postProductionAs(TEST_SESSION_COOKIE, {
      recipeId,
      portions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      businessId: b.businessId,
      business_id: b.businessId,
    });

    expect(spoofed.status).toBe(201);
    const spoofId = ((await spoofed.json()) as ProductionApi).production.id;

    // La producción y sus items nacen en A, no en el negocio del body.
    expect(await readProductionBusinessId(spoofId)).toBe(TEST_BUSINESS_ID);
    expect(await readProductionItemBusinessIds(spoofId)).toEqual([
      TEST_BUSINESS_ID,
    ]);

    // Y no aparece en el historial de B.
    const historyB = await listProductionsAs(b.cookie);
    expect(historyB.map((production) => production.id)).not.toContain(spoofId);
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: descartes
// ---------------------------------------------------------------------------
//
// Reutiliza la infraestructura de los bloques anteriores (`seedSecondBusiness()`,
// `createIngredientAs()`, `createRecipeAs()`, `produceAs()`, `lotStockById()`,
// `productionRow()`). Los helpers `*As` de este bloque mandan la cookie del
// tenant indicado; `insertDiscardDirect()` acepta `businessId` (default A).

/** Escenario mínimo para un tenant explícito (mismo que `createSingleLotScenario`). */
async function createSingleLotScenarioAs(
  cookie: string,
  name: string
): Promise<{ ingredientId: number; recipeId: number }> {
  const ingredientId = await createIngredientAs(cookie, {
    name,
    quantity: 5,
    totalCost: 10000,
    purchaseDate: "2026-11-01",
    expirationDate: "2099-12-31",
  });

  const recipeId = await createRecipeAs(
    cookie,
    recipeBody(name, ingredientId, 1, 1)
  );

  return { ingredientId, recipeId };
}

/** POST /api/discards con una sesión explícita (para casos de éxito y error). */
async function postDiscardAs(
  cookie: string,
  body: unknown
): Promise<Response> {
  return apiWithCookie(cookie, "/api/discards", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function discardViandaAs(
  cookie: string,
  body: Record<string, unknown>
): Promise<DiscardCreateApi> {
  const response = await postDiscardAs(cookie, body);

  expect(response.status).toBe(201);

  return (await response.json()) as DiscardCreateApi;
}

async function discardIngredientAs(
  cookie: string,
  body: Record<string, unknown>
): Promise<IngredientDiscardCreateApi> {
  const response = await postDiscardAs(cookie, body);

  expect(response.status).toBe(201);

  return (await response.json()) as IngredientDiscardCreateApi;
}

async function listDiscardsAs(
  cookie: string,
  query = ""
): Promise<DiscardHistoryApi[]> {
  const response = await apiWithCookie(cookie, `/api/discards${query}`);

  expect(response.status).toBe(200);
  return (await response.json()) as DiscardHistoryApi[];
}

async function readDiscardBusinessId(id: number): Promise<number | null> {
  const row = await env.viandas_pro_db
    .prepare("SELECT business_id FROM discards WHERE id = ?")
    .bind(id)
    .first<{ business_id: number | null }>();

  return row?.business_id ?? null;
}

describe("API de descartes: aislamiento entre negocios (E8.1.3)", () => {
  it("GET /api/discards de A no incluye descartes de B, ni con filtros itemType/from/to que cruzan", async () => {
    const b = await seedSecondBusiness();

    // A: un descarte de ingrediente propio.
    const aScenario = await createSingleLotScenario("Ingrediente A descarte");
    const aLotId = (await lotsInFifoOrder(aScenario.ingredientId))[0].id;
    const aDiscard = await discardIngredient({
      itemType: "ingredient",
      ingredientId: aScenario.ingredientId,
      lotId: aLotId,
      quantity: 1,
      reason: "Se humedeció",
      discardedAt: "2026-12-10T12:00:00.000Z",
    });

    // B: un descarte de ingrediente y otro de vianda.
    const bScenario = await createSingleLotScenarioAs(
      b.cookie,
      "Ingrediente B descarte"
    );
    const bLotId = (await lotsInFifoOrder(bScenario.ingredientId))[0].id;
    const bIngredientDiscard = await discardIngredientAs(b.cookie, {
      itemType: "ingredient",
      ingredientId: bScenario.ingredientId,
      lotId: bLotId,
      quantity: 1,
      reason: "Se humedeció B",
      discardedAt: "2026-12-10T13:00:00.000Z",
    });
    const bProduced = await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bViandaDiscard = await discardViandaAs(b.cookie, {
      itemType: "vianda",
      productionId: bProduced.production.id,
      quantity: 1,
      reason: "Se rompió",
      discardedAt: "2026-12-10T14:00:00.000Z",
    });

    // A solo ve el suyo, con y sin filtros que incluirían los de B.
    expect((await listDiscardsApi()).map((discard) => discard.id)).toEqual([
      aDiscard.discard.id,
    ]);
    expect(
      (await listDiscardsApi("?itemType=ingredient")).map(
        (discard) => discard.id
      )
    ).toEqual([aDiscard.discard.id]);
    expect(
      (await listDiscardsApi("?itemType=vianda")).map((discard) => discard.id)
    ).toEqual([]);
    expect(
      (
        await listDiscardsApi("?from=2026-12-01&to=2026-12-31")
      ).map((discard) => discard.id)
    ).toEqual([aDiscard.discard.id]);

    // B ve los suyos y nunca el de A.
    const listB = (await listDiscardsAs(b.cookie)).map(
      (discard) => discard.id
    );
    expect([...listB].sort()).toEqual(
      [bIngredientDiscard.discard.id, bViandaDiscard.discard.id].sort()
    );
    expect(listB).not.toContain(aDiscard.discard.id);
    expect(
      (
        await listDiscardsAs(b.cookie, "?itemType=vianda")
      ).map((discard) => discard.id)
    ).toEqual([bViandaDiscard.discard.id]);
  });

  it("descartar una vianda de B con sesión de A responde 404 y no crea fila ni descuenta stock de B", async () => {
    const b = await seedSecondBusiness();
    const bScenario = await createSingleLotScenarioAs(b.cookie, "Vianda B ajena");
    const bProduced = await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bProductionId = bProduced.production.id;

    const discardsBefore = await countInTable("discards");
    const remainingBefore = (await productionRow(bProductionId))
      ?.remaining_portions;

    const response = await postDiscardAs(TEST_SESSION_COOKIE, {
      itemType: "vianda",
      productionId: bProductionId,
      quantity: 1,
      reason: "Vencido",
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: MISSING_DISCARD_PRODUCTION_ERROR,
    });

    expect(await countInTable("discards")).toBe(discardsBefore);
    expect(remainingBefore).toBe(2);
    expect((await productionRow(bProductionId))?.remaining_portions).toBe(
      remainingBefore
    );
  });

  it("descartar un ingrediente o un lote de B con sesión de A responde 404 sin escribir ni descontar stock ajeno", async () => {
    const b = await seedSecondBusiness();

    const aIngredient = await createIngredient({
      name: "Ingrediente propio A",
      quantity: 5,
      totalCost: 10000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const aLotId = (await lotsInFifoOrder(aIngredient))[0].id;

    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Ingrediente ajeno B",
      quantity: 5,
      totalCost: 20000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bLotId = (await lotsInFifoOrder(bIngredient))[0].id;

    const discardsBefore = await countInTable("discards");
    const aLotBefore = await lotStockById(aIngredient, aLotId);
    const bLotBefore = await lotStockById(bIngredient, bLotId);

    // (a) Ingrediente y lote de B desde A → ingrediente inexistente.
    const foreignIngredient = await postDiscardAs(TEST_SESSION_COOKIE, {
      itemType: "ingredient",
      ingredientId: bIngredient,
      lotId: bLotId,
      quantity: 1,
      reason: "Ajeno",
    });
    expect(foreignIngredient.status).toBe(404);
    expect(await foreignIngredient.json()).toEqual({
      error: MISSING_DISCARD_INGREDIENT_ERROR,
    });

    // (b) Ingrediente propio de A con lote de B → lote inexistente.
    const foreignLot = await postDiscardAs(TEST_SESSION_COOKIE, {
      itemType: "ingredient",
      ingredientId: aIngredient,
      lotId: bLotId,
      quantity: 1,
      reason: "Ajeno",
    });
    expect(foreignLot.status).toBe(404);
    expect(await foreignLot.json()).toEqual({
      error: MISSING_DISCARD_LOT_ERROR,
    });

    // (c) Ingrediente de B con lote propio de A: el ingrediente se valida primero.
    const foreignIngredientOwnLot = await postDiscardAs(
      TEST_SESSION_COOKIE,
      {
        itemType: "ingredient",
        ingredientId: bIngredient,
        lotId: aLotId,
        quantity: 1,
        reason: "Ajeno",
      }
    );
    expect(foreignIngredientOwnLot.status).toBe(404);
    expect(await foreignIngredientOwnLot.json()).toEqual({
      error: MISSING_DISCARD_INGREDIENT_ERROR,
    });

    // Ninguna fila escrita y ningún lote descontado.
    expect(await countInTable("discards")).toBe(discardsBefore);
    expect(await lotStockById(aIngredient, aLotId)).toEqual(aLotBefore);
    expect(await lotStockById(bIngredient, bLotId)).toEqual(bLotBefore);
  });

  it("descartar vianda e ingrediente propios en A deja intacto el stock de B", async () => {
    const b = await seedSecondBusiness();

    const aScenario = await createSingleLotScenario("Escenario A propio");
    const aProduced = await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const aLotId = (await lotsInFifoOrder(aScenario.ingredientId))[0].id;

    const bScenario = await createSingleLotScenarioAs(
      b.cookie,
      "Escenario B intacto"
    );
    const bProduced = await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 3,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bLotId = (await lotsInFifoOrder(bScenario.ingredientId))[0].id;

    const bRemainingBefore = (await productionRow(bProduced.production.id))
      ?.remaining_portions;
    const bLotBefore = await lotStockById(bScenario.ingredientId, bLotId);

    await discardVianda({
      itemType: "vianda",
      productionId: aProduced.production.id,
      quantity: 1,
      reason: "Vencido",
    });
    await discardIngredient({
      itemType: "ingredient",
      ingredientId: aScenario.ingredientId,
      lotId: aLotId,
      quantity: 1,
      reason: "Vencido",
    });

    // B no cambió en nada.
    expect((await productionRow(bProduced.production.id))?.remaining_portions).toBe(
      bRemainingBefore
    );
    expect(await lotStockById(bScenario.ingredientId, bLotId)).toEqual(
      bLotBefore
    );

    // Sanity: el descarte propio sí descontó stock de A.
    expect((await productionRow(aProduced.production.id))?.remaining_portions).toBe(
      1
    );
  });

  it("los descartes creados por API (vianda e ingrediente) nacen con el business_id de la sesión (A y B)", async () => {
    const b = await seedSecondBusiness();

    const aScenario = await createSingleLotScenario("Business id A");
    const aProduced = await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const aLotId = (await lotsInFifoOrder(aScenario.ingredientId))[0].id;
    const aViandaDiscard = await discardVianda({
      itemType: "vianda",
      productionId: aProduced.production.id,
      quantity: 1,
      reason: "A",
    });
    const aIngredientDiscard = await discardIngredient({
      itemType: "ingredient",
      ingredientId: aScenario.ingredientId,
      lotId: aLotId,
      quantity: 1,
      reason: "A",
    });

    const bScenario = await createSingleLotScenarioAs(b.cookie, "Business id B");
    const bProduced = await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bLotId = (await lotsInFifoOrder(bScenario.ingredientId))[0].id;
    const bViandaDiscard = await discardViandaAs(b.cookie, {
      itemType: "vianda",
      productionId: bProduced.production.id,
      quantity: 1,
      reason: "B",
    });
    const bIngredientDiscard = await discardIngredientAs(b.cookie, {
      itemType: "ingredient",
      ingredientId: bScenario.ingredientId,
      lotId: bLotId,
      quantity: 1,
      reason: "B",
    });

    expect(await readDiscardBusinessId(aViandaDiscard.discard.id)).toBe(
      TEST_BUSINESS_ID
    );
    expect(await readDiscardBusinessId(aIngredientDiscard.discard.id)).toBe(
      TEST_BUSINESS_ID
    );
    expect(await readDiscardBusinessId(bViandaDiscard.discard.id)).toBe(
      b.businessId
    );
    expect(await readDiscardBusinessId(bIngredientDiscard.discard.id)).toBe(
      b.businessId
    );
  });

  it("un businessId/business_id falso en el body es ignorado: el descarte nace en el negocio de la sesión", async () => {
    const b = await seedSecondBusiness();
    const aScenario = await createSingleLotScenario("Spoof A");
    const aProduced = await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });

    const spoofed = await postDiscardAs(TEST_SESSION_COOKIE, {
      itemType: "vianda",
      productionId: aProduced.production.id,
      quantity: 1,
      reason: "Spoof",
      businessId: b.businessId,
      business_id: b.businessId,
    });

    expect(spoofed.status).toBe(201);
    const spoofId = ((await spoofed.json()) as DiscardCreateApi).discard.id;

    // Nace en A, no en el negocio del body.
    expect(await readDiscardBusinessId(spoofId)).toBe(TEST_BUSINESS_ID);

    // Aparece en el historial de A y no en el de B.
    expect((await listDiscardsApi()).map((discard) => discard.id)).toContain(
      spoofId
    );
    expect(
      (await listDiscardsAs(b.cookie)).map((discard) => discard.id)
    ).not.toContain(spoofId);
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: ventas
// ---------------------------------------------------------------------------
//
// Reutiliza la infraestructura de los pasos anteriores (`seedSecondBusiness()`,
// `createSingleLotScenarioAs()`, `produceAs()`, `createIngredientAs()`,
// `createRecipeAs()`, `productionRow()`, `saleRow()`, `linesOfSale()`,
// `componentsOfLine()`). Los helpers `*As` mandan la cookie del tenant indicado.

/** POST /api/sales con una sesión explícita (éxito o error). */
async function postSaleAs(cookie: string, body: unknown): Promise<Response> {
  return apiWithCookie(cookie, "/api/sales", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function sellViandaAs(
  cookie: string,
  body: Record<string, unknown>
): Promise<SaleCreateApi> {
  const response = await postSaleAs(cookie, body);

  expect(response.status).toBe(201);

  return (await response.json()) as SaleCreateApi;
}

async function listSalesAs(
  cookie: string,
  query = ""
): Promise<SaleListApi[]> {
  const response = await apiWithCookie(cookie, `/api/sales${query}`);

  expect(response.status).toBe(200);
  return (await response.json()) as SaleListApi[];
}

async function getSaleDetailAs(
  cookie: string,
  id: number
): Promise<Response> {
  return apiWithCookie(cookie, `/api/sales/${id}`);
}

async function readSaleBusinessId(id: number): Promise<number | null> {
  const row = await env.viandas_pro_db
    .prepare("SELECT business_id FROM sales WHERE id = ?")
    .bind(id)
    .first<{ business_id: number | null }>();

  return row?.business_id ?? null;
}

async function readSaleLineBusinessIds(
  saleId: number
): Promise<Array<number | null>> {
  const { results } = await env.viandas_pro_db
    .prepare(
      "SELECT business_id FROM sale_lines WHERE sale_id = ? ORDER BY id ASC"
    )
    .bind(saleId)
    .all<{ business_id: number | null }>();

  return results.map((row) => row.business_id);
}

async function readSaleComponentBusinessIds(
  saleId: number
): Promise<Array<number | null>> {
  const { results } = await env.viandas_pro_db
    .prepare(
      `SELECT c.business_id AS business_id
         FROM sale_line_components AS c
         JOIN sale_lines AS l ON l.id = c.sale_line_id
        WHERE l.sale_id = ?
        ORDER BY c.id ASC`
    )
    .bind(saleId)
    .all<{ business_id: number | null }>();

  return results.map((row) => row.business_id);
}

describe("API de ventas: aislamiento entre negocios (E8.1.3)", () => {
  it("GET /api/sales de A no incluye ventas de B, ni con filtros from/to que cubren a ambas", async () => {
    const b = await seedSecondBusiness();

    // A: producción + venta propias.
    const aScenario = await createSingleLotScenario("Listado A");
    await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const aSale = await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aScenario.recipeId, quantity: 1, unitPrice: 5000 },
      ],
    });

    // B: producción + venta propias.
    const bScenario = await createSingleLotScenarioAs(b.cookie, "Listado B");
    await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bSale = await sellViandaAs(b.cookie, {
      soldAt: "2026-12-10T13:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: bScenario.recipeId, quantity: 1, unitPrice: 6000 },
      ],
    });

    // A solo ve la suya, con y sin filtro que incluiría a B.
    expect((await listSalesApi()).map((sale) => sale.id)).toEqual([
      aSale.sale.id,
    ]);
    expect(
      (await listSalesApi("?from=2026-12-01&to=2026-12-31")).map(
        (sale) => sale.id
      )
    ).toEqual([aSale.sale.id]);

    // B ve la suya y nunca la de A.
    expect((await listSalesAs(b.cookie)).map((sale) => sale.id)).toEqual([
      bSale.sale.id,
    ]);
    expect(
      (await listSalesAs(b.cookie, "?from=2026-12-01&to=2026-12-31")).map(
        (sale) => sale.id
      )
    ).toEqual([bSale.sale.id]);
  });

  it("GET /api/sales/:id de una venta de B con sesión de A responde 404 y deja la venta, líneas y componentes intactos", async () => {
    const b = await seedSecondBusiness();
    const bScenario = await createSingleLotScenarioAs(b.cookie, "Detalle B");
    await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bSale = await sellViandaAs(b.cookie, {
      soldAt: "2026-12-10T13:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: bScenario.recipeId, quantity: 1, unitPrice: 6000 },
      ],
    });
    const bSaleId = bSale.sale.id;

    const beforeSale = await saleRow(bSaleId);
    const beforeLines = await linesOfSale(bSaleId);
    const beforeComponents: SaleComponentDbRow[][] = [];
    for (const line of beforeLines) {
      beforeComponents.push(await componentsOfLine(line.id));
    }

    const response = await getSaleDetailAs(TEST_SESSION_COOKIE, bSaleId);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: MISSING_SALE_ERROR });

    const afterComponents: SaleComponentDbRow[][] = [];
    const afterLines = await linesOfSale(bSaleId);
    for (const line of afterLines) {
      afterComponents.push(await componentsOfLine(line.id));
    }

    expect(await saleRow(bSaleId)).toEqual(beforeSale);
    expect(afterLines).toEqual(beforeLines);
    expect(afterComponents).toEqual(beforeComponents);
  });

  it("vender en A consume solo producciones de A y costea con sus costos, no con la variedad homónima de B", async () => {
    const b = await seedSecondBusiness();

    // A: 2000 $/porción (lote 10 kg a 20000, receta 1 kg / 1 porción).
    const aScenario = await createSingleLotScenario("Variedad homónima");
    const aProduced = await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const aProductionId = aProduced.production.id;

    // B: misma variedad por nombre, costo distinto (10000 $/porción).
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Variedad homónima",
      quantity: 10,
      totalCost: 100000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Variedad homónima", bIngredient, 1, 1)
    );
    const bProduced = await produceAs(b.cookie, {
      recipeId: bRecipe,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bProductionId = bProduced.production.id;

    const sale = await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aScenario.recipeId, quantity: 1, unitPrice: 5000 },
      ],
    });

    // El costo snapshot es el de A (2000), no el de B (10000).
    expect(sale.sale.totalCost).toBe(2000);

    const [component] = await componentsOfLine(sale.sale.lines[0].id);
    expect(component.production_id).toBe(aProductionId);
    expect(component.unit_cost).toBe(2000);

    // A bajó su saldo; B queda intacto.
    expect((await productionRow(aProductionId))?.remaining_portions).toBe(1);
    expect((await productionRow(bProductionId))?.remaining_portions).toBe(2);
  });

  it("un faltante de A no se cubre con stock de B: 409 con details propios y cero escrituras", async () => {
    const b = await seedSecondBusiness();

    // A: solo 1 porción disponible.
    const aIngredient = await createIngredient({
      name: "Escaso",
      quantity: 1,
      totalCost: 5000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const aRecipe = await createRecipe("Escaso", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    const aProduced = await produce({
      recipeId: aRecipe,
      portions: 1,
      producedAt: "2026-12-09T12:00:00.000Z",
    });

    // B: misma variedad por nombre con sobra (5 porciones).
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Escaso",
      quantity: 10,
      totalCost: 100000,
      purchaseDate: "2026-11-01",
      expirationDate: "2099-12-31",
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Escaso", bIngredient, 1, 1)
    );
    const bProduced = await produceAs(b.cookie, {
      recipeId: bRecipe,
      portions: 5,
      producedAt: "2026-12-09T12:00:00.000Z",
    });

    const salesBefore = await countInTable("sales");
    const linesBefore = await countInTable("sale_lines");
    const componentsBefore = await countInTable("sale_line_components");

    const response = await postSaleAs(TEST_SESSION_COOKIE, {
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [{ kind: "vianda", recipeId: aRecipe, quantity: 3, unitPrice: 5000 }],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: INSUFFICIENT_VIANDAS_ERROR,
      details: [
        {
          recipeId: aRecipe,
          recipeName: "Escaso",
          requested: 3,
          // `available` es solo lo de A (1), no la suma con B.
          available: 1,
          missing: 2,
        },
      ],
    });

    expect(await countInTable("sales")).toBe(salesBefore);
    expect(await countInTable("sale_lines")).toBe(linesBefore);
    expect(await countInTable("sale_line_components")).toBe(componentsBefore);
    expect((await productionRow(aProduced.production.id))?.remaining_portions).toBe(
      1
    );
    expect((await productionRow(bProduced.production.id))?.remaining_portions).toBe(
      5
    );
  });

  it("un pack en A que incluye una variedad de B responde 404 de variedad inexistente sin escribir ni descontar", async () => {
    const b = await seedSecondBusiness();
    const bScenario = await createSingleLotScenarioAs(b.cookie, "Variedad piedra");
    const bProduced = await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });

    const salesBefore = await countInTable("sales");
    const linesBefore = await countInTable("sale_lines");
    const componentsBefore = await countInTable("sale_line_components");

    const response = await postSaleAs(TEST_SESSION_COOKIE, {
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 9000,
          components: [{ recipeId: bScenario.recipeId, quantity: 1 }],
        },
      ],
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: MISSING_SALE_RECIPE_ERROR,
    });

    expect(await countInTable("sales")).toBe(salesBefore);
    expect(await countInTable("sale_lines")).toBe(linesBefore);
    expect(await countInTable("sale_line_components")).toBe(componentsBefore);
    expect((await productionRow(bProduced.production.id))?.remaining_portions).toBe(
      2
    );
  });

  it("la venta, sus líneas y sus componentes creados por API nacen con el business_id de la sesión (A y B)", async () => {
    const b = await seedSecondBusiness();

    const aScenario = await createSingleLotScenario("Business id venta A");
    await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const aSale = await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aScenario.recipeId, quantity: 1, unitPrice: 5000 },
      ],
    });

    const bScenario = await createSingleLotScenarioAs(b.cookie, "Business id venta B");
    await produceAs(b.cookie, {
      recipeId: bScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });
    const bSale = await sellViandaAs(b.cookie, {
      soldAt: "2026-12-10T13:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: bScenario.recipeId, quantity: 1, unitPrice: 6000 },
      ],
    });

    expect(await readSaleBusinessId(aSale.sale.id)).toBe(TEST_BUSINESS_ID);
    expect(await readSaleLineBusinessIds(aSale.sale.id)).toEqual([
      TEST_BUSINESS_ID,
    ]);
    expect(await readSaleComponentBusinessIds(aSale.sale.id)).toEqual([
      TEST_BUSINESS_ID,
    ]);

    expect(await readSaleBusinessId(bSale.sale.id)).toBe(b.businessId);
    expect(await readSaleLineBusinessIds(bSale.sale.id)).toEqual([
      b.businessId,
    ]);
    expect(await readSaleComponentBusinessIds(bSale.sale.id)).toEqual([
      b.businessId,
    ]);
  });

  it("un businessId/business_id falso en el body es ignorado: la venta nace en el negocio de la sesión", async () => {
    const b = await seedSecondBusiness();
    const aScenario = await createSingleLotScenario("Spoof venta");
    await produce({
      recipeId: aScenario.recipeId,
      portions: 2,
      producedAt: "2026-12-09T12:00:00.000Z",
    });

    const spoofed = await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aScenario.recipeId, quantity: 1, unitPrice: 5000 },
      ],
      businessId: b.businessId,
      business_id: b.businessId,
    });

    const spoofId = spoofed.sale.id;

    // Las tres tablas quedan en A, no en el negocio del body.
    expect(await readSaleBusinessId(spoofId)).toBe(TEST_BUSINESS_ID);
    expect(await readSaleLineBusinessIds(spoofId)).toEqual([TEST_BUSINESS_ID]);
    expect(await readSaleComponentBusinessIds(spoofId)).toEqual([
      TEST_BUSINESS_ID,
    ]);

    // Aparece en el listado de A y no en el de B.
    expect((await listSalesApi()).map((sale) => sale.id)).toContain(spoofId);
    expect((await listSalesAs(b.cookie)).map((sale) => sale.id)).not.toContain(
      spoofId
    );
  });

  it("una sesión válida sin negocio responde 403 en rutas de ventas y no crea nada", async () => {
    const cookie = await seedSessionWithoutBusiness();

    const list = await apiWithCookie(cookie, "/api/sales");
    expect(list.status).toBe(403);
    expect(await list.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    const detail = await apiWithCookie(cookie, "/api/sales/1");
    expect(detail.status).toBe(403);
    expect(await detail.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    const post = await apiWithCookie(cookie, "/api/sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lines: [{ kind: "vianda", recipeId: 1, quantity: 1, unitPrice: 100 }],
      }),
    });
    expect(post.status).toBe(403);
    expect(await post.json()).toEqual({ error: NO_BUSINESS_MESSAGE });

    expect(await countInTable("sales")).toBe(0);
    expect(await countInTable("sale_lines")).toBe(0);
    expect(await countInTable("sale_line_components")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E8.1.3 — aislamiento entre negocios: dashboard
// ---------------------------------------------------------------------------
//
// Reutiliza `seedSecondBusiness()`, los helpers `*As` de los pasos anteriores
// (`createIngredientAs()`, `createRecipeAs()`, `produceAs()`, `sellViandaAs()`,
// `discardViandaAs()`, `discardIngredientAs()`) y los fixtures directos ya
// cableados con `businessId` (`insertRecipeDirect()`, `insertProductionDirect()`).
// Cada prueba contrasta HTTP contra la base (snapshots de ventas/descartes y
// filas de producciones/lotes) para fijar solo la dimensión de aislamiento.

async function getDashboardAs(
  cookie: string,
  query = ""
): Promise<DashboardApi> {
  const response = await apiWithCookie(cookie, `/api/dashboard${query}`);

  expect(response.status).toBe(200);

  return (await response.json()) as DashboardApi;
}

describe("API de dashboard: aislamiento entre negocios (E8.1.3)", () => {
  it("las ventas, producción, descartes, compras y serie diaria de A solo suman sus propios movimientos", async () => {
    const b = await seedSecondBusiness();
    const period = "?from=2026-12-01&to=2026-12-31";

    // ----- Negocio A: 1 kg = 10000 $/kg, receta de 1 kg por porción ---------
    const aIngredient = await createIngredient({
      name: "Pollo",
      quantity: 10,
      unit: "kg",
      totalCost: 100000,
      purchaseDate: "2026-12-05",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    const aRecipe = await createRecipe("Guiso", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    const aProduced = await produce({
      recipeId: aRecipe,
      portions: 3,
      producedAt: "2026-12-08T12:00:00.000Z",
    });
    // Venta individual (15000) + pack (20000): ambas de la misma variedad.
    await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aRecipe, quantity: 1, unitPrice: 15000 },
      ],
    });
    await sellPack({
      soldAt: "2026-12-10T14:00:00.000Z",
      lines: [
        {
          kind: "pack",
          quantity: 1,
          unitPrice: 20000,
          description: "Combo A",
          components: [{ recipeId: aRecipe, quantity: 1 }],
        },
      ],
    });
    const aLotId = (await lotsInFifoOrder(aIngredient))[0].id;
    await discardVianda({
      itemType: "vianda",
      productionId: aProduced.production.id,
      quantity: 1,
      reason: "Vencida",
      discardedAt: "2026-12-11T12:00:00.000Z",
    });
    await discardIngredient({
      itemType: "ingredient",
      ingredientId: aIngredient,
      lotId: aLotId,
      quantity: 1,
      reason: "Humedad",
      discardedAt: "2026-12-11T13:00:00.000Z",
    });

    // ----- Negocio B: misma variedad por nombre, 3000 $/kg, más ventas ------
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Pollo",
      quantity: 10,
      unit: "kg",
      totalCost: 30000,
      purchaseDate: "2026-12-06",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Guiso", bIngredient, 1, 1)
    );
    const bProduced = await produceAs(b.cookie, {
      recipeId: bRecipe,
      portions: 4,
      producedAt: "2026-12-08T13:00:00.000Z",
    });
    await sellViandaAs(b.cookie, {
      soldAt: "2026-12-10T15:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: bRecipe, quantity: 3, unitPrice: 12000 },
      ],
    });
    const bLotId = (await lotsInFifoOrder(bIngredient))[0].id;
    await discardViandaAs(b.cookie, {
      itemType: "vianda",
      productionId: bProduced.production.id,
      quantity: 1,
      reason: "Vencida",
      discardedAt: "2026-12-11T15:00:00.000Z",
    });
    await discardIngredientAs(b.cookie, {
      itemType: "ingredient",
      ingredientId: bIngredient,
      lotId: bLotId,
      quantity: 1,
      reason: "Humedad",
      discardedAt: "2026-12-11T16:00:00.000Z",
    });

    // Las dos ventas de A y la de B conviven en la misma base.
    expect(await countInTable("sales")).toBe(3);

    const a = await getDashboard(period);

    // Agregados históricos exactos de A.
    expect(a.sales).toEqual({
      count: 2,
      totalAmount: 35000,
      totalCost: 20000,
      grossProfit: 15000,
      marginPct: 42.86,
      unitsSold: 2,
    });
    expect(a.production).toEqual({ count: 1, portions: 3, totalCost: 30000 });
    expect(a.discards).toEqual({
      count: 2,
      totalLoss: 20000,
      viandaLoss: 10000,
      ingredientLoss: 10000,
      discardedViandas: 1,
    });
    expect(a.purchases).toEqual({ totalCost: 100000 });
    expect(a.afterDiscards).toBe(-5000);

    // Sin doble conteo: lo agregado coincide con los snapshots de las ventas de
    // A (incluido el pack, contado una sola vez).
    const aSales = await listSalesApi();
    expect(aSales).toHaveLength(2);
    expect(a.sales.count).toBe(aSales.length);
    expect(a.sales.totalAmount).toBe(
      aSales.reduce((total, sale) => total + sale.totalAmount, 0)
    );
    expect(a.sales.totalCost).toBe(
      aSales.reduce((total, sale) => total + sale.totalCost, 0)
    );
    expect(a.afterDiscards).toBe(a.sales.grossProfit - a.discards.totalLoss);

    // Serie diaria: el día 2026-12-10 (ambas ventas de A) no suma la de B.
    expect(a.dailySeries.find((entry) => entry.date === "2026-12-10")).toEqual({
      date: "2026-12-10",
      totalAmount: 35000,
      totalCost: 20000,
      gain: 15000,
      salesCount: 2,
    });
    expect(
      a.dailySeries.reduce((total, entry) => total + entry.totalAmount, 0)
    ).toBe(a.sales.totalAmount);

    // Control: B ve solo lo suyo, con números distintos.
    const bDash = await getDashboardAs(b.cookie, period);
    expect(bDash.sales).toEqual({
      count: 1,
      totalAmount: 36000,
      totalCost: 9000,
      grossProfit: 27000,
      marginPct: 75,
      unitsSold: 3,
    });
    expect(bDash.sales).not.toEqual(a.sales);
    expect(bDash.production).toEqual({ count: 1, portions: 4, totalCost: 12000 });
    expect(bDash.discards).toEqual({
      count: 2,
      totalLoss: 6000,
      viandaLoss: 3000,
      ingredientLoss: 3000,
      discardedViandas: 1,
    });
    expect(bDash.purchases).toEqual({ totalCost: 30000 });
    expect(bDash.afterDiscards).toBe(21000);
    expect(
      bDash.dailySeries.find((entry) => entry.date === "2026-12-10")
    ).toEqual({
      date: "2026-12-10",
      totalAmount: 36000,
      totalCost: 9000,
      gain: 27000,
      salesCount: 1,
    });
  });

  it("topVarieties y varietyCosts de A solo muestran recetas de A aunque B tenga la homónima más vendida y más cara", async () => {
    const b = await seedSecondBusiness();
    const period = "?from=2026-12-01&to=2026-12-31";

    // A: receta "Guiso" a 10000 $/porción; vende 1 unidad.
    const aIngredient = await createIngredient({
      name: "Guiso",
      quantity: 10,
      totalCost: 100000,
      purchaseDate: "2026-12-05",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    const aRecipe = await createRecipe("Guiso", 1, [
      { ingredientId: aIngredient, quantity: 1 },
    ]);
    await produce({
      recipeId: aRecipe,
      portions: 2,
      producedAt: "2026-12-08T12:00:00.000Z",
    });
    await sellVianda({
      soldAt: "2026-12-10T12:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: aRecipe, quantity: 1, unitPrice: 15000 },
      ],
    });

    // B: receta homónima "Guiso", más vendida (5) y más cara (20000 $/porción).
    const bIngredient = await createIngredientAs(b.cookie, {
      name: "Guiso",
      quantity: 10,
      totalCost: 200000,
      purchaseDate: "2026-12-06",
      expirationDate: "2099-12-31",
      minStock: 0,
    });
    const bRecipe = await createRecipeAs(
      b.cookie,
      recipeBody("Guiso", bIngredient, 1, 1)
    );
    await produceAs(b.cookie, {
      recipeId: bRecipe,
      portions: 8,
      producedAt: "2026-12-08T13:00:00.000Z",
    });
    await sellViandaAs(b.cookie, {
      soldAt: "2026-12-10T13:00:00.000Z",
      lines: [
        { kind: "vianda", recipeId: bRecipe, quantity: 5, unitPrice: 12000 },
      ],
    });

    const a = await getDashboard(period);
    expect(a.topVarieties).toEqual([
      { recipeId: aRecipe, recipeName: "Guiso", unitsSold: 1 },
    ]);
    expect(a.varietyCosts).toEqual([
      {
        recipeId: aRecipe,
        recipeName: "Guiso",
        unitsSold: 1,
        totalCost: 10000,
      },
    ]);
    // Los ids de la receta homónima de B nunca aparecen en el dashboard de A.
    expect(a.topVarieties.some((variety) => variety.recipeId === bRecipe)).toBe(
      false
    );
    expect(
      a.varietyCosts.some((variety) => variety.recipeId === bRecipe)
    ).toBe(false);

    // Control: el dashboard de B sí trae su receta con sus propios números.
    const bDash = await getDashboardAs(b.cookie, period);
    expect(bDash.topVarieties).toEqual([
      { recipeId: bRecipe, recipeName: "Guiso", unitsSold: 5 },
    ]);
    expect(bDash.varietyCosts).toEqual([
      {
        recipeId: bRecipe,
        recipeName: "Guiso",
        unitsSold: 5,
        totalCost: 100000,
      },
    ]);
    expect(bDash.topVarieties).not.toEqual(a.topVarieties);
  });

  it("el bloque actual (stock, valuación y conteos) de A ignora producciones, recetas e ingredientes homónimos de B", async () => {
    const b = await seedSecondBusiness();
    const emptyPeriod = "?from=2020-01-01&to=2020-01-02";

    // A: 2 porciones a 500 $/porción y un ingrediente de 2000 $.
    const aRecipe = await insertRecipeDirect("Vianda vigente", 1, 5, 1);
    await insertProductionDirect({
      recipeId: aRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 1000,
      costPerPortion: 500,
    });
    await createIngredient({
      name: "Inventario",
      quantity: 2,
      totalCost: 2000,
      purchaseDate: "2026-12-05",
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    // B: mismo nombre de receta/ingrediente, más stock y otro costo.
    const bRecipe = await insertRecipeDirect(
      "Vianda vigente",
      1,
      5,
      1,
      b.businessId
    );
    await insertProductionDirect({
      recipeId: bRecipe,
      portions: 3,
      remainingPortions: 3,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: "2099-12-31",
      totalCost: 2100,
      costPerPortion: 700,
      businessId: b.businessId,
    });
    await createIngredientAs(b.cookie, {
      name: "Inventario",
      quantity: 5,
      totalCost: 10000,
      purchaseDate: "2026-12-06",
      expirationDate: "2099-12-31",
      minStock: 0,
    });

    // El período no tiene movimientos para ninguno de los dos.
    const a = await getDashboard(emptyPeriod);
    expect(a.stock).toEqual({
      viandasAvailable: 2,
      viandasValue: 1000,
      varietiesWithStock: 1,
      inventoryValue: 2000,
    });
    expect(a.counts).toEqual({ ingredients: 1, recipes: 1, lowStockCount: 0 });
    expect(a.sales.count).toBe(0);
    expect(a.production.count).toBe(0);
    expect(a.discards.count).toBe(0);
    expect(a.purchases.totalCost).toBe(0);
    expect(a.alerts.expiringViandas).toEqual([]);
    expect(a.alerts.expiredViandasWithStock).toEqual([]);

    // Control: B informa solo su propio stock y sus propios conteos.
    const bDash = await getDashboardAs(b.cookie, emptyPeriod);
    expect(bDash.stock).toEqual({
      viandasAvailable: 3,
      viandasValue: 2100,
      varietiesWithStock: 1,
      inventoryValue: 10000,
    });
    expect(bDash.counts).toEqual({
      ingredients: 1,
      recipes: 1,
      lowStockCount: 0,
    });
    expect(a.stock).not.toEqual(bDash.stock);
    expect(a.counts).not.toEqual({
      ingredients: 2,
      recipes: 2,
      lowStockCount: 0,
    });
  });

  it("las alertas de A (stock bajo, por vencer y vencidas con stock) solo listan filas de A", async () => {
    const b = await seedSecondBusiness();
    const today = todayInArgentina();
    const yesterday = addDaysToDate(today, -1);
    const inSevenDays = addDaysToDate(today, 7);
    const emptyPeriod = "?from=2020-01-01&to=2020-01-02";

    // A: stock bajo, lote por vencer y viandas por vencer/vencidas.
    const aLow = await createIngredient({
      name: "Aceite",
      quantity: 1,
      totalCost: 1000,
      purchaseDate: "2026-12-01",
      expirationDate: "2099-12-31",
      minStock: 3,
    });
    const aExpiring = await createIngredient({
      name: "Dulce",
      quantity: 2,
      totalCost: 2000,
      purchaseDate: "2026-12-01",
      expirationDate: inSevenDays,
      minStock: 0,
    });
    const aExpiringLot = (await lotsInFifoOrder(aExpiring))[0].id;
    const aExpiringRecipe = await insertRecipeDirect("Vianda por vencer", 1, 5, 1);
    const aExpiringProduction = await insertProductionDirect({
      recipeId: aExpiringRecipe,
      portions: 1,
      remainingPortions: 1,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: inSevenDays,
      totalCost: 500,
      costPerPortion: 500,
    });
    const aExpiredRecipe = await insertRecipeDirect("Vianda vencida", 1, 5, 1);
    const aExpiredProduction = await insertProductionDirect({
      recipeId: aExpiredRecipe,
      portions: 2,
      remainingPortions: 2,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: yesterday,
      totalCost: 800,
      costPerPortion: 400,
    });

    // B: homónimos con más stock, otra ventana y otra cantidad.
    const bLow = await createIngredientAs(b.cookie, {
      name: "Aceite",
      quantity: 1,
      totalCost: 500,
      purchaseDate: "2026-12-01",
      expirationDate: "2099-12-31",
      minStock: 9,
    });
    const bExpiring = await createIngredientAs(b.cookie, {
      name: "Dulce",
      quantity: 3,
      totalCost: 900,
      purchaseDate: "2026-12-01",
      expirationDate: inSevenDays,
      minStock: 0,
    });
    const bExpiringLot = (await lotsInFifoOrder(bExpiring))[0].id;
    const bExpiringRecipe = await insertRecipeDirect(
      "Vianda por vencer",
      1,
      5,
      1,
      b.businessId
    );
    const bExpiringProduction = await insertProductionDirect({
      recipeId: bExpiringRecipe,
      portions: 4,
      remainingPortions: 4,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: inSevenDays,
      totalCost: 2000,
      costPerPortion: 500,
      businessId: b.businessId,
    });
    const bExpiredRecipe = await insertRecipeDirect(
      "Vianda vencida",
      1,
      5,
      1,
      b.businessId
    );
    const bExpiredProduction = await insertProductionDirect({
      recipeId: bExpiredRecipe,
      portions: 5,
      remainingPortions: 5,
      producedAt: "2026-12-01T12:00:00.000Z",
      expirationDate: yesterday,
      totalCost: 2500,
      costPerPortion: 500,
      businessId: b.businessId,
    });

    const a = await getDashboard(emptyPeriod);

    expect(a.alerts.lowStock).toEqual([
      {
        ingredientId: aLow,
        name: "Aceite",
        availableStock: 1,
        minStock: 3,
        unit: "kg",
      },
    ]);
    expect(a.alerts.expiringIngredients).toEqual([
      {
        ingredientId: aExpiring,
        name: "Dulce",
        lotId: aExpiringLot,
        remainingQuantity: 2,
        unit: "kg",
        expirationDate: inSevenDays,
      },
    ]);
    expect(a.alerts.expiringViandas).toEqual([
      {
        productionId: aExpiringProduction,
        recipeId: aExpiringRecipe,
        recipeName: "Vianda por vencer",
        remainingPortions: 1,
        expirationDate: inSevenDays,
      },
    ]);
    expect(a.alerts.expiredViandasWithStock).toEqual([
      {
        productionId: aExpiredProduction,
        recipeId: aExpiredRecipe,
        recipeName: "Vianda vencida",
        remainingPortions: 2,
        expirationDate: yesterday,
      },
    ]);
    expect(a.counts).toEqual({ ingredients: 2, recipes: 2, lowStockCount: 1 });

    // Ningún id de B se cuela en las alertas de A.
    expect(a.alerts.lowStock.some((item) => item.ingredientId === bLow)).toBe(
      false
    );
    expect(
      a.alerts.expiringIngredients.some(
        (item) => item.ingredientId === bExpiring || item.lotId === bExpiringLot
      )
    ).toBe(false);
    expect(
      a.alerts.expiringViandas.some(
        (item) => item.productionId === bExpiringProduction
      )
    ).toBe(false);
    expect(
      a.alerts.expiredViandasWithStock.some(
        (item) => item.productionId === bExpiredProduction
      )
    ).toBe(false);

    // Control: B ve sus propias alertas.
    const bDash = await getDashboardAs(b.cookie, emptyPeriod);
    expect(bDash.alerts.lowStock.map((item) => item.ingredientId)).toEqual([bLow]);
    expect(bDash.alerts.expiringViandas.map((item) => item.productionId)).toEqual(
      [bExpiringProduction]
    );
    expect(
      bDash.alerts.expiredViandasWithStock.map((item) => item.productionId)
    ).toEqual([bExpiredProduction]);
    expect(bDash.counts).toEqual({
      ingredients: 2,
      recipes: 2,
      lowStockCount: 1,
    });
  });

  it("una sesión válida sin negocio responde 403 en /api/dashboard", async () => {
    const cookie = await seedSessionWithoutBusiness();

    const response = await apiWithCookie(cookie, "/api/dashboard");

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: NO_BUSINESS_MESSAGE });
  });
});
