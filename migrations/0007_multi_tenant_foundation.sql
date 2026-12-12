-- =============================================================================
-- Migración 0007 — Fundación multi-tenant (E8.1.1)
-- Objetivo: preparar el esquema para atender varios negocios sobre la MISMA base
-- D1 (D-MT-1), aislados por `business_id` (D-MT-2), con 1 usuario <-> 1 negocio
-- en v1 (`businesses.owner_user_id` único, D-MT-3). Deja creadas las tablas de
-- autenticación (sesiones y reseteos de contraseña) que E8.1.2 empezará a usar,
-- pero NO implementa auth ni toca endpoints ni código de aplicación.
--
-- Esta migración es ADITIVA y COMPATIBLE HACIA ATRÁS:
--   * Agrega `business_id` NULLABLE (sin DEFAULT, sin NOT NULL y sin FKs
--     compuestas) a todas las tablas operativas. El código actual, que inserta
--     sin `business_id`, sigue funcionando sin cambios.
--   * No toca datos de negocio: solo backfillea `business_id` para el negocio
--     legacy cuando ya existen filas operativas.
--   * El endurecimiento (NOT NULL, FKs compuestas, asignación de negocio a cada
--     usuario) queda para una migración posterior (E8.1.2+).
--
-- Depende de: 0001 (ingredients/ingredient_lots), 0002 (recipes/recipe_ingredients),
--             0003 (grams_per_unit), 0004 (productions/production_items/sales/
--             sale_lines/sale_line_components/discards), 0005 (active/name_key y
--             únicos globales de nombre), 0006 (ingredient_nutrition).
--
-- Estrategia del negocio legacy (sin asumir ID 1):
--   Si hay al menos una fila operativa (alguna raíz con datos), se inserta UNA
--   fila en `businesses` con nombre provisorio 'Negocio actual' y
--   `owner_user_id = NULL`, y se backfillea `business_id` de TODAS las tablas
--   operativas con el id de esa fila obtenido por subconsulta
--   `(SELECT id FROM businesses ORDER BY id ASC LIMIT 1)`. Nunca se usa el
--   literal 1. En una base recién creada (sin datos) NO se inserta negocio
--   legacy ni se backfillea nada.
--   El negocio legacy queda sin dueño a propósito: E8.1.2 definirá cómo lo
--   adopta el primer usuario (o si se crea desde cero). Mientras tanto, las
--   filas preexistentes quedan con un `business_id` coherente y reproducible.
--
-- Unicidad de nombres por negocio:
--   Se eliminan los únicos GLOBALES de ingredientes de 0005 y se reemplazan por
--   compuestos `(business_id, name_key)` y `(business_id, lower(trim(name)))`.
--   Solo índices: no se tocan datos. Con `business_id` NULL (escrituras del
--   código actual antes de E8.1.2) SQLite considera cada fila distinta, así que
--   el esquema no bloquea altas; la API sigue validando duplicados por `name_key`.
--
-- Reversión conceptual (no ejecutar salvo autorización explícita):
--   DROP de los índices de scoping y de los compuestos; recrear
--   `idx_ingredients_name_unique` e `idx_ingredients_name_key_unique` (puede
--   fallar si ya hay nombres repetidos entre negocios, que es justamente lo que
--   esta migración habilita); quitar las columnas `business_id` (en SQLite
--   moderno con DROP COLUMN, o reconstruyendo tablas) y eliminar las tablas
--   password_resets, sessions, businesses y users. La reversión es destructiva
--   para la separación por negocio y NO se hace en producción.
--
-- Sin BEGIN/COMMIT: el runner de migraciones de wrangler ya envuelve el archivo
-- en una transacción, así que este archivo debe ser atómico por sí mismo.
--
-- Sin ROUND y sin triggers (D7): esta migración no calcula dinero ni stock, solo
-- estructura y un backfill de pertenencia.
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

-- 0.1 La tabla `businesses` ya existe: la migración ya se aplicó (evita duplicar
--     la fundación y volver a backfillear).
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'businesses'
);

