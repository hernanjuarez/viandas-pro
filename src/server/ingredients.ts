import { roundMoney, roundUnitCost } from "../shared/money";
import { validateIngredientName } from "../shared/names";
import { isValidNutrition, type NutritionPer100g } from "../shared/nutrition";
import { isIngredientUnit, roundQuantity } from "../shared/units";

import {
  DUPLICATE_INGREDIENT_MESSAGE,
  INACTIVE_INGREDIENT_PURCHASE_MESSAGE,
  NUTRITION_REQUIRED_MESSAGE,
  isUniqueConstraintError,
} from "./errors";
import { json, rejectInvalidBusiness } from "./http";
import { listIngredientsWithLots } from "./ingredients-data";

export async function handleIngredients(
  request: Request,
  env: Env,
  businessId: number
): Promise<Response> {
  const invalidBusiness = rejectInvalidBusiness(businessId);
  if (invalidBusiness) {
    return invalidBusiness;
  }

    // RUTA DE INGREDIENTES
      if (request.method === "GET") {
        try {
          return json(await listIngredientsWithLots(env.viandas_pro_db, businessId));
        } catch (error) {
          console.error("Error al consultar ingredientes:", error);
          return json(
            { error: "No se pudieron consultar los ingredientes." },
            500
          );
        }
      }

      if (request.method === "POST") {
        try {
          const data = await request.json<{
            ingredientId?: number;
            name?: string;
            category?: string;
            quantity: number;
            unit?: string;
            totalCost: number;
            supplier?: string;
            purchaseDate: string;
            expirationDate?: string;
            minStock?: number;
            gramsPerUnit?: number | null;
            gramsPerMl?: number | string | null;
            nutrition?: NutritionPer100g;
          }>();

          const quantity = Number(data.quantity);
          const totalCost = Number(data.totalCost);

          if (
            !Number.isFinite(quantity) ||
            quantity <= 0 ||
            !Number.isFinite(totalCost) ||
            totalCost < 0 ||
            !data.purchaseDate
          ) {
            return json({ error: "Revisá los datos de la compra." }, 400);
          }

          // La cantidad se guarda con 3 decimales; si es tan chica que redondea
          // a cero, no hay stock posible y se rechaza antes de escribir nada.
          const lotQuantity = roundQuantity(quantity);

          if (lotQuantity <= 0) {
            return json(
              {
                error:
                  "La cantidad es demasiado chica: al redondear queda en cero. Usá una cantidad mayor.",
              },
              400
            );
          }

          // El importe se normaliza a 2 decimales antes de calcular el costo
          // unitario (D3: dinero a 2 decimales, costos unitarios a 6).
          const lotTotalCost = roundMoney(totalCost);

          let ingredientId: number;

          // La creación de un ingrediente nuevo ya deja escrita su primera
          // compra dentro del mismo batch atómico; en ese caso no hay que
          // volver a insertar otro lote después.
          let purchaseAlreadyWritten = false;

          // Compra de un ingrediente existente
          if (data.ingredientId !== undefined) {
            ingredientId = Number(data.ingredientId);

            if (!Number.isInteger(ingredientId) || ingredientId <= 0) {
              return json({ error: "ID de ingrediente inválido." }, 400);
            }

            // N3: la existencia se valida primero (mismo 404 que antes) y
            // después el estado. E8.1.3: la pertenencia al negocio se funde con
            // la existencia — un ingrediente de otro negocio es inexistente
            // (404), no inactivo (409) — y nunca se le crea un lote.
            const existingIngredient = await env.viandas_pro_db
              .prepare(
                "SELECT id, active FROM ingredients WHERE id = ? AND business_id = ?"
              )
              .bind(ingredientId, businessId)
              .first<{ id: number; active: number }>();

            if (!existingIngredient) {
              return json({ error: "El ingrediente no existe." }, 404);
            }

            if (existingIngredient.active !== 1) {
              return json(
                { error: INACTIVE_INGREDIENT_PURCHASE_MESSAGE },
                409
              );
            }
          } else {
            // Creación de un ingrediente nuevo
            const minStock = Number(data.minStock);
            const gramsPerUnit =
              data.gramsPerUnit === undefined ||
              data.gramsPerUnit === null ||
              data.gramsPerUnit === ("" as unknown)
                ? null
                : Number(data.gramsPerUnit);

            if (
              !data.name?.trim() ||
              !data.category ||
              !data.unit ||
              !Number.isFinite(minStock) ||
              minStock < 0
            ) {
              return json(
                { error: "Revisá los datos del ingrediente." },
                400
              );
            }

            const unit = data.unit;

            if (!isIngredientUnit(unit)) {
              return json(
                {
                  error:
                    "La unidad no es válida. Usá kg, g, l, ml o unidades.",
                },
                400
              );
            }

            if (
              gramsPerUnit !== null &&
              (!Number.isFinite(gramsPerUnit) || gramsPerUnit <= 0)
            ) {
              return json(
                { error: "El peso por unidad debe ser mayor que cero." },
                400
              );
            }

            // Nombre: se guarda tal como lo devuelve el módulo compartido
            // (trim + espacios colapsados, conservando mayúsculas y tildes) y
            // se calcula la clave normalizada para detectar duplicados.
            const nameResult = validateIngredientName(data.name);

            if (!nameResult.ok) {
              // Código interno INVALID_NAME; al usuario solo le llega el texto.
              return json({ error: nameResult.error.message }, 400);
            }

            // La consulta previa es la UX; el índice único es la garantía.
            // No se filtra por `active`: un ingrediente desactivado sigue
            // reservando su nombre para evitar confusiones. E8.1.3: la
            // duplicidad es por negocio (0007 crea los únicos compuestos).
            const duplicated = await env.viandas_pro_db
              .prepare(
                "SELECT id FROM ingredients WHERE name_key = ? AND business_id = ?"
              )
              .bind(nameResult.nameKey, businessId)
              .first();

            if (duplicated) {
              return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
            }

            // Nutrición obligatoria al crear: sin estos cuatro valores no se
            // puede calcular la nutrición de ninguna receta. Se distingue en el
            // código (faltante o inválida), no en el mensaje, y NUNCA se
            // derivan las kcal de los macros: se guardan tal como llegan.
            if (!isValidNutrition(data.nutrition)) {
              return json({ error: NUTRITION_REQUIRED_MESSAGE }, 400);
            }

            const nutrition = data.nutrition;

            // Densidad opcional: vacío es "no cargado" (null), no cero.
            const rawGramsPerMl = data.gramsPerMl;
            const gramsPerMl =
              rawGramsPerMl === undefined ||
              rawGramsPerMl === null ||
              rawGramsPerMl === ""
                ? null
                : Number(rawGramsPerMl);

            if (
              gramsPerMl !== null &&
              (!Number.isFinite(gramsPerMl) || gramsPerMl <= 0)
            ) {
              return json(
                {
                  error:
                    "La densidad debe ser mayor que cero (gramos por mililitro).",
                },
                400
              );
            }

            // Alta atómica: ingrediente + primer lote + nutrición en un solo
            // batch. Los statements corren en secuencia sobre la misma conexión
            // y transacción, pero `last_insert_rowid()` cambia con cada INSERT:
            // tras el statement 2 ya apunta al lote, no al ingrediente. Por eso
            // los statements 2 y 3 resuelven el id con una subconsulta a la fila
            // recién insertada por su clave `name_key` (única POR NEGOCIO desde
            // 0007), acotando también por `business_id` para no resolver por
            // error el ingrediente homónimo de otro negocio.
            try {
              const batchResults = await env.viandas_pro_db.batch([
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredients
                     (name, name_key, category, unit, min_stock, grams_per_unit, grams_per_ml, business_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.name,
                    nameResult.nameKey,
                    data.category,
                    unit,
                    minStock,
                    gramsPerUnit,
                    gramsPerMl,
                    businessId
                  ),
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredient_lots
                     (ingredient_id, business_id, quantity, remaining_quantity, unit_cost, supplier, purchase_date, expiration_date)
                     VALUES ((SELECT id FROM ingredients WHERE name_key = ? AND business_id = ?), ?, ?, ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.nameKey,
                    businessId, // Subselect: business_id del ingrediente.
                    businessId, // Columna: business_id del lote.
                    lotQuantity,
                    lotQuantity,
                    roundUnitCost(lotTotalCost / lotQuantity),
                    data.supplier?.trim() || null,
                    data.purchaseDate,
                    data.expirationDate || null
                  ),
                env.viandas_pro_db
                  .prepare(
                    `INSERT INTO ingredient_nutrition
                     (ingredient_id, business_id, kcal_per_100g, protein_g_per_100g, carbs_g_per_100g, fat_g_per_100g)
                     VALUES ((SELECT id FROM ingredients WHERE name_key = ? AND business_id = ?), ?, ?, ?, ?, ?)`
                  )
                  .bind(
                    nameResult.nameKey,
                    businessId, // Subselect: business_id del ingrediente.
                    businessId, // Columna: business_id de la nutrición.
                    nutrition.kcalPer100g,
                    nutrition.proteinGPer100g,
                    nutrition.carbsGPer100g,
                    nutrition.fatGPer100g
                  ),
              ]);

              ingredientId = Number(batchResults[0]?.meta.last_row_id);
              purchaseAlreadyWritten = true;
            } catch (error) {
              // Dos altas simultáneas pueden pasar la consulta previa: el
              // índice único (name_key o lower(trim(name))) corta la segunda.
              if (isUniqueConstraintError(error)) {
                return json({ error: DUPLICATE_INGREDIENT_MESSAGE }, 409);
              }

              throw error;
            }
          }

          // Registrar la compra como un lote independiente (solo la compra de
          // un ingrediente existente: el alta nueva ya lo hizo en su batch).
          // `remaining_quantity` nace igual a `quantity`: el stock se calcula
          // con ese campo y el DEFAULT 0 dejaría la compra sin stock.
          if (!purchaseAlreadyWritten) {
            await env.viandas_pro_db
              .prepare(
                `INSERT INTO ingredient_lots
                 (ingredient_id, business_id, quantity, remaining_quantity, unit_cost, supplier, purchase_date, expiration_date)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                ingredientId,
                businessId,
                lotQuantity,
                lotQuantity,
                roundUnitCost(lotTotalCost / lotQuantity),
                data.supplier?.trim() || null,
                data.purchaseDate,
                data.expirationDate || null
              )
              .run();
          }

          return json(
            {
              message: "Compra registrada correctamente.",
              id: ingredientId,
            },
            201
          );
        } catch (error) {
          console.error("Error al guardar la compra:", error);
          return json(
            { error: "No se pudo guardar la compra." },
            500
          );
        }
      }

      return json({ error: "Método no permitido." }, 405);
}
