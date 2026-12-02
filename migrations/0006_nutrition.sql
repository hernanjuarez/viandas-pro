-- =============================================================================
-- Migración 0006 — Nutrición por ingrediente
-- Objetivo: guardar información nutricional por ingrediente (calorías, proteínas,
-- carbohidratos y grasas) para poder calcular los valores de una vianda a partir
-- de sus recetas.
--
-- Depende de: 0001 (tabla ingredients), 0005 (cierre de ingredientes E2).
--
-- Reversión conceptual (no ejecutar salvo autorización explícita):
--   DROP TABLE ingredient_nutrition;
--   La tabla solo contiene datos cargados después de esta migración, así que la
--   reversión no reconstruye nada del historial de compras, producciones o ventas.
--
-- Sin BEGIN/COMMIT: el runner de migraciones de wrangler ya envuelve el archivo
-- en una transacción, así que este archivo debe ser atómico por sí mismo.
--
-- IMPORTANTE — no hay backfill: no se completa ninguna fila para los ingredientes
-- existentes ni se inventan valores. La ausencia de fila significa "información
-- pendiente"; la UI debe mostrarlo así y nunca tratar NULL como 0.
--
-- Los cuatro valores son SIEMPRE por 100 gramos del ingrediente, incluso si el
-- ingrediente se inventaría en ml, l o unidades: la conversión a gramos vive en
-- src/shared/ y en la API, no en el esquema.
-- Sin ROUND y sin columnas calculadas: las calorías se cargan manualmente y NO se
-- derivan de los macros. Sin `source` ni columnas extra; la PK alcanza y no hace
-- falta otro índice.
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

-- 0.1 La tabla ya existe: la migración ya se aplicó (evita pisar datos cargados).
INSERT INTO _migration_guards (ok)
SELECT 0 FROM (SELECT 1) WHERE EXISTS (
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ingredient_nutrition'
);


-- -----------------------------------------------------------------------------
-- 1. NUTRICIÓN POR INGREDIENTE
-- Una fila por ingrediente: los valores son por 100 g (ver nota del encabezado).
-- El FK con ON DELETE CASCADE mantiene la tabla limpia si se borra un ingrediente
-- sin historial; los ingredientes con movimientos solo se desactivan (§3.7).
-- -----------------------------------------------------------------------------
CREATE TABLE ingredient_nutrition (
    ingredient_id INTEGER PRIMARY KEY,
    kcal_per_100g REAL NOT NULL CHECK (kcal_per_100g >= 0),
    protein_g_per_100g REAL NOT NULL CHECK (protein_g_per_100g >= 0),
    carbs_g_per_100g REAL NOT NULL CHECK (carbs_g_per_100g >= 0),
    fat_g_per_100g REAL NOT NULL CHECK (fat_g_per_100g >= 0),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    FOREIGN KEY (ingredient_id)
        REFERENCES ingredients(id)
        ON DELETE CASCADE
);


-- -----------------------------------------------------------------------------
-- 2. LIMPIEZA DE GUARDAS
-- -----------------------------------------------------------------------------
DROP TABLE IF EXISTS _migration_guards;
