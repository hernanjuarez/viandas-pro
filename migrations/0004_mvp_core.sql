-- =============================================================================
-- Migración 0004 — Núcleo del MVP 1.0
-- Objetivo: preparar inventario (stock consumible), recetas (vida útil y baja
-- lógica) y crear las 6 tablas del flujo producción -> viandas -> ventas -> descartes.
--
-- Depende de: 0001 (ingredients/ingredient_lots), 0002 (recipes/recipe_ingredients),
--             0003 (ingredients.grams_per_unit).
--
-- Reversión conceptual (no ejecutar en producción): eliminar las 6 tablas nuevas
-- y sus índices, quitar las columnas agregadas y deshacer la normalización
-- multiplicando por 1000 (kg/l) o por grams_per_unit (unidades). La renomalización
-- inversa NO es exacta para datos previos que ya estaban en unidad de ingrediente.
--
-- Sin BEGIN/COMMIT: el runner de migraciones de wrangler ya envuelve el archivo
-- en una transacción, así que este archivo debe ser atómico por sí mismo.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- 0. GUARDAS
-- La tabla centinela `_migration_guards` tiene CHECK (ok = 1). Cada guarda inserta
-- una fila con ok = 0 cuando la condición es peligrosa: el CHECK falla y la
-- migración aborta ANTES de tocar el esquema. Si no hay problemas, no inserta nada.
-- Es una tabla auxiliar de este archivo: se borra al principio y al final.
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS _migration_guards;

CREATE TABLE _migration_guards (
    ok INTEGER NOT NULL CHECK (ok = 1)
);

-- 0.1 La columna ya existe: la migración ya se aplicó (evita doble normalización).
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM pragma_table_info('ingredient_lots') WHERE name = 'remaining_quantity'
);

-- 0.2 Unidades desconocidas: la normalización no sabría qué hacer con ellas.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM ingredients
    WHERE unit NOT IN ('kg', 'g', 'l', 'ml', 'unidades')
);

-- 0.3 Ingrediente en `unidades` sin equivalencia: dividir por NULL/0 rompería los datos.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1
    FROM recipe_ingredients AS ri
    JOIN ingredients AS i ON i.id = ri.ingredient_id
    WHERE i.unit = 'unidades'
      AND (i.grams_per_unit IS NULL OR i.grams_per_unit <= 0)
);

-- 0.4 Cantidades no positivas en recetas: no son normalizables y romperían costos.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM recipe_ingredients WHERE quantity <= 0
);


-- -----------------------------------------------------------------------------
-- 1. STOCK CONSUMIBLE POR LOTE
-- El stock pasa a calcularse con `remaining_quantity` (stock físico = suma de
-- remaining_quantity; disponible = solo lotes no vencidos). Se agrega con
-- DEFAULT 0 porque SQLite exige un default no nulo en ADD COLUMN NOT NULL,
-- y se hace backfill en la misma migración para no dejar lotes en 0.
-- -----------------------------------------------------------------------------
ALTER TABLE ingredient_lots
ADD COLUMN remaining_quantity REAL NOT NULL DEFAULT 0;

-- Backfill sin WHERE: todas las filas existentes arrancan con su cantidad completa.
UPDATE ingredient_lots
SET remaining_quantity = quantity;


-- -----------------------------------------------------------------------------
-- 2. RECETAS: VIDA ÚTIL Y BAJA LÓGICA
-- default_shelf_life_days = 5 (regla de negocio), editable por producción.
-- active = 1 para baja lógica: nunca se borra una receta con historial.
-- -----------------------------------------------------------------------------
ALTER TABLE recipes
ADD COLUMN default_shelf_life_days INTEGER NOT NULL DEFAULT 5;

ALTER TABLE recipes
ADD COLUMN active INTEGER NOT NULL DEFAULT 1;


