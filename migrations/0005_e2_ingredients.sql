-- =============================================================================
-- Migración 0005 — Cierre de ingredientes (E2)
-- Objetivo: habilitar la edición y la baja lógica de ingredientes (§3.7) y dejar
-- el campo de equivalencia para ingredientes que se inventarían en mililitros.
--   1. `ingredients.active` (baja lógica: 1 = activo, 0 = desactivado).
--   2. `ingredients.grams_per_ml` (equivalencia opcional g <-> ml).
--   3. Índice único de nombre que ignora mayúsculas y espacios al borde, para
--      que la API pueda avisar duplicados sin depender solo del cliente.
--   4. `ingredients.name_key`: clave normalizada del nombre (sin tildes) que
--      calcula la API, con su propio índice único, para detectar duplicados que
--      `lower()` de SQLite no ve ('ÑANDÚ' vs 'ñandú').
--
-- Depende de: 0001 (tabla ingredients), 0002 (recipes/recipe_ingredients, que
--             referencian ingredientes), 0003 (ingredients.grams_per_unit).
--
-- NOTA DE ESTADO — archivo ampliado ANTES de su primera aplicación real:
--   Al momento de agregar la sección 4, este archivo solo se había ejecutado en
--   copias aisladas y desechables (bases temporales fuera del proyecto); nunca se
--   aplicó a la base local del proyecto ni a la remota. Por eso se permitió
--   ampliarlo en lugar de crear una 0007. A partir de su primera aplicación a una
--   base real (local o remota) queda CONGELADO: la regla append-only prohíbe
--   volver a editarlo y todo cambio posterior va en una migración nueva.
--
-- Reversión conceptual (no ejecutar salvo autorización explícita):
--   DROP INDEX IF EXISTS idx_ingredients_name_key_unique;
--   DROP INDEX IF EXISTS idx_ingredients_name_unique;
--   y quitar las columnas `active`, `grams_per_ml` y `name_key`.
--   `active` y `name_key` se reconstruyen desde los datos existentes (1 por
--   DEFAULT y lower(trim(name)) respectivamente) y `grams_per_ml` queda NULL, así
--   que no se pierde información del historial de compras, producciones o ventas.
--   SQLite no permite DROP COLUMN en versiones viejas: se haría con una tabla
--   nueva y copia de datos, pero el resultado lógico es el mismo.
--
-- Sin BEGIN/COMMIT: el runner de migraciones de wrangler ya envuelve el archivo
-- en una transacción, así que este archivo debe ser atómico por sí mismo.
--
-- Backfill: solo en `name_key` (§4), calculado con lower(trim(name)). Las filas
-- existentes heredan active = 1 por DEFAULT y grams_per_ml = NULL; esos datos no
-- se tocan.
-- Sin CHECK en las columnas nuevas (`active`, `grams_per_ml` y `name_key`, igual
-- que `recipes.active` en 0004 y `grams_per_unit` en 0003): la validación vive en
-- la API.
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

-- 0.1 La columna `active` ya existe: la migración ya se aplicó.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM pragma_table_info('ingredients') WHERE name = 'active'
);

-- 0.2 La columna `grams_per_ml` ya existe: la migración ya se aplicó.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM pragma_table_info('ingredients') WHERE name = 'grams_per_ml'
);

-- 0.3 Nombres repetidos: el índice único no se podría crear y quedarían datos
--     ambiguos (dos ingredientes indistinguibles para el usuario). Se comparan
--     los nombres normalizados igual que el índice: lower(trim(name)).
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1
    FROM ingredients
    GROUP BY lower(trim(name))
    HAVING COUNT(*) > 1
);

-- 0.4 La columna `name_key` ya existe: la migración ya se aplicó (o alguien la
--     agregó por fuera). Abortar evita el ALTER TABLE duplicado.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM pragma_table_info('ingredients') WHERE name = 'name_key'
);


-- -----------------------------------------------------------------------------
-- 1. BAJA LÓGICA DE INGREDIENTES
-- Nunca se borra físicamente un ingrediente con historial (§3.7): se desactiva
-- y deja de ofrecerse para nuevas compras, recetas, producciones y ventas.
-- -----------------------------------------------------------------------------
ALTER TABLE ingredients
ADD COLUMN active INTEGER NOT NULL DEFAULT 1;


-- -----------------------------------------------------------------------------
-- 2. EQUIVALENCIA GRAMOS <-> MILILITROS
-- Opcional y sin backfill: NULL significa "no cargado", no cero. Solo se usa
-- para mostrar equivalencias y para quienes cargan un ingrediente líquido por
-- peso; no participa del cálculo de costos de recetas.
-- -----------------------------------------------------------------------------
ALTER TABLE ingredients
ADD COLUMN grams_per_ml REAL;


-- -----------------------------------------------------------------------------
-- 3. UNICIDAD DE NOMBRE
-- Índice único sobre el nombre normalizado: evita "Pollo" y "pollo " como dos
-- ingredientes distintos. La API valida y avisa en español; el índice es la red
-- de seguridad del esquema.
-- -----------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_name_unique
ON ingredients(lower(trim(name)));


-- -----------------------------------------------------------------------------
-- 4. CLAVE NORMALIZADA DE NOMBRE (TILDES Y Ñ)
-- `lower()` de SQLite solo pasa a minúsculas ASCII, así que 'ÑANDÚ' y 'ñandú'
-- quedan distintos y podrían convivir como dos ingredientes en el índice de la
-- sección 3. La API calcula en TypeScript una clave sin tildes, sin ñ y sin
-- espacios sobrantes, la guarda en esta columna y el índice único de abajo
-- compara la clave ya normalizada.
--
-- La columna es NULLABLE a propósito: no se puede agregar NOT NULL sin DEFAULT,
-- y un DEFAULT '' haría que el segundo INSERT directo sin clave fallara por el
-- índice único con un error de base confuso en vez de un error de negocio.
-- NULL = fila escrita por fuera de la API (SQL directo, scripts, tests); la API
-- siempre escribe la clave.
-- -----------------------------------------------------------------------------
ALTER TABLE ingredients
ADD COLUMN name_key TEXT;


-- Backfill en SQL puro: es la única aproximación posible, porque quitar
-- diacríticos requiere una extensión que D1 no garantiza.
--   (a) Los 4 ingredientes actuales son ASCII, así que la clave calculada acá
--       coincide exactamente con la que calculará la app.
--   (b) La API recalcula la clave en cada edición, así que una fila con tilde
--       se autocorrige la primera vez que se edita.
UPDATE ingredients
SET name_key = lower(trim(name));


-- Índice único sobre la clave: cubre tildes/ñ cuando escribe la API.
-- NO reemplaza a idx_ingredients_name_unique: se complementan.
--   * idx_ingredients_name_unique (sección 3) = red de seguridad para cualquier
--     escritura SQL directa (tests, scripts, importaciones) que no pasa por la
--     API y por lo tanto deja name_key en NULL.
--   * idx_ingredients_name_key_unique = unicidad real de negocio cuando la API
--     escribe, porque compara sin tildes.
-- SQLite considera distintos los NULL, así que varias filas sin clave no se
-- bloquean entre sí: cada índice protege su propio escenario.
CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_name_key_unique
ON ingredients(name_key);


-- -----------------------------------------------------------------------------
-- 5. LIMPIEZA DE GUARDAS
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS _migration_guards;
