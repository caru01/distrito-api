const VALID_GROUPS = new Set(['base', 'protein', 'cheese', 'topping', 'sauce']);
const VALID_PRODUCT_TYPES = new Set(['burger', 'hotdog', 'salchipapa']);

const DEFAULT_CONFIG = {
  welcome_title: '¡Bienvenido al Modo Chef!',
  welcome_message:
    'Hoy tú mandas en la cocina de DISTRIC HOUSE. Elige qué deseas preparar para el día de hoy, ponle nombre a tu creación y ármala a tu gusto.',
  enable_burger: true,
  enable_hotdog: true,
  enable_salchipapa: true,
};

function sanitizeProductTypes(raw) {
  if (!Array.isArray(raw)) {
    return ['burger', 'hotdog', 'salchipapa'];
  }
  const filtered = [...new Set(raw.map((t) => String(t || '').trim().toLowerCase()).filter((t) => VALID_PRODUCT_TYPES.has(t)))];
  return filtered.length > 0 ? filtered : ['burger', 'hotdog', 'salchipapa'];
}

function slugifyId(name, groupId) {
  const clean = String(name || 'item')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${groupId}_${clean || 'item'}_${suffix}`;
}

async function fetchChefConfigAndItems(db, { includeInactive = false } = {}) {
  try {
    const [cfgRes, itemsRes] = await Promise.all([
      db.query('SELECT * FROM pedidos_app_chef_config WHERE id = 1 LIMIT 1'),
      db.query(
        `SELECT id, name, subtitle, group_id, price, max_qty, product_types, icon_key, image_url, is_active, sort_order, updated_at
         FROM pedidos_app_chef_items
         ${includeInactive ? '' : 'WHERE is_active = TRUE'}
         ORDER BY sort_order ASC, created_at ASC, name ASC`
      ),
    ]);
    const cfg = cfgRes.rows[0]
      ? {
          welcome_title: cfgRes.rows[0].welcome_title || DEFAULT_CONFIG.welcome_title,
          welcome_message: cfgRes.rows[0].welcome_message || DEFAULT_CONFIG.welcome_message,
          enable_burger: Boolean(cfgRes.rows[0].enable_burger),
          enable_hotdog: Boolean(cfgRes.rows[0].enable_hotdog),
          enable_salchipapa: Boolean(cfgRes.rows[0].enable_salchipapa),
        }
      : { ...DEFAULT_CONFIG };
    return { config: cfg, items: itemsRes.rows };
  } catch (_) {
    return { config: { ...DEFAULT_CONFIG }, items: [] };
  }
}

async function loadActiveChefCatalogMap(db, fallbackMap = {}) {
  try {
    const { rows } = await db.query(
      `SELECT id, name, group_id, price, max_qty
       FROM pedidos_app_chef_items
       WHERE is_active = TRUE`
    );
    if (!rows.length) return fallbackMap;
    const map = { ...fallbackMap };
    for (const r of rows) {
      map[r.id] = {
        id: r.id,
        name: r.name,
        group: r.group_id,
        price: Math.max(0, Number(r.price) || 0),
        max: Math.max(1, Math.min(10, Number(r.max_qty) || 3)),
      };
    }
    return map;
  } catch (_) {
    return fallbackMap;
  }
}

function registerModoChefRoutes(app, { pool, authenticateAdminToken, invalidateInitCache }) {
  // Público para la App Móvil
  app.get('/api/pedidos/modo-chef', async (_req, res) => {
    try {
      const data = await fetchChefConfigAndItems(pool, { includeInactive: false });
      res.json({ status: 'ok', ...data });
    } catch (error) {
      console.error('Error fetching modo-chef public catalog:', error);
      res.status(500).json({ status: 'error', error: 'No se pudo cargar el catálogo de Modo Chef.' });
    }
  });

  // Panel Admin App: Obtener configuración y todos los productos de Modo Chef
  app.get('/api/pedidos/admin/modo-chef', authenticateAdminToken, async (_req, res) => {
    try {
      const data = await fetchChefConfigAndItems(pool, { includeInactive: true });
      res.json({ status: 'ok', ...data });
    } catch (error) {
      console.error('Error fetching admin modo-chef:', error);
      res.status(500).json({ status: 'error', error: 'Error cargando Modo Chef.' });
    }
  });

  // Panel Admin App: Guardar configuración general y bienvenida de Modo Chef
  app.put('/api/pedidos/admin/modo-chef/config', authenticateAdminToken, async (req, res) => {
    try {
      const body = req.body || {};
      const welcomeTitle = String(body.welcome_title || DEFAULT_CONFIG.welcome_title).trim().slice(0, 140);
      const welcomeMessage = String(body.welcome_message || DEFAULT_CONFIG.welcome_message).trim().slice(0, 400);
      const enableBurger = body.enable_burger !== undefined ? Boolean(body.enable_burger) : true;
      const enableHotdog = body.enable_hotdog !== undefined ? Boolean(body.enable_hotdog) : true;
      const enableSalchipapa = body.enable_salchipapa !== undefined ? Boolean(body.enable_salchipapa) : true;

      if (!enableBurger && !enableHotdog && !enableSalchipapa) {
        return res.status(400).json({
          status: 'error',
          error: 'Debes mantener al menos una categoría habilitada (Hamburguesa, Perro caliente o Salchipapa).',
        });
      }

      const { rows } = await pool.query(
        `INSERT INTO pedidos_app_chef_config (id, welcome_title, welcome_message, enable_burger, enable_hotdog, enable_salchipapa, updated_at)
         VALUES (1, $1, $2, $3, $4, $5, NOW())
         ON CONFLICT (id) DO UPDATE SET
           welcome_title = EXCLUDED.welcome_title,
           welcome_message = EXCLUDED.welcome_message,
           enable_burger = EXCLUDED.enable_burger,
           enable_hotdog = EXCLUDED.enable_hotdog,
           enable_salchipapa = EXCLUDED.enable_salchipapa,
           updated_at = NOW()
         RETURNING *`,
        [welcomeTitle, welcomeMessage, enableBurger, enableHotdog, enableSalchipapa]
      );

      if (typeof invalidateInitCache === 'function') invalidateInitCache();
      res.json({ status: 'ok', config: rows[0] });
    } catch (error) {
      console.error('Error updating modo-chef config:', error);
      res.status(500).json({ status: 'error', error: 'No se pudo guardar la configuración de Modo Chef.' });
    }
  });

  // Panel Admin App: Crear nuevo producto / ingrediente de Modo Chef
  app.post('/api/pedidos/admin/modo-chef/items', authenticateAdminToken, async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim();
      if (!name || name.length > 120) {
        return res.status(400).json({ status: 'error', error: 'El nombre del producto es obligatorio (máx. 120 caracteres).' });
      }
      const subtitle = String(body.subtitle || '').trim().slice(0, 240);
      const groupId = String(body.group_id || 'topping').trim().toLowerCase();
      if (!VALID_GROUPS.has(groupId)) {
        return res.status(400).json({ status: 'error', error: 'Grupo inválido.' });
      }
      const price = Math.max(0, Math.round(Number(body.price) || 0));
      const maxQty = groupId === 'base' ? 1 : Math.max(1, Math.min(10, Math.round(Number(body.max_qty) || 3)));
      const productTypes = sanitizeProductTypes(body.product_types);
      const iconKey = String(body.icon_key || 'beef_patty').trim().slice(0, 64);
      const imageUrl = body.image_url ? String(body.image_url).trim() : null;
      const isActive = body.is_active !== undefined ? Boolean(body.is_active) : true;
      const sortOrder = Number.isFinite(Number(body.sort_order)) ? Math.round(Number(body.sort_order)) : 500;
      const id = body.id ? String(body.id).trim().slice(0, 80) : slugifyId(name, groupId);

      const { rows } = await pool.query(
        `INSERT INTO pedidos_app_chef_items
           (id, name, subtitle, group_id, price, max_qty, product_types, icon_key, image_url, is_active, sort_order, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         RETURNING *`,
        [id, name, subtitle, groupId, price, maxQty, productTypes, iconKey, imageUrl, isActive, sortOrder]
      );

      if (typeof invalidateInitCache === 'function') invalidateInitCache();
      res.status(201).json({ status: 'ok', item: rows[0] });
    } catch (error) {
      console.error('Error creating modo-chef item:', error);
      res.status(500).json({ status: 'error', error: 'No se pudo crear el producto de Modo Chef.' });
    }
  });

  // Panel Admin App: Editar producto / precio de Modo Chef
  app.put('/api/pedidos/admin/modo-chef/items/:id', authenticateAdminToken, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const existingRes = await pool.query('SELECT * FROM pedidos_app_chef_items WHERE id = $1 LIMIT 1', [id]);
      if (!existingRes.rows.length) {
        return res.status(404).json({ status: 'error', error: 'Producto de Modo Chef no encontrado.' });
      }
      const cur = existingRes.rows[0];
      const body = req.body || {};

      const name = body.name !== undefined ? String(body.name || '').trim() : cur.name;
      if (!name || name.length > 120) {
        return res.status(400).json({ status: 'error', error: 'El nombre del producto es obligatorio.' });
      }
      const subtitle = body.subtitle !== undefined ? String(body.subtitle || '').trim().slice(0, 240) : cur.subtitle;
      const groupId = body.group_id !== undefined ? String(body.group_id || '').trim().toLowerCase() : cur.group_id;
      if (!VALID_GROUPS.has(groupId)) {
        return res.status(400).json({ status: 'error', error: 'Grupo inválido.' });
      }
      const price = body.price !== undefined ? Math.max(0, Math.round(Number(body.price) || 0)) : cur.price;
      const maxQty = groupId === 'base'
        ? 1
        : (body.max_qty !== undefined ? Math.max(1, Math.min(10, Math.round(Number(body.max_qty) || 3))) : cur.max_qty);
      const productTypes = body.product_types !== undefined ? sanitizeProductTypes(body.product_types) : cur.product_types;
      const iconKey = body.icon_key !== undefined ? String(body.icon_key || 'beef_patty').trim().slice(0, 64) : cur.icon_key;
      const imageUrl = body.image_url !== undefined ? (body.image_url ? String(body.image_url).trim() : null) : cur.image_url;
      const isActive = body.is_active !== undefined ? Boolean(body.is_active) : cur.is_active;
      const sortOrder = body.sort_order !== undefined && Number.isFinite(Number(body.sort_order))
        ? Math.round(Number(body.sort_order))
        : cur.sort_order;

      const { rows } = await pool.query(
        `UPDATE pedidos_app_chef_items
         SET name = $2,
             subtitle = $3,
             group_id = $4,
             price = $5,
             max_qty = $6,
             product_types = $7,
             icon_key = $8,
             image_url = $9,
             is_active = $10,
             sort_order = $11,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id, name, subtitle, groupId, price, maxQty, productTypes, iconKey, imageUrl, isActive, sortOrder]
      );

      if (typeof invalidateInitCache === 'function') invalidateInitCache();
      res.json({ status: 'ok', item: rows[0] });
    } catch (error) {
      console.error('Error updating modo-chef item:', error);
      res.status(500).json({ status: 'error', error: 'No se pudo actualizar el producto de Modo Chef.' });
    }
  });

  // Panel Admin App: Eliminar producto de Modo Chef
  app.delete('/api/pedidos/admin/modo-chef/items/:id', authenticateAdminToken, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const { rowCount } = await pool.query('DELETE FROM pedidos_app_chef_items WHERE id = $1', [id]);
      if (!rowCount) {
        return res.status(404).json({ status: 'error', error: 'Producto no encontrado.' });
      }
      if (typeof invalidateInitCache === 'function') invalidateInitCache();
      res.json({ status: 'ok', deleted: id });
    } catch (error) {
      console.error('Error deleting modo-chef item:', error);
      res.status(500).json({ status: 'error', error: 'No se pudo eliminar el producto de Modo Chef.' });
    }
  });
}

module.exports = registerModoChefRoutes;
module.exports.fetchChefConfigAndItems = fetchChefConfigAndItems;
module.exports.loadActiveChefCatalogMap = loadActiveChefCatalogMap;