-- 0.2 La tabla `users` ya existe: mismo caso que 0.1 (estado parcial/previo).
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'
);

-- 0.3 `ingredients.business_id` ya existe: evita el ALTER TABLE duplicado.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM pragma_table_info('ingredients') WHERE name = 'business_id'
);

-- 0.4 `sessions` ya existe: estado parcial/previo de las tablas de auth.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'
);

-- 0.5 `password_resets` ya existe: estado parcial/previo de las tablas de auth.
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'password_resets'
);


-- -----------------------------------------------------------------------------
-- 1. USUARIOS (identidad)
-- Un único usuario administrador por negocio en v1 (D-MT-3). `email` se guarda
-- como texto y la unicidad se resuelve con índice sobre `lower(trim(email))`,
-- igual que el criterio de nombres de ingredientes de 0005.
-- `password_hash` y `password_salt` quedan listos para E8.1.2; esta migración no
-- escribe ni valida credenciales.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
ON users(lower(trim(email)));


-- -----------------------------------------------------------------------------
-- 2. NEGOCIOS (tenant)
-- `owner_user_id` es NULLABLE a propósito en esta fase: el negocio legacy se
-- crea sin dueño y E8.1.2 asignará el primer usuario. El índice único (que en
-- SQLite permite varios NULL) garantiza 1 usuario <-> 1 negocio para los
-- negocios que ya tengan dueño.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS businesses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_user_id INTEGER REFERENCES users(id),
    name TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_businesses_owner_unique
ON businesses(owner_user_id);


-- -----------------------------------------------------------------------------
-- 3. SESIONES Y RESETEOS DE CONTRASEÑA
-- Tablas preparadas para E8.1.2. No se usan todavía. `token_hash` es único
-- (UNIQUE) y `expires_at`/`revoked_at`/`used_at` quedan en texto ISO; la lógica
-- de expiración vive en la API, no en triggers.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash_unique
ON sessions(token_hash);

CREATE INDEX IF NOT EXISTS idx_sessions_user
ON sessions(user_id);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS password_resets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL,
    used_at TEXT,

    FOREIGN KEY (user_id)
        REFERENCES users(id)
        ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_password_resets_token_hash_unique
ON password_resets(token_hash);

CREATE INDEX IF NOT EXISTS idx_password_resets_user
ON password_resets(user_id);

CREATE INDEX IF NOT EXISTS idx_password_resets_expires_at
ON password_resets(expires_at);


-- -----------------------------------------------------------------------------
-- 4. PERTENENCIA A NEGOCIO EN TABLAS OPERATIVAS
-- `business_id` se agrega NULLABLE y sin DEFAULT para no romper al código actual
-- ni exigir backfill en bases nuevas. Las raíces (ingredients, recipes,
-- productions, sales) y las hijas llevan la columna: las raíces por ser
-- entidades de negocio y las hijas para poder filtrar/validar sin depender de
-- joins profundos. Las FKs compuestas y el NOT NULL llegan en el endurecimiento.
-- -----------------------------------------------------------------------------
ALTER TABLE ingredients
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE ingredient_lots
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE ingredient_nutrition
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE recipes
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE recipe_ingredients
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE productions
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE production_items
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE sales
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE sale_lines
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE sale_line_components
ADD COLUMN business_id INTEGER REFERENCES businesses(id);

ALTER TABLE discards
ADD COLUMN business_id INTEGER REFERENCES businesses(id);


-- -----------------------------------------------------------------------------
-- 5. NEGOCIO LEGACY + BACKFILL DE PERTENENCIA
-- Solo si ya hay datos operativos. Se usa una subconsulta para el id, nunca un
-- literal, porque el negocio actual no tiene por qué ser el 1.
-- `NOT EXISTS (SELECT 1 FROM businesses)` es una red de seguridad extra: con el
-- guard 0.1 la tabla recién se creó vacía, pero así el INSERT es idempotente.
-- -----------------------------------------------------------------------------
INSERT INTO businesses (name, owner_user_id)
SELECT 'Negocio actual', NULL
WHERE (
        EXISTS (SELECT 1 FROM ingredients)
     OR EXISTS (SELECT 1 FROM recipes)
     OR EXISTS (SELECT 1 FROM productions)
     OR EXISTS (SELECT 1 FROM sales)
    )
    AND NOT EXISTS (SELECT 1 FROM businesses);

