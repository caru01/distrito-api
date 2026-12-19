/**
 * inventory_advanced_api.js
 * Distrito BG - Módulo Avanzado de Inventario
 * 
 * Funcionalidades:
 * 1. Directorio & Gestión de Proveedores (CRUD + historial de compras + métricas).
 * 2. Sub-recetas & Lotes de Producción Interna (elaboraciones de cocina: salsas, carnes, aderezos).
 * 3. Recetas de Modificadores / Adiciones (deducción automática de tocineta extra, salsas, etc.).
 * 4. Auditoría y Conciliación Rápida de Inventario Físico (conteos de cierre de semana).
 * 5. Reporte de Valoración Total y KPIs Macroeconómicos del Inventario.
 * 6. Generador Inteligente de Pedidos a Proveedores vía WhatsApp.
 */

const { httpError, sendInternalError } = require('./src/http-errors');

module.exports = function(app, { pool, authenticateToken }) {

  // ==========================================
  // 1. GESTIÓN DE PROVEEDORES
  // ==========================================

  // Listar proveedores con estadísticas de compras e insumos que suministran (con comparador de precios)
  app.get('/api/pedidos/admin/suppliers', authenticateToken, async (req, res) => {
    try {
      const [{ rows }, { rows: priceRows }] = await Promise.all([
        pool.query(`
          SELECT 
            s.id,
            s.name,
            s.contact_name,
            s.phone,
            s.email,
            s.nit,
            s.address,
            s.category,
            s.payment_terms,
            s.notes,
            s.is_active,
            s.created_at,
            s.updated_at,
            COUNT(p.id)::int AS purchases_count,
            COALESCE(SUM(p.total_cost), 0)::numeric(14,2) AS total_spent,
            MAX(p.purchase_date) AS last_purchase_date
          FROM pedidos_app_suppliers s
          LEFT JOIN pedidos_app_inventory_purchases p 
            ON p.supplier_id = s.id OR LOWER(TRIM(p.supplier)) = LOWER(TRIM(s.name))
          GROUP BY s.id
          ORDER BY s.is_active DESC, s.name ASC
        `),
        pool.query(`
          WITH ranked AS (
            SELECT
              COALESCE(s.id::text, LOWER(TRIM(p.supplier))) AS sup_key,
              s.id AS supplier_id,
              LOWER(TRIM(COALESCE(s.name, p.supplier))) AS supplier_lower,
              inv.id AS inventory_id,
              inv.name AS inventory_name,
              inv.unit,
              p.unit_cost::numeric(14,4) AS unit_cost,
              p.total_cost::numeric(14,2) AS total_cost,
              p.quantity::numeric(14,4) AS quantity,
              to_char(p.purchase_date, 'YYYY-MM-DD') AS purchase_date,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(s.id::text, LOWER(TRIM(p.supplier))), inv.id
                ORDER BY p.purchase_date DESC, p.id DESC
              ) AS rn
            FROM pedidos_app_inventory_purchases p
            JOIN pedidos_app_inventory inv ON inv.id = p.inventory_id
            LEFT JOIN pedidos_app_suppliers s
              ON p.supplier_id = s.id OR LOWER(TRIM(p.supplier)) = LOWER(TRIM(s.name))
          )
          SELECT
            r1.supplier_id,
            r1.supplier_lower,
            r1.inventory_id,
            r1.inventory_name,
            r1.unit,
            r1.unit_cost AS last_unit_cost,
            r1.total_cost AS last_total_cost,
            r1.quantity AS last_quantity,
            r1.purchase_date AS last_purchase_date,
            r2.unit_cost AS prev_unit_cost,
            r2.purchase_date AS prev_purchase_date
          FROM ranked r1
          LEFT JOIN ranked r2
            ON r2.sup_key = r1.sup_key AND r2.inventory_id = r1.inventory_id AND r2.rn = 2
          WHERE r1.rn = 1
          ORDER BY r1.inventory_name ASC
        `),
      ]);

      const itemsBySupId = new Map();
      const itemsBySupLower = new Map();
      for (const pr of priceRows) {
        const last = Number(pr.last_unit_cost) || 0;
        const prev = pr.prev_unit_cost !== null && pr.prev_unit_cost !== undefined ? Number(pr.prev_unit_cost) : null;
        const pctChange = prev && prev > 0 ? Math.round(((last - prev) / prev) * 1000) / 10 : null;
        const entry = {
          inventory_id: pr.inventory_id,
          name: pr.inventory_name,
          unit: pr.unit,
          last_unit_cost: last,
          prev_unit_cost: prev,
          pct_change: pctChange,
          last_purchase_date: pr.last_purchase_date,
          prev_purchase_date: pr.prev_purchase_date,
        };
        if (pr.supplier_id) {
          const k = String(pr.supplier_id);
          if (!itemsBySupId.has(k)) itemsBySupId.set(k, []);
          itemsBySupId.get(k).push(entry);
        } else if (pr.supplier_lower) {
          if (!itemsBySupLower.has(pr.supplier_lower)) itemsBySupLower.set(pr.supplier_lower, []);
          itemsBySupLower.get(pr.supplier_lower).push(entry);
        }
      }

      const enriched = rows.map((s) => ({
        ...s,
        supplied_items: itemsBySupId.get(String(s.id))
          || itemsBySupLower.get(String(s.name || '').trim().toLowerCase())
          || [],
      }));

      res.json({ status: 'ok', suppliers: enriched });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible listar los proveedores.', { component: 'inventory-advanced-api' });
    }
  });

  // Crear proveedor
  app.post('/api/pedidos/admin/suppliers', authenticateToken, async (req, res) => {
    try {
      const { name, contact_name, phone, email, nit, address, category, payment_terms, notes } = req.body;
      if (!name?.trim()) {
        return res.status(400).json({ status: 'error', error: 'El nombre del proveedor es obligatorio' });
      }

      const { rows } = await pool.query(`
        INSERT INTO pedidos_app_suppliers 
          (name, contact_name, phone, email, nit, address, category, payment_terms, notes)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (name) DO UPDATE 
          SET contact_name = COALESCE(EXCLUDED.contact_name, pedidos_app_suppliers.contact_name),
              phone = COALESCE(EXCLUDED.phone, pedidos_app_suppliers.phone),
              email = COALESCE(EXCLUDED.email, pedidos_app_suppliers.email),
              nit = COALESCE(EXCLUDED.nit, pedidos_app_suppliers.nit),
              address = COALESCE(EXCLUDED.address, pedidos_app_suppliers.address),
              category = COALESCE(EXCLUDED.category, pedidos_app_suppliers.category),
              payment_terms = COALESCE(EXCLUDED.payment_terms, pedidos_app_suppliers.payment_terms),
              notes = COALESCE(EXCLUDED.notes, pedidos_app_suppliers.notes),
              is_active = TRUE,
              updated_at = NOW()
        RETURNING *
      `, [
        name.trim(),
        contact_name?.trim() || null,
        phone?.trim() || null,
        email?.trim() || null,
        nit?.trim() || null,
        address?.trim() || null,
        category?.trim() || 'General',
        payment_terms?.trim() || 'Contado',
        notes?.trim() || null
      ]);

      res.json({ status: 'ok', supplier: rows[0] });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible registrar el proveedor.', { component: 'inventory-advanced-api' });
    }
  });

  // Editar proveedor
  app.put('/api/pedidos/admin/suppliers/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { name, contact_name, phone, email, nit, address, category, payment_terms, notes, is_active } = req.body;

      const { rows } = await pool.query(`
        UPDATE pedidos_app_suppliers
        SET name = COALESCE($1, name),
            contact_name = COALESCE($2, contact_name),
            phone = COALESCE($3, phone),
            email = COALESCE($4, email),
            nit = COALESCE($5, nit),
            address = COALESCE($6, address),
            category = COALESCE($7, category),
            payment_terms = COALESCE($8, payment_terms),
            notes = COALESCE($9, notes),
            is_active = COALESCE($10, is_active),
            updated_at = NOW()
        WHERE id = $11
        RETURNING *
      `, [
        name?.trim() || null,
        contact_name?.trim() || null,
        phone?.trim() || null,
        email?.trim() || null,
        nit?.trim() || null,
        address?.trim() || null,
        category?.trim() || null,
        payment_terms?.trim() || null,
        notes?.trim() || null,
        typeof is_active === 'boolean' ? is_active : null,
        id
      ]);

      if (!rows.length) {
        return res.status(404).json({ status: 'error', error: 'Proveedor no encontrado' });
      }

      res.json({ status: 'ok', supplier: rows[0] });
    } catch (error) {
      if (error?.code === '23505') {
        return res.status(409).json({ status: 'error', error: 'Ya existe otro proveedor con ese nombre.' });
      }
      return sendInternalError(res, error, 'No fue posible actualizar el proveedor.', { component: 'inventory-advanced-api' });
    }
  });

  // Eliminar o desactivar proveedor
  app.delete('/api/pedidos/admin/suppliers/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      // Verificar si tiene compras asociadas
      const { rows: pRows } = await pool.query(
        'SELECT id FROM pedidos_app_inventory_purchases WHERE supplier_id = $1 LIMIT 1',
        [id]
      );
      if (pRows.length > 0) {
        // En lugar de borrarlo físicamente, desactivarlo para mantener integridad contable
        await pool.query('UPDATE pedidos_app_suppliers SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [id]);
        return res.json({ status: 'ok', message: 'Proveedor desactivado (posee compras en el historial)' });
      }

      await pool.query('DELETE FROM pedidos_app_suppliers WHERE id = $1', [id]);
      res.json({ status: 'ok', message: 'Proveedor eliminado correctamente' });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible eliminar el proveedor.', { component: 'inventory-advanced-api' });
    }
  });


  // ==========================================
  // 2. SUB-RECETAS & PRODUCCIÓN INTERNA
  // ==========================================

  // Obtener sub-recetas (insumos preparados y sus ingredientes base)
  app.get('/api/pedidos/admin/subrecipes', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT 
          sr.id,
          sr.target_inventory_id,
          sr.ingredient_inventory_id,
          sr.quantity::numeric(14,4) AS quantity,
          sr.notes,
          sr.created_at,
          sr.updated_at,
          target.name AS target_name,
          target.unit AS target_unit,
          target.stock AS target_stock,
          COALESCE(target.average_cost, 0)::numeric(14,2) AS target_cost,
          ing.name AS ingredient_name,
          ing.unit AS ingredient_unit,
          ing.stock AS ingredient_stock,
          COALESCE(ing.average_cost, ing.unit_cost, 0)::numeric(14,4) AS ingredient_cost,
          (sr.quantity * COALESCE(ing.average_cost, ing.unit_cost, 0))::numeric(14,2) AS ingredient_subtotal
        FROM pedidos_app_subrecipes sr
        JOIN pedidos_app_inventory target ON sr.target_inventory_id = target.id
        JOIN pedidos_app_inventory ing ON sr.ingredient_inventory_id = ing.id
        ORDER BY target.name ASC, ing.name ASC
      `);

      // Agrupar por producto preparado (target)
      const grouped = {};
      for (const row of rows) {
        const key = row.target_inventory_id;
        if (!grouped[key]) {
          grouped[key] = {
            target_inventory_id: row.target_inventory_id,
            target_name: row.target_name,
            target_unit: row.target_unit,
            target_stock: Number(row.target_stock) || 0,
            target_cost: Number(row.target_cost) || 0,
            ingredients: [],
            theoretical_unit_cost: 0
          };
        }
        grouped[key].ingredients.push({
          id: row.id,
          ingredient_inventory_id: row.ingredient_inventory_id,
          ingredient_name: row.ingredient_name,
          ingredient_unit: row.ingredient_unit,
          ingredient_stock: Number(row.ingredient_stock) || 0,
          quantity: Number(row.quantity),
          ingredient_cost: Number(row.ingredient_cost),
          ingredient_subtotal: Number(row.ingredient_subtotal),
          notes: row.notes
        });
        grouped[key].theoretical_unit_cost += Number(row.ingredient_subtotal);
      }

      res.json({ 
        status: 'ok', 
        subrecipes: rows, 
        grouped: Object.values(grouped) 
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible listar las sub-recetas.', { component: 'inventory-advanced-api' });
    }
  });

  // Guardar / asociar ingrediente a sub-receta
  app.post('/api/pedidos/admin/subrecipes', authenticateToken, async (req, res) => {
    const client = await pool.connect();
    try {
      const { target_inventory_id, ingredient_inventory_id, quantity, notes } = req.body;
      const qty = Number(quantity);

      if (!target_inventory_id || !ingredient_inventory_id) {
        return res.status(400).json({ status: 'error', error: 'Se requiere insumo preparado e ingrediente' });
      }
      if (target_inventory_id === ingredient_inventory_id) {
        return res.status(400).json({ status: 'error', error: 'Un insumo no puede ser ingrediente de sí mismo' });
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ status: 'error', error: 'La cantidad debe ser mayor a 0' });
      }

      await client.query('BEGIN');

      // Marcar insumo destino como preparado
      await client.query(
        'UPDATE pedidos_app_inventory SET is_prepared = TRUE, updated_at = NOW() WHERE id = $1',
        [target_inventory_id]
      );

      const { rows } = await client.query(`
        INSERT INTO pedidos_app_subrecipes 
          (target_inventory_id, ingredient_inventory_id, quantity, notes)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (target_inventory_id, ingredient_inventory_id) 
        DO UPDATE SET quantity = $3, notes = $4, updated_at = NOW()
        RETURNING *
      `, [target_inventory_id, ingredient_inventory_id, qty, notes || null]);

      await client.query('COMMIT');
      res.json({ status: 'ok', subrecipe: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error?.code === '23503' || error?.code === '22P02') {
        return res.status(400).json({ status: 'error', error: 'El insumo preparado o ingrediente especificado no es válido.' });
      }
      return sendInternalError(res, error, 'No fue posible guardar el ingrediente en la sub-receta.', { component: 'inventory-advanced-api' });
    } finally {
      client.release();
    }
  });

  // Eliminar ingrediente de sub-receta
  app.delete('/api/pedidos/admin/subrecipes/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      await pool.query('DELETE FROM pedidos_app_subrecipes WHERE id = $1', [id]);
      res.json({ status: 'ok', message: 'Ingrediente eliminado de la subreceta' });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible eliminar el ingrediente de la sub-receta.', { component: 'inventory-advanced-api' });
    }
  });

  // Ejecutar Lote de Producción (Cocina elabora salsa, carne, etc. -> Descuenta materias primas y suma preparado)
  app.post('/api/pedidos/admin/production/produce', authenticateToken, async (req, res) => {
    const { target_inventory_id, quantity_produced, notes, produced_by } = req.body;
    const qtyProduced = Number(quantity_produced);

    if (!target_inventory_id) {
      return res.status(400).json({ status: 'error', error: 'Debes seleccionar el insumo preparado a producir' });
    }
    if (!Number.isFinite(qtyProduced) || qtyProduced <= 0) {
      return res.status(400).json({ status: 'error', error: 'La cantidad producida debe ser mayor a 0' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Obtener detalles del insumo preparado
      const { rows: targetRows } = await client.query(
        'SELECT id, name, unit, stock, average_cost FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE',
        [target_inventory_id]
      );
      if (!targetRows.length) throw httpError(400, 'El insumo preparado no existe');
      const targetItem = targetRows[0];

      // 2. Obtener fórmula de sub-receta
      const { rows: ingredients } = await client.query(`
        SELECT 
          sr.ingredient_inventory_id,
          sr.quantity AS formula_qty,
          inv.name AS ingredient_name,
          inv.unit AS ingredient_unit,
          COALESCE(inv.stock, 0) AS current_stock,
          COALESCE(inv.average_cost, inv.unit_cost, 0) AS unit_cost
        FROM pedidos_app_subrecipes sr
        JOIN pedidos_app_inventory inv ON sr.ingredient_inventory_id = inv.id
        WHERE sr.target_inventory_id = $1
        FOR UPDATE OF inv
      `, [target_inventory_id]);

      if (!ingredients.length) {
        throw httpError(400, `El insumo "${targetItem.name}" no tiene ingredientes configurados en su sub-receta técnica.`);
      }

      // 3. Crear el registro del Lote de Producción
      const { rows: batchRows } = await client.query(`
        INSERT INTO pedidos_app_production_batches
          (target_inventory_id, quantity_produced, produced_by, notes)
        VALUES ($1, $2, $3, $4)
        RETURNING id
      `, [
        target_inventory_id,
        qtyProduced,
        produced_by?.trim() || req.user?.username || 'Cocina',
        notes?.trim() || `Producción de ${qtyProduced} ${targetItem.unit}`
      ]);
      const batchId = batchRows[0].id;

      let totalBatchCost = 0;
      const consumedDetails = [];

      // 4. Descontar cada materia prima y registrar movimiento de kardex
      for (const ing of ingredients) {
        const qtyToDeduct = Number(ing.formula_qty) * qtyProduced;
        const currentStock = Number(ing.current_stock);
        const newStock = currentStock - qtyToDeduct; // Puede quedar temporalmente negativo si cocinaron sin registrar compra previa
        const unitCost = Number(ing.unit_cost) || 0;
        const subtotalCost = qtyToDeduct * unitCost;
        totalBatchCost += subtotalCost;

        // Actualizar stock de materia prima
        await client.query(
          'UPDATE pedidos_app_inventory SET stock = $1, updated_at = NOW() WHERE id = $2',
          [newStock, ing.ingredient_inventory_id]
        );

        // Registrar en Kardex
        await client.query(`
          INSERT INTO pedidos_app_product_stock_movements
            (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, batch_id, reason, created_by)
          VALUES ($1, 'PRODUCCION_CONSUMO', $2, $3, $4, $5, $6, $7, $8)
        `, [
          ing.ingredient_inventory_id,
          -qtyToDeduct,
          newStock,
          unitCost,
          subtotalCost,
          batchId,
          `Consumo para producción lote #${batchId}: ${targetItem.name} (${qtyProduced} ${targetItem.unit})`,
          req.user?.username || 'Cocina'
        ]);

        consumedDetails.push({
          ingredient: ing.ingredient_name,
          deducted: qtyToDeduct,
          unit: ing.ingredient_unit,
          newStock
        });
      }

      // 5. Calcular nuevo costo unitario promedio del preparado
      const unitCostProduced = qtyProduced > 0 ? (totalBatchCost / qtyProduced) : 0;
      const prevTargetStock = Math.max(0, Number(targetItem.stock) || 0);
      const prevTargetCost = Number(targetItem.average_cost) || 0;
      const newTargetStock = prevTargetStock + qtyProduced;
      
      // Costo promedio ponderado del producto elaborado
      let newAverageCost = unitCostProduced;
      if (newTargetStock > 0 && prevTargetStock > 0) {
        newAverageCost = ((prevTargetStock * prevTargetCost) + totalBatchCost) / newTargetStock;
      }

      // 6. Actualizar stock y costo promedio del insumo preparado
      await client.query(`
        UPDATE pedidos_app_inventory
        SET stock = $1,
            average_cost = $2,
            unit_cost = $2,
            is_prepared = TRUE,
            updated_at = NOW()
        WHERE id = $3
      `, [newTargetStock, newAverageCost, target_inventory_id]);

      // 7. Actualizar el lote con los costos finales calculados
      await client.query(`
        UPDATE pedidos_app_production_batches
        SET total_cost = $1, unit_cost = $2
        WHERE id = $3
      `, [totalBatchCost, unitCostProduced, batchId]);

      // 8. Registrar entrada en Kardex del insumo elaborado
      await client.query(`
        INSERT INTO pedidos_app_product_stock_movements
          (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, batch_id, reason, created_by)
        VALUES ($1, 'PRODUCCION_ENTRADA', $2, $3, $4, $5, $6, $7, $8)
      `, [
        target_inventory_id,
        qtyProduced,
        newTargetStock,
        unitCostProduced,
        totalBatchCost,
        batchId,
        `Entrada por producción interna lote #${batchId} (+${qtyProduced} ${targetItem.unit})`,
        req.user?.username || 'Cocina'
      ]);

      await client.query('COMMIT');

      res.json({
        status: 'ok',
        batch_id: batchId,
        target_item: targetItem.name,
        quantity_produced: qtyProduced,
        unit: targetItem.unit,
        new_stock: newTargetStock,
        unit_cost: unitCostProduced,
        total_cost: totalBatchCost,
        consumed: consumedDetails
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return sendInternalError(res, error, 'No fue posible registrar el lote de producción.', { component: 'inventory-advanced-api' });
    } finally {
      client.release();
    }
  });

  // Historial de lotes de producción
  app.get('/api/pedidos/admin/production/batches', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT 
          pb.id,
          pb.target_inventory_id,
          pb.quantity_produced::numeric(14,4) AS quantity_produced,
          pb.total_cost::numeric(14,2) AS total_cost,
          pb.unit_cost::numeric(14,4) AS unit_cost,
          pb.produced_by,
          pb.notes,
          pb.created_at,
          inv.name AS target_name,
          inv.unit AS target_unit
        FROM pedidos_app_production_batches pb
        JOIN pedidos_app_inventory inv ON pb.target_inventory_id = inv.id
        ORDER BY pb.created_at DESC
        LIMIT 100
      `);
      res.json({ status: 'ok', batches: rows });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible consultar los lotes de producción.', { component: 'inventory-advanced-api' });
    }
  });

  // ==========================================
  // PLAN DE PRODUCCIÓN MRP EN BASE DE DATOS
  // ==========================================

  // Obtener plan de producción activo
  app.get('/api/pedidos/admin/production/plan', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT id, name, is_active, plan_data, notes, created_by, updated_at
        FROM pedidos_app_production_plans
        WHERE is_active = TRUE
        ORDER BY id ASC
        LIMIT 1
      `);
      if (!rows.length) {
        return res.json({ status: 'ok', plan: {}, name: 'Plan Principal Activo' });
      }
      res.json({
        status: 'ok',
        plan: rows[0].plan_data || {},
        name: rows[0].name,
        updated_at: rows[0].updated_at
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible consultar el plan de producción.', { component: 'inventory-advanced-api' });
    }
  });

  // Guardar / Actualizar plan de producción activo
  app.post('/api/pedidos/admin/production/plan', authenticateToken, async (req, res) => {
    try {
      const { plan, name, notes } = req.body;
      const cleanPlan = (plan && typeof plan === 'object') ? plan : {};
      const planName = (typeof name === 'string' && name.trim()) ? name.trim() : 'Plan Principal Activo';
      const createdBy = req.user?.username || 'Admin';

      const { rows } = await pool.query(`
        INSERT INTO pedidos_app_production_plans (id, name, is_active, plan_data, notes, created_by, updated_at)
        VALUES (1, $1, TRUE, $2, $3, $4, NOW())
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          plan_data = EXCLUDED.plan_data,
          notes = COALESCE(EXCLUDED.notes, pedidos_app_production_plans.notes),
          created_by = EXCLUDED.created_by,
          updated_at = NOW()
        RETURNING id, name, is_active, plan_data, updated_at
      `, [planName, JSON.stringify(cleanPlan), notes || null, createdBy]);

      res.json({
        status: 'ok',
        plan: rows[0].plan_data || {},
        name: rows[0].name,
        updated_at: rows[0].updated_at
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible guardar el plan de producción.', { component: 'inventory-advanced-api' });
    }
  });

  // Reiniciar / Limpiar metas del plan de producción activo
  app.delete('/api/pedidos/admin/production/plan', authenticateToken, async (req, res) => {
    try {
      await pool.query(`
        UPDATE pedidos_app_production_plans
        SET plan_data = '{}'::jsonb, updated_at = NOW()
        WHERE id = 1
      `);
      res.json({ status: 'ok', message: 'Plan de producción reiniciado', plan: {} });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible reiniciar el plan de producción.', { component: 'inventory-advanced-api' });
    }
  });

  // ==========================================
  // PRESUPUESTO OPERATIVO EDITABLE & SOBRES DIARIOS / SEMANALES
  // (Sin descontar inventario por proyecciones ni duplicar compras de receta)
  // ==========================================

  const DEFAULT_FINANCIAL_BUDGET = {
    horizon: 'SEMANAL', // 'SEMANAL' | 'DIARIO'
    use_schedule_days: true,
    custom_operating_days_per_week: 5,
    weeks_per_month: 4,
    deduct_registered_expenses: true,
    items: [
      {
        id: 'var_salsas',
        group: 'VARIABLE_COCINA',
        name: 'Salsas (Mayonesa, Crema Leña, Salsa Piña, Mostaza)',
        amount: 145000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: '',
        expense_keywords: ['mayonesa', 'crema leña', 'salsa', 'mostaza', 'piña bolson', 'zafran', 'hellmann']
      },
      {
        id: 'var_verduras',
        group: 'VARIABLE_COCINA',
        name: 'Verduras Frescas (Lechuga diaria, Cebolla, Pepinillo, Piña)',
        amount: 135000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: '',
        expense_keywords: ['lechuga', 'verdura', 'cebolla', 'tomate', 'pepinillo', 'hojita', 'ojita']
      },
      {
        id: 'var_aceite',
        group: 'VARIABLE_COCINA',
        name: 'Aceite de Fritura',
        amount: 270000,
        frequency: 'MENSUAL',
        active: true,
        expense_category: 'Aceite de Fritura',
        expense_keywords: ['aceite', 'pimpina', 'pinpina']
      },
      {
        id: 'var_ripio',
        group: 'VARIABLE_COCINA',
        name: 'Papa Ripio',
        amount: 14000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: '',
        expense_keywords: ['ripio']
      },
      {
        id: 'var_desechables_extra',
        group: 'VARIABLE_COCINA',
        name: 'Insumos Menores Cocina (Servilletas, Guantes, Gorros)',
        amount: 16500,
        frequency: 'SEMANAL',
        active: true,
        expense_category: '',
        expense_keywords: ['servilleta', 'gorro', 'guante', 'papel pelicula', 'encendedor']
      },
      {
        id: 'fix_cocinero',
        group: 'FIJO_OPERATIVO',
        name: 'Salario Cocinero',
        amount: 750000,
        frequency: 'QUINCENAL',
        active: true,
        expense_category: 'Nómina',
        expense_keywords: ['cocinero', 'nomina', 'nómina', 'salario']
      },
      {
        id: 'fix_publicidad',
        group: 'FIJO_OPERATIVO',
        name: 'Publicidad (Meta / TikTok Ads)',
        amount: 100000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: 'Publicidad / Marketing',
        expense_keywords: ['publicidad', 'facebk', 'facebook', 'tiktok', 'ads', 'meta']
      },
      {
        id: 'fix_arriendo',
        group: 'FIJO_OPERATIVO',
        name: 'Arriendo Local',
        amount: 50000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: 'Arriendo',
        expense_keywords: ['arriendo', 'alquiler']
      },
      {
        id: 'fix_aseo',
        group: 'FIJO_OPERATIVO',
        name: 'Productos de Aseo y Limpieza',
        amount: 27000,
        frequency: 'SEMANAL',
        active: true,
        expense_category: 'Aseo y Limpieza',
        expense_keywords: ['aseo', 'detergente', 'blanqueador', 'jabon', 'jabón', 'lava platos', 'quita grasa', 'limpieza', 'vinagre']
      },
      {
        id: 'fix_gas',
        group: 'FIJO_OPERATIVO',
        name: 'Gas Propano / Pipeta',
        amount: 100000,
        frequency: 'MENSUAL',
        active: true,
        expense_category: 'Gas Propano / Pipeta',
        expense_keywords: ['gas', 'pipeta', 'cilindro', 'gas propano', 'bombona']
      },
      {
        id: 'fix_servicios',
        group: 'FIJO_OPERATIVO',
        name: 'Servicios Públicos (Luz, Agua, Internet)',
        amount: 0,
        frequency: 'MENSUAL',
        active: true,
        expense_category: 'Servicios Públicos',
        expense_keywords: ['luz', 'energia', 'energía', 'agua', 'internet', 'afinia']
      }
    ]
  };

  // Palabras clave de insumos que SÍ están controlados por receta en Inventario
  // (para detectar y evitar doble conteo si se registraron en Gastos en lugar de Compras de Inventario)
  const CONTROLLED_RECIPE_KEYWORDS = [
    'queso duro', 'queso costeño', 'queso mozzarella', 'cheddar',
    'pechuga', 'carne molida', 'carne especial', 'chorizo santarrosano',
    'mega salchicha', 'salchicha americana', 'tocineta',
    'papa francesa', 'papas a la francesa', 'papas fristers', 'papas fritters',
    'pan de hamburguesa', 'pan de perro', 'pan perro', 'panes',
    'postobon', 'gaseosa', 'coca cola', 'bowl empaque', 'bolsa papel kraft'
  ];

  function sanitizeBudgetConfig(raw) {
    if (!raw || typeof raw !== 'object') {
      return JSON.parse(JSON.stringify(DEFAULT_FINANCIAL_BUDGET));
    }
    const horizon = raw.horizon === 'DIARIO' ? 'DIARIO' : 'SEMANAL';
    const useScheduleDays = raw.use_schedule_days !== false;
    const customDays = Math.min(7, Math.max(1, parseInt(raw.custom_operating_days_per_week, 10) || 5));
    const weeksPerMonth = Math.min(5, Math.max(4, Number(raw.weeks_per_month) || 4));
    const deductExpenses = raw.deduct_registered_expenses !== false;

    const validFreqs = new Set(['DIARIO', 'SEMANAL', 'QUINCENAL', 'MENSUAL']);
    const validGroups = new Set(['VARIABLE_COCINA', 'FIJO_OPERATIVO']);

    const rawItems = Array.isArray(raw.items) ? raw.items : DEFAULT_FINANCIAL_BUDGET.items;
    const items = rawItems
      .filter((it) => it && typeof it === 'object' && String(it.name || '').trim())
      .slice(0, 60)
      .map((it, idx) => {
        const freq = validFreqs.has(String(it.frequency || '').toUpperCase())
          ? String(it.frequency).toUpperCase()
          : 'SEMANAL';
        const grp = validGroups.has(String(it.group || '').toUpperCase())
          ? String(it.group).toUpperCase()
          : 'FIJO_OPERATIVO';
        const keywords = Array.isArray(it.expense_keywords)
          ? it.expense_keywords.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean).slice(0, 20)
          : String(it.expense_keywords || '')
              .split(',')
              .map((k) => k.trim().toLowerCase())
              .filter(Boolean)
              .slice(0, 20);

        return {
          id: String(it.id || `item_${Date.now()}_${idx}`).slice(0, 64),
          group: grp,
          name: String(it.name).trim().slice(0, 140),
          amount: Math.max(0, Math.round(Number(it.amount) || 0)),
          frequency: freq,
          active: it.active !== false,
          expense_category: String(it.expense_category || '').trim().slice(0, 80),
          expense_keywords: keywords
        };
      });

    return {
      horizon,
      use_schedule_days: useScheduleDays,
      custom_operating_days_per_week: customDays,
      weeks_per_month: weeksPerMonth,
      deduct_registered_expenses: deductExpenses,
      items
    };
  }

  function computeItemRates(item, operatingDaysPerWeek, weeksPerMonth = 4) {
    const amt = item.active ? Math.max(0, Number(item.amount) || 0) : 0;
    const daysW = Math.max(1, operatingDaysPerWeek);
    const daysBiweekly = daysW * 2;
    const daysMonth = daysW * weeksPerMonth;

    let daily = 0;
    let weekly = 0;
    let biweekly = 0;
    let monthly = 0;

    switch (item.frequency) {
      case 'DIARIO':
        daily = amt;
        weekly = amt * daysW;
        biweekly = amt * daysBiweekly;
        monthly = amt * daysMonth;
        break;
      case 'QUINCENAL':
        biweekly = amt;
        weekly = amt / 2;
        daily = amt / daysBiweekly;
        monthly = amt * (weeksPerMonth / 2);
        break;
      case 'MENSUAL':
        monthly = amt;
        weekly = amt / weeksPerMonth;
        biweekly = (amt / weeksPerMonth) * 2;
        daily = amt / daysMonth;
        break;
      case 'SEMANAL':
      default:
        weekly = amt;
        daily = amt / daysW;
        biweekly = amt * 2;
        monthly = amt * weeksPerMonth;
        break;
    }

    return {
      daily: Math.round(daily),
      weekly: Math.round(weekly),
      biweekly: Math.round(biweekly),
      monthly: Math.round(monthly)
    };
  }

  // Evalúa cuánto lleva pagado cada rubro en su propio periodo natural
  // (Hoy / Semana Lun-Dom / Quincena 1-15 o 16-fin / Mes calendario)
  // para que un gasto mensual ya comprado quede en $0 el resto del mes sin afectar otros rubros,
  // y los semanales se reinicien automáticamente al iniciar una semana nueva (Lunes).
  function computeItemCoverage(item, rates, deduct = true) {
    const isActive = item.active !== false;
    const freq = String(item.frequency || 'SEMANAL').toUpperCase();
    const spentToday = Math.max(0, Math.round(Number(item.spent_today) || 0));
    const spentWeek = Math.max(0, Math.round(Number(item.spent_week) || 0));
    const spentFortnight = Math.max(0, Math.round(Number(item.spent_fortnight) || 0));
    const spentMonth = Math.max(0, Math.round(Number(item.spent_month) || 0));

    let periodTarget = rates.weekly;
    let spentInPeriod = spentWeek;
    let periodLabel = 'Semana';
    let coveredBadge = 'Semana cubierta';

    if (freq === 'DIARIO') {
      periodTarget = rates.daily;
      spentInPeriod = spentToday;
      periodLabel = 'Hoy';
      coveredBadge = 'Hoy cubierto';
    } else if (freq === 'QUINCENAL') {
      periodTarget = rates.biweekly;
      spentInPeriod = spentFortnight;
      periodLabel = 'Quincena';
      coveredBadge = 'Quincena cubierta';
    } else if (freq === 'MENSUAL') {
      periodTarget = rates.monthly;
      spentInPeriod = spentMonth;
      periodLabel = 'Mes';
      coveredBadge = 'Mes cubierto';
    }

    const periodRemaining = isActive ? Math.max(0, periodTarget - spentInPeriod) : 0;
    const isPeriodCovered = isActive && periodTarget > 0 && periodRemaining === 0;

    if (!isActive) {
      return {
        period_label: periodLabel,
        covered_badge: coveredBadge,
        period_target: 0,
        spent_in_period: spentInPeriod,
        period_remaining: 0,
        is_period_covered: false,
        to_save_week: 0,
        to_save_today: 0,
        deducted_week: 0,
        deducted_today: 0
      };
    }

    if (!deduct) {
      return {
        period_label: periodLabel,
        covered_badge: coveredBadge,
        period_target: periodTarget,
        spent_in_period: spentInPeriod,
        period_remaining: periodRemaining,
        is_period_covered: isPeriodCovered,
        to_save_week: rates.weekly,
        to_save_today: rates.daily,
        deducted_week: 0,
        deducted_today: 0
      };
    }

    let toSaveWeek = 0;
    if (freq === 'MENSUAL' || freq === 'QUINCENAL') {
      const spentBeforeThisWeek = Math.max(0, spentInPeriod - spentWeek);
      const remainingAtWeekStart = Math.max(0, periodTarget - spentBeforeThisWeek);
      const weekNeeded = Math.min(rates.weekly, remainingAtWeekStart);
      toSaveWeek = Math.max(0, weekNeeded - spentWeek);
    } else {
      toSaveWeek = Math.max(0, rates.weekly - spentWeek);
    }

    let toSaveToday = 0;
    if (freq === 'DIARIO') {
      toSaveToday = Math.max(0, rates.daily - spentToday);
    } else {
      const spentBeforeTodayInWeek = Math.max(0, spentWeek - spentToday);
      let remainingAtDayStartInWeek = 0;
      if (freq === 'MENSUAL' || freq === 'QUINCENAL') {
        const spentBeforeThisWeek = Math.max(0, spentInPeriod - spentWeek);
        const remainingAtWeekStart = Math.max(0, periodTarget - spentBeforeThisWeek);
        const weekCap = Math.min(rates.weekly, remainingAtWeekStart);
        remainingAtDayStartInWeek = Math.max(0, weekCap - spentBeforeTodayInWeek);
      } else {
        remainingAtDayStartInWeek = Math.max(0, rates.weekly - spentBeforeTodayInWeek);
      }
      const dayNeeded = Math.min(rates.daily, remainingAtDayStartInWeek);
      toSaveToday = Math.max(0, dayNeeded - spentToday);
    }

    return {
      period_label: periodLabel,
      covered_badge: coveredBadge,
      period_target: periodTarget,
      spent_in_period: spentInPeriod,
      period_remaining: periodRemaining,
      is_period_covered: isPeriodCovered,
      to_save_week: toSaveWeek,
      to_save_today: toSaveToday,
      deducted_week: Math.max(0, rates.weekly - toSaveWeek),
      deducted_today: Math.max(0, rates.daily - toSaveToday)
    };
  }

  async function loadOrInitBudgetConfig() {
    const { rows } = await pool.query(`
      SELECT plan_data, updated_at
      FROM pedidos_app_production_plans
      WHERE id = 2
      LIMIT 1
    `);
    if (rows.length && rows[0].plan_data && typeof rows[0].plan_data === 'object' && Array.isArray(rows[0].plan_data.items)) {
      return {
        config: sanitizeBudgetConfig(rows[0].plan_data),
        updated_at: rows[0].updated_at
      };
    }
    const seeded = sanitizeBudgetConfig(DEFAULT_FINANCIAL_BUDGET);
    const ins = await pool.query(`
      INSERT INTO pedidos_app_production_plans (id, name, is_active, plan_data, notes, created_by, updated_at)
      VALUES (2, 'PRESUPUESTO_FINANCIERO_SOBRES', FALSE, $1::jsonb, 'Configuración editable de gastos fijos e insumos variables sin receta', 'Sistema', NOW())
      ON CONFLICT (id) DO UPDATE SET
        is_active = FALSE,
        plan_data = EXCLUDED.plan_data,
        updated_at = NOW()
      RETURNING updated_at
    `, [JSON.stringify(seeded)]);
    return { config: seeded, updated_at: ins.rows[0]?.updated_at || new Date() };
  }

  // Consultar resumen financiero en tiempo real (Sobres diarios/semanales + Historial 28d + Gastos de la semana)
  app.get('/api/pedidos/admin/production/financial-summary', authenticateToken, async (req, res) => {
    try {
      const requestedDate = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : null;

      const [
        budgetLoaded,
        scheduleRes,
        dateContextRes,
        comboCompRes,
        history28Res
      ] = await Promise.all([
        loadOrInitBudgetConfig(),
        pool.query(`
          SELECT day_of_week, is_active
          FROM pedidos_app_horarios
          ORDER BY id ASC
        `).catch(() => ({ rows: [] })),
        pool.query(`
          WITH ref AS (
            SELECT COALESCE($1::date, (NOW() AT TIME ZONE 'America/Bogota')::date) AS target_date
          ),
          bounds AS (
            SELECT
              target_date,
              date_trunc('week', target_date::timestamp)::date AS week_start,
              (date_trunc('week', target_date::timestamp)::date + 6) AS week_end,
              date_trunc('month', target_date::timestamp)::date AS month_start,
              (date_trunc('month', target_date::timestamp) + INTERVAL '1 month - 1 day')::date AS month_end,
              CASE
                WHEN EXTRACT(DAY FROM target_date) <= 15 THEN date_trunc('month', target_date::timestamp)::date
                ELSE (date_trunc('month', target_date::timestamp)::date + 15)
              END AS fortnight_start,
              CASE
                WHEN EXTRACT(DAY FROM target_date) <= 15 THEN (date_trunc('month', target_date::timestamp)::date + 14)
                ELSE (date_trunc('month', target_date::timestamp) + INTERVAL '1 month - 1 day')::date
              END AS fortnight_end
            FROM ref
          )
          SELECT 
            target_date::text AS target_date,
            week_start::text AS week_start,
            week_end::text AS week_end,
            month_start::text AS month_start,
            month_end::text AS month_end,
            fortnight_start::text AS fortnight_start,
            fortnight_end::text AS fortnight_end,
            LEAST(month_start, week_start)::text AS query_min_date,
            GREATEST(month_end, week_end)::text AS query_max_date
          FROM bounds
        `, [requestedDate]),
        pool.query(`
          SELECT cc.combo_product_id, cc.component_product_id, cc.quantity, p.title AS component_title
          FROM pedidos_app_combo_components cc
          LEFT JOIN pedidos_app_products p ON p.id = cc.component_product_id
        `).catch(() => ({ rows: [] })),
        pool.query(`
          SELECT 
            COUNT(*)::int AS orders_28d,
            COALESCE(SUM(total - COALESCE(delivery_fee, 0)), 0)::bigint AS food_revenue_28d,
            COALESCE(SUM(COALESCE(total_cogs, 0)), 0)::numeric(14,2) AS recipe_cogs_28d
          FROM pedidos_app_orders
          WHERE status IN ('Entregado', 'Completado')
            AND created_at >= NOW() - INTERVAL '28 days'
        `)
      ]);

      const { config: budgetConfig, updated_at: budgetUpdatedAt } = budgetLoaded;
      const activeScheduleDays = scheduleRes.rows.filter((r) => r.is_active).map((r) => r.day_of_week);
      const scheduleDaysCount = activeScheduleDays.length > 0 ? activeScheduleDays.length : 5;
      const operatingDaysPerWeek = budgetConfig.use_schedule_days
        ? scheduleDaysCount
        : budgetConfig.custom_operating_days_per_week;

      const {
        target_date: targetDate,
        week_start: weekStart,
        week_end: weekEnd,
        month_start: monthStart,
        month_end: monthEnd,
        fortnight_start: fortnightStart,
        fortnight_end: fortnightEnd,
        query_min_date: queryMinDate,
        query_max_date: queryMaxDate
      } = dateContextRes.rows[0];

      // Ventas por producto en los últimos 28 días para sugerencia inteligente de metas
      const [prodHistoryRes, weekOrdersRes, periodExpensesRes] = await Promise.all([
        pool.query(`
          SELECT 
            COALESCE(item->>'id', item->>'product_id', '') AS product_id,
            item->>'title' AS title,
            SUM(COALESCE((item->>'quantity')::int, 1))::int AS qty_28d
          FROM pedidos_app_orders o
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.cart_json, '[]'::jsonb)) item
          WHERE o.status IN ('Entregado', 'Completado')
            AND o.created_at >= NOW() - INTERVAL '28 days'
          GROUP BY 1, 2
        `),
        pool.query(`
          SELECT 
            id,
            (created_at AT TIME ZONE 'America/Bogota')::date::text AS sale_date,
            status,
            GREATEST(0, COALESCE(total, 0) - COALESCE(delivery_fee, 0))::numeric AS food_total,
            COALESCE(total_cogs, 0)::numeric AS cogs,
            COALESCE(cart_json, '[]'::jsonb) AS cart_json
          FROM pedidos_app_orders
          WHERE status <> 'Cancelado'
            AND (created_at AT TIME ZONE 'America/Bogota')::date >= $1::date
            AND (created_at AT TIME ZONE 'America/Bogota')::date <= $2::date
        `, [weekStart, weekEnd]),
        pool.query(`
          SELECT id, category, description, provider, amount::numeric AS amount, expense_date::date::text AS expense_date, items
          FROM pedidos_app_expenses
          WHERE expense_date::date >= $1::date AND expense_date::date <= $2::date
          ORDER BY expense_date DESC, id DESC
        `, [queryMinDate, queryMaxDate]).catch(() => ({ rows: [] }))
      ]);

      // 1. Sugerencias históricas 28d (4 semanas)
      const suggestedWeeklyTargets = {};
      const suggestedDailyTargets = {};
      for (const row of prodHistoryRes.rows) {
        const pid = String(row.product_id || '').trim();
        if (!pid) continue;
        const q28 = Number(row.qty_28d) || 0;
        if (q28 > 0) {
          const wk = Math.max(1, Math.ceil(q28 / 4));
          const dy = Math.max(1, Math.ceil(wk / Math.max(1, operatingDaysPerWeek)));
          suggestedWeeklyTargets[pid] = (suggestedWeeklyTargets[pid] || 0) + wk;
          suggestedDailyTargets[pid] = (suggestedDailyTargets[pid] || 0) + dy;
        }
      }

      // 2. Ventas reales del día objetivo y de la semana actual (Mié-Dom / Lun-Dom)
      let dayOrdersCount = 0;
      let dayFoodRevenue = 0;
      let dayRecipeCogs = 0;
      const daySoldByProduct = {};

      let weekOrdersCount = 0;
      let weekFoodRevenue = 0;
      let weekRecipeCogs = 0;
      const weekSoldByProduct = {};
      const distinctWeekDaysWorked = new Set();

      for (const ord of weekOrdersRes.rows) {
        const isTargetDay = ord.sale_date === targetDate;
        const fRev = Number(ord.food_total) || 0;
        const fCogs = Number(ord.cogs) || 0;

        weekOrdersCount += 1;
        weekFoodRevenue += fRev;
        weekRecipeCogs += fCogs;
        distinctWeekDaysWorked.add(ord.sale_date);

        if (isTargetDay) {
          dayOrdersCount += 1;
          dayFoodRevenue += fRev;
          dayRecipeCogs += fCogs;
        }

        const cartArr = Array.isArray(ord.cart_json) ? ord.cart_json : [];
        for (const cItem of cartArr) {
          const pid = String(cItem?.id || cItem?.product_id || '').trim();
          const qty = Math.max(1, parseInt(cItem?.quantity || cItem?.qty || 1, 10) || 1);
          if (pid) {
            weekSoldByProduct[pid] = (weekSoldByProduct[pid] || 0) + qty;
            if (isTargetDay) {
              daySoldByProduct[pid] = (daySoldByProduct[pid] || 0) + qty;
            }
          }
        }
      }

      // 3. Clasificar gastos registrados por Día / Semana / Quincena / Mes (sin duplicar compras de receta)
      const computedItems = budgetConfig.items.map((it) => ({
        ...it,
        rates: computeItemRates(it, operatingDaysPerWeek, budgetConfig.weeks_per_month),
        spent_today: 0,
        spent_week: 0,
        spent_fortnight: 0,
        spent_month: 0
      }));

      const controlledDuplicateWarnings = [];
      let unmatchedWeekExpenses = 0;

      const SHORT_WORD_KEYWORDS = new Set(['gas', 'luz', 'ads']);
      function textMatchesKeyword(targetText, rawKw) {
        const kw = String(rawKw || '').trim().toLowerCase();
        if (!kw || !targetText) return false;
        if (SHORT_WORD_KEYWORDS.has(kw)) {
          const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const rx = new RegExp(`(^|[^a-záéíóúüñ0-9])${escaped}($|[^a-záéíóúüñ0-9])`, 'i');
          return rx.test(targetText);
        }
        return targetText.includes(kw);
      }

      function matchExpenseLine(categoryStr, descStr, amountVal, expDate) {
        const isInWeek = expDate >= weekStart && expDate <= weekEnd;
        const isInFortnight = expDate >= fortnightStart && expDate <= fortnightEnd;
        const isInMonth = expDate >= monthStart && expDate <= monthEnd;
        const isToday = expDate === targetDate;

        const catLower = String(categoryStr || '').trim().toLowerCase();
        const descLower = String(descStr || '').trim().toLowerCase();
        const combinedText = `${catLower} ${descLower}`.trim();

        const isControlledDuplicate = CONTROLLED_RECIPE_KEYWORDS.some((kw) => combinedText.includes(kw));
        if (isControlledDuplicate) {
          if (isInWeek) {
            controlledDuplicateWarnings.push({
              date: expDate,
              description: descStr || categoryStr,
              amount: Math.round(amountVal)
            });
          }
          return;
        }

        // 1. Prioridad máxima: descripción específica del gasto / ítem (evita errores si no cambiaron el selector de categoría)
        let matched = computedItems.find(
          (ci) => ci.active && Array.isArray(ci.expense_keywords) && ci.expense_keywords.some((kw) => textMatchesKeyword(descLower, kw))
        );

        // Respaldo automático para Aceite y Gas si fueron creados con la semilla inicial antes de agregar 'gas'/'pimpina'
        if (!matched) {
          if (descLower.includes('aceite') || descLower.includes('pimpina') || descLower.includes('pinpina')) {
            matched = computedItems.find((ci) => ci.active && (ci.id === 'var_aceite' || ci.name.toLowerCase().includes('aceite')));
          } else if (textMatchesKeyword(descLower, 'gas') || descLower.includes('pipeta') || descLower.includes('cilindro')) {
            matched = computedItems.find((ci) => ci.active && (ci.id === 'fix_gas' || ci.name.toLowerCase().includes('gas')));
          }
        }

        // 2. Categoría exacta asignada al rubro
        if (!matched) {
          matched = computedItems.find(
            (ci) => ci.active && ci.expense_category && catLower === ci.expense_category.toLowerCase()
          );
        }

        // 3. Categoría por palabra clave (ignorando el texto compuesto "Servicios Públicos (Energía/Gas/Agua)" salvo para Servicios)
        if (!matched && !catLower.startsWith('servicios públicos (')) {
          matched = computedItems.find(
            (ci) => ci.active && Array.isArray(ci.expense_keywords) && ci.expense_keywords.some((kw) => textMatchesKeyword(catLower, kw))
          );
        } else if (!matched && catLower.startsWith('servicios públicos (')) {
          matched = computedItems.find((ci) => ci.active && ci.id === 'fix_servicios');
        }

        if (matched) {
          if (isToday) matched.spent_today += amountVal;
          if (isInWeek) matched.spent_week += amountVal;
          if (isInFortnight) matched.spent_fortnight += amountVal;
          if (isInMonth) matched.spent_month += amountVal;
        } else if (isInWeek) {
          unmatchedWeekExpenses += amountVal;
        }
      }

      for (const exp of periodExpensesRes.rows) {
        const expAmt = Number(exp.amount) || 0;
        if (Array.isArray(exp.items) && exp.items.length > 0) {
          let sumLines = 0;
          for (const li of exp.items) {
            sumLines += (Number(li.price) || 0) * (Number(li.quantity) || 1);
          }
          if (sumLines > 0 && Math.abs(sumLines - expAmt) <= expAmt * 0.35) {
            for (const li of exp.items) {
              const lineAmt = (Number(li.price) || 0) * (Number(li.quantity) || 1);
              matchExpenseLine(exp.category, li.name || exp.description, lineAmt, exp.expense_date);
            }
            continue;
          }
        }
        matchExpenseLine(exp.category, exp.description, expAmt, exp.expense_date);
      }

      const deduct = budgetConfig.deduct_registered_expenses;
      const enrichedItems = computedItems.map((ci) => {
        const coverage = computeItemCoverage(ci, ci.rates, deduct);
        return {
          ...ci,
          spent_today: Math.round(ci.spent_today),
          spent_week: Math.round(ci.spent_week),
          spent_fortnight: Math.round(ci.spent_fortnight),
          spent_month: Math.round(ci.spent_month),
          remaining_week: coverage.to_save_week,
          ...coverage
        };
      });

      // 4. Totales por sobre (Variable Cocina vs Fijo Operativo) evaluando cobertura por rubro
      const variableItems = enrichedItems.filter((i) => i.group === 'VARIABLE_COCINA');
      const fixedItems = enrichedItems.filter((i) => i.group === 'FIJO_OPERATIVO');

      const sumRates = (arr, field) => arr.reduce((acc, x) => acc + (x.rates[field] || 0), 0);
      const sumField = (arr, field) => Math.round(arr.reduce((acc, x) => acc + (Number(x[field]) || 0), 0));

      const variableDailyQuota = sumRates(variableItems, 'daily');
      const variableWeeklyQuota = sumRates(variableItems, 'weekly');
      const variableMonthlyQuota = sumRates(variableItems, 'monthly');
      const variableSpentToday = sumField(variableItems, 'spent_today');
      const variableSpentWeek = sumField(variableItems, 'spent_week');

      const fixedDailyQuota = sumRates(fixedItems, 'daily');
      const fixedWeeklyQuota = sumRates(fixedItems, 'weekly');
      const fixedMonthlyQuota = sumRates(fixedItems, 'monthly');
      const fixedSpentToday = sumField(fixedItems, 'spent_today');
      const fixedSpentWeek = sumField(fixedItems, 'spent_week');

      // Margen bruto histórico real de recetas (últimos 28 días) para calcular Punto de Equilibrio
      const rev28 = Number(history28Res.rows[0]?.food_revenue_28d) || 0;
      const cogs28 = Number(history28Res.rows[0]?.recipe_cogs_28d) || 0;
      const avgGrossMarginRatio = rev28 > 0
        ? Math.min(0.85, Math.max(0.15, (rev28 - cogs28) / rev28))
        : 0.43;

      const totalNonRecipeDailyQuota = variableDailyQuota + fixedDailyQuota;
      const totalNonRecipeWeeklyQuota = variableWeeklyQuota + fixedWeeklyQuota;

      const dailyBreakEvenSales = Math.round(totalNonRecipeDailyQuota / avgGrossMarginRatio);
      const weeklyBreakEvenSales = Math.round(totalNonRecipeWeeklyQuota / avgGrossMarginRatio);

      // Cálculo de los 4 sobres para HOY y para LA SEMANA (respetando cobertura mensual/quincenal/semanal por rubro)
      const dayEnvelope1Recipes = Math.round(dayRecipeCogs);
      const dayEnvelope2VariableNet = deduct ? sumField(variableItems, 'to_save_today') : variableDailyQuota;
      const dayEnvelope3FixedNet = deduct ? sumField(fixedItems, 'to_save_today') : fixedDailyQuota;
      const dayEconomicNetProfit = Math.round(dayFoodRevenue - dayEnvelope1Recipes - variableDailyQuota - fixedDailyQuota);
      const dayCashRemainingAfterReserves = Math.round(
        dayFoodRevenue - dayEnvelope1Recipes - (deduct ? (variableSpentToday + dayEnvelope2VariableNet + fixedSpentToday + dayEnvelope3FixedNet) : (variableDailyQuota + fixedDailyQuota))
      );

      const daysWorkedInWeek = Math.max(1, distinctWeekDaysWorked.size);
      const weekEnvelope1Recipes = Math.round(weekRecipeCogs);
      const weekEnvelope2VariableNet = deduct ? sumField(variableItems, 'to_save_week') : variableWeeklyQuota;
      const weekEnvelope3FixedNet = deduct ? sumField(fixedItems, 'to_save_week') : fixedWeeklyQuota;
      const weekEconomicNetProfit = Math.round(weekFoodRevenue - weekEnvelope1Recipes - variableWeeklyQuota - fixedWeeklyQuota);

      res.json({
        status: 'ok',
        target_date: targetDate,
        week_range: { start: weekStart, end: weekEnd },
        fortnight_range: { start: fortnightStart, end: fortnightEnd },
        month_range: { start: monthStart, end: monthEnd },
        schedule: {
          active_days: activeScheduleDays,
          schedule_days_count: scheduleDaysCount,
          operating_days_per_week: operatingDaysPerWeek,
          operating_days_per_fortnight: operatingDaysPerWeek * 2,
          operating_days_per_month: operatingDaysPerWeek * budgetConfig.weeks_per_month
        },
        budget: {
          ...budgetConfig,
          updated_at: budgetUpdatedAt,
          items: enrichedItems
        },
        totals: {
          variable: {
            daily: variableDailyQuota,
            weekly: variableWeeklyQuota,
            monthly: variableMonthlyQuota,
            spent_today: variableSpentToday,
            spent_week: variableSpentWeek,
            net_to_reserve_today: dayEnvelope2VariableNet,
            net_to_reserve_week: weekEnvelope2VariableNet
          },
          fixed: {
            daily: fixedDailyQuota,
            weekly: fixedWeeklyQuota,
            monthly: fixedMonthlyQuota,
            spent_today: fixedSpentToday,
            spent_week: fixedSpentWeek,
            net_to_reserve_today: dayEnvelope3FixedNet,
            net_to_reserve_week: weekEnvelope3FixedNet
          },
          combined_daily_quota: totalNonRecipeDailyQuota,
          combined_weekly_quota: totalNonRecipeWeeklyQuota,
          combined_monthly_quota: variableMonthlyQuota + fixedMonthlyQuota,
          avg_gross_margin_pct: Math.round(avgGrossMarginRatio * 1000) / 10,
          daily_break_even_sales: dailyBreakEvenSales,
          weekly_break_even_sales: weeklyBreakEvenSales
        },
        envelopes: {
          day: {
            orders_count: dayOrdersCount,
            food_revenue: Math.round(dayFoodRevenue),
            envelope_1_recipes: dayEnvelope1Recipes,
            envelope_2_variable_quota: variableDailyQuota,
            envelope_2_variable_spent: variableSpentToday,
            envelope_2_variable_to_save: dayEnvelope2VariableNet,
            envelope_3_fixed_quota: fixedDailyQuota,
            envelope_3_fixed_spent: fixedSpentToday,
            envelope_3_fixed_to_save: dayEnvelope3FixedNet,
            envelope_4_net_profit: dayEconomicNetProfit,
            cash_after_all_reserves: dayCashRemainingAfterReserves,
            sold_by_product: daySoldByProduct
          },
          week: {
            orders_count: weekOrdersCount,
            days_worked_so_far: distinctWeekDaysWorked.size,
            days_worked_effective: daysWorkedInWeek,
            food_revenue: Math.round(weekFoodRevenue),
            envelope_1_recipes: weekEnvelope1Recipes,
            envelope_2_variable_quota: variableWeeklyQuota,
            envelope_2_variable_spent: variableSpentWeek,
            envelope_2_variable_to_save: weekEnvelope2VariableNet,
            envelope_3_fixed_quota: fixedWeeklyQuota,
            envelope_3_fixed_spent: fixedSpentWeek,
            envelope_3_fixed_to_save: weekEnvelope3FixedNet,
            envelope_4_net_profit: weekEconomicNetProfit,
            sold_by_product: weekSoldByProduct
          }
        },
        history_28d: {
          orders_count: Number(history28Res.rows[0]?.orders_28d) || 0,
          food_revenue: rev28,
          avg_weekly_revenue: Math.round(rev28 / 4),
          suggested_weekly_targets: suggestedWeeklyTargets,
          suggested_daily_targets: suggestedDailyTargets
        },
        anti_duplication: {
          controlled_items_in_expenses_week: controlledDuplicateWarnings,
          unmatched_week_expenses: Math.round(unmatchedWeekExpenses)
        },
        combo_components: comboCompRes.rows
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible calcular el resumen financiero de producción.', { component: 'inventory-advanced-api' });
    }
  });

  // Guardar configuración editable del presupuesto operativo (sin tocar stock de inventario)
  app.put('/api/pedidos/admin/production/financial-budget', authenticateToken, async (req, res) => {
    try {
      const cleanBudget = sanitizeBudgetConfig(req.body?.budget || req.body);
      const createdBy = req.user?.username || 'Admin';

      const { rows } = await pool.query(`
        INSERT INTO pedidos_app_production_plans (id, name, is_active, plan_data, notes, created_by, updated_at)
        VALUES (2, 'PRESUPUESTO_FINANCIERO_SOBRES', FALSE, $1::jsonb, 'Configuración editable de gastos fijos e insumos variables sin receta', $2, NOW())
        ON CONFLICT (id) DO UPDATE SET
          is_active = FALSE,
          plan_data = EXCLUDED.plan_data,
          created_by = EXCLUDED.created_by,
          updated_at = NOW()
        RETURNING plan_data, updated_at
      `, [JSON.stringify(cleanBudget), createdBy]);

      res.json({
        status: 'ok',
        budget: rows[0].plan_data,
        updated_at: rows[0].updated_at
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible guardar el presupuesto operativo.', { component: 'inventory-advanced-api' });
    }
  });


  // ==========================================
  // 3. RECETAS DE MODIFICADORES / ADICIONES
  // ==========================================

  // Listar recetas de modificadores
  app.get('/api/pedidos/admin/modifier-recipes', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT 
          mr.id,
          mr.modifier_name,
          mr.inventory_id,
          mr.quantity::numeric(14,4) AS quantity,
          mr.is_controlled,
          mr.created_at,
          mr.updated_at,
          inv.name AS inventory_name,
          inv.unit AS inventory_unit,
          COALESCE(inv.average_cost, inv.unit_cost, 0)::numeric(14,4) AS unit_cost,
          (mr.quantity * COALESCE(inv.average_cost, inv.unit_cost, 0))::numeric(14,2) AS modifier_cost
        FROM pedidos_app_modifier_recipes mr
        JOIN pedidos_app_inventory inv ON mr.inventory_id = inv.id
        ORDER BY mr.modifier_name ASC, inv.name ASC
      `);
      res.json({ status: 'ok', modifiers: rows });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible listar las recetas de modificadores.', { component: 'inventory-advanced-api' });
    }
  });

  // Guardar receta de modificador (ej: 'Tocineta Extra' -> 2 lonjas de Tocineta)
  app.post('/api/pedidos/admin/modifier-recipes', authenticateToken, async (req, res) => {
    try {
      const { modifier_name, inventory_id, quantity, is_controlled } = req.body;
      const qty = Number(quantity);

      if (!modifier_name?.trim() || !inventory_id) {
        return res.status(400).json({ status: 'error', error: 'Nombre del modificador e insumo son requeridos' });
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ status: 'error', error: 'La cantidad debe ser mayor a 0' });
      }

      const { rows } = await pool.query(`
        INSERT INTO pedidos_app_modifier_recipes
          (modifier_name, inventory_id, quantity, is_controlled)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (modifier_name, inventory_id)
        DO UPDATE SET quantity = $3, is_controlled = $4, updated_at = NOW()
        RETURNING *
      `, [
        modifier_name.trim(),
        inventory_id,
        qty,
        is_controlled !== false
      ]);

      res.json({ status: 'ok', modifier_recipe: rows[0] });
    } catch (error) {
      if (error?.code === '23503' || error?.code === '22P02') {
        return res.status(400).json({ status: 'error', error: 'El insumo especificado no es válido.' });
      }
      return sendInternalError(res, error, 'No fue posible guardar la receta de modificador.', { component: 'inventory-advanced-api' });
    }
  });

  // Eliminar receta de modificador
  app.delete('/api/pedidos/admin/modifier-recipes/:id', authenticateToken, async (req, res) => {
    try {
      await pool.query('DELETE FROM pedidos_app_modifier_recipes WHERE id = $1', [req.params.id]);
      res.json({ status: 'ok', message: 'Receta de modificador eliminada' });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible eliminar la receta de modificador.', { component: 'inventory-advanced-api' });
    }
  });


  // ==========================================
  // 4. AUDITORÍA & CONCILIACIÓN DE CONTEO FÍSICO
  // ==========================================

  // Ejecutar conciliación masiva tras conteo físico
  app.post('/api/pedidos/admin/inventory/audit-reconcile', authenticateToken, async (req, res) => {
    const { audited_by, notes, items } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ status: 'error', error: 'Debe incluir al menos un insumo contado para auditar' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Crear cabecera de auditoría
      const { rows: auditRows } = await client.query(`
        INSERT INTO pedidos_app_inventory_audits (audited_by, notes)
        VALUES ($1, $2)
        RETURNING id
      `, [audited_by?.trim() || req.user?.username || 'Administrador', notes?.trim() || null]);
      const auditId = auditRows[0].id;

      let totalDiscrepancyCost = 0;
      let auditedCount = 0;
      const results = [];

      for (const item of items) {
        const countedStock = Number(item.counted_stock);
        if (!item.inventory_id || !Number.isFinite(countedStock)) continue;

        // Bloquear fila del insumo
        const { rows: invRows } = await client.query(`
          SELECT id, name, unit, stock, COALESCE(average_cost, unit_cost, 0) AS unit_cost
          FROM pedidos_app_inventory
          WHERE id = $1
          FOR UPDATE
        `, [item.inventory_id]);

        if (!invRows.length) continue;
        const inv = invRows[0];
        const systemStock = Number(inv.stock) || 0;
        const difference = countedStock - systemStock;
        const unitCost = Number(inv.unit_cost) || 0;
        const costDifference = Math.abs(difference) * unitCost;

        if (difference !== 0) {
          totalDiscrepancyCost += costDifference;

          // Actualizar stock exacto al contado físicamente
          await client.query(
            'UPDATE pedidos_app_inventory SET stock = $1, updated_at = NOW() WHERE id = $2',
            [countedStock, inv.id]
          );

          // Registrar en Kardex con tipo específico de auditoría
          const movementType = difference < 0 ? 'FALTANTE_AUDITORIA' : 'SOBRANTE_AUDITORIA';
          const reasonText = `Ajuste Auditoría #${auditId}: Sistema tenía ${systemStock} ${inv.unit}, Conteo real: ${countedStock} ${inv.unit} (${difference > 0 ? '+' : ''}${difference} ${inv.unit})`;

          await client.query(`
            INSERT INTO pedidos_app_product_stock_movements
              (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, audit_id, reason, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          `, [
            inv.id,
            movementType,
            difference,
            countedStock,
            unitCost,
            costDifference,
            auditId,
            reasonText,
            req.user?.username || 'Auditor'
          ]);
        }

        // Registrar item en la auditoría
        await client.query(`
          INSERT INTO pedidos_app_inventory_audit_items
            (audit_id, inventory_id, system_stock, counted_stock, difference, unit_cost, cost_difference)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [
          auditId,
          inv.id,
          systemStock,
          countedStock,
          difference,
          unitCost,
          costDifference
        ]);

        auditedCount++;
        results.push({
          name: inv.name,
          unit: inv.unit,
          systemStock,
          countedStock,
          difference,
          costDifference
        });
      }

      // Actualizar cabecera con totales
      await client.query(`
        UPDATE pedidos_app_inventory_audits
        SET items_count = $1, total_discrepancy_cost = $2
        WHERE id = $3
      `, [auditedCount, totalDiscrepancyCost, auditId]);

      await client.query('COMMIT');

      res.json({
        status: 'ok',
        audit_id: auditId,
        items_audited: auditedCount,
        total_discrepancy_cost: totalDiscrepancyCost,
        details: results
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      return sendInternalError(res, error, 'No fue posible conciliar la auditoría de inventario.', { component: 'inventory-advanced-api' });
    } finally {
      client.release();
    }
  });

  // Historial de auditorías
  app.get('/api/pedidos/admin/inventory/audits', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT 
          a.id,
          a.audit_date,
          a.audited_by,
          a.notes,
          a.items_count,
          a.total_discrepancy_cost::numeric(14,2) AS total_discrepancy_cost,
          a.created_at
        FROM pedidos_app_inventory_audits a
        ORDER BY a.audit_date DESC
        LIMIT 50
      `);
      res.json({ status: 'ok', audits: rows });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible listar las auditorías de inventario.', { component: 'inventory-advanced-api' });
    }
  });

  // Detalle de una auditoría
  app.get('/api/pedidos/admin/inventory/audits/:id', authenticateToken, async (req, res) => {
    try {
      const { id } = req.params;
      const { rows: auditRows } = await pool.query(
        'SELECT * FROM pedidos_app_inventory_audits WHERE id = $1',
        [id]
      );
      if (!auditRows.length) return res.status(404).json({ status: 'error', error: 'Auditoría no encontrada' });

      const { rows: itemRows } = await pool.query(`
        SELECT 
          ai.*,
          inv.name AS inventory_name,
          inv.unit AS inventory_unit
        FROM pedidos_app_inventory_audit_items ai
        JOIN pedidos_app_inventory inv ON ai.inventory_id = inv.id
        WHERE ai.audit_id = $1
        ORDER BY ABS(ai.difference) DESC
      `, [id]);

      res.json({ status: 'ok', audit: auditRows[0], items: itemRows });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible consultar el detalle de la auditoría.', { component: 'inventory-advanced-api' });
    }
  });


  // ==========================================
  // 5. VALORACIÓN TOTAL Y KPIS MACRO
  // ==========================================

  app.get('/api/pedidos/admin/inventory/valuation', authenticateToken, async (req, res) => {
    try {
      // 1. Resumen general (sin permitir que saldos negativos resten capital almacenado)
      const { rows: summary } = await pool.query(`
        SELECT 
          COUNT(*)::int AS total_items,
          COALESCE(SUM(CASE WHEN stock > 0 THEN stock * COALESCE(average_cost, unit_cost, 0) ELSE 0 END), 0)::numeric(14,2) AS total_valuation,
          COUNT(CASE WHEN stock <= min_stock AND track_stock = true THEN 1 END)::int AS low_stock_count,
          COUNT(CASE WHEN stock <= 0 AND track_stock = true THEN 1 END)::int AS out_of_stock_count,
          COUNT(CASE WHEN stock < 0 AND track_stock = true THEN 1 END)::int AS negative_stock_count,
          COUNT(CASE WHEN COALESCE(average_cost, unit_cost, 0) <= 0 AND COALESCE(status, 'Activo') = 'Activo' THEN 1 END)::int AS zero_cost_count,
          COUNT(CASE WHEN is_prepared = true THEN 1 END)::int AS prepared_items_count
        FROM pedidos_app_inventory
      `);

      // 2. Mermas y desperdicios del mes actual
      const { rows: wasteMonth } = await pool.query(`
        SELECT 
          COALESCE(SUM(ABS(quantity)), 0)::numeric(14,2) AS total_waste_units,
          COALESCE(SUM(ABS(COALESCE(total_cost, quantity * unit_cost))), 0)::numeric(14,2) AS total_waste_cost
        FROM pedidos_app_product_stock_movements
        WHERE movement_type IN ('MERMA', 'VENCIDO', 'DAÑO', 'PERDIDA', 'FALTANTE_AUDITORIA')
          AND created_at >= DATE_TRUNC('month', CURRENT_TIMESTAMP)
      `);

      // 3. Desglose por categoría
      const { rows: byCategory } = await pool.query(`
        SELECT 
          COALESCE(category, 'General') AS category,
          COUNT(*)::int AS items_count,
          COALESCE(SUM(CASE WHEN stock > 0 THEN stock * COALESCE(average_cost, unit_cost, 0) ELSE 0 END), 0)::numeric(14,2) AS valuation
        FROM pedidos_app_inventory
        GROUP BY category
        ORDER BY valuation DESC
      `);

      // 4. Top 15 insumos de mayor valor almacenado en bodega
      const { rows: topValued } = await pool.query(`
        SELECT 
          id,
          name,
          unit,
          stock,
          COALESCE(average_cost, unit_cost, 0)::numeric(14,2) AS unit_cost,
          (stock * COALESCE(average_cost, unit_cost, 0))::numeric(14,2) AS total_value
        FROM pedidos_app_inventory
        WHERE stock > 0
        ORDER BY total_value DESC
        LIMIT 15
      `);

      // 5. Variación de costos (inflación / bajadas de precio entre las 2 últimas compras de cada insumo)
      const { rows: rawPriceVars } = await pool.query(`
        WITH ranked AS (
          SELECT
            p.inventory_id,
            inv.name,
            inv.unit,
            p.unit_cost::numeric(14,4) AS unit_cost,
            COALESCE(s.name, p.supplier, 'General') AS supplier_name,
            to_char(p.purchase_date, 'YYYY-MM-DD') AS purchase_date,
            ROW_NUMBER() OVER (PARTITION BY p.inventory_id ORDER BY p.purchase_date DESC, p.id DESC) AS rn
          FROM pedidos_app_inventory_purchases p
          JOIN pedidos_app_inventory inv ON inv.id = p.inventory_id
          LEFT JOIN pedidos_app_suppliers s
            ON p.supplier_id = s.id OR LOWER(TRIM(p.supplier)) = LOWER(TRIM(s.name))
        )
        SELECT
          r1.inventory_id,
          r1.name,
          r1.unit,
          r1.unit_cost AS last_unit_cost,
          r1.supplier_name AS last_supplier,
          r1.purchase_date AS last_purchase_date,
          r2.unit_cost AS prev_unit_cost,
          r2.supplier_name AS prev_supplier,
          r2.purchase_date AS prev_purchase_date
        FROM ranked r1
        LEFT JOIN ranked r2 ON r2.inventory_id = r1.inventory_id AND r2.rn = 2
        WHERE r1.rn = 1 AND r2.unit_cost IS NOT NULL AND r2.unit_cost > 0
        ORDER BY ABS((r1.unit_cost - r2.unit_cost) / r2.unit_cost) DESC
      `);

      const priceVariations = rawPriceVars
        .map((r) => {
          const last = Number(r.last_unit_cost) || 0;
          const prev = Number(r.prev_unit_cost) || 0;
          const pctChange = prev > 0 ? Math.round(((last - prev) / prev) * 1000) / 10 : 0;
          return {
            inventory_id: r.inventory_id,
            name: r.name,
            unit: r.unit,
            last_unit_cost: last,
            prev_unit_cost: prev,
            diff_unit_cost: Math.round((last - prev) * 10000) / 10000,
            pct_change: pctChange,
            last_supplier: r.last_supplier,
            last_purchase_date: r.last_purchase_date,
            prev_purchase_date: r.prev_purchase_date,
          };
        })
        .filter((r) => Math.abs(r.pct_change) >= 0.5);

      res.json({
        status: 'ok',
        summary: summary[0],
        waste_this_month: wasteMonth[0],
        by_category: byCategory,
        top_valued: topValued,
        price_variations: priceVariations,
      });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible calcular la valoración de inventario.', { component: 'inventory-advanced-api' });
    }
  });


  // ==========================================
  // 6. SUGERENCIAS DE COMPRA Y WHATSAPP GENERATOR
  // ==========================================

  app.get('/api/pedidos/admin/inventory/purchase-suggestions', authenticateToken, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT 
          inv.id,
          inv.name,
          inv.unit,
          inv.stock,
          inv.min_stock,
          inv.purchase_unit,
          COALESCE(inv.conversion_factor, 1)::numeric(12,4) AS conversion_factor,
          COALESCE(inv.average_cost, inv.unit_cost, 0)::numeric(14,2) AS unit_cost,
          COALESCE(
            (
              SELECT COALESCE(s.name, NULLIF(TRIM(pur.supplier), ''))
              FROM pedidos_app_inventory_purchases pur
              LEFT JOIN pedidos_app_suppliers s
                ON pur.supplier_id = s.id OR LOWER(TRIM(s.name)) = LOWER(TRIM(pur.supplier))
              WHERE pur.inventory_id = inv.id
              ORDER BY pur.purchase_date DESC, pur.id DESC
              LIMIT 1
            ),
            NULLIF(TRIM(inv.supplier), ''),
            'Sin Proveedor Asignado'
          ) AS last_supplier,
          (
            SELECT s.phone 
            FROM pedidos_app_inventory_purchases pur
            LEFT JOIN pedidos_app_suppliers s
              ON pur.supplier_id = s.id OR LOWER(TRIM(s.name)) = LOWER(TRIM(pur.supplier))
            WHERE pur.inventory_id = inv.id AND s.phone IS NOT NULL
            ORDER BY pur.purchase_date DESC, pur.id DESC
            LIMIT 1
          ) AS supplier_phone
        FROM pedidos_app_inventory inv
        WHERE inv.track_stock = true 
          AND COALESCE(inv.status, 'Activo') <> 'Inactivo'
          AND inv.stock <= inv.min_stock
          AND COALESCE(inv.is_prepared, false) = false
        ORDER BY (inv.min_stock - GREATEST(0, inv.stock)) DESC
      `);

      // Calcular cantidad sugerida tomando 0 como piso para no inflar la compra con saldos negativos antiguos
      const suggestions = rows.map((item) => {
        const rawStock = Number(item.stock) || 0;
        const effectiveStock = Math.max(0, rawStock);
        const minStock = Number(item.min_stock) || 0;
        const targetStock = minStock > 0 ? minStock * 2 : 1;
        const deficitBase = Math.max(0, targetStock - effectiveStock);
        const factor = Number(item.conversion_factor) || 1;
        const suggestedPurchaseUnits = factor > 0 ? Math.ceil(deficitBase / factor) : Math.ceil(deficitBase);
        const estimatedCost = deficitBase * Number(item.unit_cost);

        return {
          ...item,
          deficit_base: deficitBase,
          suggested_purchase_units: suggestedPurchaseUnits,
          purchase_unit_display: item.purchase_unit || item.unit,
          estimated_cost: estimatedCost
        };
      });

      res.json({ status: 'ok', suggestions });
    } catch (error) {
      return sendInternalError(res, error, 'No fue posible generar las sugerencias de compra.', { component: 'inventory-advanced-api' });
    }
  });

};
