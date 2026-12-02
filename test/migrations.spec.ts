import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import schema0001 from "../migrations/0001_initial_schema.sql";
import schema0002 from "../migrations/0002_recipes.sql";
import schema0003 from "../migrations/0003_ingredient_conversions.sql";
import schema0004 from "../migrations/0004_mvp_core.sql";

/**
 * Pruebas de esquema de la migración 0004 contra la D1 efímera del plugin.
 *
 * Cada prueba arranca con el esquema previo (0001 + 0002 + 0003) y sin datos.
 * Las pruebas que necesitan datos viejos (backfill, normalización, guardas) los
 * insertan ANTES de aplicar 0004, que es lo que hace una base real en producción.
 *
 * Nota: `splitStatements` y el borrado de tablas están duplicados a propósito con
 * `index.spec.ts`. Se aplican sentencia por sentencia para poder probar qué pasa
 * cuando una guarda aborta a mitad de la migración; el runner de Wrangler, en
 * cambio, aplica cada archivo dentro de una transacción. Por eso ninguna guarda
 * de 0004 hace DDL antes de validar: si aborta, no hay nada que revertir.
 */

const TABLES_IN_DROP_ORDER = [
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

const NEW_TABLES = [
  "productions",
  "production_items",
  "sales",
  "sale_lines",
  "sale_line_components",
  "discards",
] as const;

const NEW_INDEXES = [
  "idx_production_items_production",
  "idx_sale_lines_sale",
  "idx_sale_line_components_sale_line",
  "idx_discards_discarded_at",
  "idx_productions_produced_at",
  "idx_sales_sold_at",
  "idx_ingredient_lots_fifo",
  "idx_productions_fifo",
  "idx_productions_expiration",
  "idx_production_items_lot",
  "idx_sale_line_components_production",
] as const;

type ColumnInfo = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | number | null;
  pk: number;
};

/**
 * Igual que en `index.spec.ts`: no se puede cortar por `;` a ciegas porque el
 * archivo tiene comentarios y `<`/`>` en los `CHECK`, y un `;` dentro de un
 * comentario o de un literal partiría una sentencia.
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

async function applyBaseSchema(): Promise<void> {
  await applySql(schema0001);
  await applySql(schema0002);
  await applySql(schema0003);
}

async function tableExists(table: string): Promise<boolean> {
  const row = await env.viandas_pro_db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(table)
    .first<{ name: string }>();

  return row !== null;
}

async function indexExists(index: string): Promise<boolean> {
  const row = await env.viandas_pro_db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .bind(index)
    .first<{ name: string }>();

  return row !== null;
}

/**
 * Columnas de una tabla leídas con la función de tabla `pragma_table_info`.
 * Se usa `SELECT *` porque `notnull` es palabra reservada en SQLite (operador
 * postfijo `expr NOTNULL`) y no se puede listar sin comillas.
 */
async function getColumns(table: string): Promise<Map<string, ColumnInfo>> {
  const { results } = await env.viandas_pro_db
    .prepare(`SELECT * FROM pragma_table_info('${table}')`)
    .all<ColumnInfo>();

  return new Map(results.map((column) => [column.name, column]));
}

/**
 * ¿Wrangler tiene registrada la migración? El plugin no crea `d1_migrations`
 * (nosotros aplicamos los .sql a mano), así que casi siempre da `false`. Sirve
 * igual como constancia de que una migración fallida no queda anotada.
 */
async function isMigrationRecorded(name: string): Promise<boolean> {
  if (!(await tableExists("d1_migrations"))) {
    return false;
  }

  const row = await env.viandas_pro_db
    .prepare("SELECT name FROM d1_migrations WHERE name = ?")
    .bind(name)
    .first<{ name: string }>();

  return row !== null;
}