-- Backfill de todas las tablas operativas con el mismo negocio legacy.
-- `WHERE business_id IS NULL` deja la operación acotada a las filas recién
-- agregadas. En base nueva sin datos el UPDATE no afecta filas.
UPDATE ingredients
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE ingredient_lots
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE ingredient_nutrition
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE recipes
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE recipe_ingredients
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE productions
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE production_items
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE sales
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE sale_lines
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE sale_line_components
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;

UPDATE discards
SET business_id = (SELECT id FROM businesses ORDER BY id ASC LIMIT 1)
WHERE business_id IS NULL;


-- -----------------------------------------------------------------------------
-- 6. UNICIDAD DE NOMBRE POR NEGOCIO
-- Se eliminan los únicos globales de 0005 y se reemplazan por compuestos que
-- incluyen `business_id`. Dos negocios pueden tener un ingrediente homónimo; un
-- mismo negocio no. Solo índices: no se modifican filas.
-- -----------------------------------------------------------------------------
DROP INDEX IF EXISTS idx_ingredients_name_unique;
DROP INDEX IF EXISTS idx_ingredients_name_key_unique;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_business_name_unique
ON ingredients(business_id, lower(trim(name)));

CREATE UNIQUE INDEX IF NOT EXISTS idx_ingredients_business_name_key_unique
ON ingredients(business_id, name_key);


-- -----------------------------------------------------------------------------
-- 7. ÍNDICES DE SCOPING
-- Mínimos para filtrar listados y operaciones por negocio:
--   * Raíces con índice simple cuando no hay compuesto que las cubra.
--   * FIFO y listados históricos con `business_id` como prefijo, para que las
--     consultas ya existentes (FIFO, historial, dashboard) puedan filtrar por
--     negocio sin escanear todas las filas.
-- No se duplica un índice simple de `business_id` en las tablas donde ya hay un
-- compuesto que empieza por `business_id` (ingredients, ingredient_lots,
-- productions, sales, discards), porque el prefijo ya lo cubre.
-- -----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_recipes_business
ON recipes(business_id);

CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_business
ON recipe_ingredients(business_id);

CREATE INDEX IF NOT EXISTS idx_ingredient_nutrition_business
ON ingredient_nutrition(business_id);

CREATE INDEX IF NOT EXISTS idx_production_items_business
ON production_items(business_id);

CREATE INDEX IF NOT EXISTS idx_sale_lines_business
ON sale_lines(business_id);

CREATE INDEX IF NOT EXISTS idx_sale_line_components_business
ON sale_line_components(business_id);

-- FIFO de consumo de ingredientes, ahora por negocio (§4.2).
CREATE INDEX IF NOT EXISTS idx_ingredient_lots_business_fifo
ON ingredient_lots(business_id, ingredient_id, purchase_date, id);

-- FIFO de viandas por variedad, ahora por negocio (§4.4).
CREATE INDEX IF NOT EXISTS idx_productions_business_fifo
ON productions(business_id, recipe_id, produced_at, id);

-- Stock vendible y vencimientos de viandas por negocio.
CREATE INDEX IF NOT EXISTS idx_productions_business_expiration
ON productions(business_id, expiration_date);

-- Historial de ventas por negocio y fecha.
CREATE INDEX IF NOT EXISTS idx_sales_business_sold_at
ON sales(business_id, sold_at);

-- Historial de descartes por negocio y fecha.
CREATE INDEX IF NOT EXISTS idx_discards_business_discarded_at
ON discards(business_id, discarded_at);


-- -----------------------------------------------------------------------------
-- 8. LIMPIEZA DE GUARDAS
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS _migration_guards;