-- -----------------------------------------------------------------------------
-- 3. NORMALIZACIÓN DE CANTIDADES DE RECETA A LA UNIDAD DEL INGREDIENTE
-- Regla: kg/l se guardaban en gramos/ml -> dividir por 1000.
--        g/ml ya están en la unidad del ingrediente -> sin cambios.
--        unidades: la cantidad se expresaba en gramos -> dividir por grams_per_unit.
-- SIN ROUND a propósito: redondear acá perdería precisión de forma irreversible.
-- Las guardas 0.2 y 0.3 garantizan que no hay unidades raras ni divisores inválidos.
-- -----------------------------------------------------------------------------
UPDATE recipe_ingredients
SET quantity = CASE
        WHEN ingredients.unit IN ('kg', 'l') THEN recipe_ingredients.quantity / 1000.0
        WHEN ingredients.unit = 'unidades'   THEN recipe_ingredients.quantity / ingredients.grams_per_unit
        ELSE recipe_ingredients.quantity
    END
FROM ingredients
WHERE ingredients.id = recipe_ingredients.ingredient_id;


-- -----------------------------------------------------------------------------
-- 4. PRODUCCIONES (lote de viandas)
-- total_cost y cost_per_portion son snapshot: no se recalculan nunca (§5.3.5).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS productions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id INTEGER NOT NULL,
    portions REAL NOT NULL CHECK (portions > 0),
    remaining_portions REAL NOT NULL CHECK (remaining_portions >= 0),
    produced_at TEXT NOT NULL,
    expiration_date TEXT NOT NULL,
    total_cost REAL NOT NULL DEFAULT 0 CHECK (total_cost >= 0),
    cost_per_portion REAL NOT NULL DEFAULT 0 CHECK (cost_per_portion >= 0),
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (recipe_id)
        REFERENCES recipes(id)
);

-- Consumo real de ingredientes por producción (FIFO por lote).
CREATE TABLE IF NOT EXISTS production_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    production_id INTEGER NOT NULL,
    ingredient_id INTEGER NOT NULL,
    lot_id INTEGER NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_cost REAL NOT NULL CHECK (unit_cost >= 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),

    FOREIGN KEY (production_id)
        REFERENCES productions(id)
        ON DELETE CASCADE,

    FOREIGN KEY (ingredient_id)
        REFERENCES ingredients(id),

    FOREIGN KEY (lot_id)
        REFERENCES ingredient_lots(id)
);


-- -----------------------------------------------------------------------------
-- 5. VENTAS
-- total_amount y total_cost son snapshot: la ganancia histórica no se recalcula.
-- payment_method y channel son texto libre (sin CHECK) para no bloquear al usuario.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sold_at TEXT NOT NULL,
    customer_name TEXT,
    payment_method TEXT,
    channel TEXT,
    notes TEXT,
    total_amount REAL NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
    total_cost REAL NOT NULL DEFAULT 0 CHECK (total_cost >= 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Líneas de venta: vianda individual o pack personalizado (no hay catálogo de packs).
CREATE TABLE IF NOT EXISTS sale_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('vianda', 'pack')),
    description TEXT,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_price REAL NOT NULL CHECK (unit_price >= 0),
    total_price REAL NOT NULL CHECK (total_price >= 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),

    FOREIGN KEY (sale_id)
        REFERENCES sales(id)
        ON DELETE CASCADE
);

-- Composición de la línea con costo unitario snapshot de cada producción consumida.
CREATE TABLE IF NOT EXISTS sale_line_components (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_line_id INTEGER NOT NULL,
    production_id INTEGER NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_cost REAL NOT NULL CHECK (unit_cost >= 0),
    total_cost REAL NOT NULL CHECK (total_cost >= 0),

    FOREIGN KEY (sale_line_id)
        REFERENCES sale_lines(id)
        ON DELETE CASCADE,

    FOREIGN KEY (production_id)
        REFERENCES productions(id)
);