async function insertIngredient(
  name: string,
  unit: string,
  gramsPerUnit: number | null = null
): Promise<number> {
  const result = await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredients (name, category, unit, min_stock, grams_per_unit)
       VALUES (?, 'Pruebas', ?, 0, ?)`
    )
    .bind(name, unit, gramsPerUnit)
    .run();

  return Number(result.meta.last_row_id);
}

async function insertLot(
  ingredientId: number,
  quantity: number
): Promise<number> {
  const result = await env.viandas_pro_db
    .prepare(
      `INSERT INTO ingredient_lots (ingredient_id, quantity, unit_cost, purchase_date)
       VALUES (?, ?, 100, '2026-12-01')`
    )
    .bind(ingredientId, quantity)
    .run();

  return Number(result.meta.last_row_id);
}

async function insertRecipe(
  name: string,
  portions: number
): Promise<number> {
  const result = await env.viandas_pro_db
    .prepare("INSERT INTO recipes (name, portions) VALUES (?, ?)")
    .bind(name, portions)
    .run();

  return Number(result.meta.last_row_id);
}

async function insertRecipeIngredient(
  recipeId: number,
  ingredientId: number,
  quantity: number
): Promise<void> {
  await env.viandas_pro_db
    .prepare(
      `INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity)
       VALUES (?, ?, ?)`
    )
    .bind(recipeId, ingredientId, quantity)
    .run();
}

beforeEach(async () => {
  const drops = TABLES_IN_DROP_ORDER.map(
    (table) => `DROP TABLE IF EXISTS ${table};`
  ).join("\n");

  await env.viandas_pro_db.exec(drops);

  await applyBaseSchema();
});

describe("migración 0004: columnas agregadas", () => {
  it("agrega remaining_quantity NOT NULL DEFAULT 0 a ingredient_lots", async () => {
    await applySql(schema0004);

    const column = (await getColumns("ingredient_lots")).get(
      "remaining_quantity"
    );

    expect(column).toBeDefined();
    expect(column?.type).toBe("REAL");
    expect(column?.notnull).toBe(1);
    expect(String(column?.dflt_value)).toBe("0");
  });

  it("agrega default_shelf_life_days (5) y active (1) a recipes", async () => {
    await applySql(schema0004);

    const columns = await getColumns("recipes");
    const shelfLife = columns.get("default_shelf_life_days");
    const active = columns.get("active");

    expect(shelfLife).toBeDefined();
    expect(shelfLife?.type).toBe("INTEGER");
    expect(shelfLife?.notnull).toBe(1);
    expect(String(shelfLife?.dflt_value)).toBe("5");

    expect(active).toBeDefined();
    expect(active?.type).toBe("INTEGER");
    expect(active?.notnull).toBe(1);
    expect(String(active?.dflt_value)).toBe("1");
  });
});

describe("migración 0004: tablas e índices nuevos", () => {
  it("crea las 6 tablas nuevas y sus 11 índices, y limpia la tabla centinela", async () => {
    await applySql(schema0004);

    for (const table of NEW_TABLES) {
      expect(await tableExists(table), `falta la tabla ${table}`).toBe(true);
    }

    for (const index of NEW_INDEXES) {
      expect(await indexExists(index), `falta el índice ${index}`).toBe(true);
    }

    // La tabla centinela se borra al final del archivo: solo debe existir mientras
    // corre la migración.
    expect(await tableExists("_migration_guards")).toBe(false);
  });
});

describe("migración 0004: defaults y restricciones en uso", () => {
  it("exige motivo (reason NOT NULL) al registrar un descarte", async () => {
    await applySql(schema0004);

    const ingredientId = await insertIngredient("Pollo", "kg");
    const lotId = await insertLot(ingredientId, 2);

    const column = (await getColumns("discards")).get("reason");
    expect(column?.notnull).toBe(1);

    const insertWithoutReason = env.viandas_pro_db
      .prepare(
        `INSERT INTO discards
           (item_type, ingredient_id, lot_id, quantity, unit_cost, total_loss, discarded_at)
         VALUES ('ingredient', ?, ?, 1, 100, 100, '2026-12-01')`
      )
      .bind(ingredientId, lotId);

    await expect(insertWithoutReason.run()).rejects.toThrow();
  });

  it("un lote insertado sin remaining_quantity queda en 0: la API debe escribirlo", async () => {
    await applySql(schema0004);

    const ingredientId = await insertIngredient("Harina", "kg");
    await insertLot(ingredientId, 7.5);

    const lot = await env.viandas_pro_db
      .prepare(
        `SELECT quantity, remaining_quantity FROM ingredient_lots
         ORDER BY id DESC LIMIT 1`
      )
      .first<{ quantity: number; remaining_quantity: number }>();

    expect(lot?.quantity).toBe(7.5);
    // DEFAULT 0 evita el NOT NULL sin default, pero NO es stock válido: si el
    // INSERT no escribe remaining_quantity, el lote queda con 0 disponible.
    expect(lot?.remaining_quantity).toBe(0);
  });
});

describe("migración 0004: migración de datos existentes", () => {
  it("hace backfill de remaining_quantity = quantity en los lotes previos", async () => {
    // El esquema previo no tiene la columna, así que el INSERT no la menciona.
    const ingredientId = await insertIngredient("Pollo", "kg");
    await insertLot(ingredientId, 7.5);

    await applySql(schema0004);

    const lot = await env.viandas_pro_db
      .prepare("SELECT quantity, remaining_quantity FROM ingredient_lots LIMIT 1")
      .first<{ quantity: number; remaining_quantity: number }>();

    expect(lot?.remaining_quantity).toBe(lot?.quantity);
    expect(lot?.remaining_quantity).toBe(7.5);
  });

  it("normaliza las cantidades de receta a la unidad del ingrediente", async () => {
    const kilosId = await insertIngredient("Pollo", "kg");
    const unidadesId = await insertIngredient("Huevo", "unidades", 50);
    const gramosId = await insertIngredient("Queso", "g");

    const recipeId = await insertRecipe("Milanesa", 4);
    await insertRecipeIngredient(recipeId, kilosId, 0.3);
    await insertRecipeIngredient(recipeId, unidadesId, 150);
    await insertRecipeIngredient(recipeId, gramosId, 250);

    await applySql(schema0004);

    const { results } = await env.viandas_pro_db
      .prepare("SELECT ingredient_id, quantity FROM recipe_ingredients")
      .all<{ ingredient_id: number; quantity: number }>();

    const quantities = new Map(
      results.map((row) => [row.ingredient_id, row.quantity])
    );

    // kg: 0.3 se guardaba en gramos -> 0.3 / 1000
    expect(quantities.get(kilosId)).toBeCloseTo(0.0003, 12);
    // unidades con grams_per_unit = 50: 150 g -> 3 unidades
    expect(quantities.get(unidadesId)).toBe(3);
    // g: ya está en la unidad del ingrediente -> sin cambios
    expect(quantities.get(gramosId)).toBe(250);
  });
});

describe("migración 0004: guardas", () => {
  it("aborta sin dejar cambios si un ingrediente en unidades no tiene grams_per_unit", async () => {
    // HGuevo: unit = 'unidades' y grams_per_unit = NULL, usado en una receta.
    // La guarda 0.3 debe cortar antes de tocar el esquema.
    const ingredientId = await insertIngredient("HGuevo", "unidades", null);
    const recipeId = await insertRecipe("Tortilla", 2);
    await insertRecipeIngredient(recipeId, ingredientId, 150);

    // La guarda 0.3 corta por el CHECK de la tabla centinela (no por un error de
    // sintaxis en otra parte del archivo).
    let migrationError: unknown = null;
    try {
      await applySql(schema0004);
    } catch (error) {
      migrationError = error;
    }
    expect(migrationError).toBeInstanceOf(Error);
    expect(String((migrationError as Error).message)).toMatch(
      /CHECK constraint failed/i
    );

    // La tabla centinela queda a mitad de camino: prueba de que la migración
    // llegó a las guardas y abortó antes de tocar el esquema.
    expect(await tableExists("_migration_guards")).toBe(true);

    // Nada a medias: sin columna nueva, sin tablas nuevas, sin registro.
    expect((await getColumns("ingredient_lots")).has("remaining_quantity")).toBe(
      false
    );

    for (const table of NEW_TABLES) {
      expect(await tableExists(table), `no debería existir ${table}`).toBe(
        false
      );
    }

    expect(await isMigrationRecorded("0004_mvp_core.sql")).toBe(false);

    // El dato original sigue intacto (no se normalizó).
    const row = await env.viandas_pro_db
      .prepare("SELECT quantity FROM recipe_ingredients LIMIT 1")
      .first<{ quantity: number }>();
    expect(row?.quantity).toBe(150);
  });

  it("no se puede aplicar dos veces (guarda de columna ya existente)", async () => {
    await applySql(schema0004);

    await expect(applySql(schema0004)).rejects.toThrow();

    // El primer esquema sigue sano: la columna existe una sola vez.
    expect((await getColumns("ingredient_lots")).has("remaining_quantity")).toBe(
      true
    );
    expect(await tableExists("productions")).toBe(true);
  });
});