-- -----------------------------------------------------------------------------
-- 6. DESCARTES (pérdidas)
-- item_type = 'ingredient' exige ingredient_id Y lot_id: el descarte de ingrediente
-- siempre se descuenta de un lote concreto para poder ajustar el stock restante.
-- item_type = 'vianda' exige production_id (se descuenta de un lote de viandas).
-- reason es texto libre (motivos sugeridos por la app, no por el esquema).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS discards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_type TEXT NOT NULL CHECK (item_type IN ('ingredient', 'vianda')),
    ingredient_id INTEGER,
    lot_id INTEGER,
    production_id INTEGER,
    quantity REAL NOT NULL CHECK (quantity > 0),
    unit_cost REAL NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
    total_loss REAL NOT NULL DEFAULT 0 CHECK (total_loss >= 0),
    reason TEXT NOT NULL,
    discarded_at TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (ingredient_id)
        REFERENCES ingredients(id),

    FOREIGN KEY (lot_id)
        REFERENCES ingredient_lots(id),

    FOREIGN KEY (production_id)
        REFERENCES productions(id),

    CHECK (
        (item_type = 'ingredient'
            AND ingredient_id IS NOT NULL
            AND lot_id IS NOT NULL
            AND production_id IS NULL)
        OR
        (item_type = 'vianda'
            AND production_id IS NOT NULL
            AND ingredient_id IS NULL
            AND lot_id IS NULL)
    )
);


-- -----------------------------------------------------------------------------
-- 7. ÍNDICES
-- -----------------------------------------------------------------------------
-- Relaciones mínimas (§5.2).
CREATE INDEX IF NOT EXISTS idx_production_items_production
ON production_items(production_id);

CREATE INDEX IF NOT EXISTS idx_sale_lines_sale
ON sale_lines(sale_id);

CREATE INDEX IF NOT EXISTS idx_sale_line_components_sale_line
ON sale_line_components(sale_line_id);

CREATE INDEX IF NOT EXISTS idx_discards_discarded_at
ON discards(discarded_at);

CREATE INDEX IF NOT EXISTS idx_productions_produced_at
ON productions(produced_at);

CREATE INDEX IF NOT EXISTS idx_sales_sold_at
ON sales(sold_at);

-- FIFO de consumo de ingredientes: purchase_date ASC, id ASC (§4.2).
CREATE INDEX IF NOT EXISTS idx_ingredient_lots_fifo
ON ingredient_lots(ingredient_id, purchase_date, id);

-- FIFO de viandas por variedad: produced_at ASC, id ASC (§4.4).
CREATE INDEX IF NOT EXISTS idx_productions_fifo
ON productions(recipe_id, produced_at, id);

-- Vencimiento de viandas: excluir vencidas del stock vendible (§4.4).
CREATE INDEX IF NOT EXISTS idx_productions_expiration
ON productions(expiration_date);

-- Búsqueda de consumos por lote (auditoría del FIFO).
CREATE INDEX IF NOT EXISTS idx_production_items_lot
ON production_items(lot_id);

-- Detalle de qué producción consumió cada componente vendido.
CREATE INDEX IF NOT EXISTS idx_sale_line_components_production
ON sale_line_components(production_id);


-- -----------------------------------------------------------------------------
-- 8. LIMPIEZA DE GUARDAS
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS _migration_guards;


-- NOTA SOBRE TRIGGERS (deliberada): no se crean triggers para proteger
-- remaining_quantity / remaining_portions. Un trigger que resta stock se dispara
-- en cada INSERT/UPDATE y es frágil de auditar (doble descuento, bloqueos al
-- corregir datos). La consistencia la garantiza la aplicación con UPDATE
-- condicionales (`... WHERE remaining_quantity >= :qty`) dentro de batch(),
-- que además falla explícitamente si no hay stock. Por favor, no agregar
-- triggers "por las dudas": cambiaría el modelo de control de stock.
