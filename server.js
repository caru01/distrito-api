console.log('🚀 Starting backend server...');

process.on('uncaughtException', (err) => {
  console.error('⚠️ [UncaughtException Error Handler]:', err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [UnhandledRejection Error Handler]:', reason?.message || reason);
});

const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const webpush = require('web-push');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { createPool, getDatabaseUrl } = require('./src/db');
const { getDashboardSnapshot } = require('./src/dashboard');
const { authorizeTrackingAccess, issueTrackingToken, isFinalOrder } = require('./src/tracking');
const {
  CARRYING_DELIVERY_STATUSES,
  COMMITTED_DELIVERY_STATUSES,
  DEFAULT_MAX_ACTIVE_ORDERS,
  DELIVERY_ROLES,
  normalizeMaxActiveOrders,
} = require('./src/delivery-rules');
const { ORDER_STATUSES, canTransitionOrder } = require('./src/order-rules');
const { createDeliveryOrderService } = require('./src/delivery-order-service');
const { createOutboxDispatcher } = require('./src/outbox');
const { createWhatsAppClient } = require('./src/whatsapp-cloud');
const { createCrmWorker, ensureContact } = require('./src/crm-service');
const { normalizePhoneE164 } = require('./src/crm/phone');
let sharp;
try {
  sharp = require('sharp');
} catch (e) {
  // sharp opcional
}
const { httpError, isClientError, redactSensitiveText, sendInternalError } = require('./src/http-errors');
const {
  getCatalogSnapshot,
  buildRenderedInit,
  matchesIfNoneMatch,
  invalidateInitCache,
  subscribeInitInvalidation,
  createInitInvalidationMiddleware,
  getInitCacheStats,
} = require('./src/init-cache');

const publicVapidKey = process.env.VAPID_PUBLIC_KEY;
const privateVapidKey = process.env.VAPID_PRIVATE_KEY;
const vapidEmail = process.env.VAPID_EMAIL || 'mailto:soporte@distrito.com';
if (!publicVapidKey || !privateVapidKey) {
  console.error('❌ FATAL: las claves VAPID no están configuradas.');
  process.exit(1);
}
webpush.setVapidDetails(vapidEmail, publicVapidKey, privateVapidKey);

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('❌ FATAL: JWT_SECRET no está definida en las variables de entorno. El servidor no puede iniciar de forma segura.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  const supplied = String(req.headers['x-request-id'] || '').trim();
  req.requestId = /^[a-z0-9._-]{1,100}$/i.test(supplied) ? supplied : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  const startedAt = Date.now();
  res.on('finish', () => {
    const requestPath = String(req.originalUrl || req.url).split('?')[0];
    if (!/^\/api\/pedidos\/(delivery|admin\/delivery|auth\/me|track\/|webhooks\/whatsapp|admin\/crm\/)/.test(requestPath)) return;
    const component = requestPath.includes('/crm/') || requestPath.includes('/webhooks/whatsapp')
      ? 'crm-http'
      : 'delivery-http';
    console.log(JSON.stringify({
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      component, request_id: req.requestId,
      method: req.method, path: requestPath,
      status: res.statusCode, duration_ms: Date.now() - startedAt,
      user_id: req.user?.id || null, driver_id: req.deliveryUser?.id || null,
      order_id: /^\d+$/.test(String(req.params?.id || '')) ? Number(req.params.id) : null,
      crm_entity_id: component === 'crm-http' && /^\d+$/.test(String(req.params?.id || '')) ? Number(req.params.id) : null,
      device_id: String(req.headers['x-device-id'] || '').slice(0, 100) || null,
    }));
  });
  next();
});

// Restringir CORS estrictamente a dominios oficiales de DISTRIC HOUSE y previews explícitos
const { isAllowedCorsOrigin } = require('./src/customer-auth-security');
const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const previewOrigins = (process.env.CORS_PREVIEW_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
app.use(cors({
  origin: (origin, callback) => {
    const allowed = isAllowedCorsOrigin(origin, {
      isProd: process.env.NODE_ENV === 'production',
      configuredOrigins,
      previewOrigins,
    });
    if (allowed) return callback(null, true);
    return callback(new Error(`CORS: Origen no permitido: ${origin}`));
  },
  credentials: true,
  exposedHeaders: ['ETag'],
}));
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(compression());
app.use(cookieParser());
app.use(express.json({
  limit: '25mb',
  verify: (req, res, buffer) => {
    if (String(req.originalUrl || req.url).startsWith('/api/pedidos/webhooks/whatsapp')) {
      req.rawBody = Buffer.from(buffer);
    }
  },
}));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: { error: 'Demasiadas solicitudes, intente de nuevo en 15 minutos.' }
});

const checkoutLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { error: 'Demasiados intentos de pedido. Intente nuevamente en un minuto.' }
});

const inventoryLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Límite de consultas de código de barras alcanzado. Intente en un minuto.' }
});

const trackingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { error: 'Demasiadas consultas de seguimiento. Intente nuevamente en un minuto.' }
});

const publicActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { status: 'error', error: 'Demasiadas solicitudes seguidas. Intente nuevamente en unos minutos.' }
});

const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL = '7d';
const MAX_DEVICE_SESSIONS = 3;
const DEFAULT_IDLE_MINUTES = 60;
const MIN_PASSWORD_LENGTH = 10;

let getHorariosStatus = async () => ({ isOpen: false, statusText: 'No disponible' });
let outboxReady = false;
let crmWorkerReady = false;
app.use(express.urlencoded({ limit: '25mb', extended: true }));
app.use('/api/pedidos', createInitInvalidationMiddleware());

const dbUrl = getDatabaseUrl();
const pool = createPool();
const whatsappClient = createWhatsAppClient();
const crmWorker = createCrmWorker({ pool, whatsappClient });
pool.connect()
  .then(client => {
    console.log('✅ Conectado a Neon correctamente');
    client.release();
  })
  .catch(err => {
    console.error('❌ Error conectando a Neon:', err);
  });

app.get('/api/pedidos/health', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT current_database() AS database,
             (SELECT COUNT(*)::int FROM pedidos_app_schema_migrations) AS migrations,
             (SELECT COUNT(*)::int FROM pedidos_app_domain_events WHERE published_at IS NULL) AS outbox_pending,
             (SELECT MIN(occurred_at) FROM pedidos_app_domain_events WHERE published_at IS NULL) AS outbox_oldest,
             (SELECT COUNT(*)::int FROM pedidos_app_driver_location_points WHERE received_at >= NOW()-INTERVAL '5 minutes') AS gps_points_5m,
             (SELECT COUNT(*)::int FROM pedidos_app_delivery_profiles WHERE shift_active) AS active_shifts,
             (SELECT COUNT(*)::int FROM pedidos_app_crm_message_jobs WHERE status IN ('PENDING','RETRY','PROCESSING')) AS crm_queue_depth,
             (SELECT MAX(received_at) FROM pedidos_app_crm_webhook_events WHERE provider='WHATSAPP') AS whatsapp_last_webhook
    `);
    res.json({
      status: 'ok', database: rows[0].database, migrations: rows[0].migrations,
      components: {
        postgres: 'ok', outbox: outboxReady ? 'ok' : 'starting',
        sse: { clients: deliveryRealtime.stats?.().clients || 0 },
         push: publicVapidKey && privateVapidKey ? 'configured' : 'unavailable',
         gps: { pointsLast5Minutes: rows[0].gps_points_5m, activeShifts: rows[0].active_shifts },
         crm: { queue: crmWorkerReady ? 'ok' : 'starting', queueDepth: rows[0].crm_queue_depth },
         whatsapp: { configured: whatsappClient.isConfigured(), lastWebhookAt: rows[0].whatsapp_last_webhook },
      },
      outbox: { pending: rows[0].outbox_pending, oldest: rows[0].outbox_oldest },
    });
  } catch (error) {
    res.status(503).json({ status: 'error', error: 'Base de datos no disponible' });
  }
});

const FINAL_ORDER_STATUSES = new Set(['Entregado', 'Completado']);
let deliveryRealtime = { publish: () => {}, sendPush: async () => {} };

function normalizeDeliveryLocation(customer = {}) {
  const rawLatitude = customer.latitude ?? customer.deliveryLatitude;
  const rawLongitude = customer.longitude ?? customer.deliveryLongitude;
  const hasLatitude = rawLatitude !== '' && rawLatitude !== null && rawLatitude !== undefined;
  const hasLongitude = rawLongitude !== '' && rawLongitude !== null && rawLongitude !== undefined;

  if (hasLatitude !== hasLongitude) {
    const error = new Error('La latitud y longitud de entrega deben enviarse juntas.');
    error.statusCode = 400;
    throw error;
  }
  if (!hasLatitude) return { latitude: null, longitude: null };

  const latitude = Number(rawLatitude);
  const longitude = Number(rawLongitude);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
      || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    const error = new Error('Las coordenadas de entrega no son válidas.');
    error.statusCode = 400;
    throw error;
  }
  return { latitude, longitude };
}

async function getInventoryAvailability(client, inventoryId, branchId = 1) {
  const { rows } = await client.query(
    'SELECT COALESCE(SUM(available_quantity), 0) AS quantity FROM pedidos_app_inventory_lots WHERE inventory_id = $1 AND branch_id = $2 AND status = \'Disponible\'',
    [inventoryId, branchId]
  );
  return Number(rows[0].quantity);
}

function skuPrefix(value) {
  const normalized = String(value || 'ITEM').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const letters = normalized.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 3);
  return letters || 'ITEM';
}

async function generateIngredientSku(client, category) {
  const prefix = skuPrefix(category);
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [prefix]);
  const { rows } = await client.query(
    'SELECT COUNT(*)::int AS total FROM pedidos_app_inventory WHERE sku LIKE $1',
    [`${prefix}-%`]
  );
  return `${prefix}-${String(Number(rows[0].total) + 1).padStart(4, '0')}`;
}

async function createInventoryMovement(client, data) {
  const { rows } = await client.query(
    `INSERT INTO pedidos_app_inventory_movements
      (inventory_id, lot_id, branch_id, movement_type, quantity, unit_cost, balance_after, reference_type, reference_id, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [data.inventoryId, data.lotId || null, data.branchId || 1, data.type, data.quantity, data.unitCost || 0,
    data.balanceAfter ?? null, data.referenceType || null, data.referenceId ? String(data.referenceId) : null,
    data.notes || null, data.createdBy || 'Administrador']
  );
  return rows[0];
}

// Wrapper de reconexión automática para manejar el "Cold Start" de Neon
const originalQuery = pool.query.bind(pool);
pool.query = async function (text, params) {
  const MAX_RETRIES = 3;
  let lastError;
  for (let i = 0; i < MAX_RETRIES; i++) {
    try {
      return await originalQuery(text, params);
    } catch (err) {
      lastError = err;
      // Si el error es de sintaxis (código que empieza con 42), fallar de inmediato
      if (err.code && err.code.startsWith('42')) throw err;

      console.warn(`[Neon DB] Intento ${i + 1}/${MAX_RETRIES} falló. Reintentando en ${1000 * (i + 1)}ms... Error: ${err.message}`);
      // Esperar 1 segundo en el primer intento, 2 en el segundo...
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
  console.error('[Neon DB] Fallo crítico después de múltiples reintentos.');
  throw lastError;
};

// Datos de prueba iniciales basados en el frontend
const seedProducts = [
  { title: 'Hamburguesa Clásica', description: 'Carne 100% de res, queso cheddar, lechuga, tomate y nuestra salsa secreta.', price: 15000, category: 'hamburguesas', image: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&q=80&w=500' },
  { title: 'Doble Bacon Burger', description: 'Doble carne, doble queso, tocino crujiente, cebolla caramelizada y salsa BBQ.', price: 22000, category: 'hamburguesas', image: 'https://images.unsplash.com/photo-1594212691516-b2a9e94bd548?auto=format&fit=crop&q=80&w=500' },
  { title: 'Pizza Pepperoni', description: 'Salsa de tomate artesanal, mozzarella fundida y doble pepperoni.', price: 28000, category: 'pizzas', image: 'https://images.unsplash.com/photo-1628840042765-356cda07504e?auto=format&fit=crop&q=80&w=500' },
  { title: 'Coca-Cola Zero 500ml', description: 'Bebida refrescante sin azúcar.', price: 5000, category: 'bebidas', image: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?auto=format&fit=crop&q=80&w=500' },
  { title: 'Limonada de Coco', description: 'Refrescante limonada natural con crema de coco.', price: 8000, category: 'bebidas', image: 'https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?auto=format&fit=crop&q=80&w=500' },
  { title: 'Cheesecake de Frutos Rojos', description: 'Suave tarta de queso con base de galleta y coulis de frutos rojos.', price: 12000, category: 'postres', image: 'https://images.unsplash.com/photo-1533134242443-d4fd215305ad?auto=format&fit=crop&q=80&w=500' }
];

function absoluteApiUrl(req, path) {
  return `${req.protocol}://${req.get('host')}/api/pedidos${path}`;
}

function productForResponse(req, product) {
  if (!product) return product;
  const { has_image: hasImage, ...data } = product;
  if (hasImage || data.image) {
    const version = data.updated_at ? new Date(data.updated_at).getTime() : '';
    data.image = `${absoluteApiUrl(req, `/media/products/${data.id}`)}${version ? `?v=${version}` : ''}`;
  }
  const priceNum = Math.max(0, Math.round(Number(data.price) || 0));
  const origNum = data.original_price !== null && data.original_price !== undefined
    ? Math.max(0, Math.round(Number(data.original_price) || 0))
    : null;
  const isDiscountActive = Boolean(data.has_discount) && origNum !== null && origNum > priceNum;
  data.has_discount = isDiscountActive;
  data.original_price = isDiscountActive ? origNum : null;
  data.discount_type = ['percentage', 'amount', 'fixed_price'].includes(String(data.discount_type))
    ? String(data.discount_type)
    : 'percentage';
  data.discount_value = isDiscountActive ? Number(data.discount_value || 0) : 0;
  data.discount_percent = isDiscountActive && origNum > 0
    ? Math.min(99, Math.max(1, Math.round(((origNum - priceNum) / origNum) * 100)))
    : 0;
  return data;
}

function announcementForResponse(req, announcement) {
  if (!announcement) return announcement;
  const { has_image: hasImage, ...data } = announcement;
  const now = Date.now();
  const startsAt = data.starts_at ? new Date(data.starts_at).getTime() : null;
  const endsAt = data.ends_at ? new Date(data.ends_at).getTime() : null;
  data.is_visible = Boolean(data.is_active)
    && (!startsAt || startsAt <= now)
    && (!endsAt || endsAt >= now);
  if (hasImage || data.image_url) {
    const version = data.updated_at ? new Date(data.updated_at).getTime() : '';
    data.image_url = `${absoluteApiUrl(req, `/media/announcements/${data.id}`)}${version ? `?v=${version}` : ''}`;
  }
  return data;
}

function settingsForResponse(req, settings) {
  if (!settings) return settings;
  const data = { ...settings };
  const version = data.updated_at ? new Date(data.updated_at).getTime() : '';
  if (data.logo) {
    data.logo = `${absoluteApiUrl(req, '/media/settings-logo')}${version ? `?v=${version}` : ''}`;
  }
  ['web', 'admin', 'delivery', 'app'].forEach((surface) => {
    const key = `${surface}_logo`;
    if (data[key]) data[key] = `${absoluteApiUrl(req, `/media/settings-logo/${surface}`)}${version ? `?v=${version}` : ''}`;
  });
  return data;
}

function isManagedMediaUrl(value, resource, id) {
  return typeof value === 'string' && value.includes(`/api/pedidos/media/${resource}/${id}`);
}

async function optimizeImageBuffer(dataUrl, { maxWidth = 600, maxHeight = 600, quality = 82 } = {}) {
  if (!sharp || !dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return dataUrl;
  }
  try {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl);
    if (!match) return dataUrl;
    const inBuffer = Buffer.from(match[2], 'base64');
    if (match[1] === 'image/webp' && inBuffer.length < 80 * 1024) return dataUrl;

    const outBuffer = await sharp(inBuffer)
      .resize({ width: maxWidth, height: maxHeight, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 4 })
      .toBuffer();

    return `data:image/webp;base64,${outBuffer.toString('base64')}`;
  } catch (err) {
    console.error('Error optimizando imagen en servidor:', err.message);
    return dataUrl;
  }
}

function sendStoredMedia(res, value) {
  if (!value) return res.status(404).end();
  if (/^https?:\/\//i.test(value)) return res.redirect(302, value);

  const match = /^data:([^;,]+);base64,(.+)$/s.exec(value);
  if (!match) return res.status(415).json({ error: 'Formato de imagen no compatible' });

  const buffer = Buffer.from(match[2], 'base64');
  const req = res.req;
  const isVersioned = Boolean(req?.query?.v);

  // ETag para validación 304 Not Modified ultrarrápida
  const etag = `"${buffer.length.toString(16)}-${buffer.slice(0, 16).toString('hex')}"`;
  res.set('ETag', etag);

  if (req?.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }

  // Caché inmutable por 1 año si tiene versión (?v=...), o 7 días si es URL estática
  if (isVersioned) {
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    res.set('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  }

  res.set('Content-Type', match[1]);
  res.set('Content-Length', buffer.length);
  return res.send(buffer);
}

const CHEF_INGREDIENTS_CATALOG = {
  // Bases
  base_brioche: { id: 'base_brioche', name: 'Pan Brioche Dorado', group: 'base', price: 4500, max: 1 },
  base_papa: { id: 'base_papa', name: 'Pan Artesanal de Papa', group: 'base', price: 4500, max: 1 },
  base_perro: { id: 'base_perro', name: 'Pan Perro Extra Suave', group: 'base', price: 4000, max: 1 },
  base_plato: { id: 'base_plato', name: 'Base al Plato (Keto / Fit)', group: 'base', price: 4000, max: 1 },
  // Proteínas
  prot_res_120: { id: 'prot_res_120', name: 'Carne Artesanal 120g', group: 'protein', price: 7000, max: 4 },
  prot_angus_150: { id: 'prot_angus_150', name: 'Carne Angus Premium 150g', group: 'protein', price: 9500, max: 3 },
  prot_pollo_crispy: { id: 'prot_pollo_crispy', name: 'Filete de Pollo Crispy', group: 'protein', price: 7500, max: 3 },
  prot_salchicha: { id: 'prot_salchicha', name: 'Salchicha Americana Premium', group: 'protein', price: 6000, max: 3 },
  prot_chorizo: { id: 'prot_chorizo', name: 'Chorizo Artesanal', group: 'protein', price: 6500, max: 3 },
  // Quesos
  cheese_cheddar: { id: 'cheese_cheddar', name: 'Queso Cheddar Fundido', group: 'cheese', price: 3000, max: 4 },
  cheese_mozzarella: { id: 'cheese_mozzarella', name: 'Queso Mozzarella Doble Crema', group: 'cheese', price: 3000, max: 4 },
  cheese_costeno: { id: 'cheese_costeno', name: 'Queso Costeño Asado', group: 'cheese', price: 4000, max: 3 },
  // Complementos / Toppings
  top_tocineta: { id: 'top_tocineta', name: 'Tocineta Ahumada Crocante', group: 'topping', price: 4000, max: 4 },
  top_cebolla_caram: { id: 'top_cebolla_caram', name: 'Cebolla Caramelizada', group: 'topping', price: 2500, max: 3 },
  top_vegetales: { id: 'top_vegetales', name: 'Lechuga Crespa y Tomate', group: 'topping', price: 2000, max: 2 },
  top_pepinillos: { id: 'top_pepinillos', name: 'Pepinillos Agridulces', group: 'topping', price: 2500, max: 3 },
  top_huevo: { id: 'top_huevo', name: 'Huevo Frito a la Plancha', group: 'topping', price: 3000, max: 2 },
  top_maicitos: { id: 'top_maicitos', name: 'Maicitos Tiernos', group: 'topping', price: 3000, max: 3 },
  top_papas_angel: { id: 'top_papas_angel', name: 'Papas Cabello de Ángel', group: 'topping', price: 2000, max: 3 },
  top_jalapenos: { id: 'top_jalapenos', name: 'Jalapeños Picantes', group: 'topping', price: 2500, max: 3 },
  // Salsas
  sauce_lena: { id: 'sauce_lena', name: 'Salsa Distric Leña', group: 'sauce', price: 1500, max: 2 },
  sauce_casa: { id: 'sauce_casa', name: 'Salsa Especial de la Casa', group: 'sauce', price: 1000, max: 2 },
  sauce_cheddar_liq: { id: 'sauce_cheddar_liq', name: 'Salsa de Queso Cheddar', group: 'sauce', price: 3000, max: 2 },
  sauce_bbq: { id: 'sauce_bbq', name: 'Salsa BBQ Artesanal', group: 'sauce', price: 1500, max: 2 },
  sauce_pina: { id: 'sauce_pina', name: 'Salsa Dulce de Piña', group: 'sauce', price: 1500, max: 2 },
  sauce_ajo: { id: 'sauce_ajo', name: 'Mayonesa de Ajo Rostizado', group: 'sauce', price: 1500, max: 2 },
};

const CUSTOM_BURGER_MASTER_ID = '00000000-0000-4000-8000-000000000001';

function isCustomBurgerItem(item) {
  if (!item) return false;
  const idStr = String(item.id || item.product_id || '');
  const catStr = String(item.category || '').toLowerCase();
  return idStr.startsWith('custom_') ||
         idStr === CUSTOM_BURGER_MASTER_ID ||
         item.is_custom === true ||
         item.isCustom === true ||
         catStr.includes('manera') ||
         catStr.includes('chef');
}

async function normalizeOrderCart(client, rawCart, { activeOnly = true } = {}) {
  if (!Array.isArray(rawCart) || rawCart.length === 0 || rawCart.length > 100) {
    const error = new Error('El pedido debe contener entre 1 y 100 productos.');
    error.statusCode = 400;
    throw error;
  }

  if (!Array.isArray(rawCart) || rawCart.length === 0 || rawCart.length > 60) {
    const error = new Error(
      Array.isArray(rawCart) && rawCart.length > 60
        ? 'El carrito supera el máximo de 60 líneas por pedido.'
        : 'El carrito está vacío.'
    );
    error.statusCode = 400;
    throw error;
  }

  const modifierIds = [];
  const modifierTitles = [];
  for (const item of rawCart) {
    if (!item || isCustomBurgerItem(item)) continue;
    const mods = Array.isArray(item.modifiers) ? item.modifiers : (Array.isArray(item.adiciones) ? item.adiciones : []);
    for (const mod of mods) {
      if (mod && typeof mod === 'object') {
        if (mod.id) modifierIds.push(String(mod.id));
        const t = String(mod.title || mod.name || '').trim().toLowerCase();
        if (t) modifierTitles.push(t);
      }
    }
  }

  const standardIds = [...new Set([
    ...rawCart
      .filter((item) => !isCustomBurgerItem(item))
      .map((item) => String(item.id || item.product_id || ''))
      .filter(Boolean),
    ...modifierIds,
  ])];
  const products = new Map();
  const productsByLowerTitle = new Map();
  if (standardIds.length > 0 || modifierTitles.length > 0) {
    const { rows } = await client.query(
      `SELECT id, title, price, category, has_discount, original_price
       FROM pedidos_app_products
       WHERE (id::text = ANY($1::text[]) OR LOWER(TRIM(title)) = ANY($3::text[]))
         AND ($2::boolean = FALSE OR status = 'Activo')`,
      [standardIds, activeOnly, [...new Set(modifierTitles)]]
    );
    rows.forEach((product) => {
      products.set(String(product.id), product);
      if (product.title) {
        productsByLowerTitle.set(String(product.title).trim().toLowerCase(), product);
      }
    });
  }

  // Check combos
  const comboMap = new Map();
  const allProductIds = new Set([...standardIds, ...products.keys()]);
  if (standardIds.length > 0) {
    const { rows: comboRows } = await client.query(
      `SELECT cc.combo_product_id, cc.component_product_id, cc.quantity AS component_qty, p.title AS component_title
       FROM pedidos_app_combo_components cc
       JOIN pedidos_app_products p ON p.id = cc.component_product_id
       WHERE cc.combo_product_id::text = ANY($1::text[])`,
      [standardIds]
    );
    for (const row of comboRows) {
      const key = String(row.combo_product_id);
      if (!comboMap.has(key)) comboMap.set(key, []);
      comboMap.get(key).push(row);
      allProductIds.add(String(row.component_product_id));
    }
  }

  // Fetch recipes for all products involved (direct or via combo)
  const { rows: recipeRows } = await client.query(
    `SELECT pr.product_id, pr.inventory_id, pr.quantity AS recipe_qty, 
            inv.name AS inventory_title, inv.track_stock, inv.average_cost
     FROM pedidos_app_product_recipes pr
     JOIN pedidos_app_inventory inv ON inv.id = pr.inventory_id
     WHERE pr.product_id::text = ANY($1::text[]) AND pr.is_controlled = true`,
    [[...allProductIds]]
  );
  const recipeMap = new Map();
  for (const row of recipeRows) {
    const key = String(row.product_id);
    if (!recipeMap.has(key)) recipeMap.set(key, []);
    recipeMap.get(key).push(row);
  }

  // Fetch active modifier recipes safely without aborting active transactions
  let modifierRows = [];
  try {
    const { rows: tableCheck } = await client.query("SELECT to_regclass('pedidos_app_modifier_recipes') AS exists");
    if (tableCheck[0]?.exists) {
      const { rows: mods } = await client.query(
        `SELECT mr.modifier_name, mr.inventory_id, mr.quantity AS modifier_qty, 
                inv.name AS inventory_title, inv.track_stock, inv.average_cost
         FROM pedidos_app_modifier_recipes mr
         JOIN pedidos_app_inventory inv ON inv.id = mr.inventory_id
         WHERE mr.is_controlled = true`
      );
      modifierRows = mods;
    }
  } catch (err) {
    // Graceful fallback if table does not exist or query fails
  }

  let chefCatalogMap = CHEF_INGREDIENTS_CATALOG;
  if (rawCart.some((item) => isCustomBurgerItem(item))) {
    const { loadActiveChefCatalogMap } = require('./modo_chef_api');
    chefCatalogMap = await loadActiveChefCatalogMap(client, CHEF_INGREDIENTS_CATALOG);
  }

  const cart = rawCart.map((item) => {
    const quantity = Number(item.quantity || item.qty || 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      const itemLabel = String(item.title || item.name || '').trim();
      const error = new Error(
        itemLabel
          ? `La cantidad seleccionada para "${itemLabel}" no es válida (máximo 50 unidades).`
          : 'El carrito contiene un producto o cantidad inválida.'
      );
      error.statusCode = 400;
      throw error;
    }

    if (isCustomBurgerItem(item)) {
      // 🍔 Procesamiento y validación estricta del Modo Chef desde el servidor (catálogo dinámico BD)
      const additions = Array.isArray(item.adiciones) ? item.adiciones : (Array.isArray(item.modifiers) ? item.modifiers : []);
      let basePrice = 4500; // precio base por defecto (Pan Brioche Dorado)
      let baseName = 'Pan Brioche Dorado';
      if (item.base_id && chefCatalogMap[String(item.base_id)]) {
        basePrice = chefCatalogMap[String(item.base_id)].price;
        baseName = chefCatalogMap[String(item.base_id)].name;
      }
      let additionsTotal = 0;
      const validatedModifiers = [];
      const ingredientNames = [];

      for (const rawAdd of additions) {
        const rawId = String(rawAdd.id || rawAdd.key || '').trim();
        const rawTitle = String(rawAdd.title || rawAdd.name || '').trim().toLowerCase();
        const addQty = Math.max(1, Math.min(Number(rawAdd.quantity || rawAdd.qty || 1), 10));

        // Buscar en catálogo dinámico de ingredientes por ID o coincidencia de nombre
        let ing = chefCatalogMap[rawId];
        if (!ing) {
          ing = Object.values(chefCatalogMap).find(
            (c) => c.name.toLowerCase() === rawTitle || rawTitle.includes(c.name.toLowerCase())
          );
        }

        if (ing) {
          if (ing.group === 'base') {
            basePrice = ing.price;
            baseName = ing.name;
          } else {
            const linePrice = ing.price * addQty;
            additionsTotal += linePrice;
            validatedModifiers.push({
              id: ing.id,
              name: ing.name,
              title: ing.name,
              price: ing.price,
              quantity: addQty,
              total: linePrice,
              group: ing.group,
            });
            ingredientNames.push(addQty > 1 ? `${addQty}x ${ing.name}` : ing.name);
          }
        }
      }

      const authoritativePrice = basePrice + additionsTotal;
      const customTitle = String(item.title || item.name || 'Hamburguesa Modo Chef').trim();
      const userNotes = String(item.notes || item.observations || item.observaciones || '').trim();
      const recipeSummary = `Base: ${baseName}${ingredientNames.length ? ' | ' + ingredientNames.join(', ') : ''}`;
      const finalNotes = userNotes ? `${userNotes} (${recipeSummary})` : recipeSummary;

      return {
        id: CUSTOM_BURGER_MASTER_ID,
        custom_id: String(item.id || item.product_id || `custom_${Date.now()}`),
        is_custom: true,
        title: customTitle.startsWith('👨‍🍳') ? customTitle : `👨‍🍳 ${customTitle}`,
        price: authoritativePrice,
        category: 'Modo Chef',
        quantity,
        notes: finalNotes.slice(0, 500),
        modifiers: validatedModifiers,
        recipe_details: {
          base: { name: baseName, price: basePrice },
          ingredients: validatedModifiers,
          server_calculated_price: authoritativePrice,
          created_at: new Date().toISOString(),
        },
      };
    }

    const id = String(item.id || item.product_id || '');
    const product = products.get(id);
    if (!product) {
      const itemLabel = String(item.title || item.name || '').trim();
      const error = new Error(
        itemLabel
          ? `El producto "${itemLabel}" ya no está disponible en este momento. Por favor retíralo de tu carrito para continuar.`
          : 'El carrito contiene un producto o cantidad inválida.'
      );
      error.statusCode = 400;
      throw error;
    }

    const rawModifiers = Array.isArray(item.modifiers) ? item.modifiers : (Array.isArray(item.adiciones) ? item.adiciones : []);
    if (rawModifiers.length > 20) {
      const error = new Error('Demasiados adicionales en un mismo producto.');
      error.statusCode = 400;
      throw error;
    }
    let additionsTotal = 0;
    const validatedModifiers = [];
    for (const mod of rawModifiers) {
      if (!mod) continue;
      if (typeof mod === 'string') {
        const cleanModText = mod.trim().slice(0, 120);
        if (!cleanModText) continue;
        const matchedByText = productsByLowerTitle.get(cleanModText.toLowerCase());
        const unitPrice = matchedByText ? Math.max(0, Number(matchedByText.price || 0)) : 0;
        additionsTotal += unitPrice;
        validatedModifiers.push({
          ...(matchedByText ? { id: String(matchedByText.id) } : {}),
          title: matchedByText ? matchedByText.title : cleanModText,
          name: matchedByText ? matchedByText.title : cleanModText,
          price: unitPrice,
          quantity: 1,
          total: unitPrice,
        });
      } else {
        const modQty = Math.max(1, Math.min(Number(mod.quantity || mod.qty || 1), 10));
        if (!Number.isFinite(modQty)) continue;
        const modId = String(mod.id || '').trim();
        const modTitle = String(mod.title || mod.name || '').trim().slice(0, 120);
        const dbMod = (modId && products.get(modId)) || (modTitle && productsByLowerTitle.get(modTitle.toLowerCase())) || null;
        if (activeOnly && !dbMod) {
          const error = new Error('Uno de los adicionales seleccionados no está disponible.');
          error.statusCode = 400;
          throw error;
        }
        const modPrice = dbMod
          ? Math.max(0, Number(dbMod.price || 0))
          : Math.max(0, Number(mod.price || mod.unit_price || 0));
        const resolvedTitle = dbMod ? dbMod.title : modTitle;
        additionsTotal += modPrice * modQty;
        validatedModifiers.push({
          id: dbMod ? String(dbMod.id) : modId,
          title: resolvedTitle,
          name: resolvedTitle,
          price: modPrice,
          quantity: modQty,
          total: modPrice * modQty,
        });
      }
    }

    const lineUnitPrice = Number(product.price) + additionsTotal;

    return {
      id: product.id,
      title: product.title,
      price: lineUnitPrice,
      base_price: Number(product.price),
      original_price: product.has_discount && Number(product.original_price) > Number(product.price)
        ? Number(product.original_price)
        : null,
      category: product.category || 'General',
      quantity,
      notes: String(item.notes || item.observations || item.observaciones || '').trim().slice(0, 500),
      modifiers: validatedModifiers,
    };
  });

  const expandedDeductions = [];
  for (const item of cart) {
    const combos = comboMap.get(String(item.id));
    
    if (combos && combos.length > 0) {
      // It's a combo
      for (const comp of combos) {
        const recipes = recipeMap.get(String(comp.component_product_id));
        if (recipes) {
          for (const recipe of recipes) {
            if (recipe.track_stock) {
              expandedDeductions.push({
                parent_product_id: String(item.id),
                parent_title: item.title,
                component_product_id: String(comp.component_product_id),
                inventory_id: String(recipe.inventory_id),
                inventory_title: recipe.inventory_title,
                quantity: item.quantity * Number(comp.component_qty) * Number(recipe.recipe_qty),
                current_average_cost: Number(recipe.average_cost) || 0,
                is_combo: true,
              });
            }
          }
        }
      }
    } else {
      // Individual product
      const recipes = recipeMap.get(String(item.id));
      if (recipes) {
        for (const recipe of recipes) {
          if (recipe.track_stock) {
            expandedDeductions.push({
              parent_product_id: String(item.id),
              parent_title: item.title,
              component_product_id: null,
              inventory_id: String(recipe.inventory_id),
              inventory_title: recipe.inventory_title,
              quantity: item.quantity * Number(recipe.recipe_qty),
              current_average_cost: Number(recipe.average_cost) || 0,
              is_combo: false,
            });
          }
        }
      }
    }

    // Deduct modifiers / adiciones if present (explicit modifier_recipes OR automatic fallback to Adicionales product recipe)
    if (Array.isArray(item.modifiers) && item.modifiers.length > 0) {
      for (const mod of item.modifiers) {
        const modQty = Math.max(1, Number(typeof mod === 'object' && mod ? (mod.quantity || mod.qty || 1) : 1) || 1);
        const modName = (typeof mod === 'string' ? mod : (mod?.name || mod?.title || '')).toLowerCase().trim();
        const modLabel = (typeof mod === 'string' ? mod : (mod?.name || mod?.title || 'Adición')).trim();
        const explicitMatches = modifierRows.filter(m => m.modifier_name.toLowerCase().trim() === modName);
        if (explicitMatches.length > 0) {
          for (const m of explicitMatches) {
            if (m.track_stock) {
              expandedDeductions.push({
                parent_product_id: String(item.id),
                parent_title: `${item.title} (+${m.modifier_name})`,
                component_product_id: null,
                inventory_id: String(m.inventory_id),
                inventory_title: m.inventory_title,
                quantity: item.quantity * modQty * Number(m.modifier_qty),
                current_average_cost: Number(m.average_cost) || 0,
                is_combo: false,
                is_modifier: true,
              });
            }
          }
        } else {
          const modProduct = (typeof mod === 'object' && mod?.id && products.get(String(mod.id)))
            || (modName && productsByLowerTitle.get(modName))
            || null;
          const fallbackRecipes = modProduct ? recipeMap.get(String(modProduct.id)) : null;
          if (fallbackRecipes && fallbackRecipes.length > 0) {
            for (const recipe of fallbackRecipes) {
              if (recipe.track_stock) {
                expandedDeductions.push({
                  parent_product_id: String(item.id),
                  parent_title: `${item.title} (+${modProduct.title || modLabel})`,
                  component_product_id: String(modProduct.id),
                  inventory_id: String(recipe.inventory_id),
                  inventory_title: recipe.inventory_title,
                  quantity: item.quantity * modQty * Number(recipe.recipe_qty),
                  current_average_cost: Number(recipe.average_cost) || 0,
                  is_combo: false,
                  is_modifier: true,
                });
              }
            }
          }
        }
      }
    }
  }

  return {
    cart,
    expandedDeductions,
    total: cart.reduce((sum, item) => sum + item.price * item.quantity, 0),
  };
}

async function reserveProductStock(client, normalized, orderId, createdBy = 'Sistema') {
  let orderTotalCogs = 0;

  for (const item of normalized.expandedDeductions || []) {
    const { rows } = await client.query(
      `UPDATE pedidos_app_inventory
       SET stock = COALESCE(stock, 0) - $1, updated_at = NOW()
       WHERE id = $2
       RETURNING stock`,
      [item.quantity, item.inventory_id]
    );

    const newStock = rows.length ? rows[0].stock : 0;

    await client.query(
      `INSERT INTO pedidos_app_product_stock_movements
        (inventory_id, product_id, order_id, movement_type, quantity, balance_after, reason, created_by)
       VALUES ($1, $2, $3, 'VENTA', $4, $5, $6, $7)`,
      [
        item.inventory_id,
        item.parent_product_id, // Link to the product sold
        orderId,
        -Math.abs(Number(item.quantity)),
        newStock,
        `Venta pedido #${orderId} (${item.inventory_title} x${item.quantity})`,
        createdBy,
      ]
    );

    const unitCost = item.current_average_cost;
    const totalCost = item.quantity * unitCost;
    orderTotalCogs += totalCost;

    await client.query(
      `INSERT INTO pedidos_app_order_item_costs
        (order_id, product_id, component_product_id, inventory_id, quantity, unit_cost, total_cost)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        orderId,
        item.parent_product_id,
        item.component_product_id,
        item.inventory_id,
        item.quantity,
        unitCost,
        totalCost,
      ]
    );
  }

  await client.query(
    `UPDATE pedidos_app_orders
     SET total_cogs = $1
     WHERE id = $2`,
    [orderTotalCogs, orderId]
  );

  return orderTotalCogs;
}

async function releaseProductStock(client, order, createdBy = 'Sistema') {
  if (order.status === 'Cancelado') return;

  const { rows: movements } = await client.query(
    `SELECT inventory_id, product_id, -SUM(quantity)::numeric AS quantity
     FROM pedidos_app_product_stock_movements
     WHERE order_id = $1 AND inventory_id IS NOT NULL
     GROUP BY inventory_id, product_id
     HAVING SUM(quantity) < 0`,
    [order.id]
  );

  for (const movement of movements) {
    const { rows } = await client.query(
      `UPDATE pedidos_app_inventory
       SET stock = COALESCE(stock, 0) + $1, updated_at = NOW()
       WHERE id = $2
       RETURNING stock`,
      [movement.quantity, movement.inventory_id]
    );
    if (!rows.length) continue;

    await client.query(
      `INSERT INTO pedidos_app_product_stock_movements
        (inventory_id, product_id, order_id, movement_type, quantity, balance_after, reason, created_by)
       VALUES ($1, $2, $3, 'CANCELACION', $4, $5, $6, $7)`,
      [
        movement.inventory_id,
        movement.product_id,
        order.id,
        movement.quantity,
        rows[0].stock,
        `Devolución por cancelación del pedido #${order.id}`,
        createdBy,
      ]
    );
  }
}

async function applyOrderEditInventoryDelta(client, currentOrder, normalizedNew, orderId, updatedBy = 'Sistema') {
  // 1. Fetch current cost records for this order
  const { rows: oldCosts } = await client.query(
    `SELECT id, product_id, component_product_id, inventory_id, quantity, unit_cost, total_cost
     FROM pedidos_app_order_item_costs
     WHERE order_id = $1
     ORDER BY id ASC`,
    [orderId]
  );

  // Group old physical usage by inventory_id
  const oldPhysicalTotals = new Map();
  for (const row of oldCosts) {
    if (row.inventory_id) {
      const invId = String(row.inventory_id);
      oldPhysicalTotals.set(invId, (oldPhysicalTotals.get(invId) || 0) + Number(row.quantity));
    }
  }

  // Group new target physical usage by inventory_id
  const newPhysicalTotals = new Map();
  for (const item of normalizedNew.expandedDeductions || []) {
    if (item.inventory_id) {
      const invId = String(item.inventory_id);
      newPhysicalTotals.set(invId, (newPhysicalTotals.get(invId) || 0) + Number(item.quantity));
    }
  }

  // 2. Compute Physical Stock Delta for all involved insumos
  const allInsumoIds = new Set([...oldPhysicalTotals.keys(), ...newPhysicalTotals.keys()]);

  for (const invId of allInsumoIds) {
    const oldQty = oldPhysicalTotals.get(invId) || 0;
    const newQty = newPhysicalTotals.get(invId) || 0;
    const delta = newQty - oldQty;

    if (delta > 0) {
      // Deduct delta stock from pedidos_app_inventory
      const { rows } = await client.query(
        `UPDATE pedidos_app_inventory
         SET stock = COALESCE(stock, 0) - $1, updated_at = NOW()
         WHERE id = $2
         RETURNING stock, name`,
        [delta, invId]
      );
      const newStock = rows.length ? rows[0].stock : 0;
      const title = rows.length ? rows[0].name : 'Insumo';

      await client.query(
        `INSERT INTO pedidos_app_product_stock_movements
          (inventory_id, order_id, movement_type, quantity, balance_after, reason, created_by)
         VALUES ($1, $2, 'AJUSTE_EDICION', $3, $4, $5, $6)`,
        [
          invId,
          orderId,
          -Math.abs(Number(delta)),
          newStock,
          `Ajuste edición pedido #${orderId} (+${delta} ${title})`,
          updatedBy,
        ]
      );
    } else if (delta < 0) {
      // Return delta stock to pedidos_app_inventory
      const toReturn = Math.abs(delta);
      const { rows } = await client.query(
        `UPDATE pedidos_app_inventory
         SET stock = COALESCE(stock, 0) + $1, updated_at = NOW()
         WHERE id = $2
         RETURNING stock, name`,
        [toReturn, invId]
      );
      const newStock = rows.length ? rows[0].stock : 0;
      const title = rows.length ? rows[0].name : 'Insumo';

      await client.query(
        `INSERT INTO pedidos_app_product_stock_movements
          (inventory_id, order_id, movement_type, quantity, balance_after, reason, created_by)
         VALUES ($1, $2, 'DEVOLUCION_EDICION', $3, $4, $5, $6)`,
        [
          invId,
          orderId,
          toReturn,
          newStock,
          `Devolución edición pedido #${orderId} (-${toReturn} ${title})`,
          updatedBy,
        ]
      );
    }
  }

  // 3. Reconcile pedidos_app_order_item_costs Preserving Historical Unit Costs
  const oldCostsByInsumo = new Map();
  for (const row of oldCosts) {
    if (row.inventory_id) {
      const invId = String(row.inventory_id);
      if (!oldCostsByInsumo.has(invId)) oldCostsByInsumo.set(invId, []);
      oldCostsByInsumo.get(invId).push({ ...row });
    }
  }

  await client.query(`DELETE FROM pedidos_app_order_item_costs WHERE order_id = $1`, [orderId]);

  let newOrderTotalCogs = 0;

  for (const item of normalizedNew.expandedDeductions || []) {
    const invId = String(item.inventory_id);
    let neededQty = Number(item.quantity);
    const availableOld = oldCostsByInsumo.get(invId) || [];

    // Fulfill from available historical cost units first
    while (neededQty > 0 && availableOld.length > 0) {
      const oldRow = availableOld[0];
      const takeQty = Math.min(neededQty, Number(oldRow.quantity));
      const unitCost = Number(oldRow.unit_cost);
      const lineTotal = takeQty * unitCost;
      newOrderTotalCogs += lineTotal;

      await client.query(
        `INSERT INTO pedidos_app_order_item_costs
          (order_id, product_id, component_product_id, inventory_id, quantity, unit_cost, total_cost)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          orderId,
          item.parent_product_id,
          item.component_product_id || null,
          item.inventory_id,
          takeQty,
          unitCost,
          lineTotal,
        ]
      );

      neededQty -= takeQty;
      oldRow.quantity -= takeQty;
      if (oldRow.quantity <= 0) {
        availableOld.shift();
      }
    }

    // Fulfill any additional units at current average cost
    if (neededQty > 0) {
      const unitCost = Number(item.current_average_cost) || 0;
      const lineTotal = neededQty * unitCost;
      newOrderTotalCogs += lineTotal;

      await client.query(
        `INSERT INTO pedidos_app_order_item_costs
          (order_id, product_id, component_product_id, inventory_id, quantity, unit_cost, total_cost)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          orderId,
          item.parent_product_id,
          item.component_product_id || null,
          item.inventory_id,
          neededQty,
          unitCost,
          lineTotal,
        ]
      );
    }
  }

  // 4. Update order total_cogs
  await client.query(
    `UPDATE pedidos_app_orders
     SET total_cogs = $1
     WHERE id = $2`,
    [newOrderTotalCogs, orderId]
  );
  return newOrderTotalCogs;
}

const deliveryOrderService = createDeliveryOrderService({ pool, releaseProductStock });

app.get('/api/pedidos/media/products/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT image FROM pedidos_app_products WHERE id::text = $1', [req.params.id]);
    return sendStoredMedia(res, rows[0]?.image);
  } catch (error) {
    return res.status(500).json({ error: 'No fue posible cargar la imagen' });
  }
});

app.get('/api/pedidos/media/announcements/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT image_url FROM pedidos_app_announcements WHERE id = $1', [req.params.id]);
    return sendStoredMedia(res, rows[0]?.image_url);
  } catch (error) {
    return res.status(500).json({ error: 'No fue posible cargar la imagen' });
  }
});

app.get('/api/pedidos/media/settings-logo', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT logo FROM pedidos_app_settings WHERE id = 1');
    return sendStoredMedia(res, rows[0]?.logo);
  } catch (error) {
    return res.status(500).json({ error: 'No fue posible cargar el logo' });
  }
});

app.get('/api/pedidos/media/settings-logo/:surface', async (req, res) => {
  const fields = { web: 'web_logo', admin: 'admin_logo', delivery: 'delivery_logo', app: 'app_logo' };
  const field = fields[req.params.surface];
  if (!field) return res.status(404).end();
  try {
    const { rows } = await pool.query(`SELECT COALESCE(${field}, logo) AS logo FROM pedidos_app_settings WHERE id = 1`);
    return sendStoredMedia(res, rows[0]?.logo);
  } catch (error) {
    return res.status(500).json({ error: 'No fue posible cargar el logo' });
  }
});

app.get('/api/pedidos/init', async (req, res) => {
  try {
    // Si no hay dbUrl configurada, devolver datos de prueba
    if (!dbUrl) {
      console.log('No database connection URL found. Returning mock data.');
      return res.json({
        status: 'ok',
        products: seedProducts.map((p, i) => ({ id: i + 1, ...p })),
        settings: { whatsapp_number: '', nequi_number: '', bancolombia_number: '' }
      });
    }

    const [snapshot, scheduleStatus] = await Promise.all([
      getCatalogSnapshot(pool),
      getHorariosStatus(),
    ]);

    const rendered = buildRenderedInit({
      req,
      snapshot,
      scheduleStatus,
      productForResponse,
      settingsForResponse,
      announcementForResponse,
    });

    res.set('ETag', rendered.etag);
    res.set('Access-Control-Expose-Headers', 'ETag');
    res.set('Cache-Control', 'private, no-cache');

    if (matchesIfNoneMatch(req.headers['if-none-match'], rendered.etag)) {
      return res.status(304).end();
    }

    res.type('application/json; charset=utf-8');
    return res.status(200).send(rendered.jsonBody);
  } catch (error) {
    console.error('Error fetching init data:', error);
    // Fallback a los datos de prueba si la tabla no existe (42P01)
    if (error.code === '42P01') {
      return res.json({
        status: 'ok',
        products: seedProducts.map((p, i) => ({ id: i + 1, ...p })),
        settings: { whatsapp_number: '', nequi_number: '', bancolombia_number: '' },
        message: 'Devolviendo datos locales. Ejecuta npm run migrate en distrito-api para preparar PostgreSQL.'
      });
    }
    sendInternalError(res, error, 'Fallo temporal al conectar con la base de datos');
  }
});

app.get('/api/pedidos/catalog/stream', (req, res) => {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Encoding': 'identity',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const initialPayload = JSON.stringify({
    revision: getInitCacheStats().revision,
    at: Date.now(),
  });
  try {
    res.write(`event: connected\ndata: ${initialPayload}\n\n`);
  } catch (_) {}

  const unsubscribe = subscribeInitInvalidation((payload) => {
    try {
      res.write(`event: catalog_updated\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch (_) {}
  }, 25_000);
  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});





// Helper for checking if accounting date is closed
const isDateClosed = async (isoDate) => {
  if (!isoDate) return false;
  try {
    const d = isoDate.split('T')[0];
    const res = await pool.query("SELECT id FROM pedidos_app_closures WHERE start_date <= $1 AND end_date >= $2 AND status = 'Cerrado'", [d, d]);
    return res.rows.length > 0;
  } catch (e) { return false; }
};

function parseColombiaTimestamp(value) {
  if (!value) return null;
  let normalized = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) normalized += 'T12:00:00-05:00';
  else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(normalized)) normalized += '-05:00';
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    const error = new Error('La fecha y hora del pedido no son válidas.');
    error.statusCode = 400;
    throw error;
  }
  return parsed.toISOString();
}

const ALLOWED_PAYMENT_METHODS = new Set(['efectivo', 'transferencia', 'compartido']);

function parseCopCashAmount(val) {
  if (val === undefined || val === null || val === '') return NaN;
  if (typeof val === 'number') return Number.isFinite(val) ? Math.round(val) : NaN;
  const str = String(val).trim();
  if (!str) return NaN;
  if (/^\$?\s*\d{1,3}([.,]\d{3})+$/.test(str)) {
    return parseInt(str.replace(/\D/g, ''), 10);
  }
  const cleaned = str.replace(/[$\s]/g, '').replace(/[.,]\d{1,2}$/, '').replace(/\D/g, '');
  return cleaned ? parseInt(cleaned, 10) : NaN;
}

function validateOrderPayment({ paymentMethod, cashAmount, cashSplit, transferSplit, orderTotal }) {
  if (paymentMethod === undefined || paymentMethod === null || String(paymentMethod).trim() === '') {
    return {
      isValid: false,
      error: 'El método de pago es obligatorio. Valores permitidos: efectivo, transferencia, compartido.'
    };
  }

  const method = String(paymentMethod).trim().toLowerCase();
  if (!ALLOWED_PAYMENT_METHODS.has(method)) {
    return {
      isValid: false,
      error: `Método de pago no válido: '${paymentMethod}'. Valores permitidos: efectivo, transferencia, compartido.`
    };
  }

  if (method === 'efectivo') {
    const cash = parseCopCashAmount(cashAmount);
    if (Number.isFinite(cash) && cash > 0 && cash < orderTotal) {
      return {
        isValid: false,
        error: `El efectivo indicado no cubre el total de $${orderTotal.toLocaleString('es-CO')}.`
      };
    }
  }

  if (method === 'compartido') {
    if (cashSplit === undefined || cashSplit === null || String(cashSplit).trim() === '') {
      return {
        isValid: false,
        error: 'Para pago compartido, el monto en efectivo (cash_split) es obligatorio.'
      };
    }
    if (transferSplit === undefined || transferSplit === null || String(transferSplit).trim() === '') {
      return {
        isValid: false,
        error: 'Para pago compartido, el monto en transferencia (transfer_split) es obligatorio.'
      };
    }

    const cStr = String(cashSplit).trim();
    const tStr = String(transferSplit).trim();

    const cNum = Number(cStr);
    const tNum = Number(tStr);

    if (!Number.isFinite(cNum) || isNaN(cNum) || !/^-?\d+(\.\d+)?$/.test(cStr)) {
      return {
        isValid: false,
        error: 'El monto en efectivo de pago compartido debe ser un número válido.'
      };
    }
    if (!Number.isFinite(tNum) || isNaN(tNum) || !/^-?\d+(\.\d+)?$/.test(tStr)) {
      return {
        isValid: false,
        error: 'El monto en transferencia de pago compartido debe ser un número válido.'
      };
    }

    if (cNum < 0 || tNum < 0) {
      return {
        isValid: false,
        error: 'Los montos de pago compartido no pueden ser negativos.'
      };
    }

    if (!Number.isInteger(cNum) || !/^\d+$/.test(cStr)) {
      return {
        isValid: false,
        error: 'El monto en efectivo de pago compartido debe ser un número entero sin decimales.'
      };
    }
    if (!Number.isInteger(tNum) || !/^\d+$/.test(tStr)) {
      return {
        isValid: false,
        error: 'El monto en transferencia de pago compartido debe ser un número entero sin decimales.'
      };
    }

    const splitSum = cNum + tNum;
    if (splitSum !== orderTotal) {
      return {
        isValid: false,
        error: `La suma del pago compartido ($${splitSum.toLocaleString('es-CO')}) no coincide con el total del pedido ($${orderTotal.toLocaleString('es-CO')}).`
      };
    }
  }

  return { isValid: true, method };
}

app.post('/api/pedidos/checkout', checkoutLimiter, async (req, res) => {
  let client;
  try {
    const status = await getHorariosStatus();
    if (!status.isOpen) {
      return res.status(423).json({
        status: 'error', code: 'STORE_CLOSED',
        error: `El restaurante no recibe pedidos en este momento. ${status.statusText}`,
        schedule: status,
      });
    }

    const { customer, cart } = req.body;
    if (!customer || typeof customer !== 'object' || !customer.name || (!customer.phone && !customer.crm_contact_id)) {
      return res.status(400).json({ error: 'Nombre, teléfono o contacto del cliente son obligatorios.' });
    }
    client = await pool.connect();
    const normalized = await normalizeOrderCart(client, cart);
    const rawDeliveryType = String(customer.deliveryType || req.body.delivery_type || req.body.deliveryType || 'domicilio').toLowerCase().trim();
    const normalizedDeliveryType = (rawDeliveryType === 'tienda' || rawDeliveryType === 'recoger') ? 'recoger' : (rawDeliveryType === 'presencial' || rawDeliveryType === 'mostrador') ? 'presencial' : 'domicilio';
    const isDelivery = normalizedDeliveryType === 'domicilio';
    const settingsResult = await client.query(`
      SELECT COALESCE(delivery_cost, 0)::integer AS delivery_cost,
             COALESCE(min_order, 0)::integer AS min_order,
             COALESCE(payment_efectivo, true) AS payment_efectivo,
             COALESCE(payment_transferencia, true) AS payment_transferencia
      FROM pedidos_app_settings WHERE id = 1
    `);
    const storeCheckoutSettings = settingsResult.rows[0] || {};
    const deliveryFee = isDelivery ? Math.max(0, Number(storeCheckoutSettings.delivery_cost || 0)) : 0;

    // Format phone to always start with 57 (requerido antes de validar redención de cupones)
    let formattedPhone = customer.phone ? String(customer.phone).replace(/\D/g, '') : null;
    if (formattedPhone && formattedPhone.length === 10) {
      formattedPhone = '57' + formattedPhone;
    } else if (formattedPhone && formattedPhone.length > 10 && !formattedPhone.startsWith('57')) {
      formattedPhone = '57' + formattedPhone;
    }

    // Validación autoritativa y cálculo seguro de cupones / descuentos
    const rawCouponCode = String(req.body.coupon_code || customer.coupon_code || '').trim().toUpperCase();
    // NUNCA confiar en req.body.customer_account_id: resolver únicamente desde token/cookie verificado
    let verifiedCustomerAccount = null;
    let isAdminOperatorToken = false;
    {
      const {
        deriveCustomerJwtSecret,
        extractCustomerTokenFromRequest,
        verifyCustomerAccessToken,
        validateCsrfForCookieAuth,
      } = require('./src/customer-auth-security');
      const { token: custToken, source: custSource } = extractCustomerTokenFromRequest(req);
      if (custToken && custSource === 'bearer') {
        if (process.env.ADMIN_TOKEN && custToken === process.env.ADMIN_TOKEN) {
          isAdminOperatorToken = true;
        } else {
          try {
            const adminPayload = jwt.verify(custToken, JWT_SECRET);
            if (
              adminPayload &&
              adminPayload.role &&
              adminPayload.role !== 'customer' &&
              !DELIVERY_ROLES.has(adminPayload.role) &&
              adminPayload.type !== 'customer_access'
            ) {
              isAdminOperatorToken = true;
            }
          } catch (adminErr) {
            const unverified = jwt.decode(custToken);
            if (
              unverified &&
              typeof unverified === 'object' &&
              unverified.role &&
              unverified.role !== 'customer' &&
              unverified.type !== 'customer_access' &&
              unverified.aud !== 'distrito-customer'
            ) {
              const adminExpired = adminErr && adminErr.name === 'TokenExpiredError';
              return res.status(401).json({
                status: 'error',
                code: adminExpired ? 'SESSION_EXPIRED' : 'INVALID_ADMIN_TOKEN',
                error: adminExpired
                  ? 'Tu sesión administrativa expiró. Inicia sesión nuevamente en el panel.'
                  : 'Sesión administrativa inválida. Inicia sesión nuevamente.',
              });
            }
          }
        }
      }
      if (custToken && !isAdminOperatorToken) {
        if (custSource === 'cookie' && !validateCsrfForCookieAuth(req)) {
          return res.status(403).json({
            status: 'error',
            code: 'CSRF_INVALID',
            error: 'Token CSRF inválido o ausente.',
          });
        }
        try {
          const custPayload = verifyCustomerAccessToken(custToken, deriveCustomerJwtSecret(JWT_SECRET));
          const sessCheck = await client.query(
            `SELECT a.id, a.status, s.status AS session_status, s.expires_at
             FROM appmobile_customer_sessions s
             JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
             WHERE s.id = $1 AND s.customer_account_id = $2
             LIMIT 1`,
            [custPayload.sid, custPayload.id]
          );
          if (sessCheck.rows.length === 0 || sessCheck.rows[0].session_status !== 'active' || new Date(sessCheck.rows[0].expires_at) <= new Date()) {
            return res.status(401).json({
              status: 'error',
              code: 'SESSION_EXPIRED',
              error: 'Tu sesión expiró. Por favor renueva tu sesión para continuar.',
            });
          }
          if (sessCheck.rows[0].status === 'Bloqueado') {
            return res.status(403).json({
              status: 'error',
              code: 'ACCOUNT_BLOCKED',
              error: 'Tu cuenta ha sido bloqueada. Contacta con soporte.',
            });
          }
          verifiedCustomerAccount = sessCheck.rows[0];
        } catch (tokenErr) {
          const expired = tokenErr && tokenErr.name === 'TokenExpiredError';
          return res.status(401).json({
            status: 'error',
            code: expired ? 'ACCESS_TOKEN_EXPIRED' : 'INVALID_TOKEN',
            error: expired ? 'Tu sesión expiró. Renovando acceso...' : 'Sesión inválida. Inicia sesión nuevamente.',
          });
        }
      }
    }
    const customerAccountId = verifiedCustomerAccount ? verifiedCustomerAccount.id : null;
    const resolvedCustomerType = customerAccountId ? 'authenticated' : 'guest';
    const requestedDiscount = Math.max(0, Number(req.body.discount || customer.discount || 0));
    let validatedDiscount = 0;
    let appliedCoupon = null;
    let appliedCouponRecord = null;

    if (rawCouponCode) {
      try {
        const { rows: cpnRows } = await client.query(
          `SELECT * FROM appmobile_coupons 
           WHERE UPPER(code) = $1 AND is_active = true 
             AND (expires_at IS NULL OR expires_at > NOW())
           LIMIT 1`,
          [rawCouponCode]
        );

        if (cpnRows.length > 0) {
          const cpn = cpnRows[0];
          // Validar redención previa por este usuario (teléfono o ID de cuenta verificado)
          const redRes = await client.query(
            `SELECT COUNT(*)::int AS count 
             FROM appmobile_coupon_redemptions 
             WHERE (coupon_id = $1 OR UPPER(coupon_code) = $2)
               AND (customer_phone = $3 OR ($4::int IS NOT NULL AND customer_account_id = $4::int))`,
            [cpn.id, rawCouponCode, formattedPhone, customerAccountId]
          );
          const usedCount = redRes.rows[0]?.count || 0;
          if (usedCount >= (cpn.max_uses_per_customer || 1)) {
            return res.status(400).json({
              status: 'error',
              error: `El cupón ${rawCouponCode} ya ha sido utilizado por este usuario.`
            });
          }

          if (cpn.min_order_total > 0 && normalized.total < cpn.min_order_total) {
            return res.status(400).json({
              status: 'error',
              error: `El cupón ${rawCouponCode} requiere un pedido mínimo de $${Number(cpn.min_order_total).toLocaleString('es-CO')}.`
            });
          }

          if (cpn.discount_type === 'free_delivery') {
            if (isDelivery) {
              validatedDiscount = deliveryFee;
              appliedCoupon = cpn.code;
              appliedCouponRecord = cpn;
            }
          } else if (cpn.discount_type === 'percentage') {
            const pct = Math.min(100, Math.max(0, Number(cpn.discount_value || 0)));
            validatedDiscount = Math.min(normalized.total, Math.round(normalized.total * (pct / 100)));
            appliedCoupon = cpn.code;
            appliedCouponRecord = cpn;
          } else if (cpn.discount_type === 'fixed') {
            const val = Math.max(0, Number(cpn.discount_value || 0));
            validatedDiscount = Math.min(normalized.total, Math.round(val));
            appliedCoupon = cpn.code;
            appliedCouponRecord = cpn;
          }
        }
      } catch (cpnErr) {
        console.error('Error validando cupón configurable:', cpnErr.message);
      }

      // Fallback a promociones y cupones legacy si no existía en appmobile_coupons
      if (!appliedCoupon) {
        if (rawCouponCode === 'DOMIAPP' || rawCouponCode === 'APPGRATIS' || rawCouponCode === 'BIENVENIDA' || rawCouponCode === 'PUNTOSDOMI' || rawCouponCode === 'DISTRICVIP') {
          if (isDelivery) {
            validatedDiscount = deliveryFee;
            appliedCoupon = rawCouponCode;
          }
        } else if (rawCouponCode === 'PRIMERPEDIDO') {
          validatedDiscount = Math.min(normalized.total, Math.round(normalized.total * 0.10));
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'BURGER4K') {
          validatedDiscount = Math.min(normalized.total, 4000);
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'SUPER10K') {
          validatedDiscount = Math.min(normalized.total, 10000);
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'FIESTA15K') {
          validatedDiscount = Math.min(normalized.total, 15000);
          appliedCoupon = rawCouponCode;
        } else {
          try {
            const { rows: campRows } = await client.query(
              `SELECT coupon_code FROM pedidos_app_campaigns 
               WHERE UPPER(coupon_code) = $1 AND is_active = true 
               LIMIT 1`,
              [rawCouponCode]
            );
            if (campRows.length > 0 && isAdminOperatorToken && requestedDiscount > 0) {
              appliedCoupon = rawCouponCode;
              validatedDiscount = Math.min(normalized.total, requestedDiscount);
            }
          } catch (_) {}
        }
      }
    } else if (isAdminOperatorToken && requestedDiscount > 0) {
      // Solo un operador administrativo autenticado puede otorgar descuentos manuales sin cupón
      validatedDiscount = Math.min(normalized.total + deliveryFee, requestedDiscount);
    }

    const orderTotal = normalized.total + deliveryFee - Math.min(normalized.total + deliveryFee, validatedDiscount);

    if (!isAdminOperatorToken && isDelivery) {
      const minOrderRequired = Math.max(0, Number(storeCheckoutSettings.min_order || 0));
      if (minOrderRequired > 0 && normalized.total < minOrderRequired) {
        return res.status(400).json({
          status: 'error',
          error: `El pedido mínimo para domicilio es de $${minOrderRequired.toLocaleString('es-CO')}.`,
        });
      }
    }

    const rawPaymentMethod = customer.paymentMethod || customer.payment_method || req.body.payment_method;
    if (!isAdminOperatorToken) {
      const normalizedPayKey = String(rawPaymentMethod || '').trim().toLowerCase();
      if (normalizedPayKey === 'efectivo' && storeCheckoutSettings.payment_efectivo === false) {
        return res.status(400).json({ status: 'error', error: 'El pago en efectivo no está habilitado en este momento.' });
      }
      if ((normalizedPayKey === 'transferencia' || normalizedPayKey === 'llave' || normalizedPayKey === 'bre-b') && storeCheckoutSettings.payment_transferencia === false) {
        return res.status(400).json({ status: 'error', error: 'El pago por Llave Bre-B / Transferencia no está habilitado en este momento.' });
      }
    }
    let resolvedCashSplit = customer.cash_split !== undefined ? customer.cash_split : (customer.cashSplit !== undefined ? customer.cashSplit : req.body.cash_split);
    let resolvedTransferSplit = customer.transfer_split !== undefined ? customer.transfer_split : (customer.transferSplit !== undefined ? customer.transferSplit : req.body.transfer_split);

    if ((resolvedCashSplit === undefined || resolvedTransferSplit === undefined) && typeof (customer.notes || req.body.notes) === 'string') {
      const notesStr = customer.notes || req.body.notes;
      const match = notesStr.match(/Pago Compartido:\s*\$([0-9.,]+)\s*efectivo,\s*\$([0-9.,]+)\s*transferencia/i);
      if (match) {
        if (resolvedCashSplit === undefined) resolvedCashSplit = match[1].replace(/\./g, '').replace(/,/g, '');
        if (resolvedTransferSplit === undefined) resolvedTransferSplit = match[2].replace(/\./g, '').replace(/,/g, '');
      }
    }

    const paymentCheck = validateOrderPayment({
      paymentMethod: rawPaymentMethod,
      cashAmount: customer.cashAmount !== undefined ? customer.cashAmount : req.body.cashAmount,
      cashSplit: resolvedCashSplit,
      transferSplit: resolvedTransferSplit,
      orderTotal
    });

    if (!paymentCheck.isValid) {
      return res.status(400).json({ status: 'error', error: paymentCheck.error });
    }

    // Solo permitir fecha personalizada o estado distinto de 'Nuevo' a operadores administrativos autenticados
    const customDateStr = isAdminOperatorToken ? (req.body.created_at || (customer && customer.created_at)) : null;
    const customDate = customDateStr ? parseColombiaTimestamp(customDateStr) : null;

    if (customDate && await isDateClosed(customDate)) {
      return res.status(403).json({ error: 'El período contable para esta fecha ya está cerrado.' });
    }

    let finalStatus = 'Nuevo';
    if (isAdminOperatorToken && req.body.status && ORDER_STATUSES.has(req.body.status)) {
      finalStatus = req.body.status;
    }

    const deliveryLocation = normalizeDeliveryLocation(customer);
    await client.query('BEGIN');

    let resolvedCrmContactId = customer.crm_contact_id || null;
    const isConsumidorFinal = formattedPhone === '2222222'
      || String(customer.name || '').trim().toUpperCase() === 'CONSUMIDOR FINAL';
    if (!resolvedCrmContactId && (isConsumidorFinal || (formattedPhone && formattedPhone.length >= 7))) {
      await client.query('SAVEPOINT crm_sync');
      try {
        if (isConsumidorFinal) {
          const contact = await ensureContact(client, {
            bsuid: '2222222',
            name: 'CONSUMIDOR FINAL',
            source: req.body.source || customer.source || 'PRESENCIAL',
          });
          await client.query(`
            UPDATE pedidos_app_crm_contacts
            SET display_name = 'CONSUMIDOR FINAL',
                marketing_opt_in = FALSE
            WHERE id = $1
          `, [contact.id]);
          resolvedCrmContactId = contact.id;

          const custRes = await client.query(`
            INSERT INTO pedidos_app_customers (name, phone, address, barrio, status, marketing_opt_in)
            VALUES ('CONSUMIDOR FINAL', '2222222', $1, $2, 'Activo', FALSE)
            ON CONFLICT (phone) DO UPDATE SET
              status = 'Activo',
              updated_at = NOW()
            RETURNING id
          `, [customer.address || null, customer.barrio || null]);

          if (custRes.rows.length) {
            await client.query(`
              INSERT INTO pedidos_app_crm_contact_customers (contact_id, customer_id)
              VALUES ($1, $2)
              ON CONFLICT (customer_id) DO UPDATE SET contact_id = EXCLUDED.contact_id
            `, [contact.id, custRes.rows[0].id]);
          }
        } else {
          const normPhone = normalizePhoneE164(formattedPhone);
          if (normPhone) {
            const contact = await ensureContact(client, {
              phone: normPhone,
              name: customer.name || 'Cliente',
              address: customer.address || null,
              barrio: customer.barrio || null,
              source: req.body.source || customer.source || 'TIENDA_DIRECTA'
            });
            resolvedCrmContactId = contact.id;

            const custRes = await client.query(`
              INSERT INTO pedidos_app_customers (name, phone, phone_e164, address, barrio, status, marketing_opt_in)
              VALUES ($1, $2, $3, $4, $5, 'Activo', TRUE)
              ON CONFLICT (phone) DO UPDATE SET
                name = COALESCE(NULLIF(EXCLUDED.name, ''), pedidos_app_customers.name),
                phone_e164 = COALESCE(EXCLUDED.phone_e164, pedidos_app_customers.phone_e164),
                address = COALESCE(NULLIF(EXCLUDED.address, ''), pedidos_app_customers.address),
                barrio = COALESCE(NULLIF(EXCLUDED.barrio, ''), pedidos_app_customers.barrio),
                status = 'Activo',
                updated_at = NOW()
              RETURNING id
            `, [customer.name || 'Cliente', formattedPhone, normPhone, customer.address || null, customer.barrio || null]);

            if (custRes.rows.length) {
              await client.query(`
                INSERT INTO pedidos_app_crm_contact_customers (contact_id, customer_id)
                VALUES ($1, $2)
                ON CONFLICT (customer_id) DO UPDATE SET contact_id = EXCLUDED.contact_id
              `, [contact.id, custRes.rows[0].id]);
            }
          }
        }
        await client.query('RELEASE SAVEPOINT crm_sync');
      } catch (crmErr) {
        await client.query('ROLLBACK TO SAVEPOINT crm_sync');
        console.error('Error auto-vinculando cliente a CRM:', crmErr.message);
      }
    }

    // Prevención de pedidos duplicados (ej: reintentos de WhatsApp, doble clic o recarga en menos de 3 minutos)
    const normPhoneCheck = typeof normalizePhoneE164 === 'function' ? normalizePhoneE164(formattedPhone) : null;
    const recentDupRes = await client.query(`
      SELECT id, status, total, delivery_fee, change_required, created_at
      FROM pedidos_app_orders
      WHERE (customer_phone = $1 OR customer_phone_e164 = $2 OR (crm_contact_id = $3 AND $3::text IS NOT NULL))
        AND total = $4
        AND status NOT IN ('Cancelado')
        AND created_at >= NOW() - INTERVAL '3 minutes'
      ORDER BY id DESC
      LIMIT 1
    `, [formattedPhone, normPhoneCheck || ('+' + formattedPhone), resolvedCrmContactId ? String(resolvedCrmContactId) : null, orderTotal]);

    if (recentDupRes.rows.length > 0) {
      const existing = recentDupRes.rows[0];
      console.warn(`[Checkout] Pedido duplicado prevenido para ${formattedPhone}. Reutilizando pedido existente #${existing.id}`);
      return res.status(200).json({
        status: 'ok',
        order_id: existing.id,
        subtotal: normalized.total,
        delivery_fee: existing.delivery_fee,
        total: existing.total,
        change_required: existing.change_required,
        tracking_token: issueTrackingToken(existing.id, JWT_SECRET),
        duplicate_prevented: true
      });
    }

    const resolvedOrderSource = (() => {
      const clientPlatform = String(req.headers['x-client-platform'] || '').toLowerCase().trim();
      const rawSrc = req.body.source || customer.source;

      // Si viene explícitamente desde la aplicación móvil nativa (Android o iOS)
      if (clientPlatform === 'android' || clientPlatform === 'ios') {
        return 'APP';
      }

      if (rawSrc) {
        const s = String(rawSrc).toLowerCase().trim();
        if (s.includes('whatsapp')) return 'WhatsApp';
        // Si el cliente pide APP, verificar si es nativo o user-agent móvil
        if (s === 'app' || s === 'mobile' || s.startsWith('app') || s.includes('movil') || s.includes('móvil')) {
          const ua = String(req.headers['user-agent'] || '').toLowerCase();
          const isMobilePlatform = clientPlatform === 'android' || clientPlatform === 'ios' || ua.includes('capacitor') || ua.includes('android') || ua.includes('iphone') || ua.includes('ipad');
          return isMobilePlatform ? 'APP' : 'Web';
        }
        if (s === 'mostrador' || s === 'presencial') return 'Mostrador';
        if (s.includes('tel') || s === 'telefono') return 'Teléfono';
        if (s === 'web') return 'Web';
        if (s.includes('rappi')) return 'Rappi';
        return rawSrc;
      }

      // Por defecto para pedidos creados vía web checkout
      return 'Web';
    })();

    const { smartTitleCase: fmtTitle, smartAddressCase: fmtAddr, smartSentenceCase: fmtSent } = require('./src/text-format');
    const cleanCustomerName = fmtTitle(customer.name);
    const cleanAddress = fmtAddr(customer.address || '');
    const cleanBarrio = fmtTitle(customer.barrio || '');
    const rawOrderNote = String(customer.notes || customer.comment || '');
    const splitSuffixMatch = rawOrderNote.match(/(\(Pago Compartido:[^)]*\))/i);
    const cleanBaseNote = fmtSent(rawOrderNote.replace(/\(Pago Compartido:[^)]*\)/gi, '').trim());
    const cleanNotes = splitSuffixMatch
      ? (cleanBaseNote ? `${cleanBaseNote}\n${splitSuffixMatch[1]}` : splitSuffixMatch[1])
      : cleanBaseNote;
    const cleanReference = fmtSent(customer.reference || customer.deliveryReference || '');

    const { rows } = await client.query(
      `INSERT INTO pedidos_app_orders 
       (customer_name, customer_phone, address, barrio, delivery_type, payment_method, total, cart_json, source, notes, voucher_reference, created_at,
        delivery_fee, delivery_reference, change_required, delivery_latitude, delivery_longitude,
        delivery_place_id, delivery_location_adjusted, delivery_apartment, delivery_tower, delivery_floor, status, crm_contact_id, discount, coupon_code,
        customer_account_id, customer_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, COALESCE($12::timestamptz, NOW()),
         $15, $13, $14, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
       RETURNING id`,
      [
        cleanCustomerName,
        formattedPhone,
        cleanAddress,
        cleanBarrio,
        normalizedDeliveryType,
        paymentCheck.method,
        orderTotal,
        JSON.stringify(normalized.cart),
        resolvedOrderSource,
        cleanNotes,
        customer.voucher_reference || '',
        customDate,
        cleanReference,
        (() => {
          const rawCashAmt = customer.cashAmount ?? customer.cash_amount ?? req.body.cashAmount ?? req.body.cash_amount;
          const parsedCash = parseCopCashAmount(rawCashAmt);
          return paymentCheck.method === 'efectivo' && Number.isFinite(parsedCash) && parsedCash >= orderTotal
            ? Math.round(parsedCash - orderTotal)
            : null;
        })(),
        deliveryFee,
        isDelivery ? deliveryLocation.latitude : null,
        isDelivery ? deliveryLocation.longitude : null,
        isDelivery ? String(customer.placeId || customer.googlePlaceId || '').trim().slice(0, 255) || null : null,
        isDelivery && customer.locationAdjusted === true,
        isDelivery ? String(customer.apartment || '').trim().slice(0, 50) || null : null,
        isDelivery ? String(customer.tower || '').trim().slice(0, 50) || null : null,
        isDelivery ? String(customer.floor || '').trim().slice(0, 30) || null : null,
        finalStatus,
        resolvedCrmContactId,
        validatedDiscount,
        appliedCoupon,
        customerAccountId,
        resolvedCustomerType
      ]
    );

    if (resolvedCrmContactId) {
      await client.query('SAVEPOINT crm_refresh_after_order');
      try {
        await client.query('SELECT pedidos_app_crm_refresh_contact($1::bigint)', [resolvedCrmContactId]);
        await client.query('RELEASE SAVEPOINT crm_refresh_after_order');
      } catch (_refreshErr) {
        await client.query('ROLLBACK TO SAVEPOINT crm_refresh_after_order');
      }
    }

    if (appliedCoupon && rows.length > 0) {
      const cpnId = appliedCouponRecord ? appliedCouponRecord.id : null;
      await client.query('SAVEPOINT sp_coupon_redemption');
      try {
        await client.query(`
          INSERT INTO appmobile_coupon_redemptions 
            (coupon_id, coupon_code, customer_account_id, customer_phone, order_id, discount_applied)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [
          cpnId,
          appliedCoupon,
          customerAccountId,
          formattedPhone,
          rows[0].id,
          validatedDiscount
        ]);
        await client.query('RELEASE SAVEPOINT sp_coupon_redemption');
      } catch (redemptionErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_coupon_redemption');
        console.error('Error registrando redención de cupón:', redemptionErr.message);
      }
    }

    await reserveProductStock(client, normalized, rows[0].id, resolvedOrderSource);
    await deliveryOrderService.appendDomainEvent(client, 'order_created', 'order', rows[0].id, {
      orderId: rows[0].id,
      orderStatus: finalStatus,
      source: resolvedOrderSource,
      deliveryType: customer.deliveryType,
      total: orderTotal,
    });
    await client.query('COMMIT');

    res.status(201).json({
      status: 'ok',
      order_id: rows[0].id,
      subtotal: normalized.total,
      delivery_fee: deliveryFee,
      discount: validatedDiscount,
      coupon_code: appliedCoupon,
      total: orderTotal,
      change_required: rows[0].change_required ?? (customer.paymentMethod === 'efectivo' && parseCopCashAmount(customer.cashAmount) >= orderTotal
        ? Math.round(parseCopCashAmount(customer.cashAmount) - orderTotal)
        : null),
      tracking_token: issueTrackingToken(rows[0].id, JWT_SECRET),
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible procesar el pedido. Por favor intenta nuevamente.', {
      component: 'checkout',
      includeMessageField: true,
    });
  } finally {
    if (client) client.release();
  }
});
// ── Rastreo público por ID + últimos 4 dígitos del teléfono ─────────────────
app.get('/api/pedidos/rastrear/:id', trackingLimiter, async (req, res) => {
  try {
    if (!process.env.DATABASE_URL) return res.status(503).json({ error: 'Base de datos no configurada' });
    const id = parseInt(req.params.id, 10);
    if (!id || id <= 0) return res.status(400).json({ error: 'ID de pedido inválido' });

    const { rows } = await pool.query(`
      SELECT order_data.id, order_data.customer_name, order_data.customer_phone,
             order_data.delivery_type, order_data.total, order_data.status, order_data.delivery_status,
             order_data.address, order_data.barrio,
             order_data.delivery_latitude, order_data.delivery_longitude,
             order_data.cart_json, order_data.created_at, order_data.updated_at,
             order_data.completed_at, order_data.delivered_at, order_data.delivery_completed_at,
             order_data.picked_up_at, order_data.on_the_way_at,
             order_data.delivery_duration_seconds, order_data.delivery_user_id,
             order_data.delivery_provider_type, order_data.external_delivery_company_id,
              order_data.external_eta_minutes, company.name AS external_company_name,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.current_latitude ELSE NULL END AS driver_latitude,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.current_longitude ELSE NULL END AS driver_longitude,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.last_location_at ELSE NULL END AS driver_location_at,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN TRIM(CONCAT(driver.name, ' ', driver.last_name)) ELSE NULL END AS driver_name,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN driver.phone ELSE NULL END AS driver_phone,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN profile.vehicle_type ELSE NULL END AS vehicle_type,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN profile.plate ELSE NULL END AS plate,
             settings.phone AS store_phone,
             settings.restaurant_name, COALESCE(settings.kitchen_address, settings.address) AS store_address,
             settings.store_latitude, settings.store_longitude
      FROM pedidos_app_orders order_data
      LEFT JOIN pedidos_app_users driver ON driver.id = order_data.delivery_user_id
      LEFT JOIN pedidos_app_delivery_profiles profile ON profile.user_id = order_data.delivery_user_id
      LEFT JOIN pedidos_app_delivery_companies company ON company.id = order_data.external_delivery_company_id
      LEFT JOIN pedidos_app_settings settings ON settings.id = 1
      WHERE order_data.id = $1
    `, [id]);

    if (!rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
    const order = rows[0];

    const tokenParam = String(req.query.token || '').trim();
    if (tokenParam) {
      try {
        const payload = verifyTrackingToken(tokenParam, JWT_SECRET);
        if (Number(payload.orderId) !== id) {
          return res.status(403).json({ error: 'Token de seguimiento no corresponde al pedido' });
        }
      } catch (e) {
        return res.status(403).json({ error: 'Token de seguimiento inválido o caducado' });
      }
    } else {
      const code = (req.query.c || '').replace(/\D/g, '').slice(-4);
      if (!code || code.length < 4) return res.status(400).json({ error: 'Código de verificación requerido' });
      const phoneDigits = (order.customer_phone || '').replace(/\D/g, '').slice(-4);
      if (phoneDigits) {
        if (phoneDigits !== code) {
          return res.status(403).json({ error: 'Código de verificación incorrecto' });
        }
      } else {
        const orderCode = String(order.id).padStart(4, '0').slice(-4);
        if (orderCode !== code) {
          return res.status(403).json({ error: 'Código de verificación incorrecto' });
        }
      }
    }

    // Si el pedido ya finalizó, indicarlo pero no bloquear (el cliente puede ver que fue entregado)
    const finalStatuses = new Set(['Entregado', 'Completado', 'Cancelado']);
    const isFinal = finalStatuses.has(order.status) || finalStatuses.has(order.delivery_status);

    let driverTrail = [];
    if (!isFinal && order.delivery_status === 'En camino' && order.delivery_user_id != null) {
      const trailResult = await pool.query(`
        SELECT latitude, longitude, captured_at AS recorded_at
        FROM pedidos_app_driver_location_points
        WHERE driver_id = $1
          AND captured_at >= COALESCE($2::timestamptz,captured_at)
          AND captured_at <= COALESCE($3::timestamptz,NOW())
        ORDER BY captured_at DESC LIMIT 120
      `, [order.delivery_user_id, order.picked_up_at || order.on_the_way_at, order.delivery_completed_at]);
      driverTrail = trailResult.rows.reverse().map((p) => ({
        latitude: Number(p.latitude),
        longitude: Number(p.longitude),
        recorded_at: p.recorded_at,
      }));
    }

    res.json({
      status: 'ok',
      is_final: isFinal,
      order: {
        id: order.id,
        customer_name: order.customer_name,
        delivery_type: order.delivery_type,
        total: Number(order.total),
        order_status: order.status,
        delivery_status: order.delivery_status,
        delivery_provider_type: order.delivery_provider_type || (order.delivery_user_id ? 'own' : null),
        tracking_mode: String(order.delivery_provider_type || '').startsWith('external_') ? 'status' : 'gps',
        external_delivery: order.external_delivery_company_id == null ? null : {
          company_name: order.external_company_name,
          eta_minutes: order.external_eta_minutes == null ? null : Number(order.external_eta_minutes),
        },
        items: (order.cart_json || []).map((item) => ({ title: item.title, quantity: item.quantity || item.qty || 1 })),
        created_at: order.created_at,
        updated_at: order.updated_at,
        completed_at: order.completed_at,
        delivered_at: order.delivered_at,
        delivery_duration_seconds: order.delivery_duration_seconds == null ? null : Number(order.delivery_duration_seconds),
        store: {
          name: order.restaurant_name || 'Distric House',
          address: order.store_address || 'Valledupar, Colombia',
          latitude: Number(order.store_latitude ?? 10.4631),
          longitude: Number(order.store_longitude ?? -73.2532),
        },
        destination: order.delivery_latitude == null || order.delivery_longitude == null ? null : {
          address: [order.address, order.barrio].filter(Boolean).join(', '),
          latitude: Number(order.delivery_latitude),
          longitude: Number(order.delivery_longitude),
        },
        driver: order.delivery_user_id == null || String(order.delivery_provider_type || '').startsWith('external_') ? null : {
          name: order.driver_name,
          vehicle_type: order.vehicle_type,
          plate: order.plate,
          latitude: order.driver_latitude == null ? null : Number(order.driver_latitude),
          longitude: order.driver_longitude == null ? null : Number(order.driver_longitude),
          updated_at: order.driver_location_at,
        },
        driver_trail: driverTrail,
        has_live_gps: !String(order.delivery_provider_type || '').startsWith('external_')
          && order.driver_latitude != null && order.driver_longitude != null,
      },
    });
  } catch (error) {
    console.error('Error en rastrear:', error);
    res.status(500).json({ error: 'Error interno al consultar el pedido' });
  }
});

app.get('/api/pedidos/track/:id', trackingLimiter, async (req, res) => {

  try {
    const id = Number(req.params.id);
    let trackingPhone = req.query.phone;
    let trackingToken = req.query.token;

    // Soporte para clientes autenticados en la App Móvil o Web vía Customer Access Token
    if (!trackingPhone && !trackingToken) {
      try {
        const {
          deriveCustomerJwtSecret,
          extractCustomerTokenFromRequest,
          verifyCustomerAccessToken,
        } = require('./src/customer-auth-security');
        const { token: cToken } = extractCustomerTokenFromRequest(req);
        if (cToken) {
          const decoded = verifyCustomerAccessToken(cToken, deriveCustomerJwtSecret(JWT_SECRET));
          if (decoded && decoded.phone) {
            trackingPhone = decoded.phone;
          } else if (decoded && decoded.id) {
            const accRes = await pool.query('SELECT phone FROM appmobile_customer_accounts WHERE id = $1 LIMIT 1', [decoded.id]);
            if (accRes.rows[0]?.phone) {
              trackingPhone = accRes.rows[0].phone;
            }
          }
        }
      } catch (_) {}
    }

    await authorizeTrackingAccess(pool, {
      orderId: id,
      phone: trackingPhone,
      token: trackingToken,
      secret: JWT_SECRET,
    });
    const { rows } = await pool.query(`
      SELECT order_data.id, order_data.customer_name, order_data.customer_phone,
             order_data.delivery_type, order_data.total, order_data.status, order_data.delivery_status,
             order_data.address, order_data.barrio,
             order_data.delivery_latitude, order_data.delivery_longitude,
             order_data.cart_json, order_data.created_at, order_data.updated_at,
             order_data.completed_at, order_data.delivered_at, order_data.delivery_completed_at,
             order_data.picked_up_at, order_data.on_the_way_at,
             order_data.delivery_duration_seconds, order_data.delivery_user_id,
             order_data.delivery_provider_type, order_data.external_delivery_company_id,
             order_data.external_eta_minutes, company.name AS external_company_name,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.current_latitude ELSE NULL END AS driver_latitude,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.current_longitude ELSE NULL END AS driver_longitude,
             CASE WHEN order_data.delivery_status = 'En camino'
                       AND profile.last_location_at >= COALESCE(order_data.picked_up_at,order_data.on_the_way_at)
                  THEN profile.last_location_at ELSE NULL END AS driver_location_at,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN TRIM(CONCAT(driver.name, ' ', driver.last_name)) ELSE NULL END AS driver_name,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN driver.phone ELSE NULL END AS driver_phone,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN profile.vehicle_type ELSE NULL END AS vehicle_type,
             CASE WHEN order_data.delivery_status = 'En camino' OR order_data.delivery_status = 'Asignado' THEN profile.plate ELSE NULL END AS plate,
             settings.phone AS store_phone,
             settings.restaurant_name, COALESCE(settings.kitchen_address, settings.address) AS store_address,
             settings.store_latitude, settings.store_longitude
      FROM pedidos_app_orders order_data
      LEFT JOIN pedidos_app_users driver ON driver.id = order_data.delivery_user_id
      LEFT JOIN pedidos_app_delivery_profiles profile ON profile.user_id = order_data.delivery_user_id
      LEFT JOIN pedidos_app_delivery_companies company ON company.id = order_data.external_delivery_company_id
      LEFT JOIN pedidos_app_settings settings ON settings.id = 1
      WHERE order_data.id = $1
    `, [id]);
    if (!rows.length) return res.status(404).json({ error: 'No encontramos el pedido' });
    const order = rows[0];
    let driverTrail = [];
    if (order.delivery_status === 'En camino' && order.delivery_user_id != null) {
      const trailResult = await pool.query(`
        SELECT latitude, longitude, captured_at AS recorded_at
        FROM pedidos_app_driver_location_points
        WHERE driver_id = $1
          AND captured_at >= COALESCE($2::timestamptz,captured_at)
          AND captured_at <= COALESCE($3::timestamptz,NOW())
        ORDER BY captured_at DESC
        LIMIT 120
      `, [order.delivery_user_id, order.picked_up_at || order.on_the_way_at, order.delivery_completed_at]);
      driverTrail = trailResult.rows.reverse().map((point) => ({
        latitude: Number(point.latitude),
        longitude: Number(point.longitude),
        recorded_at: point.recorded_at,
      }));
    }
    res.json({
      status: 'ok',
      order: {
        id: order.id,
        customer_name: order.customer_name,
        delivery_type: order.delivery_type,
        total: Number(order.total),
        order_status: order.status,
        delivery_status: order.delivery_status,
        delivery_provider_type: order.delivery_provider_type || (order.delivery_user_id ? 'own' : null),
        tracking_mode: String(order.delivery_provider_type || '').startsWith('external_') ? 'status' : 'gps',
        external_delivery: order.external_delivery_company_id == null ? null : {
          company_name: order.external_company_name,
          eta_minutes: order.external_eta_minutes == null ? null : Number(order.external_eta_minutes),
        },
        items: (order.cart_json || []).map((item) => ({ title: item.title, quantity: item.quantity || item.qty || 1 })),
        created_at: order.created_at,
        updated_at: order.updated_at,
        completed_at: order.completed_at,
        delivered_at: order.delivered_at,
        delivery_completed_at: order.delivery_completed_at,
        delivery_duration_seconds: order.delivery_duration_seconds == null ? null : Number(order.delivery_duration_seconds),
        store: {
          name: order.restaurant_name || 'Distric House',
          address: order.store_address || 'Valledupar, Colombia',
          latitude: Number(order.store_latitude ?? 10.4631),
          longitude: Number(order.store_longitude ?? -73.2532),
        },
        destination: order.delivery_latitude == null || order.delivery_longitude == null ? null : {
          address: [order.address, order.barrio].filter(Boolean).join(', '),
          latitude: Number(order.delivery_latitude),
          longitude: Number(order.delivery_longitude),
        },
        driver: order.delivery_user_id == null || String(order.delivery_provider_type || '').startsWith('external_') ? null : {
          id: Number(order.delivery_user_id),
          name: order.driver_name,
          phone: order.driver_phone,
          vehicle_type: order.vehicle_type,
          plate: order.plate,
          latitude: order.driver_latitude == null ? null : Number(order.driver_latitude),
          longitude: order.driver_longitude == null ? null : Number(order.driver_longitude),
          updated_at: order.driver_location_at,
          trail: driverTrail,
        },
        store_phone: order.store_phone || '3104381861',
        has_live_gps: !String(order.delivery_provider_type || '').startsWith('external_')
          && order.driver_latitude != null && order.driver_longitude != null,
      },
    });
  } catch (error) {
    return sendInternalError(res, error, 'No fue posible consultar el pedido', { component: 'orders-track' });
  }
});

// Funciones Globales y Middleware
const logActivity = async (userId, module, action, details, ip, os, browser, requestData) => {
  if (!dbUrl) return;
  try {
    await pool.query(
      `INSERT INTO pedidos_app_audit_logs (user_id, module, action, details, ip, os, browser, request_data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [userId, module, action, details, ip, os, browser, JSON.stringify(requestData)]
    );
  } catch (e) {
    console.error('Error logging activity:', e);
  }
};

const requirePermission = (moduleName, actionName) => async (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Acceso denegado' });
  if (req.user.role === 'Super Administrador') return next();

  try {
    const { rows } = await pool.query(`
      SELECT rp.* FROM pedidos_app_role_permissions rp
      JOIN pedidos_app_permissions p ON rp.permission_id = p.id
      WHERE rp.role_id = $1 AND p.module = $2 AND p.action = $3
    `, [req.user.role_id, moduleName, actionName]);

    if (rows.length === 0) {
      return res.status(403).json({ error: 'No tienes permiso para realizar esta acción' });
    }
    next();
  } catch (error) {
    console.error('Error verificando permisos:', error);
    res.status(500).json({ error: 'Error interno verificando permisos' });
  }
};

// AUTH MIDDLEWARE
const expireInactiveSessions = async (client, userId = null) => {
  const params = userId ? [userId] : [];
  const userFilter = userId ? 'AND s.user_id = $1' : '';
  await client.query(`
    UPDATE pedidos_app_sessions s
    SET status = CASE WHEN s.expires_at <= NOW() THEN 'Expirada' ELSE 'Expirada por inactividad' END,
        revoked_at = NOW()
    FROM pedidos_app_users u
    LEFT JOIN pedidos_app_roles r ON r.id = u.role_id
    WHERE s.user_id = u.id
      AND s.status = 'Activa'
      AND (s.expires_at <= NOW()
        OR (
          COALESCE(r.name, u.role, '') NOT IN ('Domiciliario', 'Repartidor')
          AND s.last_active < NOW() - make_interval(mins => COALESCE(u.session_idle_minutes, $${userId ? 2 : 1}))
        ))
      ${userFilter}
  `, userId ? [userId, DEFAULT_IDLE_MINUTES] : [DEFAULT_IDLE_MINUTES]);
};

const getAuthUser = async (client, userId) => {
  const { rows } = await client.query(`
    SELECT u.id, u.username, u.name, u.last_name, u.email, u.phone, u.photo_url,
           u.role_id, u.role, u.must_change_password, u.max_active_sessions,
           u.session_idle_minutes, r.name AS role_name
    FROM pedidos_app_users u
    LEFT JOIN pedidos_app_roles r ON r.id = u.role_id
    WHERE u.id = $1 AND u.status = 'Activo'
  `, [userId]);
  if (!rows.length) return null;
  const user = rows[0];
  const { rows: permissionRows } = user.role_id ? await client.query(`
    SELECT p.module, p.action
    FROM pedidos_app_role_permissions rp
    JOIN pedidos_app_permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = $1
    ORDER BY p.module, p.action
  `, [user.role_id]) : { rows: [] };
  return {
    user: {
      id: user.id, username: user.username, name: user.name, last_name: user.last_name,
      email: user.email, phone: user.phone, photo_url: user.photo_url,
      role: user.role_name || user.role, role_id: user.role_id,
      max_active_sessions: Math.min(Number(user.max_active_sessions) || MAX_DEVICE_SESSIONS, MAX_DEVICE_SESSIONS),
      session_idle_minutes: Number(user.session_idle_minutes) || DEFAULT_IDLE_MINUTES,
    },
    permissions: permissionRows.map((permission) => `${permission.module}:${permission.action}`),
    must_change_password: Boolean(user.must_change_password),
  };
};

const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) return res.status(401).json({ error: 'Acceso denegado' });

  jwt.verify(token, JWT_SECRET, async (err, user) => {
    if (err) return res.status(403).json({ error: 'Token inválido o expirado' });

    // Aislamiento estricto: jamás aceptar tokens de clientes en rutas administrativas
    if (
      !user ||
      user.role === 'customer' ||
      user.type === 'customer_access' ||
      user.aud === 'distrito-customer'
    ) {
      return res.status(403).json({ error: 'Token no autorizado para acceso administrativo' });
    }

    // Validar en DB si la sesión administrativa está activa y actualizar último acceso
    if (dbUrl) {
      if (!user.jti) {
        return res.status(403).json({ error: 'Token administrativo sin identificador de sesión válido' });
      }
      try {
        await expireInactiveSessions(pool, user.id);
        const { rows } = await pool.query(
          "SELECT id, status, last_active, expires_at FROM pedidos_app_sessions WHERE token_jti = $1 AND user_id = $2",
          [user.jti, user.id]
        );
        if (rows.length === 0 || rows[0].status !== 'Activa') {
          return res.status(401).json({ code: 'SESSION_EXPIRED', error: 'La sesión finalizó o caducó por inactividad' });
        }
        await pool.query(
          "UPDATE pedidos_app_sessions SET last_active = NOW() WHERE token_jti = $1 AND last_active < NOW() - INTERVAL '60 seconds'",
          [user.jti]
        );
        if (user.id) {
          await pool.query("UPDATE pedidos_app_users SET last_access = NOW() WHERE id = $1", [user.id]);
        }
      } catch (e) {
        console.error("Error validando sesión:", e);
        return res.status(503).json({ error: 'No fue posible validar la sesión' });
      }
    }

    req.user = user;
    next();
  });
};

const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: 'smtp.hostinger.com',
  port: 465,
  secure: true,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

app.post('/api/pedidos/admin/forgot-password', authLimiter, async (req, res) => {
  const { email, app: requestedApp } = req.body;
  if (!email) return res.status(400).json({ error: 'El correo es obligatorio' });

  try {
    const { rows } = await pool.query('SELECT id, username FROM pedidos_app_users WHERE email = $1 AND status = $2', [email, 'Activo']);
    if (rows.length === 0) {
      // Para evitar enumeración de correos, devolvemos OK aunque no exista
      return res.json({ status: 'ok', message: 'Si el correo existe, recibirás un enlace de recuperación.' });
    }

    const user = rows[0];
    const resetToken = crypto.randomBytes(32).toString('hex');
    const expiry = new Date(Date.now() + 3600000); // 1 hora

    await pool.query('UPDATE pedidos_app_users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3', [resetToken, expiry, user.id]);

    const resetLink = requestedApp === 'delivery'
      ? `https://delivery.distritobg.app/reset-password?token=${resetToken}`
      : `https://admin.distritobg.app/admin/reset-password?token=${resetToken}`;

    const mailOptions = {
      from: '"Soporte Distric House" <' + (process.env.EMAIL_USER || 'soporte@distritobg.com') + '>',
      to: email,
      subject: 'Recuperación de Contraseña - Distric House',
      html: `
        <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
          <h2 style="color: #D4A017;">Distric House</h2>
          <p>Hola <b>${user.username}</b>,</p>
          <p>Hemos recibido una solicitud para restablecer tu contraseña. Si fuiste tú, haz clic en el siguiente enlace (válido por 1 hora):</p>
          <a href="${resetLink}" style="display: inline-block; padding: 10px 20px; background-color: #D4A017; color: #000; text-decoration: none; border-radius: 5px; font-weight: bold;">Restablecer mi contraseña</a>
          <br><br>
          <p>Si el botón no funciona, copia y pega el siguiente enlace en tu navegador:</p>
          <p><a href="${resetLink}">${resetLink}</a></p>
          <p>Si no solicitaste este cambio, puedes ignorar este correo de forma segura.</p>
        </div>
      `
    };

    if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      await transporter.sendMail(mailOptions);
    } else {
      console.warn("⚠️ EMAIL_USER o EMAIL_PASS no configurados en .env. El enlace generado es:", resetLink);
    }

    const ua = req.headers['user-agent'] || '-';
    await pool.query(`INSERT INTO pedidos_app_audit_logs (action, user_id, username_attempted, ip, os, browser, details) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ['Solicitud de Recuperación', user.id, user.username, req.ip, ua.substring(0, 50), '-', `Correo enviado a ${email}`]
    );

    res.json({ status: 'ok', message: 'Si el correo existe, recibirás un enlace de recuperación.' });
  } catch (error) {
    console.error('Error en forgot-password:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/pedidos/admin/reset-password', authLimiter, async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) return res.status(400).json({ error: 'Faltan datos' });

  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres` });
  }

  try {
    const { rows } = await pool.query('SELECT id, username, reset_token_expiry FROM pedidos_app_users WHERE reset_token = $1', [token]);
    if (rows.length === 0) {
      return res.status(400).json({ error: 'Token inválido o expirado' });
    }

    const user = rows[0];
    if (new Date() > new Date(user.reset_token_expiry)) {
      return res.status(400).json({ error: 'El enlace ha expirado. Solicita uno nuevo.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE pedidos_app_users SET password_hash = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2', [hashedPassword, user.id]);

    const ua = req.headers['user-agent'] || '-';
    await pool.query(`INSERT INTO pedidos_app_audit_logs (action, user_id, username_attempted, ip, os, browser, details) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      ['Contraseña Restablecida', user.id, user.username, req.ip, ua.substring(0, 50), '-', `Contraseña recuperada exitosamente`]
    );

    res.json({ status: 'ok', message: 'Contraseña actualizada correctamente' });
  } catch (error) {
    console.error('Error en reset-password:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});
app.post('/api/pedidos/admin/login', authLimiter, async (req, res) => {
  try {
    const { username, password, deviceId, deviceName } = req.body;
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'Desconocida';
    const userAgent = req.headers['user-agent'] || 'Desconocido';
    const os = userAgent.includes('Windows') ? 'Windows' : userAgent.includes('Mac') ? 'Mac' : userAgent.includes('Android') ? 'Android' : userAgent.includes('iPhone') ? 'iPhone' : 'Otro';
    const browser = userAgent.includes('Chrome') ? 'Chrome' : userAgent.includes('Firefox') ? 'Firefox' : userAgent.includes('Safari') ? 'Safari' : 'Otro';

    const { rows } = await pool.query(`
      SELECT u.*, r.name as role_name
      FROM pedidos_app_users u
      LEFT JOIN pedidos_app_roles r ON u.role_id = r.id
      WHERE u.username = $1 OR u.email = $1 OR u.document = $1
      ORDER BY
        CASE
          WHEN LOWER(u.username) = LOWER($1) THEN 1
          WHEN LOWER(u.email) = LOWER($1) THEN 2
          WHEN u.document = $1 THEN 3
          ELSE 4
        END ASC,
        CASE
          WHEN r.name IN ('Super Administrador', 'Administrador', 'Admin', 'Gerente') THEN 1
          ELSE 2
        END ASC,
        u.id ASC
    `, [username]);

    if (rows.length === 0) {
      await pool.query("INSERT INTO pedidos_app_audit_logs (username_attempted, action, ip, browser, os) VALUES ($1, 'Intento Fallido (Usuario no existe)', $2, $3, $4)", [username, ip, browser, os]);
      return res.status(401).json({ error: 'Usuario o contraseña incorrecta' });
    }

    let user = null;
    let anyBlocked = false;
    let anyInactive = false;

    // Buscar entre los usuarios coincidentes el que coincida con la contraseña ingresada
    for (const candidate of rows) {
      if (candidate.status !== 'Activo') {
        anyInactive = true;
        continue;
      }
      if (candidate.blocked_until && new Date(candidate.blocked_until) > new Date()) {
        anyBlocked = true;
        continue;
      }
      const valid = await bcrypt.compare(password, candidate.password_hash);
      if (valid) {
        user = candidate;
        break;
      }
    }

    if (!user) {
      if (anyBlocked) {
        return res.status(403).json({ error: 'Cuenta bloqueada temporalmente por demasiados intentos. Intente más tarde.' });
      }
      if (anyInactive && rows.every(r => r.status !== 'Activo')) {
        return res.status(403).json({ error: 'La cuenta está desactivada' });
      }

      const targetUser = rows[0];
      const newFails = (targetUser.failed_attempts || 0) + 1;
      let blockedUntil = null;
      if (newFails >= 5) {
        blockedUntil = new Date(Date.now() + 15 * 60000); // 15 mins
      }
      await pool.query("UPDATE pedidos_app_users SET failed_attempts = $1, blocked_until = $2 WHERE id = $3", [newFails, blockedUntil, targetUser.id]);
      await pool.query("INSERT INTO pedidos_app_audit_logs (user_id, username_attempted, action, ip, browser, os) VALUES ($1, $2, 'Intento Fallido (Clave incorrecta)', $3, $4, $5)", [targetUser.id, username, ip, browser, os]);

      if (newFails >= 5) {
         return res.status(403).json({ error: 'Demasiados intentos fallidos. Cuenta bloqueada por 15 minutos.' });
      }
      return res.status(401).json({ error: 'Usuario o contraseña incorrecta' });
    }

    await expireInactiveSessions(pool, user.id);
    const safeDeviceId = String(deviceId || crypto.randomUUID()).slice(0, 100);
    const safeDeviceName = String(deviceName || `${browser} en ${os}`).slice(0, 160);
    await pool.query(
      "UPDATE pedidos_app_sessions SET status = 'Reemplazada en el mismo dispositivo', revoked_at = NOW() WHERE user_id = $1 AND device_id = $2 AND status = 'Activa'",
      [user.id, safeDeviceId]
    );
    const { rows: sessions } = await pool.query(`
      SELECT id, device_name, browser, os, last_active
      FROM pedidos_app_sessions
      WHERE user_id = $1 AND status = 'Activa'
      ORDER BY last_active DESC
    `, [user.id]);
    const sessionLimit = Math.min(Number(user.max_active_sessions) || MAX_DEVICE_SESSIONS, MAX_DEVICE_SESSIONS);
    if (sessions.length >= sessionLimit) {
      return res.status(409).json({
        code: 'SESSION_LIMIT_REACHED',
        error: `Alcanzaste el límite de ${sessionLimit} dispositivos activos. Cierra una sesión desde tu perfil.`,
        sessions,
      });
    }

    // Reset fails
    await pool.query("UPDATE pedidos_app_users SET failed_attempts = 0, blocked_until = NULL, last_access = NOW() WHERE id = $1", [user.id]);

    const jti = crypto.randomUUID();
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role_name || user.role, role_id: user.role_id, jti, type: 'admin_access' }, JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL, issuer: 'distrito-api', audience: 'distrito-admin' });
    const refreshToken = jwt.sign({ id: user.id, jti, type: 'admin_refresh' }, JWT_SECRET, { expiresIn: REFRESH_TOKEN_TTL, issuer: 'distrito-api', audience: 'distrito-admin' });
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await pool.query(
      "INSERT INTO pedidos_app_sessions (user_id, token_jti, ip, browser, os, device_id, device_name, status, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Activa', $8)",
      [user.id, jti, ip, browser, os, safeDeviceId, safeDeviceName, expiresAt]
    );

    await pool.query("INSERT INTO pedidos_app_audit_logs (user_id, username_attempted, action, ip, browser, os) VALUES ($1, $2, 'Ingreso Exitoso', $3, $4, $5)", [user.id, username, ip, browser, os]);

    const authData = await getAuthUser(pool, user.id);
    res.json({ status: 'ok', token, refreshToken, ...authData });

  } catch (error) {
    console.error('Error en login:', error);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/pedidos/admin/refresh-token', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(401).json({ error: 'No token provided' });

  jwt.verify(refreshToken, JWT_SECRET, async (err, payload) => {
    if (err) return res.status(403).json({ error: 'Invalid refresh token' });

    await expireInactiveSessions(pool, payload.id);
    const { rows: sessions } = await pool.query(
      "SELECT status FROM pedidos_app_sessions WHERE token_jti = $1 AND user_id = $2",
      [payload.jti, payload.id]
    );
    if (!sessions.length || sessions[0].status !== 'Activa') {
      return res.status(401).json({ code: 'SESSION_EXPIRED', error: 'La sesión finalizó o caducó por inactividad' });
    }
    const authData = await getAuthUser(pool, payload.id);
    if (!authData) return res.status(401).json({ error: 'Usuario no disponible' });
    const user = authData.user;
    const token = jwt.sign({
      id: user.id,
      username: user.username,
      role: user.role_name || user.role,
      role_id: user.role_id,
      jti: payload.jti
    }, JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL });
    await pool.query("UPDATE pedidos_app_sessions SET last_active = NOW() WHERE token_jti = $1", [payload.jti]);
    res.json({ status: 'ok', token, ...authData });
  });
});

app.post('/api/pedidos/admin/logout', authenticateToken, async (req, res) => {
  if (req.user && req.user.jti && dbUrl) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`
        UPDATE pedidos_app_sessions
        SET status='Cerrada por usuario', revoked_at=NOW()
        WHERE token_jti=$1 AND user_id=$2
        RETURNING device_id
      `, [req.user.jti, req.user.id]);
      if (rows[0]?.device_id) {
        await client.query(`
          UPDATE pedidos_app_delivery_profiles
          SET tracking_device_id=NULL, tracking_lease_at=NULL, gps_status='unavailable',
              availability_status=CASE WHEN shift_active THEN 'Desconectado' ELSE availability_status END,
              updated_at=NOW()
          WHERE user_id=$1 AND tracking_device_id=$2
        `, [req.user.id, rows[0].device_id]);
      }
      await client.query("INSERT INTO pedidos_app_audit_logs (user_id, action) VALUES ($1, 'Cierre de Sesión')", [req.user.id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  res.json({ status: 'ok' });
});

app.get('/api/pedidos/admin/verify', authenticateToken, async (req, res) => {
  const authData = await getAuthUser(pool, req.user.id);
  if (!authData) return res.status(401).json({ error: 'Usuario no disponible' });
  res.json({ status: 'ok', ...authData });
});

// Sesiones del propio usuario. Estas rutas son compartidas por Admin y Delivery
// y no dependen del prefijo administrativo.
app.get('/api/pedidos/auth/me/sessions', authenticateToken, async (req, res) => {
  try {
    await expireInactiveSessions(pool, req.user.id);
    const { rows } = await pool.query(`
      SELECT id, device_id, device_name, browser, os, ip, location, status,
             created_at, last_active, expires_at, token_jti=$2 AS is_current
      FROM pedidos_app_sessions
      WHERE user_id=$1
      ORDER BY (status='Activa') DESC, last_active DESC
      LIMIT 20
    `, [req.user.id, req.user.jti]);
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    console.error('Error consultando sesiones propias:', error);
    res.status(500).json({ error: 'No fue posible consultar tus dispositivos' });
  }
});

app.delete('/api/pedidos/auth/me/sessions/:id', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const session = await client.query(`
      SELECT id, device_id, token_jti, status
      FROM pedidos_app_sessions
      WHERE id=$1 AND user_id=$2
      FOR UPDATE
    `, [req.params.id, req.user.id]);
    if (!session.rowCount || session.rows[0].status !== 'Activa') {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Sesión activa no encontrada' });
    }
    const wasCurrent = session.rows[0].token_jti === req.user.jti;
    await client.query(`
      UPDATE pedidos_app_sessions
      SET status='Cerrada desde perfil', revoked_at=NOW()
      WHERE id=$1 AND user_id=$2
    `, [req.params.id, req.user.id]);
    const releasedTracking = await client.query(`
      UPDATE pedidos_app_delivery_profiles
      SET tracking_device_id=NULL, tracking_lease_at=NULL, gps_status='unavailable',
          availability_status=CASE WHEN shift_active THEN 'Desconectado' ELSE availability_status END,
          updated_at=NOW()
      WHERE user_id=$1 AND tracking_device_id=$2
      RETURNING user_id
    `, [req.user.id, session.rows[0].device_id]);
    await client.query(`
      INSERT INTO pedidos_app_audit_logs
        (user_id,username_attempted,module,action,details,request_data)
      VALUES ($1,$2,'Perfil','Revocar dispositivo',$3,$4::jsonb)
    `, [req.user.id, req.user.username || null, `Sesión #${req.params.id} revocada por su propietario`, JSON.stringify({
      sessionId: Number(req.params.id), deviceId: session.rows[0].device_id,
      wasCurrent, releasedTracking: releasedTracking.rowCount > 0,
    })]);
    const eventId = crypto.randomUUID();
    await client.query(`
      INSERT INTO pedidos_app_domain_events
        (event_id,aggregate_type,aggregate_id,event_type,payload)
      VALUES ($1,'session',$2,'session_revoked',$3::jsonb)
    `, [eventId, String(req.params.id), JSON.stringify({
      eventId, userId: req.user.id, sessionId: Number(req.params.id),
      deviceId: session.rows[0].device_id, releasedTracking: releasedTracking.rowCount > 0,
    })]);
    await client.query('COMMIT');
    res.json({ status: 'ok', was_current: wasCurrent, released_tracking: releasedTracking.rowCount > 0 });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error revocando sesión propia:', error);
    res.status(500).json({ error: 'No fue posible cerrar la sesión seleccionada' });
  } finally {
    client.release();
  }
});

const requireAdministrativeUser = async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT COALESCE(role_data.name, app_user.role) AS role
      FROM pedidos_app_users app_user
      LEFT JOIN pedidos_app_roles role_data ON role_data.id = app_user.role_id
      WHERE app_user.id = $1 AND app_user.status = 'Activo'
    `, [req.user.id]);
    if (!rows.length) {
      return res.status(403).json({ error: 'Esta cuenta no tiene acceso al panel administrativo' });
    }
    const isDeliveryThemeRead = DELIVERY_ROLES.has(rows[0].role)
      && req.method === 'GET'
      && /\/admin\/settings(?:\?|$)/.test(req.originalUrl);
    if (DELIVERY_ROLES.has(rows[0].role) && !isDeliveryThemeRead) {
      return res.status(403).json({ error: 'Esta cuenta no tiene acceso al panel administrativo' });
    }
    req.user.role = rows[0].role;
    next();
  } catch (error) {
    console.error('Error validando acceso administrativo:', error);
    res.status(500).json({ error: 'No fue posible validar el acceso administrativo' });
  }
};

// Login, recuperación, refresh, logout y verify están arriba porque la
// autenticación es compartida. El resto del prefijo /admin pertenece al ERP.
app.use('/api/pedidos/admin', authenticateToken, requireAdministrativeUser);

app.get('/api/pedidos/admin/dashboard', authenticateToken, requirePermission('Dashboard', 'ver'), async (req, res) => {
  try {
    const { startDate, endDate, date } = req.query;
    let filterStart = null;
    let filterEnd = null;

    if (startDate && endDate) {
      filterStart = String(startDate).slice(0, 10);
      filterEnd = String(endDate).slice(0, 10);
    } else if (date) {
      filterStart = String(date).slice(0, 10);
      filterEnd = String(date).slice(0, 10);
    } else if (startDate) {
      filterStart = String(startDate).slice(0, 10);
      filterEnd = String(startDate).slice(0, 10);
    } else if (endDate) {
      filterStart = String(endDate).slice(0, 10);
      filterEnd = String(endDate).slice(0, 10);
    }

    const dateOptions = (filterStart && filterEnd) ? { startDate: filterStart, endDate: filterEnd } : {};
    const dashboard = await getDashboardSnapshot(pool, getHorariosStatus, dateOptions);
    res.json({ status: 'ok', dashboard });
  } catch (error) {
    console.error('Error fetching dashboard:', error);
    res.status(500).json({ status: 'error', error: 'No fue posible cargar el resumen operativo.' });
  }
});

// Helper: calcula las fechas de inicio y fin del período en hora Bogotá
function getBogotaPeriodDates(period) {
  const bogotaNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Bogota' }));
  const year = bogotaNow.getFullYear();
  const month = bogotaNow.getMonth();
  const day = bogotaNow.getDate();
  const dayOfWeek = bogotaNow.getDay(); // 0=Sun, 1=Mon...

  let startDate, endDate, label;

  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  endDate = fmt(bogotaNow);

  if (period === 'today' || period === 'daily' || period === 'dia_actual') {
    startDate = fmt(bogotaNow);
    label = 'Hoy';
  } else if (period === 'weekly') {
    const daysFromMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const monday = new Date(bogotaNow);
    monday.setDate(day - daysFromMonday);
    startDate = fmt(monday);
    label = 'Esta semana';
  } else if (period === 'monthly') {
    startDate = `${year}-${String(month+1).padStart(2,'0')}-01`;
    label = 'Este mes';
  } else if (period === '15d') {
    const start = new Date(bogotaNow);
    start.setDate(day - 14);
    startDate = fmt(start);
    label = 'Últimos 15 días';
  } else {
    startDate = fmt(bogotaNow);
    label = 'Hoy';
  }

  return { startDate, endDate, label };
}

// GET /api/pedidos/admin/dashboard/profitability?period=today|weekly|monthly|15d
app.get('/api/pedidos/admin/dashboard/profitability', authenticateToken, requirePermission('Inventario', 'rentabilidad'), async (req, res) => {
  try {
    const period = ['today', 'daily', '15d', 'weekly', 'monthly'].includes(req.query.period) ? req.query.period : 'today';
    let startDate, endDate, label;
    if (req.query.startDate && req.query.endDate) {
      startDate = req.query.startDate;
      endDate = req.query.endDate;
      label = `Personalizado (${startDate} a ${endDate})`;
    } else {
      const dates = getBogotaPeriodDates(period);
      startDate = dates.startDate;
      endDate = dates.endDate;
      label = dates.label;
    }

    const { rows } = await pool.query(`
      WITH period_orders AS (
        SELECT
          id,
          status,
          total,
          delivery_fee,
          external_delivery_cost,
          total_cogs,
          jsonb_array_length(CASE WHEN jsonb_typeof(cart_json) = 'array' THEN cart_json ELSE '[]'::jsonb END) AS items_in_order
        FROM pedidos_app_orders
        WHERE (created_at AT TIME ZONE 'America/Bogota')::date BETWEEN $1::date AND $2::date
      ),
      completed_orders AS (
        SELECT * FROM period_orders WHERE status IN ('Entregado', 'Completado')
      ),
      order_costs AS (
        SELECT 
          c.order_id,
          COUNT(DISTINCT c.product_id) AS costed_products_in_order
        FROM pedidos_app_order_item_costs c
        WHERE c.order_id IN (SELECT id FROM completed_orders)
        GROUP BY c.order_id
      )
      SELECT
        (SELECT COUNT(*) FROM completed_orders) AS completed_count,
        (SELECT COUNT(*) FROM period_orders WHERE status = 'Cancelado') AS cancelled_count,
        (SELECT COALESCE(SUM(total), 0) FROM period_orders WHERE status IN ('Pendiente Pago', 'Pendiente')) AS pending_payment_total,
        (SELECT COUNT(*)::int FROM period_orders WHERE status IN ('Pendiente Pago', 'Pendiente')) AS pending_payment_count,
        (SELECT COALESCE(SUM(total), 0) FROM completed_orders) AS net_sales,
        (SELECT COALESCE(SUM(delivery_fee), 0) FROM completed_orders) AS delivery_fee_total,
        (SELECT COALESCE(SUM(external_delivery_cost), 0) FROM completed_orders) AS delivery_cost_total,
        (SELECT COALESCE(SUM(total_cogs::numeric), 0) FROM completed_orders WHERE total_cogs IS NOT NULL AND total_cogs::numeric > 0) AS total_cogs,
        (SELECT COUNT(*) FROM completed_orders WHERE total_cogs IS NOT NULL AND total_cogs::numeric > 0) AS cogs_covered_orders,
        (SELECT COUNT(*) FROM completed_orders WHERE total_cogs IS NULL OR total_cogs::numeric = 0) AS cogs_missing_orders,
        (SELECT COALESCE(SUM(items_in_order), 0) FROM completed_orders) AS total_items_count,
        (SELECT COALESCE(SUM(costed_products_in_order), 0) FROM order_costs) AS costed_products_count,
        (SELECT COALESCE(SUM(amount), 0) FROM pedidos_app_expenses WHERE expense_date BETWEEN $1::date AND $2::date) AS expenses,
        (SELECT COUNT(*)::int FROM pedidos_app_expenses WHERE expense_date BETWEEN $1::date AND $2::date) AS expenses_count,
        (SELECT COALESCE(SUM(total_cost), 0) FROM pedidos_app_inventory_purchases WHERE purchase_date BETWEEN $1::date AND $2::date) AS inventory_purchases,
        (SELECT COUNT(*)::int FROM pedidos_app_inventory_purchases WHERE purchase_date BETWEEN $1::date AND $2::date) AS inventory_purchases_count
    `, [startDate, endDate]);

    const row = rows[0];
    const completedCount       = parseInt(row.completed_count, 10);
    const cancelledCount       = parseInt(row.cancelled_count, 10);
    const pendingPaymentTotal  = parseInt(row.pending_payment_total || 0, 10);
    const pendingPaymentCount  = parseInt(row.pending_payment_count || 0, 10);
    const netSales             = parseInt(row.net_sales, 10);
    const deliveryFeeTotal     = parseInt(row.delivery_fee_total, 10);
    const deliveryCostTotal    = parseInt(row.delivery_cost_total, 10);
    const totalCogs            = parseFloat(row.total_cogs);
    const cogsCoveredOrders    = parseInt(row.cogs_covered_orders, 10);
    const cogsMissingOrders    = parseInt(row.cogs_missing_orders, 10);
    const totalItemsCount      = parseInt(row.total_items_count, 10);
    const costedProductsCount  = parseInt(row.costed_products_count, 10);
    const expenses             = parseFloat(row.expenses);
    const expensesCount        = parseInt(row.expenses_count, 10);
    const inventoryPurchases   = parseFloat(row.inventory_purchases || 0);
    const inventoryPurchasesCount = parseInt(row.inventory_purchases_count || 0, 10);

    const productSales         = netSales - deliveryFeeTotal;
    const deliveryNetMargin    = deliveryFeeTotal - deliveryCostTotal;
    const productGrossProfit   = productSales - totalCogs;
    const productGrossMarginPct= productSales > 0 ? Math.round((productGrossProfit / productSales) * 1000) / 10 : null;
    const grossProfit          = netSales - totalCogs - deliveryCostTotal;
    const grossMarginPct       = netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : null;
    const cogsCoveragePct      = completedCount > 0 ? Math.round((cogsCoveredOrders / completedCount) * 100) : 0;
    const cogsIsPartial        = cogsCoveredOrders < completedCount;
    const hasExpenses          = expensesCount > 0;
    const profitAfterExpenses  = grossProfit - expenses;
    const profitAfterExpensesIsEstimated = true;

    // Dinero Real en Mano / Cuentas:
    const realCashFlow         = netSales - inventoryPurchases - expenses - deliveryCostTotal;
    const foodNetCash          = productSales - inventoryPurchases - expenses;

    res.json({
      status: 'ok',
      profitability: {
        period,
        periodLabel: label,
        periodStart: startDate,
        periodEnd: endDate,
        completedCount,
        cancelledCount,
        pendingPaymentTotal,
        pendingPaymentCount,
        netSales,
        productSales,
        deliveryFeeTotal,
        deliveryCostTotal,
        deliveryNetMargin,
        totalItemsCount,
        costedProductsCount,
        totalCogs,
        cogsCoveredOrders,
        cogsMissingOrders,
        cogsCoveragePct,
        cogsIsPartial,
        productGrossProfit,
        productGrossMarginPct,
        grossProfit,
        grossMarginPct,
        expenses,
        expensesCount,
        hasExpenses,
        inventoryPurchases,
        inventoryPurchasesCount,
        realCashFlow,
        foodNetCash,
        profitAfterExpenses,
        profitAfterExpensesIsEstimated,
      },
    });
  } catch (error) {
    console.error('Error calculando rentabilidad:', error);
    res.status(500).json({ status: 'error', error: 'No fue posible calcular la rentabilidad.' });
  }
});

// Obtener todas las categorías para el panel admin
app.get('/api/pedidos/admin/categories', authenticateToken, requirePermission('Categorias', 'ver'), async (req, res) => {
  try {
    if (!dbUrl) {
      return res.json({ status: 'ok', categories: [] });
    }

    // Obtener categorías y contar productos relacionados
    const { rows } = await pool.query(`
      SELECT c.id, c.name, c.description, c.image, c.status, c.sort_order, COUNT(p.id) as products
      FROM pedidos_app_categories c
      LEFT JOIN pedidos_app_products p ON c.name = p.category
      GROUP BY c.id
      ORDER BY c.sort_order ASC, c.id ASC
    `);

    res.json({ status: 'ok', categories: rows });
  } catch (error) {
    console.error('Error fetching categories:', error);
    sendInternalError(res, error);
  }
});

// Reordenar categorías
app.put('/api/pedidos/admin/categories/reorder', authenticateToken, requirePermission('Categorias', 'editar'), async (req, res) => {
  try {
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: 'orderedIds debe ser un array con IDs de categorías' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query(
          'UPDATE pedidos_app_categories SET sort_order = $1 WHERE id = $2',
          [i + 1, orderedIds[i]]
        );
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    res.json({ status: 'ok', message: 'Categorías reordenadas exitosamente' });
  } catch (error) {
    console.error('Error reordering categories:', error);
    sendInternalError(res, error);
  }
});

// Crear categoría
app.post('/api/pedidos/admin/categories', authenticateToken, requirePermission('Categorias', 'crear'), async (req, res) => {
  try {
    const { name, description, image, status } = req.body;
    const { rows } = await pool.query(
      `INSERT INTO pedidos_app_categories (name, description, image, status, sort_order)
       VALUES ($1, $2, $3, $4, COALESCE((SELECT MAX(sort_order) FROM pedidos_app_categories), 0) + 1)
       RETURNING *`,
      [name, description, image, status || 'Activa']
    );
    res.json({ status: 'ok', category: rows[0] });
  } catch (error) {
    console.error('Error creating category:', error);
    sendInternalError(res, error);
  }
});

// Actualizar categoría
app.put('/api/pedidos/admin/categories/:id', authenticateToken, requirePermission('Categorias', 'editar'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, image, status } = req.body;
    const { rows } = await pool.query(
      'UPDATE pedidos_app_categories SET name = $1, description = $2, image = $3, status = $4 WHERE id = $5 RETURNING *',
      [name, description, image, status, id]
    );
    res.json({ status: 'ok', category: rows[0] });
  } catch (error) {
    console.error('Error updating category:', error);
    sendInternalError(res, error);
  }
});

// Eliminar categoría
app.delete('/api/pedidos/admin/categories/:id', authenticateToken, requirePermission('Categorias', 'eliminar'), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM pedidos_app_categories WHERE id = $1', [id]);
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Error deleting category:', error);
    sendInternalError(res, error);
  }
});

// Obtener todas las ordenes para admin
// ── Clientes: Autocompletar por nombre o teléfono ────────────────────────────
app.get('/api/pedidos/admin/clientes/buscar', authenticateToken, requirePermission('Clientes', 'ver'), async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 1) return res.json({ status: 'ok', clientes: [] });

    const term = q.trim();
    const termNoAt = term.startsWith('@') ? term.slice(1) : term;
    const digits = term.replace(/\D/g, '');
    const phonePattern = digits.length > 0 ? `%${digits}%` : null;
    const exactPhone10 = digits.length >= 10 ? digits.slice(-10) : null;

    const { rows } = await pool.query(`
      SELECT
        c.display_name AS name,
        COALESCE(c.normalized_phone, '') AS phone,
        c.address,
        c.barrio,
        'domicilio' AS delivery_type,
        'efectivo' AS payment_method,
        COALESCE(c.source, 'MANUAL') AS source,
        '' AS notes,
        c.id AS crm_contact_id,
        c.username,
        c.bsuid
      FROM pedidos_app_crm_contacts c
      WHERE c.display_name ILIKE ('%' || $1 || '%')
         OR ($2::text IS NOT NULL AND c.normalized_phone LIKE $2)
         OR COALESCE(c.username, '') ILIKE ('%' || $3 || '%')
         OR COALESCE(c.bsuid, '') ILIKE ('%' || $1 || '%')
         OR c.id::text = $1
      ORDER BY
        CASE
          WHEN c.id::text = $1 THEN 1
          WHEN LOWER(COALESCE(c.username, '')) = LOWER($3) THEN 2
          WHEN LOWER(COALESCE(c.bsuid, '')) = LOWER($1) THEN 3
          WHEN $4::text IS NOT NULL AND RIGHT(c.normalized_phone, 10) = $4 THEN 4
          WHEN LOWER(c.display_name) = LOWER($1) THEN 5
          WHEN LOWER(c.display_name) LIKE LOWER($1) || '%' THEN 6
          WHEN LOWER(COALESCE(c.username, '')) LIKE LOWER($3) || '%' THEN 7
          WHEN c.display_name ILIKE ('%' || $1 || '%') THEN 8
          WHEN $2::text IS NOT NULL AND c.normalized_phone LIKE $2 THEN 9
          ELSE 10
        END ASC,
        c.last_purchase_at DESC NULLS LAST,
        c.updated_at DESC
      LIMIT 25
    `, [term, phonePattern, termNoAt, exactPhone10]);

    res.json({ status: 'ok', clientes: rows });
  } catch (error) {
    console.error('Error buscando clientes:', error);
    sendInternalError(res, error);
  }
});

const CUSTOMER_SEGMENT_SQL = `CASE contact.status
  WHEN 'VIP' THEN 'VIP'
  WHEN 'INACTIVO' THEN 'En riesgo'
  WHEN 'NO_CONTACTAR' THEN 'En riesgo'
  WHEN 'NUEVO_CONTACTO' THEN 'Sin pedidos'
  WHEN 'PROSPECTO' THEN 'Sin pedidos'
  WHEN 'CLIENTE_NUEVO' THEN 'Nuevo'
  ELSE CASE WHEN contact.id IS NULL THEN 'Sin pedidos' ELSE 'Frecuente' END END`;

app.get('/api/pedidos/admin/customers', authenticateToken, requirePermission('Clientes', 'ver'), async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(10, Number.parseInt(req.query.limit, 10) || 25));
    const search = String(req.query.search || '').trim();
    const status = ['Activo', 'Inactivo', 'Bloqueado'].includes(req.query.status) ? req.query.status : '';
    const allowedSegments = ['Sin pedidos', 'En riesgo', 'VIP', 'Frecuente', 'Nuevo'];
    const segment = allowedSegments.includes(req.query.segment) ? req.query.segment : '';
    const params = [`%${search}%`, status, segment, limit, (page - 1) * limit];
    const base = `
      WITH enriched AS (
        SELECT c.id, c.name, c.phone, c.avatar_url, c.email, c.address, c.barrio,
               c.status, c.tags, c.notes, c.birthday, c.marketing_opt_in,
               c.preferred_delivery_type, c.preferred_payment_method, c.last_contact_at,
               c.created_at, c.updated_at, contact.id AS crm_contact_id,contact.status AS crm_status,
               contact.source AS crm_source,COALESCE(contact.orders_count,0) AS orders_count,
               COALESCE(contact.orders_count,0) AS completed_orders,
               COALESCE(contact.cancelled_orders,0) AS cancelled_orders,
               COALESCE(contact.total_spent,0) AS total_spent,
               COALESCE(contact.average_ticket,0) AS average_ticket,
               contact.first_purchase_at AS first_order_at, contact.last_purchase_at AS last_order_at,
               ${CUSTOMER_SEGMENT_SQL} AS segment
        FROM pedidos_app_customers c
        LEFT JOIN pedidos_app_crm_contact_customers link ON link.customer_id=c.id
        LEFT JOIN pedidos_app_crm_contacts contact ON contact.id=link.contact_id
      )`;
    const where = `WHERE ($1 = '%%' OR name ILIKE $1 OR phone ILIKE $1 OR email ILIKE $1 OR barrio ILIKE $1)
                     AND ($2 = '' OR status = $2) AND ($3 = '' OR segment = $3)`;
    const [listResult, summaryResult] = await Promise.all([
      pool.query(`${base} SELECT *, COUNT(*) OVER()::int AS filtered_count FROM enriched ${where}
        ORDER BY last_order_at DESC NULLS LAST, updated_at DESC LIMIT $4 OFFSET $5`, params),
      pool.query(`${base} SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'Activo')::int AS active,
        COUNT(*) FILTER (WHERE segment = 'VIP')::int AS vip,
        COUNT(*) FILTER (WHERE segment = 'En riesgo')::int AS at_risk,
        COALESCE(SUM(total_spent),0)::bigint AS lifetime_value FROM enriched`),
    ]);
    const total = listResult.rows[0]?.filtered_count || 0;
    res.json({ status: 'ok', customers: listResult.rows.map(({ filtered_count, ...row }) => row),
      summary: summaryResult.rows[0], pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/admin/customers/:id', authenticateToken, requirePermission('Clientes', 'ver'), async (req, res) => {
  try {
    const customer = await pool.query(`
      SELECT customer.*,contact.id AS crm_contact_id,contact.status AS crm_status,contact.source AS crm_source,
        COALESCE(contact.orders_count,0) AS orders_count,COALESCE(contact.cancelled_orders,0) AS cancelled_orders,
        COALESCE(contact.total_spent,0) AS total_spent,COALESCE(contact.average_ticket,0) AS average_ticket,
        contact.first_purchase_at AS first_order_at,contact.last_purchase_at AS last_order_at
      FROM pedidos_app_customers customer
      LEFT JOIN pedidos_app_crm_contact_customers link ON link.customer_id=customer.id
      LEFT JOIN pedidos_app_crm_contacts contact ON contact.id=link.contact_id
      WHERE customer.id=$1
    `, [req.params.id]);
    if (!customer.rows.length) return res.status(404).json({ error: 'Cliente no encontrado' });
    const orders = await pool.query(`
      SELECT id, created_at, delivery_type, payment_method, total, status, source, address, barrio, cart_json
      FROM pedidos_app_orders
      WHERE crm_contact_id=$1 OR ($1::bigint IS NULL AND (customer_phone_e164=$2 OR customer_phone=$3))
      ORDER BY created_at DESC LIMIT 250`, [customer.rows[0].crm_contact_id, customer.rows[0].phone_e164, customer.rows[0].phone]);
    res.json({ status: 'ok', customer: customer.rows[0], orders: orders.rows });
  } catch (error) { sendInternalError(res, error); }
});

async function syncCustomerMarketingConsent(client, customerId, granted, actorUserId, { recordOptOut = false } = {}) {
  if (!granted && !recordOptOut) return;
  const contact = await client.query(`
    UPDATE pedidos_app_crm_contacts crm_contact
    SET marketing_opt_in=$2,
        marketing_opt_out=CASE WHEN $2 THEN FALSE ELSE TRUE END,
        no_contact=CASE WHEN $2 THEN FALSE ELSE TRUE END,
        opt_out_reason=CASE WHEN $2 THEN NULL ELSE 'Preferencia actualizada desde Clientes' END,
        status=CASE WHEN $2 THEN crm_contact.status ELSE 'NO_CONTACTAR' END,
        updated_at=NOW()
    FROM pedidos_app_crm_contact_customers link
    WHERE link.customer_id=$1 AND crm_contact.id=link.contact_id
    RETURNING crm_contact.id
  `, [customerId, granted]);
  if (!contact.rows.length) return;
  await client.query(`
    INSERT INTO pedidos_app_crm_consents
      (contact_id,channel,consent_type,granted,source,evidence,actor_user_id)
    VALUES ($1,'WHATSAPP','MARKETING',$2,'CUSTOMER_PROFILE',$3::jsonb,$4)
  `, [contact.rows[0].id, granted, JSON.stringify({ customerId: Number(customerId) }), actorUserId || null]);
  await client.query('SELECT pedidos_app_crm_refresh_contact($1)', [contact.rows[0].id]);
}

app.post('/api/pedidos/admin/customers', authenticateToken, requirePermission('Clientes', 'crear'), async (req, res) => {
  const normalizedPhone = normalizePhoneE164(req.body.phone);
  const phone = normalizedPhone?.slice(1) || '';
  const name = String(req.body.name || '').trim();
  if (!name || !normalizedPhone) return res.status(400).json({ error: 'Nombre y teléfono colombiano válido son obligatorios' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`INSERT INTO pedidos_app_customers
      (name, phone, email, address, barrio, status, tags, notes, birthday, marketing_opt_in)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [name, phone, String(req.body.email || '').trim() || null, String(req.body.address || '').trim() || null,
      String(req.body.barrio || '').trim() || null, ['Activo','Inactivo','Bloqueado'].includes(req.body.status) ? req.body.status : 'Activo',
      Array.isArray(req.body.tags) ? req.body.tags.slice(0, 20).map(String) : [], String(req.body.notes || '').slice(0, 3000),
      req.body.birthday || null, Boolean(req.body.marketing_opt_in)]);
    await syncCustomerMarketingConsent(client, rows[0].id, Boolean(req.body.marketing_opt_in), req.user.id);
    await client.query('COMMIT');
    res.status(201).json({ status: 'ok', customer: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ error: 'Ya existe un cliente con este teléfono' });
    return sendInternalError(res, error, 'No fue posible crear el cliente.', { component: 'customers' });
  } finally { client.release(); }
});

app.put('/api/pedidos/admin/customers/:id', authenticateToken, requirePermission('Clientes', 'editar'), async (req, res) => {
  const normalizedPhone = normalizePhoneE164(req.body.phone);
  const phone = normalizedPhone?.slice(1) || '';
  const name = String(req.body.name || '').trim();
  if (!name || !normalizedPhone) return res.status(400).json({ error: 'Nombre y teléfono colombiano válido son obligatorios' });
  const status = ['Activo','Inactivo','Bloqueado'].includes(req.body.status) ? req.body.status : 'Activo';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previous = await client.query('SELECT marketing_opt_in FROM pedidos_app_customers WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!previous.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cliente no encontrado' });
    }
    const { rows } = await client.query(`UPDATE pedidos_app_customers SET
      name=$1, phone=$2, email=$3, address=$4, barrio=$5, status=$6, tags=$7,
      notes=$8, birthday=$9, marketing_opt_in=$10, updated_at=NOW()
      WHERE id=$11 RETURNING *`,
    [name, phone, String(req.body.email || '').trim() || null, String(req.body.address || '').trim() || null,
      String(req.body.barrio || '').trim() || null, status,
      Array.isArray(req.body.tags) ? req.body.tags.slice(0, 20).map(String) : [], String(req.body.notes || '').slice(0, 3000),
      req.body.birthday || null, Boolean(req.body.marketing_opt_in), req.params.id]);
    const consentChanged = Boolean(previous.rows[0].marketing_opt_in) !== Boolean(req.body.marketing_opt_in);
    if (consentChanged) {
      await syncCustomerMarketingConsent(client, rows[0].id, Boolean(req.body.marketing_opt_in), req.user.id, { recordOptOut: true });
    }
    await client.query('COMMIT');
    res.json({ status: 'ok', customer: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ error: 'Ya existe un cliente con este teléfono' });
    return sendInternalError(res, error, 'No fue posible actualizar el cliente.', { component: 'customers' });
  } finally { client.release(); }
});

app.post('/api/pedidos/admin/customers/:id/contact', authenticateToken, requirePermission('Clientes', 'editar'), async (req, res) => {
  try {
    const { rows } = await pool.query('UPDATE pedidos_app_customers SET last_contact_at=NOW(), updated_at=NOW() WHERE id=$1 RETURNING last_contact_at', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json({ status: 'ok', last_contact_at: rows[0].last_contact_at });
  } catch (error) { sendInternalError(res, error); }
});

// ================= ESTADÍSTICAS LIGERAS =================
app.get('/api/pedidos/admin/stats/live', authenticateToken, requirePermission('Pedidos', 'ver'), async (req, res) => {
  try {
    if (!dbUrl) return res.json({ status: 'ok', stats: { inKitchen: 0, preparing: 0, ready: 0, todaySales: 0 } });
    
    // Obtener stats de hoy usando zona horaria de Colombia
    const { rows } = await pool.query(`
      SELECT status, total
      FROM pedidos_app_orders 
      WHERE DATE(created_at AT TIME ZONE 'America/Bogota') = DATE(NOW() AT TIME ZONE 'America/Bogota')
    `);
    
    let inKitchen = 0;
    let preparing = 0;
    let ready = 0;
    let todaySales = 0;
    
    for (const order of rows) {
      if (order.status === 'Nuevo') inKitchen++;
      else if (order.status === 'En preparación') preparing++;
      else if (order.status === 'Listo') ready++;
      else if (order.status === 'Entregado' || order.status === 'Completado') todaySales += Number(order.total || 0);
    }
    
    res.json({ status: 'ok', stats: { inKitchen, preparing, ready, todaySales } });
  } catch (error) {
    console.error('Error fetching live stats:', error);
    res.status(500).json({ error: 'Error al cargar estadísticas' });
  }
});

const ADMIN_ORDER_SELECT_SQL = `
      SELECT o.id, o.customer_name, o.customer_phone, o.address, o.barrio, o.delivery_type,
             o.payment_method, o.total, o.status, o.source, o.notes, o.cart_json,
             o.voucher_reference, o.created_at, o.updated_at, o.delivered_at,
             o.delivery_user_id, o.delivery_status, o.delivery_fee, o.delivery_reference,
             o.delivery_latitude, o.delivery_longitude, o.delivery_place_id,
             o.delivery_location_adjusted, o.delivery_apartment, o.delivery_tower, o.delivery_floor,
             o.change_required, o.delivery_accepted_at, o.picked_up_at, o.on_the_way_at,
             o.delivery_completed_at, o.delivery_distance_km, o.delivery_duration_seconds,
             o.tracking_sent_at, o.delivery_provider_type, o.external_delivery_company_id,
             o.external_driver_name, o.external_driver_phone, o.external_vehicle_id,
             o.external_delivery_cost, o.external_delivery_notes, o.external_eta_minutes,
             o.external_assigned_at, o.external_handed_off_at, o.external_delivery_confirmed_at,
             o.external_delivery_confirmed_by_name, o.external_delivery_confirmation_notes,
             o.external_provider_reference, o.version,
             o.crm_contact_id,
             crm.bsuid AS crm_bsuid,
             crm.username AS crm_username,
             TRIM(CONCAT(u.name, ' ', u.last_name)) AS delivery_driver_name,
             u.phone AS delivery_driver_phone,
             dc.name AS external_company_name,
             (COALESCE(o.delivery_fee, 0) - COALESCE(o.external_delivery_cost, 0)) AS logistics_margin
      FROM pedidos_app_orders o
      LEFT JOIN pedidos_app_crm_contacts crm ON crm.id = o.crm_contact_id
      LEFT JOIN pedidos_app_users u ON u.id = o.delivery_user_id
      LEFT JOIN pedidos_app_delivery_companies dc ON dc.id = o.external_delivery_company_id
`;

app.get('/api/pedidos/admin/orders', authenticateToken, requirePermission('Pedidos', 'ver'), async (req, res) => {
  try {
    if (!dbUrl) return res.json({ status: 'ok', orders: [] });
    const dateParam = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date.trim())
      ? req.query.date.trim()
      : null;
    const fromParam = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from.trim())
      ? req.query.from.trim()
      : null;
    const toParam = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to.trim())
      ? req.query.to.trim()
      : null;

    const whereClauses = [];
    const params = [];

    if (fromParam || toParam) {
      if (fromParam) {
        params.push(fromParam);
        whereClauses.push(`(o.created_at AT TIME ZONE 'America/Bogota')::date >= $${params.length}::date`);
      }
      if (toParam) {
        params.push(toParam);
        whereClauses.push(`(o.created_at AT TIME ZONE 'America/Bogota')::date <= $${params.length}::date`);
      }
    } else if (dateParam) {
      params.push(dateParam);
      whereClauses.push(`(o.created_at AT TIME ZONE 'America/Bogota')::date = $${params.length}::date`);
    }

    const hasDateFilter = whereClauses.length > 0;
    const defaultLimit = hasDateFilter ? 1000 : 300;
    const maxLimit = hasDateFilter ? 2000 : 500;
    const requestedLimit = Number.parseInt(req.query.limit, 10) || defaultLimit;
    const limit = Math.min(Math.max(requestedLimit, 1), maxLimit);
    params.push(limit);

    const whereSql = hasDateFilter ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const { rows } = await pool.query(`
      ${ADMIN_ORDER_SELECT_SQL}
      ${whereSql}
      ORDER BY o.created_at DESC
      LIMIT $${params.length}
    `, params);
    res.json({ status: 'ok', orders: rows });
  } catch (error) {
    console.error('Error fetching orders:', error);
    sendInternalError(res, error);
  }
});

app.post('/api/pedidos/admin/orders/:id/tracking-token', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Pedido inválido' });
    const { rows } = await pool.query(`
      SELECT id, status, delivery_status
      FROM pedidos_app_orders
      WHERE id = $1
    `, [orderId]);
    if (!rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
    if (isFinalOrder(rows[0])) return res.status(409).json({ error: 'El seguimiento de este pedido ya finalizó' });
    res.json({ status: 'ok', tracking_token: issueTrackingToken(orderId, JWT_SECRET) });
  } catch (error) {
    res.status(500).json({ error: 'No fue posible generar el enlace de seguimiento' });
  }
});


app.post('/api/pedidos/admin/orders/:id/notify-whatsapp', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Pedido inválido' });
    
    const { rows } = await pool.query(`
      SELECT o.*, c.normalized_phone, c.bsuid, c.display_name AS crm_name
      FROM pedidos_app_orders o
      LEFT JOIN pedidos_app_crm_contacts c ON c.id = o.crm_contact_id
      WHERE o.id = $1
    `, [orderId]);
    
    if (!rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
    const order = rows[0];

    const sendTo = order.customer_phone || order.normalized_phone || order.bsuid;
    if (!sendTo) {
      return res.status(400).json({ error: 'El pedido no tiene teléfono ni BSUID para notificar por WhatsApp.' });
    }

    const messageText = String(req.body.message || req.body.body || '').trim();
    if (!messageText) {
      return res.status(400).json({ error: 'El cuerpo del mensaje no puede estar vacío.' });
    }

    const isE164 = /^\+?\d{5,15}$/.test(String(sendTo).trim());

    await whatsappClient.sendText({ to: sendTo, body: messageText });
    await pool.query('UPDATE pedidos_app_orders SET tracking_sent_at = NOW() WHERE id = $1', [order.id]);

    res.json({ status: 'ok', sent_to: sendTo, is_bsuid: !isE164 });
  } catch (error) {
    console.error('Error notificando por WhatsApp:', error);
    sendInternalError(res, error);
  }
});
app.post('/api/pedidos/admin/orders/:id/tracking-sent', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Pedido inválido' });
    await pool.query('UPDATE pedidos_app_orders SET tracking_sent_at = NOW() WHERE id = $1', [orderId]);
    res.json({ status: 'ok' });
  } catch (error) {
    res.status(500).json({ error: 'Error interno' });
  }
});

// Actualizar estado de orden
app.put('/api/pedidos/admin/orders/:id', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (status) {
      if (!ORDER_STATUSES.has(status)) {
        return res.status(400).json({ status: 'error', error: 'Estado de pedido inválido' });
      }
      if (['Asignado externo', 'Entregado al operador externo'].includes(status)) {
        return res.status(400).json({
          status: 'error',
          error: 'Usa la acción de entrega externa para registrar empresa, costo y auditoría.',
        });
      }
      if (status === 'Cancelado') {
        try {
          const result = await deliveryOrderService.cancelOrder({
            orderId: Number(id),
            actor: req.user,
            idempotencyKey: req.headers['idempotency-key'] || req.body.operationId,
            reason: req.body.reason || 'Cancelado desde el panel administrativo',
          });
          if (result.order?.delivery_user_id) {
            deliveryRealtime.sendPush({
              userId: result.order.delivery_user_id,
              title: 'Pedido cancelado',
              body: `El pedido #${id} fue cancelado`,
              url: '/',
            }).catch((pushError) => console.error('Error enviando push de cancelación:', pushError));
          }
          return res.json({ status: 'ok', order: result.order, replayed: result.replayed });
        } catch (error) {
          if (isClientError(error)) {
            return res.status(error.statusCode).json({
              status: 'error',
              code: error.code || 'ORDER_CANCEL_FAILED',
              error: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            });
          }
          return sendInternalError(res, error, 'No fue posible cancelar el pedido', {
            component: 'orders-cancel',
            code: 'ORDER_CANCEL_FAILED',
          });
        }
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows: currentRows } = await client.query(
          'SELECT * FROM pedidos_app_orders WHERE id = $1 FOR UPDATE',
          [id]
        );
        if (!currentRows.length) {
          await client.query('ROLLBACK');
          return res.status(404).json({ status: 'error', error: 'Pedido no encontrado' });
        }

        const currentOrder = currentRows[0];
        const ownDelivery = String(currentOrder.delivery_type || '').toLowerCase() === 'domicilio'
          && !String(currentOrder.delivery_provider_type || 'own').startsWith('external_');
        
        const isAdmin = ['Admin', 'Administrador', 'Super Administrador', 'super_admin'].includes(req.user?.role || req.user?.role_name || '');

// Admin / manual dispatch: delivery app restriction bypassed for internal drivers
        if (req.body.version != null && Number(req.body.version) !== Number(currentOrder.version || 0)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            status: 'error', code: 'ORDER_VERSION_CONFLICT',
            error: 'El pedido cambió en otro dispositivo. Actualiza la información antes de continuar.',
            currentVersion: Number(currentOrder.version || 0),
          });
        }
        if (!canTransitionOrder(currentOrder.status, status)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            status: 'error',
            code: 'INVALID_ORDER_TRANSITION',
            error: `No se puede cambiar el pedido de ${currentOrder.status} a ${status}.`,
          });
        }
        const willBeFinal = FINAL_ORDER_STATUSES.has(status);
        if (currentOrder.status !== 'Cancelado' && status === 'Cancelado') {
          await releaseProductStock(client, currentOrder, req.user?.username);
        } else if (currentOrder.status === 'Cancelado' && status !== 'Cancelado') {
          const normalized = await normalizeOrderCart(client, currentOrder.cart_json, { activeOnly: false });
          // Note: When uncancelling, we use current costs, unless we implement complex historical snapshotting for canceled orders too.
          await reserveProductStock(client, normalized, currentOrder.id, req.user?.username);
        }

        const deliveryStatus = status === 'Cancelado'
          ? 'Cancelado'
          : willBeFinal
            ? 'Entregado'
            : status === 'En camino'
              ? 'En camino'
              : ['Cancelado', 'Entregado'].includes(currentOrder.delivery_status) ? 'Pendiente' : null;
        const { rows } = await client.query(
          `UPDATE pedidos_app_orders
           SET status = $1::varchar,
               updated_at = NOW(),
               completed_at = CASE WHEN $2::boolean THEN COALESCE(completed_at, NOW()) ELSE completed_at END,
               delivered_at = CASE WHEN $2::boolean THEN COALESCE(delivered_at, NOW()) ELSE NULL END,
               on_the_way_at = CASE WHEN $1::varchar = 'En camino' THEN COALESCE(on_the_way_at, NOW()) ELSE on_the_way_at END,
               delivery_status = COALESCE($4::varchar, delivery_status),
               delivery_completed_at = CASE WHEN $4::varchar = 'Entregado' THEN COALESCE(delivery_completed_at, NOW()) ELSE delivery_completed_at END,
               version = version + 1
           WHERE id = $3 RETURNING *`,
          [status, willBeFinal, id, deliveryStatus]
        );
        if (rows[0].delivery_user_id && ['Cancelado', 'Entregado'].includes(rows[0].delivery_status)) {
          await client.query(`
            UPDATE pedidos_app_delivery_profiles
            SET availability_status = 'Libre', updated_at = NOW()
            WHERE user_id = $1
          `, [rows[0].delivery_user_id]);
        }
        if (status === 'Cancelado' && String(rows[0].delivery_provider_type || '').startsWith('external_')) {
          await client.query(`
            INSERT INTO pedidos_app_delivery_events
              (order_id,event_type,provider_type,company_id,actor_user_id,actor_name,external_cost,notes)
            VALUES ($1,'cancelled',$2,$3,$4,$5,$6,'Entrega externa cancelada desde el ERP')
          `, [id, rows[0].delivery_provider_type, rows[0].external_delivery_company_id, req.user.id, req.user.username || null, rows[0].external_delivery_cost]);
        }
        await deliveryOrderService.appendDomainEvent(
          client,
          status === 'Listo' && String(rows[0].delivery_type || '').toLowerCase() === 'domicilio'
            ? 'order_available'
            : 'order_status_changed',
          'order',
          rows[0].id,
          {
            orderId: rows[0].id,
            orderStatus: rows[0].status,
            deliveryStatus: rows[0].delivery_status,
            version: Number(rows[0].version || 0),
          },
        );
        if (rows[0].crm_contact_id) {
          try {
            await client.query('SELECT pedidos_app_crm_refresh_contact($1::bigint)', [rows[0].crm_contact_id]);
          } catch (cErr) {
            console.error('Error refrescando contacto CRM:', cErr.message);
          }
        }
        await client.query('COMMIT');
        if (status === 'Cancelado' && rows[0].delivery_user_id) {
          deliveryRealtime.sendPush({
            userId: rows[0].delivery_user_id,
            title: 'Pedido cancelado',
            body: `El pedido #${id} fue cancelado`,
            url: '/',
          }).catch((pushError) => console.error('Error enviando push de cancelación:', pushError));
        } else if (rows[0].delivery_user_id) {
          deliveryRealtime.sendPush({
            userId: rows[0].delivery_user_id,
            title: `Pedido #${id} actualizado`,
            body: `El estado del pedido cambió a ${status}`,
            url: `/pedidos/${id}`,
          }).catch((pushError) => console.error('Error enviando push de estado:', pushError));
        } else if (status === 'Listo' && String(rows[0].delivery_type || '').toLowerCase() === 'domicilio') {
          deliveryRealtime.sendPush({
            title: 'Nuevo pedido disponible',
            body: `El pedido #${id} está listo para entregar`,
            url: '/',
          }).catch((pushError) => console.error('Error enviando push de pedido disponible:', pushError));
        }
        res.json({ status: 'ok', order: rows[0] });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } else {
      res.status(400).json({ status: 'error', error: 'No se enviaron datos para actualizar' });
    }
  } catch (error) {
    return sendInternalError(res, error, 'No fue posible actualizar el pedido.', { component: 'orders' });
  }
});

// Ajuste rápido contable y logístico (pago, comprobante, domicilio, repartidor/empresa y notas sin alterar inventario)
app.patch('/api/pedidos/admin/orders/:id/quick-adjust', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId < 1) {
      return res.status(400).json({ status: 'error', error: 'Identificador de pedido inválido' });
    }

    await client.query('BEGIN');
    const { rows: currentRows } = await client.query(
      'SELECT * FROM pedidos_app_orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (!currentRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', error: 'Pedido no encontrado' });
    }
    const current = currentRows[0];

    if (current.created_at && await isDateClosed(new Date(current.created_at))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ status: 'error', error: 'El período contable de este pedido ya fue cerrado.' });
    }

    // 1. Tipo de entrega y tarifa de domicilio (recalcula total conservando intacto el neto de productos)
    const netProducts = Math.max(0, Math.round(Number(current.total || 0) - Number(current.delivery_fee || 0)));
    let nextDeliveryType = current.delivery_type || 'domicilio';
    if (req.body.delivery_type !== undefined) {
      const rawDt = String(req.body.delivery_type || '').trim().toLowerCase();
      if (['domicilio', 'recoger', 'mostrador', 'presencial', 'mesa'].includes(rawDt)) {
        nextDeliveryType = rawDt === 'presencial' ? 'mostrador' : rawDt;
      }
    }
    const isDeliveryOrder = String(nextDeliveryType).toLowerCase() === 'domicilio';

    let nextDeliveryFee = isDeliveryOrder ? Math.max(0, Math.round(Number(current.delivery_fee || 0))) : 0;
    if (isDeliveryOrder && req.body.delivery_fee !== undefined && req.body.delivery_fee !== null && req.body.delivery_fee !== '') {
      const parsedFee = Number(req.body.delivery_fee);
      if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 500000) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', error: 'El valor del domicilio no es válido.' });
      }
      nextDeliveryFee = Math.round(parsedFee);
    }
    const nextTotal = netProducts + nextDeliveryFee;

    // 2. Método de pago, comprobante y cambio
    let nextPaymentMethod = current.payment_method || 'efectivo';
    if (req.body.payment_method !== undefined && String(req.body.payment_method).trim()) {
      const rawPm = String(req.body.payment_method).trim().toLowerCase();
      if (!['efectivo', 'transferencia', 'compartido', 'nequi', 'bancolombia', 'rappi'].includes(rawPm)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', error: 'Método de pago no permitido.' });
      }
      nextPaymentMethod = rawPm;
    }

    let nextVoucher = current.voucher_reference || '';
    if (req.body.voucher_reference !== undefined) {
      nextVoucher = String(req.body.voucher_reference || '').trim().slice(0, 120);
    }
    if (nextPaymentMethod === 'efectivo' && req.body.voucher_reference === undefined && String(current.payment_method || '').toLowerCase() !== 'efectivo') {
      // Si cambió de transferencia a efectivo y no envió comprobante, limpiar comprobante
      nextVoucher = '';
    }

    let nextChange = Number(current.change_required || 0);
    if (nextPaymentMethod !== 'efectivo') {
      nextChange = 0;
    } else if (req.body.cash_amount !== undefined && req.body.cash_amount !== null && req.body.cash_amount !== '') {
      const cashAmt = Math.round(Number(req.body.cash_amount) || 0);
      if (cashAmt > 0 && cashAmt < nextTotal) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          error: `El efectivo recibido ($${cashAmt.toLocaleString('es-CO')}) no cubre el total de $${nextTotal.toLocaleString('es-CO')}.`,
        });
      }
      nextChange = cashAmt > 0 ? Math.max(0, cashAmt - nextTotal) : 0;
    } else if (nextTotal !== Number(current.total || 0)) {
      nextChange = 0;
    }

    // 3. Notas generales y pago compartido en notas
    let nextNotes = req.body.notes !== undefined
      ? String(req.body.notes || '').trim().slice(0, 2000)
      : (current.notes || '');

    if (nextPaymentMethod === 'compartido' && (req.body.cash_split !== undefined || req.body.transfer_split !== undefined)) {
      const cSplit = Math.max(0, Math.round(Number(req.body.cash_split || 0)));
      const tSplit = Math.max(0, Math.round(Number(req.body.transfer_split || 0)));
      if (cSplit + tSplit !== nextTotal) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          error: `En pago compartido, Efectivo ($${cSplit.toLocaleString('es-CO')}) + Transferencia ($${tSplit.toLocaleString('es-CO')}) debe sumar exactamente $${nextTotal.toLocaleString('es-CO')}.`,
        });
      }
      const cleanBaseNotes = String(nextNotes || '').replace(/\(Pago Compartido:[^)]*\)/gi, '').trim();
      const splitTag = `(Pago Compartido: $${cSplit.toLocaleString('es-CO')} efectivo, $${tSplit.toLocaleString('es-CO')} transferencia)`;
      nextNotes = cleanBaseNotes ? `${cleanBaseNotes} ${splitTag}` : splitTag;
    } else if (nextPaymentMethod !== 'compartido' && String(current.payment_method || '').toLowerCase() === 'compartido') {
      nextNotes = String(nextNotes || '').replace(/\(Pago Compartido:[^)]*\)/gi, '').trim();
    }

    let nextExtNotes = req.body.external_delivery_notes !== undefined
      ? (String(req.body.external_delivery_notes || '').trim().slice(0, 3000) || null)
      : current.external_delivery_notes;

    // 4. Reasignación logística opcional (conserva el estado actual del pedido, incluso si ya está Entregado)
    let nextDeliveryUserId = current.delivery_user_id;
    let nextProviderType = current.delivery_provider_type;
    let nextExtCompanyId = current.external_delivery_company_id;
    let nextExtDriverId = current.external_driver_id;
    let nextExtDriverName = current.external_driver_name;
    let nextExtDriverPhone = current.external_driver_phone;
    let nextExtCost = Number(current.external_delivery_cost || 0);

    const logisticsMode = String(req.body.logistics_mode || 'unchanged').trim().toLowerCase();
    if (!isDeliveryOrder || logisticsMode === 'clear') {
      nextDeliveryUserId = null;
      nextProviderType = null;
      nextExtCompanyId = null;
      nextExtDriverId = null;
      nextExtDriverName = null;
      nextExtDriverPhone = null;
      nextExtCost = 0;
    } else if (logisticsMode === 'own' && req.body.delivery_user_id) {
      const drvId = Number(req.body.delivery_user_id);
      const { rows: drvRows } = await client.query('SELECT id FROM pedidos_app_users WHERE id = $1', [drvId]);
      if (!drvRows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Domiciliario no encontrado.' });
      }
      nextDeliveryUserId = drvId;
      nextProviderType = 'own';
      nextExtCompanyId = null;
      nextExtDriverId = null;
      nextExtDriverName = null;
      nextExtDriverPhone = null;
      nextExtCost = 0;
    } else if (logisticsMode === 'external' && req.body.external_delivery_company_id) {
      const compId = Number(req.body.external_delivery_company_id);
      const { rows: compRows } = await client.query('SELECT id, default_fee, integration_type FROM pedidos_app_delivery_companies WHERE id = $1', [compId]);
      if (!compRows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', error: 'Empresa externa no encontrada.' });
      }
      nextDeliveryUserId = null;
      nextProviderType = compRows[0].integration_type === 'api' ? 'external_api' : 'external_manual';
      nextExtCompanyId = compId;
      nextExtDriverId = req.body.external_driver_id ? Number(req.body.external_driver_id) : null;
      nextExtDriverName = req.body.external_driver_name !== undefined
        ? (String(req.body.external_driver_name || '').trim().slice(0, 160) || null)
        : nextExtDriverName;
      nextExtDriverPhone = req.body.external_driver_phone !== undefined
        ? (String(req.body.external_driver_phone || '').trim().slice(0, 30) || null)
        : nextExtDriverPhone;
      nextExtCost = req.body.external_delivery_cost !== undefined && req.body.external_delivery_cost !== ''
        ? Math.max(0, Math.round(Number(req.body.external_delivery_cost) || 0))
        : Math.max(0, Math.round(Number(compRows[0].default_fee || 0)));
    }

    await client.query(`
      UPDATE pedidos_app_orders
      SET delivery_type = $1,
          delivery_fee = $2,
          total = $3,
          payment_method = $4,
          voucher_reference = $5,
          change_required = $6,
          notes = $7,
          external_delivery_notes = $8,
          delivery_user_id = $9,
          delivery_provider_type = $10,
          external_delivery_company_id = $11,
          external_driver_id = $12,
          external_driver_name = $13,
          external_driver_phone = $14,
          external_delivery_cost = $15,
          version = COALESCE(version, 0) + 1,
          updated_at = NOW()
      WHERE id = $16
    `, [
      nextDeliveryType,
      nextDeliveryFee,
      nextTotal,
      nextPaymentMethod,
      nextVoucher || null,
      nextChange,
      nextNotes || null,
      nextExtNotes,
      nextDeliveryUserId,
      nextProviderType,
      nextExtCompanyId,
      nextExtDriverId,
      nextExtDriverName,
      nextExtDriverPhone,
      nextExtCost,
      orderId,
    ]);

    await client.query(`
      INSERT INTO pedidos_app_audit_logs
        (user_id, username_attempted, module, action, details, request_data)
      VALUES ($1, $2, 'Pedidos', 'Ajuste rápido de pedido', $3, $4::jsonb)
    `, [
      req.user?.id || null,
      req.user?.username || null,
      `Ajuste rápido en pedido #${orderId}`,
      JSON.stringify({
        orderId,
        previous: {
          payment_method: current.payment_method,
          voucher_reference: current.voucher_reference,
          delivery_fee: current.delivery_fee,
          total: current.total,
          delivery_user_id: current.delivery_user_id,
          external_delivery_company_id: current.external_delivery_company_id,
        },
        next: {
          payment_method: nextPaymentMethod,
          voucher_reference: nextVoucher,
          delivery_fee: nextDeliveryFee,
          total: nextTotal,
          delivery_user_id: nextDeliveryUserId,
          external_delivery_company_id: nextExtCompanyId,
        },
      }),
    ]);

    await deliveryOrderService.appendDomainEvent(client, 'order_updated', 'order', orderId, {
      orderId,
      orderStatus: current.status,
      deliveryStatus: current.delivery_status,
    });

    if (current.crm_contact_id) {
      await client.query('SAVEPOINT crm_quick_refresh');
      try {
        await client.query('SELECT pedidos_app_crm_refresh_contact($1::bigint)', [current.crm_contact_id]);
      } catch (_) {
        await client.query('ROLLBACK TO SAVEPOINT crm_quick_refresh');
      }
    }

    const { rows: enrichedRows } = await client.query(
      `${ADMIN_ORDER_SELECT_SQL} WHERE o.id = $1`,
      [orderId]
    );
    await client.query('COMMIT');

    return res.json({ status: 'ok', order: enrichedRows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible guardar el ajuste rápido del pedido.', { component: 'orders-quick-adjust' });
  } finally {
    client.release();
  }
});

// Editar pedido completo (carrito, total, cliente)
app.put('/api/pedidos/admin/orders/:id/edit', authenticateToken, requirePermission('Pedidos', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { cart, customer } = req.body;
    if (!customer || typeof customer !== 'object') {
      return res.status(400).json({ status: 'error', error: 'Los datos del cliente son obligatorios' });
    }
    await client.query('BEGIN');
    const { rows: currentRows } = await client.query('SELECT * FROM pedidos_app_orders WHERE id=$1 FOR UPDATE', [id]);
    if (!currentRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    const currentOrder = currentRows[0];
    const normalized = await normalizeOrderCart(client, cart, { activeOnly: false });
    const cartStr = JSON.stringify(normalized.cart);
    const customDateStr = (customer && customer.created_at) || req.body.created_at;
    const customDate = parseColombiaTimestamp(customDateStr);

    if (customDate && await isDateClosed(customDate)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'El período contable para esta fecha ya está cerrado.' });
    }

    let formattedPhone = customer.phone ? customer.phone.replace(/\D/g, '') : '';
    if (formattedPhone.length === 10) {
      formattedPhone = '57' + formattedPhone;
    } else if (formattedPhone.length > 10 && !formattedPhone.startsWith('57')) {
      formattedPhone = '57' + formattedPhone;
    }

    const deliveryLocation = normalizeDeliveryLocation(customer);
    const rawDt = String(customer.deliveryType || currentOrder.delivery_type || 'domicilio').toLowerCase().trim();
    const normalizedDeliveryType = (rawDt === 'tienda' || rawDt === 'recoger') ? 'recoger' : (rawDt === 'presencial' || rawDt === 'mostrador') ? 'presencial' : 'domicilio';
    const isDelivery = normalizedDeliveryType === 'domicilio';
    const settingsResult = await client.query('SELECT COALESCE(delivery_cost, 0)::integer AS delivery_cost FROM pedidos_app_settings WHERE id = 1');
    const defaultDeliveryCost = Math.max(0, Number(settingsResult.rows[0]?.delivery_cost || 0));
    const explicitFeeRaw = req.body.delivery_fee ?? customer.delivery_fee ?? customer.deliveryFee;
    const hasExplicitFee = explicitFeeRaw !== undefined && explicitFeeRaw !== null && explicitFeeRaw !== '' && Number.isFinite(Number(explicitFeeRaw));
    const existingDeliveryFee = String(currentOrder.delivery_type || '').toLowerCase().trim() === 'domicilio' && Number(currentOrder.delivery_fee) > 0
      ? Math.round(Number(currentOrder.delivery_fee))
      : defaultDeliveryCost;
    const deliveryFee = isDelivery
      ? (hasExplicitFee ? Math.max(0, Math.round(Number(explicitFeeRaw))) : existingDeliveryFee)
      : 0;

    // Validación autoritativa y cálculo seguro de cupones / descuentos (edición administrativa)
    const rawCouponCode = String(req.body.coupon_code || customer.coupon_code || '').trim().toUpperCase();
    const customerAccountId = currentOrder.customer_account_id || null;
    const requestedDiscount = Math.max(0, Number(req.body.discount || customer.discount || 0));
    let validatedDiscount = 0;
    let appliedCoupon = null;
    let appliedCouponRecord = null;

    if (rawCouponCode) {
      try {
        const { rows: cpnRows } = await client.query(
          `SELECT * FROM appmobile_coupons 
           WHERE UPPER(code) = $1 AND is_active = true 
             AND (expires_at IS NULL OR expires_at > NOW())
           LIMIT 1`,
          [rawCouponCode]
        );

        if (cpnRows.length > 0) {
          const cpn = cpnRows[0];
          // Validar redención previa por este usuario (teléfono o ID de cuenta verificado)
          const redRes = await client.query(
            `SELECT COUNT(*)::int AS count 
             FROM appmobile_coupon_redemptions 
             WHERE (coupon_id = $1 OR UPPER(coupon_code) = $2)
               AND (customer_phone = $3 OR ($4::int IS NOT NULL AND customer_account_id = $4::int))`,
            [cpn.id, rawCouponCode, formattedPhone, customerAccountId]
          );
          const usedCount = redRes.rows[0]?.count || 0;
          if (usedCount >= (cpn.max_uses_per_customer || 1)) {
            return res.status(400).json({
              status: 'error',
              error: `El cupón ${rawCouponCode} ya ha sido utilizado por este usuario.`
            });
          }

          if (cpn.min_order_total > 0 && normalized.total < cpn.min_order_total) {
            return res.status(400).json({
              status: 'error',
              error: `El cupón ${rawCouponCode} requiere un pedido mínimo de $${Number(cpn.min_order_total).toLocaleString('es-CO')}.`
            });
          }

          if (cpn.discount_type === 'free_delivery') {
            if (isDelivery) {
              validatedDiscount = deliveryFee;
              appliedCoupon = cpn.code;
              appliedCouponRecord = cpn;
            }
          } else if (cpn.discount_type === 'percentage') {
            const pct = Math.min(100, Math.max(0, Number(cpn.discount_value || 0)));
            validatedDiscount = Math.min(normalized.total, Math.round(normalized.total * (pct / 100)));
            appliedCoupon = cpn.code;
            appliedCouponRecord = cpn;
          } else if (cpn.discount_type === 'fixed') {
            const val = Math.max(0, Number(cpn.discount_value || 0));
            validatedDiscount = Math.min(normalized.total, Math.round(val));
            appliedCoupon = cpn.code;
            appliedCouponRecord = cpn;
          }
        }
      } catch (cpnErr) {
        console.error('Error validando cupón configurable:', cpnErr.message);
      }

      // Fallback a promociones y cupones legacy si no existía en appmobile_coupons
      if (!appliedCoupon) {
        if (rawCouponCode === 'DOMIAPP' || rawCouponCode === 'APPGRATIS' || rawCouponCode === 'BIENVENIDA' || rawCouponCode === 'PUNTOSDOMI' || rawCouponCode === 'DISTRICVIP') {
          if (isDelivery) {
            validatedDiscount = deliveryFee;
            appliedCoupon = rawCouponCode;
          }
        } else if (rawCouponCode === 'PRIMERPEDIDO') {
          validatedDiscount = Math.min(normalized.total, Math.round(normalized.total * 0.10));
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'BURGER4K') {
          validatedDiscount = Math.min(normalized.total, 4000);
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'SUPER10K') {
          validatedDiscount = Math.min(normalized.total, 10000);
          appliedCoupon = rawCouponCode;
        } else if (rawCouponCode === 'FIESTA15K') {
          validatedDiscount = Math.min(normalized.total, 15000);
          appliedCoupon = rawCouponCode;
        } else {
          try {
            const { rows: campRows } = await client.query(
              `SELECT coupon_code FROM pedidos_app_campaigns 
               WHERE UPPER(coupon_code) = $1 AND is_active = true 
               LIMIT 1`,
              [rawCouponCode]
            );
            if (campRows.length > 0) {
              appliedCoupon = rawCouponCode;
              validatedDiscount = Math.min(normalized.total, requestedDiscount);
            }
          } catch (_) {}
        }
      }
    } else if (requestedDiscount > 0) {
      validatedDiscount = Math.min(normalized.total + deliveryFee, requestedDiscount);
    }

    const orderTotal = normalized.total + deliveryFee - Math.min(normalized.total + deliveryFee, validatedDiscount);

    const rawPaymentMethod = customer.paymentMethod || customer.payment_method || req.body.payment_method || currentOrder.payment_method;
    let resolvedCashSplit = customer.cash_split !== undefined ? customer.cash_split : (customer.cashSplit !== undefined ? customer.cashSplit : req.body.cash_split);
    let resolvedTransferSplit = customer.transfer_split !== undefined ? customer.transfer_split : (customer.transferSplit !== undefined ? customer.transferSplit : req.body.transfer_split);

    if ((resolvedCashSplit === undefined || resolvedTransferSplit === undefined) && typeof (customer.notes || req.body.notes) === 'string') {
      const notesStr = customer.notes || req.body.notes;
      const match = notesStr.match(/Pago Compartido:\s*\$([0-9.,]+)\s*efectivo,\s*\$([0-9.,]+)\s*transferencia/i);
      if (match) {
        if (resolvedCashSplit === undefined) resolvedCashSplit = match[1].replace(/\./g, '').replace(/,/g, '');
        if (resolvedTransferSplit === undefined) resolvedTransferSplit = match[2].replace(/\./g, '').replace(/,/g, '');
      }
    }

    const paymentCheck = validateOrderPayment({
      paymentMethod: rawPaymentMethod,
      cashAmount: customer.cashAmount !== undefined ? customer.cashAmount : req.body.cashAmount,
      cashSplit: resolvedCashSplit,
      transferSplit: resolvedTransferSplit,
      orderTotal
    });

    if (!paymentCheck.isValid) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', error: paymentCheck.error });
    }

    const targetCrmContactId = (customer && customer.crm_contact_id !== undefined)
      ? (customer.crm_contact_id ? Number(customer.crm_contact_id) : null)
      : (req.body.crm_contact_id !== undefined ? (req.body.crm_contact_id ? Number(req.body.crm_contact_id) : null) : currentOrder.crm_contact_id);

    const { rows } = await client.query(
      `UPDATE pedidos_app_orders 
       SET cart_json = $1, total = $2, customer_name = $3, customer_phone = $4, address = $5,
           delivery_type = $6, payment_method = $7, barrio = $8, source = $9,
           created_at = COALESCE($10, created_at), notes = COALESCE($12, notes),
           voucher_reference = $13,
           delivery_reference = $14, delivery_latitude = $15, delivery_longitude = $16,
           delivery_place_id = $17, delivery_location_adjusted = $18,
           delivery_apartment = $19, delivery_tower = $20, delivery_floor = $21,
           delivery_fee = $22,
           crm_contact_id = $23,
           change_required = $24,
           updated_at = NOW()
       WHERE id = $11 RETURNING *`,
      [
        cartStr, orderTotal, customer.name, formattedPhone, customer.address,
        normalizedDeliveryType, paymentCheck.method, customer.barrio || '',
        (() => {
          let src = req.body.source || customer.source || currentOrder.source || 'Web';
          if (src === 'WhatsApp CRM' || String(src).toLowerCase().includes('whatsapp')) return 'WhatsApp';
          const s = String(src).toLowerCase().trim();
          if (s === 'app' || s === 'mobile' || s.startsWith('app') || s.includes('movil') || s.includes('móvil')) return 'APP';
          if (s === 'mostrador' || s === 'presencial') return 'Mostrador';
          if (s.includes('tel') || s === 'telefono') return 'Teléfono';
          if (s === 'web') return 'Web';
          return src;
        })(), customDate, id, customer.notes || '',
        customer.voucher_reference || '',
        isDelivery ? String(customer.reference || customer.deliveryReference || '').trim().slice(0, 500) || null : null,
        isDelivery ? deliveryLocation.latitude : null,
        isDelivery ? deliveryLocation.longitude : null,
        isDelivery ? String(customer.placeId || customer.googlePlaceId || '').trim().slice(0, 255) || null : null,
        isDelivery && customer.locationAdjusted === true,
        isDelivery ? String(customer.apartment || '').trim().slice(0, 50) || null : null,
        isDelivery ? String(customer.tower || '').trim().slice(0, 50) || null : null,
        isDelivery ? String(customer.floor || '').trim().slice(0, 30) || null : null,
        deliveryFee,
        targetCrmContactId,
        (() => {
          if (paymentCheck.method !== 'efectivo') return null;
          const rawCashAmt = customer.cashAmount ?? customer.cash_amount ?? req.body.cashAmount ?? req.body.cash_amount;
          const parsedCash = parseCopCashAmount(rawCashAmt);
          if (Number.isFinite(parsedCash) && parsedCash >= orderTotal) {
            return Math.round(parsedCash - orderTotal);
          }
          return null;
        })(),
      ]
    );
    if (currentOrder.status !== 'Cancelado') {
      await applyOrderEditInventoryDelta(client, currentOrder, normalized, id, req.user?.username);
    }
    await client.query('COMMIT');
    res.json({ status: 'ok', order: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible editar el pedido.', { component: 'orders-edit' });
  } finally { client.release(); }
});

// Eliminar orden
app.delete('/api/pedidos/admin/orders/:id', authenticateToken, requirePermission('Pedidos', 'eliminar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM pedidos_app_orders WHERE id=$1 FOR UPDATE', [id]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    if (rows[0].status !== 'Cancelado') await releaseProductStock(client, rows[0], req.user?.username);
    await client.query('DELETE FROM pedidos_app_orders WHERE id = $1', [id]);
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error deleting order:', error);
    sendInternalError(res, error);
  } finally { client.release(); }
});

// ================= PRODUCTOS =================
function resolveProductDiscountFields(body = {}) {
  const wantDiscount = Boolean(body.has_discount);
  const allowedTypes = new Set(['percentage', 'amount', 'fixed_price']);
  const discountType = allowedTypes.has(String(body.discount_type || '').trim())
    ? String(body.discount_type).trim()
    : 'percentage';
  const rawPrice = Math.max(0, Math.round(Number(body.price) || 0));
  const rawOriginal = body.original_price !== undefined && body.original_price !== null && body.original_price !== ''
    ? Math.max(0, Math.round(Number(body.original_price) || 0))
    : rawPrice;
  const rawVal = Math.max(0, Number(body.discount_value) || 0);

  if (!wantDiscount || rawOriginal <= 0) {
    return {
      price: rawPrice,
      has_discount: false,
      original_price: null,
      discount_type: 'percentage',
      discount_value: 0,
    };
  }

  let finalPrice = rawOriginal;
  let cleanDiscountValue = rawVal;
  if (discountType === 'percentage') {
    const pct = Math.min(99, Math.max(0, rawVal));
    cleanDiscountValue = Math.round(pct * 100) / 100;
    finalPrice = Math.max(0, Math.round(rawOriginal * (1 - cleanDiscountValue / 100)));
  } else if (discountType === 'amount') {
    const amt = Math.min(rawOriginal, Math.round(rawVal));
    cleanDiscountValue = amt;
    finalPrice = Math.max(0, rawOriginal - amt);
  } else if (discountType === 'fixed_price') {
    const fp = rawVal > 0 ? Math.round(rawVal) : rawPrice;
    cleanDiscountValue = fp;
    finalPrice = Math.max(0, fp);
  }

  if (finalPrice >= rawOriginal) {
    return {
      price: rawOriginal,
      has_discount: false,
      original_price: null,
      discount_type: discountType,
      discount_value: 0,
    };
  }

  return {
    price: finalPrice,
    has_discount: true,
    original_price: rawOriginal,
    discount_type: discountType,
    discount_value: cleanDiscountValue,
  };
}

// Obtener todos los productos admin
app.get('/api/pedidos/admin/products', authenticateToken, requirePermission('Productos', 'ver'), async (req, res) => {
  try {
    if (!dbUrl) return res.json({ status: 'ok', products: [] });
    const { rows } = await pool.query(`
      SELECT id, title, description, price, category, status, is_active, is_featured,
             has_discount, original_price, discount_type, discount_value,
             stock, barcode, track_stock, low_stock_threshold, inventory_unit, inventory_unit_cost,
             rating_sum, rating_count, created_at, updated_at, sort_order, adicionales_ids, units_count, image IS NOT NULL AS has_image
      FROM pedidos_app_products ORDER BY sort_order ASC, id DESC
    `);
    res.json({ status: 'ok', products: rows.map((product) => productForResponse(req, product)) });
  } catch (error) {
    console.error('Error fetching products:', error);
    sendInternalError(res, error);
  }
});

// Reordenar productos
app.put('/api/pedidos/admin/products/reorder', authenticateToken, requirePermission('Productos', 'editar'), async (req, res) => {
  try {
    const { orderedIds } = req.body;
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: 'orderedIds debe ser un array con IDs de productos' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < orderedIds.length; i++) {
        await client.query(
          'UPDATE pedidos_app_products SET sort_order = $1 WHERE id::text = $2',
          [i + 1, String(orderedIds[i])]
        );
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
    invalidateInitCache();
    res.json({ status: 'ok', message: 'Productos reordenados exitosamente' });
  } catch (error) {
    console.error('Error reordering products:', error);
    sendInternalError(res, error);
  }
});

// Crear producto
app.post('/api/pedidos/admin/products', authenticateToken, requirePermission('Productos', 'crear'), async (req, res) => {
  try {
    const { title, description, price, category, image, status, is_featured, stock,
      barcode, track_stock, low_stock_threshold, inventory_unit, inventory_unit_cost, adicionales_ids, units_count } = req.body;
    if (!title?.trim() || !Number.isFinite(Number(price)) || Number(price) < 0) {
      return res.status(400).json({ error: 'Nombre y precio válido son obligatorios' });
    }
    const pricing = resolveProductDiscountFields(req.body);
    const safeUnits = Math.max(0, parseInt(units_count, 10) || 1);
    const safeImage = await optimizeImageBuffer(image);
    const { rows } = await pool.query(
      `INSERT INTO pedidos_app_products
       (title, description, price, category, image, status, is_featured, stock, barcode,
        track_stock, low_stock_threshold, inventory_unit, inventory_unit_cost, adicionales_ids, units_count,
        has_discount, original_price, discount_type, discount_value, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
               COALESCE((SELECT MAX(sort_order) FROM pedidos_app_products WHERE category = $4), 0) + 1) RETURNING *`,
      [title.trim(), description, pricing.price, category, safeImage, status || 'Activo', Boolean(is_featured),
        Number(stock) || 0, barcode?.trim() || null, Boolean(track_stock), Number(low_stock_threshold) || 5,
        inventory_unit || 'unidad', Number(inventory_unit_cost) || 0, Array.isArray(adicionales_ids) ? adicionales_ids : [],
        safeUnits, pricing.has_discount, pricing.original_price, pricing.discount_type, pricing.discount_value]
    );
    invalidateInitCache();
    res.status(201).json({ status: 'ok', product: productForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image) }) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ status: 'error', error: 'El código de barras ya está asignado' });
    return sendInternalError(res, error, 'No fue posible crear el producto.', { component: 'products' });
  }
});

// Actualizar producto
app.put('/api/pedidos/admin/products/:id', authenticateToken, requirePermission('Productos', 'editar'), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, category, image, status, is_featured, stock,
      barcode, track_stock, low_stock_threshold, inventory_unit, inventory_unit_cost, adicionales_ids, units_count } = req.body;
    const pricing = resolveProductDiscountFields(req.body);
    const keepStoredImage = isManagedMediaUrl(image, 'products', id);
    const safeAdicionales = Array.isArray(adicionales_ids) ? adicionales_ids : [];
    const safeUnits = Math.max(0, parseInt(units_count, 10) || 1);
    const safeImage = keepStoredImage ? null : await optimizeImageBuffer(image);
    const { rows } = keepStoredImage
      ? await pool.query(
        `UPDATE pedidos_app_products
         SET title=$1, description=$2, price=$3, category=$4, status=$5,
             is_featured=$6, stock=$7, barcode=$8, track_stock=$9,
             low_stock_threshold=$10, inventory_unit=$11, inventory_unit_cost=$12, adicionales_ids=$13, units_count=$14,
             has_discount=$15, original_price=$16, discount_type=$17, discount_value=$18, updated_at=NOW()
         WHERE id::text=$19 RETURNING *`,
        [title, description, pricing.price, category, status, is_featured, Number(stock) || 0,
          barcode?.trim() || null, Boolean(track_stock), Number(low_stock_threshold) || 5,
          inventory_unit || 'unidad', Number(inventory_unit_cost) || 0, safeAdicionales, safeUnits,
          pricing.has_discount, pricing.original_price, pricing.discount_type, pricing.discount_value, id]
      )
      : await pool.query(
        `UPDATE pedidos_app_products
         SET title=$1, description=$2, price=$3, category=$4, image=$5, status=$6,
             is_featured=$7, stock=$8, barcode=$9, track_stock=$10,
             low_stock_threshold=$11, inventory_unit=$12, inventory_unit_cost=$13, adicionales_ids=$14, units_count=$15,
             has_discount=$16, original_price=$17, discount_type=$18, discount_value=$19, updated_at=NOW()
         WHERE id::text=$20 RETURNING *`,
        [title, description, pricing.price, category, safeImage, status, is_featured, Number(stock) || 0,
          barcode?.trim() || null, Boolean(track_stock), Number(low_stock_threshold) || 5,
          inventory_unit || 'unidad', Number(inventory_unit_cost) || 0, safeAdicionales, safeUnits,
          pricing.has_discount, pricing.original_price, pricing.discount_type, pricing.discount_value, id]
      );
    if (!rows.length) return res.status(404).json({ status: 'error', error: 'Producto no encontrado' });
    invalidateInitCache();
    res.json({ status: 'ok', product: productForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image) }) });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ status: 'error', error: 'El código de barras ya está asignado' });
    return sendInternalError(res, error, 'No fue posible actualizar el producto.', { component: 'products' });
  }
});

// Eliminar producto
app.delete('/api/pedidos/admin/products/:id', authenticateToken, requirePermission('Productos', 'eliminar'), async (req, res) => {
  try {
    const { id } = req.params;

    // Guard: Impedir eliminación si el producto es componente de algún combo activo
    const { rows: comboRefs } = await pool.query(
      `SELECT p.title FROM pedidos_app_combo_components cc
       JOIN pedidos_app_products p ON p.id = cc.combo_product_id
       WHERE cc.component_product_id::text = $1`,
      [id]
    );
    if (comboRefs.length > 0) {
      const comboNames = comboRefs.map((c) => c.title).join(', ');
      return res.status(400).json({
        status: 'error',
        error: `No se puede eliminar el producto porque es componente de las recetas: ${comboNames}. Retírelo primero de dichas recetas.`,
      });
    }

    await pool.query('DELETE FROM pedidos_app_products WHERE id::text = $1', [id]);
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Error deleting product:', error);
    sendInternalError(res, error);
  }
});

const barcodeLookupCache = new Map();
app.get('/api/pedidos/admin/products/lookup-barcode/:code', authenticateToken, requirePermission('Productos', 'ver'), inventoryLookupLimiter, async (req, res) => {
  const code = String(req.params.code || '').replace(/\D/g, '');
  if (!/^\d{8,14}$/.test(code)) return res.status(400).json({ error: 'El código debe contener entre 8 y 14 dígitos' });
  const cached = barcodeLookupCache.get(code);
  if (cached && cached.expiresAt > Date.now()) return res.json({ status: 'ok', source: 'cache', product: cached.product });
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const response = await fetch(`https://world.openfoodfacts.org/api/v3/product/${code}?fields=code,product_name,brands,quantity,image_front_url,categories`, {
      headers: { 'User-Agent': process.env.OPEN_FOOD_FACTS_USER_AGENT || 'DistritoBG/1.0 (inventario; contacto@distritobg.app)' },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!response.ok) return res.status(response.status === 404 ? 404 : 502).json({ error: 'Producto no encontrado en Open Food Facts' });
    const data = await response.json();
    const source = data.product || data;
    const product = {
      barcode: code,
      title: source.product_name || '',
      brand: source.brands || '',
      quantity: source.quantity || '',
      image: source.image_front_url || '',
      category: String(source.categories || '').split(',')[0].trim(),
    };
    barcodeLookupCache.set(code, { product, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
    res.json({ status: 'ok', source: 'open-food-facts', product, advisory: true });
  } catch (error) {
    res.status(502).json({ error: error.name === 'AbortError' ? 'La consulta externa tardó demasiado' : 'No fue posible consultar el código de barras' });
  }
});

app.get('/api/pedidos/admin/product-stock', authenticateToken, requirePermission('Inventario', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, category, status, stock, barcode, track_stock, low_stock_threshold,
             inventory_unit, inventory_unit_cost, average_cost, updated_at
      FROM pedidos_app_products
      ORDER BY (track_stock AND COALESCE(stock, 0) <= low_stock_threshold) DESC, title
    `);
    res.json({ status: 'ok', data: rows });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/product-stock/:id/movements', authenticateToken, requirePermission('Inventario', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const movementType = String(req.body.movement_type || '').toUpperCase();
    const quantity = Number(req.body.quantity);
    if (!['ENTRADA', 'SALIDA', 'AJUSTE'].includes(movementType) || !Number.isInteger(quantity) || quantity < 0) {
      return res.status(400).json({ error: 'Movimiento o cantidad inválida' });
    }
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT id, stock FROM pedidos_app_products WHERE id::text=$1 FOR UPDATE', [req.params.id]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Producto no encontrado' });
    }
    const current = Number(rows[0].stock) || 0;
    const next = movementType === 'AJUSTE' ? quantity : movementType === 'ENTRADA' ? current + quantity : current - quantity;
    if (next < 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'La salida supera las existencias disponibles' });
    }
    await client.query(`
      UPDATE pedidos_app_products SET stock=$1, track_stock=TRUE, updated_at=NOW() WHERE id=$2
    `, [next, rows[0].id]);
    await client.query(`
      INSERT INTO pedidos_app_product_stock_movements
        (product_id, movement_type, quantity, balance_after, reason, created_by)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [rows[0].id, movementType, next - current, next, String(req.body.reason || '').slice(0, 500), req.user.username]);
    await client.query('COMMIT');
    res.json({ status: 'ok', stock: next });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible ajustar el inventario del producto.', { component: 'product-stock' });
  } finally { client.release(); }
});

app.patch('/api/pedidos/admin/product-stock/:id', authenticateToken, requirePermission('Inventario', 'editar'), async (req, res) => {
  try {
    const { barcode, track_stock, low_stock_threshold, inventory_unit, inventory_unit_cost, average_cost } = req.body;
    const threshold = Number(low_stock_threshold);
    const unitCost = Number(inventory_unit_cost);
    if (!Number.isInteger(threshold) || threshold < 0 || !Number.isFinite(unitCost) || unitCost < 0) {
      return res.status(400).json({ error: 'Umbral o costo inválido' });
    }
    const { rows } = await pool.query(`
      UPDATE pedidos_app_products
      SET barcode=$1, track_stock=$2, low_stock_threshold=$3,
          inventory_unit=$4, inventory_unit_cost=$5,
          average_cost=COALESCE($7, average_cost), updated_at=NOW()
      WHERE id::text=$6 RETURNING id, stock, average_cost
    `, [String(barcode || '').trim() || null, Boolean(track_stock), threshold, String(inventory_unit || 'unidad').slice(0, 30), Math.round(unitCost), req.params.id, Number.isFinite(Number(average_cost)) ? Number(average_cost) : null]);
    if (!rows.length) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ status: 'ok', data: rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'El código de barras ya está asignado a otro producto' });
    return sendInternalError(res, error, 'No fue posible actualizar la configuración de inventario del producto.', { component: 'products' });
  }
});

// ================= CONFIGURACION =================
const SETTINGS_FIELDS = new Set([
  'whatsapp_number', 'nequi_number', 'bancolombia_number', 'restaurant_name',
  'description', 'phone', 'email', 'address', 'schedule', 'logo', 'prep_time',
  'min_order', 'delivery_cost', 'max_distance', 'delivery_schedule',
  'default_order_type', 'payment_efectivo', 'payment_nequi', 'payment_daviplata',
  'payment_tarjeta', 'payment_transferencia', 'payment_pse', 'instagram',
  'facebook', 'tiktok', 'welcome_message', 'currency', 'timezone', 'language',
  'date_format', 'time_format', 'web_primary_color', 'web_background_color',
  'web_surface_color', 'web_text_color', 'admin_primary_color', 'admin_background_color',
  'admin_surface_color', 'admin_text_color', 'store_latitude', 'store_longitude',
  'kitchen_address', 'kitchen_place_id', 'delivery_completion_radius_meters',
  'notification_voice', 'notification_language', 'web_logo', 'web_page_title',
  'web_hero_title', 'web_hero_subtitle', 'web_font_family', 'web_card_style',
  'admin_logo', 'admin_page_title', 'admin_sidebar_title', 'admin_font_family',
  'admin_density', 'delivery_logo', 'delivery_page_title', 'delivery_heading',
  'delivery_subtitle', 'delivery_font_family', 'delivery_card_style',
  'delivery_primary_color', 'delivery_background_color', 'delivery_surface_color',
  'delivery_text_color', 'gps_delivery_interval_seconds', 'gps_free_interval_seconds',
  'presence_heartbeat_interval_seconds', 'presence_timeout_seconds',
  'gps_max_age_seconds', 'gps_max_accuracy_meters', 'offline_location_queue_limit'
  , 'default_max_driver_capacity', 'sse_reconnect_initial_ms', 'sse_reconnect_max_ms',
  'crm_inactive_days', 'crm_frequent_orders', 'crm_vip_orders', 'crm_vip_spend',
  'crm_attribution_days', 'crm_campaign_frequency_days', 'crm_campaign_start_time',
  'crm_campaign_end_time',
  'printer_mode', 'printer_primary_name', 'printer_secondary_name',
  'printer_paper_width', 'print_agent_id', 'print_job_expiry_minutes',
  'app_logo', 'app_name', 'app_page_title', 'app_hero_title', 'app_hero_subtitle',
  'app_primary_color', 'app_background_color', 'app_surface_color', 'app_text_color',
  'app_font_family', 'app_card_style', 'app_is_active', 'app_banner_interval', 'app_maintenance_message',
  'app_min_order', 'app_delivery_cost', 'app_min_version', 'app_current_version',
  'app_download_url', 'app_support_phone', 'app_show_chef_3d', 'app_welcome_discount_enabled',
  'app_welcome_discount_text', 'app_allow_cash', 'app_allow_nequi', 'app_allow_transfer'
]);

const COLOR_SETTING_FIELDS = new Set([...SETTINGS_FIELDS].filter((key) => key.endsWith('_color')));

app.get('/api/pedidos/admin/app/metrics', authenticateToken, requirePermission('Dashboard', 'ver'), async (req, res) => {
  try {
    const metricsRes = await pool.query(`
      SELECT 
        COUNT(*) as total_orders,
        COALESCE(SUM(total - COALESCE(delivery_fee, 0)), 0) as total_revenue,
        COUNT(DISTINCT customer_phone) as total_customers,
        COUNT(CASE WHEN status != 'Cancelado' AND status != 'Pendiente Pago' THEN 1 END) as completed_orders
      FROM pedidos_app_orders
      WHERE source = 'APP' OR source ILIKE '%mobile%'
    `);

    const recentRes = await pool.query(`
      SELECT id, customer_name, customer_phone, total, delivery_fee, status, created_at, payment_method
      FROM pedidos_app_orders
      WHERE source = 'APP' OR source ILIKE '%mobile%'
      ORDER BY created_at DESC
      LIMIT 5
    `);

    res.json({
      status: 'ok',
      metrics: metricsRes.rows[0],
      recent_orders: recentRes.rows
    });
  } catch (error) {
    console.error('Error fetching app metrics:', error);
    sendInternalError(res, error);
  }
});

app.get('/api/pedidos/admin/settings', authenticateToken, requirePermission('Configuracion', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pedidos_app_settings WHERE id = 1');
    if (rows.length === 0) {
      await pool.query('INSERT INTO pedidos_app_settings (id) VALUES (1)');
      const { rows: newRows } = await pool.query('SELECT * FROM pedidos_app_settings WHERE id = 1');
      return res.json({ status: 'ok', settings: settingsForResponse(req, newRows[0]) });
    }
    res.json({ status: 'ok', settings: settingsForResponse(req, rows[0]) });
  } catch (error) {
    console.error('Error fetching settings:', error);
    sendInternalError(res, error);
  }
});

app.put('/api/pedidos/admin/settings', authenticateToken, requirePermission('Configuracion', 'editar'), async (req, res) => {
  try {
    const data = { ...req.body };
    if (typeof data.logo === 'string' && data.logo.includes('/api/pedidos/media/settings-logo')) delete data.logo;
    ['web', 'admin', 'delivery', 'app'].forEach((surface) => {
      const key = `${surface}_logo`;
      if (typeof data[key] === 'string' && data[key].includes(`/api/pedidos/media/settings-logo/${surface}`)) delete data[key];
    });
    const requestedKeys = Object.keys(data).filter(k => k !== 'id' && k !== 'updated_at');
    const invalidKeys = requestedKeys.filter(k => !SETTINGS_FIELDS.has(k));
    if (invalidKeys.length) {
      console.warn('Configuracion rejected due to invalid keys:', invalidKeys);
      return res.status(400).json({ status: 'error', error: `La configuración contiene campos no permitidos: ${invalidKeys.join(', ')}` });
    }
    const invalidColors = requestedKeys.filter((key) => COLOR_SETTING_FIELDS.has(key) && !/^#[0-9A-Fa-f]{6}$/.test(String(data[key] || '')));
    if (invalidColors.length) return res.status(400).json({ status: 'error', error: 'Los colores deben usar formato hexadecimal #RRGGBB.' });
    if (requestedKeys.includes('kitchen_address') && String(data.kitchen_address || '').length > 500) {
      return res.status(400).json({ status: 'error', error: 'La dirección de la cocina es demasiado larga.' });
    }
    if (requestedKeys.includes('kitchen_place_id') && String(data.kitchen_place_id || '').length > 255) {
      return res.status(400).json({ status: 'error', error: 'El identificador de Google Maps no es válido.' });
    }
    if (requestedKeys.includes('delivery_completion_radius_meters')) {
      const completionRadius = Number(data.delivery_completion_radius_meters);
      if (!Number.isInteger(completionRadius) || completionRadius < 50 || completionRadius > 500) {
        return res.status(400).json({ status: 'error', error: 'El radio para finalizar debe estar entre 50 y 500 metros.' });
      }
    }
    const boundedDeliverySettings = {
      gps_delivery_interval_seconds: [3, 60],
      gps_free_interval_seconds: [15, 300],
      presence_heartbeat_interval_seconds: [10, 120],
      presence_timeout_seconds: [30, 600],
      gps_max_age_seconds: [30, 900],
      gps_max_accuracy_meters: [20, 1000],
      offline_location_queue_limit: [100, 20000],
      default_max_driver_capacity: [1, 5],
      sse_reconnect_initial_ms: [500, 10000],
      sse_reconnect_max_ms: [5000, 120000],
    };
    const invalidDeliverySetting = requestedKeys.find((key) => {
      const bounds = boundedDeliverySettings[key];
      if (!bounds) return false;
      const value = Number(data[key]);
      if (!Number.isInteger(value) || value < bounds[0] || value > bounds[1]) return true;
      data[key] = value;
      return false;
    });
    if (invalidDeliverySetting) {
      const [minimum, maximum] = boundedDeliverySettings[invalidDeliverySetting];
      return res.status(400).json({ status: 'error', error: `${invalidDeliverySetting} debe estar entre ${minimum} y ${maximum}.` });
    }
    if (requestedKeys.some((key) => ['sse_reconnect_initial_ms', 'sse_reconnect_max_ms'].includes(key))) {
      const initial = Number(data.sse_reconnect_initial_ms ?? 1500);
      const maximum = Number(data.sse_reconnect_max_ms ?? 30000);
      if (maximum < initial) return res.status(400).json({ status: 'error', error: 'El máximo de reconexión SSE no puede ser menor que el intervalo inicial.' });
    }
    if (requestedKeys.includes('notification_voice')
        && !['female-clear', 'female-energetic', 'female-calm', 'male', 'system'].includes(data.notification_voice)) {
      return res.status(400).json({ status: 'error', error: 'El tipo de voz seleccionado no es válido.' });
    }
    if (requestedKeys.includes('notification_language')
        && !['es-CO', 'es-MX', 'es-ES', 'en-US', 'pt-BR'].includes(data.notification_language)) {
      return res.status(400).json({ status: 'error', error: 'El idioma de las alertas no es válido.' });
    }
    const fontKeys = ['web_font_family', 'admin_font_family', 'delivery_font_family', 'app_font_family'];
    if (requestedKeys.some((key) => fontKeys.includes(key) && !['modern', 'friendly', 'classic', 'system'].includes(data[key]))) {
      return res.status(400).json({ status: 'error', error: 'La familia tipográfica seleccionada no es válida.' });
    }
    if ((requestedKeys.includes('web_card_style') && !['rounded', 'compact', 'outlined'].includes(data.web_card_style))
        || (requestedKeys.includes('delivery_card_style') && !['rounded', 'compact', 'outlined'].includes(data.delivery_card_style))
        || (requestedKeys.includes('app_card_style') && !['rounded', 'compact', 'outlined'].includes(data.app_card_style))) {
      return res.status(400).json({ status: 'error', error: 'El estilo de tarjetas no es válido.' });
    }
    if (requestedKeys.includes('admin_density') && !['comfortable', 'compact'].includes(data.admin_density)) {
      return res.status(400).json({ status: 'error', error: 'La densidad del panel no es válida.' });
    }
    const textLimits = {
      web_page_title: 120, web_hero_title: 160, web_hero_subtitle: 300,
      admin_page_title: 120, admin_sidebar_title: 120,
      delivery_page_title: 120, delivery_heading: 160, delivery_subtitle: 300,
      app_name: 120, app_page_title: 120, app_hero_title: 160, app_hero_subtitle: 300,
      app_maintenance_message: 500, app_min_version: 50, app_current_version: 50,
      app_download_url: 500, app_support_phone: 50, app_welcome_discount_text: 200,
    };
    const invalidText = requestedKeys.find((key) => textLimits[key] && String(data[key] || '').trim().length > textLimits[key]);
    if (invalidText) return res.status(400).json({ status: 'error', error: `El campo ${invalidText} supera el máximo permitido.` });
    const latitude = Number(data.store_latitude);
    const longitude = Number(data.store_longitude);
    const hasLatitude = data.store_latitude !== null && data.store_latitude !== undefined && data.store_latitude !== '';
    const hasLongitude = data.store_longitude !== null && data.store_longitude !== undefined && data.store_longitude !== '';
    if ((requestedKeys.includes('store_latitude') && (!hasLatitude || !Number.isFinite(latitude) || latitude < -90 || latitude > 90))
        || (requestedKeys.includes('store_longitude') && (!hasLongitude || !Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
      return res.status(400).json({ status: 'error', error: 'Las coordenadas de la cocina no son válidas.' });
    }
    const keys = requestedKeys;
    if (keys.length === 0) return res.json({ status: 'ok', message: 'No fields to update' });

    const setString = keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ');
    const values = keys.map(k => data[k]);

    const query = `UPDATE pedidos_app_settings SET ${setString}, updated_at = NOW() WHERE id = 1 RETURNING *`;
    const client = await pool.connect();
    let rows;
    try {
      await client.query('BEGIN');
      ({ rows } = await client.query(query, values));
      await client.query(`
        INSERT INTO pedidos_app_audit_logs
          (user_id,username_attempted,module,action,details,request_data)
        VALUES ($1,$2,'Configuracion','Actualizar configuración','Configuración central actualizada',$3::jsonb)
      `, [req.user.id, req.user.username || null, JSON.stringify({ changedFields: keys, requestId: req.requestId })]);
      await deliveryOrderService.appendDomainEvent(client, 'settings_updated', 'settings', 1, {
        changedFields: keys, actorUserId: req.user.id, requestId: req.requestId,
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    res.json({ status: 'ok', settings: settingsForResponse(req, rows[0]) });
  } catch (error) {
    console.error('Error updating settings:', error);
    sendInternalError(res, error);
  }
});


// ================= INVENTARIO =================

app.get('/api/pedidos/admin/inventory', authenticateToken, requirePermission('Inventario', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        i.id,
        i.name,
        i.sku,
        i.unit,
        i.min_stock,
        i.track_stock,
        COALESCE(i.stock, 0) AS stock,
        COALESCE(i.average_cost, i.unit_cost, 0) AS average_cost,
        COALESCE(i.unit_cost, i.average_cost, 0) AS unit_cost,
        i.category,
        i.status,
        i.supplier,
        COALESCE(i.is_prepared, false) AS is_prepared,
        i.purchase_unit,
        COALESCE(i.conversion_factor, 1) AS conversion_factor,
        i.created_at,
        i.updated_at,
        COALESCE(cons.daily_avg, 0)::numeric(14,4) AS daily_avg_consumption,
        CASE
          WHEN COALESCE(i.stock, 0) > 0 AND COALESCE(cons.daily_avg, 0) > 0
            THEN ROUND((COALESCE(i.stock, 0) / cons.daily_avg)::numeric, 1)
          ELSE NULL
        END AS estimated_days_left,
        COALESCE(rec.recipes_count, 0)::int AS recipes_count
      FROM pedidos_app_inventory i
      LEFT JOIN (
        SELECT
          inventory_id,
          (SUM(ABS(quantity)) / 14.0) AS daily_avg
        FROM pedidos_app_product_stock_movements
        WHERE movement_type = 'VENTA'
          AND created_at >= NOW() - INTERVAL '14 days'
        GROUP BY inventory_id
      ) cons ON cons.inventory_id = i.id
      LEFT JOIN (
        SELECT inventory_id, COUNT(*)::int AS recipes_count
        FROM pedidos_app_product_recipes
        GROUP BY inventory_id
      ) rec ON rec.inventory_id = i.id
      ORDER BY CASE WHEN COALESCE(i.status, 'Activo') = 'Inactivo' THEN 1 ELSE 0 END ASC, i.name ASC
    `);
    res.json({ status: 'ok', inventory: rows, items: rows, data: rows });
  } catch (error) {
    sendInternalError(res, error);
  }
});

// Obtener insumos con alertas activas (Agotados, Críticos, Stock Bajo)
app.get('/api/pedidos/admin/inventory/alerts', authenticateToken, requirePermission('Inventario', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        i.id,
        i.name,
        i.unit,
        COALESCE(i.stock, 0)::numeric AS stock,
        COALESCE(i.min_stock, 0)::numeric AS min_stock,
        CASE 
          WHEN COALESCE(i.stock, 0) <= 0 THEN 'agotado'
          WHEN COALESCE(i.min_stock, 0) > 0 AND COALESCE(i.stock, 0) <= COALESCE(i.min_stock, 0) THEN 'critico'
          WHEN COALESCE(i.min_stock, 0) > 0 AND COALESCE(i.stock, 0) <= COALESCE(i.min_stock, 0) * 1.4 THEN 'bajo'
          ELSE 'saludable'
        END AS alert_level
      FROM pedidos_app_inventory i
      WHERE i.track_stock = true AND (
        COALESCE(i.stock, 0) <= 0 OR (COALESCE(i.min_stock, 0) > 0 AND COALESCE(i.stock, 0) <= COALESCE(i.min_stock, 0) * 1.4)
      )
      ORDER BY 
        CASE 
          WHEN COALESCE(i.stock, 0) <= 0 THEN 1 
          WHEN COALESCE(i.min_stock, 0) > 0 AND COALESCE(i.stock, 0) <= COALESCE(i.min_stock, 0) THEN 2 
          ELSE 3 
        END, COALESCE(i.stock, 0) ASC
    `);

    const summary = {
      total: rows.length,
      agotados: rows.filter(r => r.alert_level === 'agotado').length,
      criticos: rows.filter(r => r.alert_level === 'critico').length,
      bajos: rows.filter(r => r.alert_level === 'bajo').length
    };

    res.json({
      status: 'ok',
      hasAlerts: rows.length > 0,
      count: rows.length,
      summary,
      alerts: rows
    });
  } catch (error) {
    console.error('Error al consultar alertas de inventario:', error);
    sendInternalError(res, error);
  }
});

app.post('/api/pedidos/admin/inventory', authenticateToken, requirePermission('Inventario', 'crear'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { name, unit, min_stock, track_stock, sku, category, status, is_prepared, purchase_unit, conversion_factor } = req.body;
    if (!name?.trim()) return res.status(400).json({ status: 'error', error: 'El nombre del insumo es requerido' });
    
    await client.query('BEGIN');
    // Validar insumo duplicado
    const { rows: existing } = await client.query(
      'SELECT id, name FROM pedidos_app_inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
      [name.trim()]
    );
    if (existing.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', error: `Ya existe un insumo con el nombre "${existing[0].name}". Selecciona ese insumo en compras o edítalo.` });
    }

    const finalSku = sku?.trim() ? sku.trim() : await generateIngredientSku(client, category);
    
    // Regla de arquitectura: stock inicial = 0, costo inicial = 0 (el stock solo entra por Compras o Producción)
    const { rows } = await client.query(
      `INSERT INTO pedidos_app_inventory
       (name, unit, min_stock, track_stock, sku, average_cost, unit_cost, stock, category, status, is_prepared, purchase_unit, conversion_factor)
       VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, $7, $8, $9, $10) RETURNING *`,
      [
        name.trim(),
        unit || 'unidad',
        Number(min_stock) || 0,
        track_stock !== false,
        finalSku,
        category || 'General',
        status || 'Activo',
        Boolean(is_prepared),
        purchase_unit?.trim() || null,
        Number(conversion_factor) > 0 ? Number(conversion_factor) : 1
      ]
    );

    await client.query('COMMIT');
    res.json({ status: 'ok', item: rows[0], inventory: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible crear el insumo.', { component: 'inventory' });
  } finally {
    client.release();
  }
});

app.put('/api/pedidos/admin/inventory/:id', authenticateToken, requirePermission('Inventario', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { name, unit, min_stock, track_stock, sku, category, status, is_prepared, purchase_unit, conversion_factor } = req.body;

    await client.query('BEGIN');
    const { rows: current } = await client.query('SELECT id, name FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE', [id]);
    if (!current.length) throw httpError(404, 'Insumo no encontrado');

    // Validar nombre duplicado con otro insumo distinto
    if (name?.trim()) {
      const { rows: dup } = await client.query(
        'SELECT id, name FROM pedidos_app_inventory WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND id <> $2 LIMIT 1',
        [name.trim(), id]
      );
      if (dup.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', error: `Ya existe otro insumo con el nombre "${dup[0].name}".` });
      }
    }

    const { rows } = await client.query(
      `UPDATE pedidos_app_inventory 
       SET name = COALESCE($1, name),
           unit = COALESCE($2, unit),
           min_stock = COALESCE($3, min_stock),
           track_stock = COALESCE($4, track_stock),
           sku = COALESCE($5, sku),
           category = COALESCE($6, category),
           status = COALESCE($7, status),
           is_prepared = COALESCE($8, is_prepared),
           purchase_unit = COALESCE($9, purchase_unit),
           conversion_factor = COALESCE($10, conversion_factor),
           updated_at = NOW()
       WHERE id = $11 RETURNING *`,
      [
        name ? name.trim() : null,
        unit || null,
        min_stock !== undefined ? Number(min_stock) : null,
        track_stock !== undefined ? track_stock : null,
        sku ? sku.trim() : null,
        category || null,
        status || null,
        typeof is_prepared === 'boolean' ? is_prepared : null,
        purchase_unit !== undefined ? (purchase_unit?.trim() || null) : null,
        conversion_factor !== undefined ? Number(conversion_factor) : null,
        id
      ]
    );

    await client.query('COMMIT');
    res.json({ status: 'ok', item: rows[0], inventory: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible actualizar el insumo.', { component: 'inventory' });
  } finally {
    client.release();
  }
});

app.delete('/api/pedidos/admin/inventory/:id', authenticateToken, requirePermission('Inventario', 'eliminar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const forceDelete = req.query.force === 'true';
    await client.query('BEGIN');

    const { rows: invRows } = await client.query(
      'SELECT id, name, status FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!invRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', error: 'Insumo no encontrado.' });
    }

    const { rows: activeRecipes } = await client.query(
      `SELECT p.title
       FROM pedidos_app_product_recipes pr
       JOIN pedidos_app_products p ON p.id = pr.product_id
       WHERE pr.inventory_id = $1
       LIMIT 5`,
      [id]
    );
    if (activeRecipes.length > 0 && !forceDelete) {
      await client.query('ROLLBACK');
      const names = activeRecipes.map((r) => r.title).join(', ');
      return res.status(409).json({
        status: 'error',
        code: 'SUPPLY_IN_RECIPES',
        error: `Este insumo está vinculado en recetas (${names}). Quítalo primero de esas recetas antes de eliminarlo.`,
      });
    }

    // Verificar si existen restricciones fuertes (lotes o consumos históricos de órdenes)
    const { rows: restrictedRefs } = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM pedidos_app_inventory_lots WHERE inventory_id = $1) AS lots_cnt,
         (SELECT COUNT(*)::int FROM pedidos_app_inventory_movements WHERE inventory_id = $1) AS mov_cnt,
         (SELECT COUNT(*)::int FROM pedidos_app_order_inventory_consumptions WHERE inventory_id = $1) AS cons_cnt`,
      [id]
    );
    const hasRestricted = (restrictedRefs[0]?.lots_cnt || 0) > 0
      || (restrictedRefs[0]?.mov_cnt || 0) > 0
      || (restrictedRefs[0]?.cons_cnt || 0) > 0;

    if (hasRestricted) {
      await client.query(
        `UPDATE pedidos_app_inventory
         SET status = 'Inactivo', track_stock = FALSE, stock = 0, updated_at = NOW()
         WHERE id = $1`,
        [id]
      );
      await client.query('COMMIT');
      return res.json({
        status: 'ok',
        archived: true,
        message: 'Insumo archivado como Inactivo para preservar la trazabilidad contable de órdenes anteriores.',
      });
    }

    await client.query('DELETE FROM pedidos_app_inventory WHERE id = $1', [id]);
    await client.query('COMMIT');
    return res.json({ status: 'ok', deleted: true, message: 'Insumo eliminado definitivamente.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error);
  } finally {
    client.release();
  }
});

app.post('/api/pedidos/admin/inventory/:id/movement', authenticateToken, requirePermission('Inventario', 'ajustar_stock'), async (req, res) => {
  try {
    const { id } = req.params;
    const { movement_type, quantity, notes, unit_cost } = req.body;
    const numericQuantity = Number(quantity);
    if (!['IN', 'OUT'].includes(movement_type) || !Number.isFinite(numericQuantity) || numericQuantity <= 0) {
      return res.status(400).json({ status: 'error', error: 'Solo se permiten ajustes positivos o negativos con una cantidad mayor a cero.' });
    }

    // Iniciar transacción
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: ingredients } = await client.query('SELECT * FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE', [id]);
      if (!ingredients.length) throw httpError(404, 'Ingrediente no encontrado.');
      if (movement_type === 'IN') {
        const cost = Number(unit_cost || ingredients[0].unit_cost || 0);
        const lotCode = `AJU-${id}-${Date.now()}`;
        const { rows: lots } = await client.query(
          `INSERT INTO pedidos_app_inventory_lots
           (inventory_id, lot_code, source_quantity, source_unit, initial_quantity, available_quantity, unit_cost)
           VALUES ($1,$2,$3,$4,$3,$3,$5) RETURNING *`,
          [id, lotCode, numericQuantity, ingredients[0].consumption_unit || ingredients[0].unit, cost]
        );
        await createInventoryMovement(client, {
          inventoryId: id, lotId: lots[0].id, type: 'Ajuste positivo', quantity: numericQuantity,
          unitCost: cost, balanceAfter: numericQuantity, referenceType: 'Ajuste', notes, createdBy: req.user?.username
        });
      } else {
        let pending = numericQuantity;
        const { rows: lots } = await client.query(`
          SELECT * FROM pedidos_app_inventory_lots WHERE inventory_id = $1 AND branch_id = 1
          AND status = 'Disponible' AND available_quantity > 0 ORDER BY created_at, id FOR UPDATE`, [id]);
        for (const lot of lots) {
          if (pending <= 0) break;
          const used = Math.min(pending, Number(lot.available_quantity));
          const balance = Number(lot.available_quantity) - used;
          await client.query('UPDATE pedidos_app_inventory_lots SET available_quantity = $1, status = CASE WHEN $1 = 0 THEN \'Agotado\' ELSE \'Disponible\' END WHERE id = $2', [balance, lot.id]);
          await createInventoryMovement(client, {
            inventoryId: id, lotId: lot.id, type: 'Ajuste negativo', quantity: -used,
            unitCost: lot.unit_cost, balanceAfter: balance, referenceType: 'Ajuste', notes, createdBy: req.user?.username
          });
          pending -= used;
        }
        if (pending > 0) { const error = new Error('No hay existencia suficiente para el ajuste.'); error.statusCode = 409; throw error; }
      }

      await client.query('COMMIT');
      res.json({ status: 'ok' });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  } catch (error) {
    return sendInternalError(res, error, 'No fue posible registrar el movimiento de inventario.', { component: 'inventory' });
  }
});

app.get('/api/pedidos/admin/inventory/:id/movements', authenticateToken, requirePermission('Inventario', 'kardex'), async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = await pool.query('SELECT * FROM pedidos_app_inventory_movements WHERE inventory_id = $1 ORDER BY created_at DESC', [id]);
    res.json({ status: 'ok', movements: rows });
  } catch (error) {
    sendInternalError(res, error);
  }
});
// ================= COMPRAS =================
app.get('/api/pedidos/admin/purchases', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pedidos_app_purchases ORDER BY created_at DESC');
    res.json({ status: 'ok', purchases: rows });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.post('/api/pedidos/admin/purchases', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  const { invoice_number, supplier, purchase_date, total_amount, iva_amount, notes, items } = req.body;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Crear compra
    const { rows: purchaseRows } = await client.query(
      `INSERT INTO pedidos_app_purchases (invoice_number, supplier, purchase_date, total_amount, iva_amount, notes) 
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [invoice_number, supplier, purchase_date || new Date(), total_amount, iva_amount || 0, notes]
    );
    const purchase = purchaseRows[0];

    // 2. Procesar ítems
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (!item.inventory_id || Number(item.quantity) <= 0 || Number(item.total_cost) < 0) {
        const error = new Error('Cada compra debe tener ingrediente, cantidad y costo válidos.');
        error.statusCode = 400;
        throw error;
      }
      const { rows: ingredients } = await client.query(
        'SELECT id, purchase_unit, consumption_unit, conversion_factor FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE',
        [item.inventory_id]
      );
      if (!ingredients.length) throw httpError(404, `Ingrediente #${item.inventory_id} no encontrado.`);
      const ingredient = ingredients[0];
      const factor = Number(item.conversion_factor || ingredient.conversion_factor || 1);
      const usableQuantity = Number(item.usable_quantity || (Number(item.quantity) * factor));
      if (!Number.isFinite(usableQuantity) || usableQuantity <= 0) throw httpError(400, 'El rendimiento útil debe ser mayor a cero.');
      const totalWithTax = Number(item.total_cost) * (1 + Number(item.iva_amount || 0) / 100);
      const unitCost = totalWithTax / usableQuantity;
      const lotCode = item.lot_code || `${String(ingredient.sku || 'LOT').replace(/\s+/g, '-').toUpperCase()}-${String(purchase.purchase_date).replace(/-/g, '')}-${String(index + 1).padStart(3, '0')}`;
      // Registrar detalle de compra
      const { rows: purchaseItemRows } = await client.query(
        `INSERT INTO pedidos_app_purchase_items (purchase_id, inventory_id, quantity, unit_cost, total_cost, iva_amount, lot_code, expiration_date)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [purchase.id, item.inventory_id, item.quantity, item.unit_cost, item.total_cost, item.iva_amount || 0, lotCode, item.expiration_date || null]
      );
      const purchaseItemId = purchaseItemRows[0]?.id;
      const { rows: lotRows } = await client.query(
        `INSERT INTO pedidos_app_inventory_lots
           (inventory_id, purchase_item_id, lot_code, source_quantity, source_unit, initial_quantity, available_quantity, unit_cost, expiration_date)
           VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8) RETURNING *`,
        [item.inventory_id, purchaseItemId || null, lotCode, item.quantity, ingredient.purchase_unit || item.unit,
          usableQuantity, unitCost, item.expiration_date || null]
      );
      await createInventoryMovement(client, {
        inventoryId: item.inventory_id, lotId: lotRows[0].id, type: 'Compra', quantity: usableQuantity,
        unitCost, balanceAfter: usableQuantity, referenceType: 'Compra', referenceId: purchase.id,
        notes: `Compra: ${invoice_number || 'S/N'} · Lote ${lotCode}`, createdBy: req.user?.username
      });
    }

    await client.query('COMMIT');
    res.json({ status: 'ok', purchase });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible registrar la compra.', { component: 'purchases' });
  } finally {
    client.release();
  }
});

app.get('/api/pedidos/admin/purchases/:id/items', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = await pool.query(
      `SELECT pi.*, i.name, i.unit 
       FROM pedidos_app_purchase_items pi
       JOIN pedidos_app_inventory i ON pi.inventory_id = i.id
       WHERE pi.purchase_id = $1`,
      [id]
    );
    res.json({ status: 'ok', items: rows });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.put('/api/pedidos/admin/purchases/:id', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  return res.status(409).json({
    status: 'error',
    error: 'Las compras contabilizadas no se editan. Registra un ajuste o una compra de corrección para conservar el Kardex.'
  });
  /* Historial anterior: se conserva temporalmente como referencia, pero no se ejecuta.
  const { id } = req.params;
  const { invoice_number, supplier, purchase_date, total_amount, iva_amount, notes, items } = req.body;
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // 1. Obtener ítems antiguos para revertir stock
    const { rows: oldItems } = await client.query('SELECT inventory_id, quantity FROM pedidos_app_purchase_items WHERE purchase_id = $1', [id]);
    for (const old of oldItems) {
      await client.query(
        `UPDATE pedidos_app_inventory SET stock = stock - $1, updated_at = NOW() WHERE id = $2`,
        [old.quantity, old.inventory_id]
      );
    }
    
    // 2. Eliminar ítems antiguos
    await client.query('DELETE FROM pedidos_app_purchase_items WHERE purchase_id = $1', [id]);
    
    // 3. Actualizar datos de compra
    await client.query(
      `UPDATE pedidos_app_purchases 
       SET invoice_number = $1, supplier = $2, purchase_date = $3, total_amount = $4, iva_amount = $5, notes = $6
       WHERE id = $7`,
      [invoice_number, supplier, purchase_date, total_amount, iva_amount || 0, notes, id]
    );
    
    // 4. Insertar ítems nuevos y actualizar stock
      for (const item of items) {
        await client.query(
          `INSERT INTO pedidos_app_purchase_items (purchase_id, inventory_id, quantity, unit_cost, total_cost, iva_amount)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, item.inventory_id, item.quantity, item.unit_cost, item.total_cost, item.iva_amount || 0]
        );
        
        await client.query(
        `UPDATE pedidos_app_inventory 
         SET stock = stock + $1, unit_cost = $2, updated_at = NOW() 
         WHERE id = $3`,
        [item.quantity, item.unit_cost, item.inventory_id]
      );

      await client.query(
        `INSERT INTO pedidos_app_inventory_movements (inventory_id, movement_type, quantity, notes) 
         VALUES ($1, 'In', $2, $3)`,
        [item.inventory_id, item.quantity, `Edición Compra: ${invoice_number || 'S/N'}`]
      );
    }
    
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (error) {
    await client.query('ROLLBACK');
    sendInternalError(res, error);
  } finally {
    client.release();
  }
  */
});

// --- MÓDULO DE CALIFICACIONES ---
app.post('/api/pedidos/rate', publicActionLimiter, async (req, res) => {
  const { product_id, rating } = req.body || {};
  const numericRating = Number(rating);
  if (!product_id || typeof product_id !== 'string' || product_id.length > 64 || !Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    return res.status(400).json({ status: 'error', error: 'Calificación inválida' });
  }

  try {
    const result = await pool.query(
      `UPDATE pedidos_app_products 
       SET rating_sum = rating_sum + $1, rating_count = rating_count + 1 
       WHERE id = $2 RETURNING *`,
      [numericRating, product_id.trim()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ status: 'error', error: 'Producto no encontrado' });
    }

    res.json({ status: 'ok', product: result.rows[0] });
  } catch (error) {
    sendInternalError(res, error);
  }
});

// --- MÓDULO DE ANUNCIOS Y PUSH ---
app.post('/api/pedidos/push/subscribe', publicActionLimiter, async (req, res) => {
  try {
    const { subscription } = req.body || {};
    const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint.trim() : '';
    if (!endpoint || !/^https:\/\//i.test(endpoint) || endpoint.length > 1024) {
      return res.status(400).json({ error: 'Suscripción inválida' });
    }
    const serialized = JSON.stringify(subscription);
    if (serialized.length > 4096) {
      return res.status(400).json({ error: 'Suscripción excede el tamaño permitido' });
    }
    await pool.query(
      `INSERT INTO pedidos_app_push_subscriptions (endpoint, subscription_json, audience, updated_at)
       VALUES ($1, $2, 'customer', NOW())
       ON CONFLICT (endpoint) DO UPDATE SET subscription_json = $2, audience = 'customer', user_id = NULL, updated_at = NOW()`,
      [endpoint, serialized]
    );
    res.status(201).json({ status: 'ok' });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible guardar la suscripción push.', { component: 'push' });
  }
});

app.get('/api/pedidos/admin/push/subscriptions/count', authenticateToken, requirePermission('Anuncios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE audience = 'customer')::int AS customers,
        COUNT(*) FILTER (WHERE audience = 'delivery')::int AS drivers
      FROM pedidos_app_push_subscriptions
    `);
    res.json({ status: 'ok', count: rows[0].total, customers: rows[0].customers, drivers: rows[0].drivers });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar las suscripciones push.', { component: 'push' });
  }
});

app.post('/api/pedidos/admin/push/send', authenticateToken, requirePermission('Anuncios', 'crear'), async (req, res) => {
  try {
    const { title, message, url } = req.body;
    const { rows } = await pool.query('SELECT subscription_json FROM pedidos_app_push_subscriptions');

    const payload = JSON.stringify({ title, body: message, url: url || '/' });

    const promises = rows.map(async (row) => {
      const sub = typeof row.subscription_json === 'string' ? JSON.parse(row.subscription_json) : row.subscription_json;
      try {
        await webpush.sendNotification(sub, payload);
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          await pool.query('DELETE FROM pedidos_app_push_subscriptions WHERE endpoint = $1', [sub.endpoint]);
        }
      }
    });

    await Promise.all(promises);
    res.json({ status: 'ok', sent: rows.length });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible enviar la notificación push.', { component: 'push' });
  }
});

app.get('/api/pedidos/announcement', async (req, res) => {
  try {
    const audience = req.query.returning === '1' ? 'returning' : 'new';
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at,
             display_frequency, campaign_type, popup_style, audience, priority, coupon_code,
             views_count, clicks_count, is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements
      WHERE is_active = TRUE
        AND (starts_at IS NULL OR starts_at <= NOW())
        AND (ends_at IS NULL OR ends_at >= NOW())
        AND audience IN ('all', $1)
        AND (popup_style IS NULL OR popup_style NOT LIKE 'app_banner%')
      ORDER BY priority DESC, updated_at DESC, id DESC
    `, [audience]);

    const modalAnnouncement = rows.find(r => r.campaign_type === 'modal' || r.campaign_type === 'banner');
    const promoCards = rows.filter(r => r.campaign_type === 'promo_card');
    const promoCard = promoCards[0] || null;

    res.json({
      status: 'ok',
      announcement: modalAnnouncement ? announcementForResponse(req, modalAnnouncement) : (rows[0] && rows[0].campaign_type !== 'promo_card' ? announcementForResponse(req, rows[0]) : null),
      promoCard: promoCard ? announcementForResponse(req, promoCard) : null,
      promoCards: promoCards.map(r => announcementForResponse(req, r)),
      announcements: rows.map(r => announcementForResponse(req, r))
    });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.post('/api/pedidos/announcements/:id/view', trackingLimiter, async (req, res) => {
  try {
    await pool.query('UPDATE pedidos_app_announcements SET views_count = views_count + 1 WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch { res.status(204).end(); }
});

app.post('/api/pedidos/announcements/:id/click', trackingLimiter, async (req, res) => {
  try {
    await pool.query('UPDATE pedidos_app_announcements SET clicks_count = clicks_count + 1 WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch { res.status(204).end(); }
});

function parseCampaignInput(body = {}) {
  const campaign = {
    title: String(body.title || '').trim(), body: String(body.body || '').trim(),
    image_url: String(body.image_url || ''), cta_label: String(body.cta_label || 'Continuar').trim(),
    cta_url: String(body.cta_url || '').trim(), starts_at: body.starts_at || null,
    ends_at: body.ends_at || null, is_active: Boolean(body.is_active),
    display_frequency: ['always', 'session', 'daily'].includes(body.display_frequency) ? body.display_frequency : 'session',
    campaign_type: ['modal', 'banner', 'promo_card', 'app_banner'].includes(body.campaign_type) ? body.campaign_type : 'modal',
    popup_style: String(body.popup_style || 'modern_card').slice(0, 50),
    audience: ['all', 'new', 'returning', 'app'].includes(body.audience) ? body.audience : 'all',
    priority: Number.isInteger(Number(body.priority)) ? Number(body.priority) : 0,
    coupon_code: String(body.coupon_code || '').trim().slice(0, 50) || null,
  };
  if (campaign.title && campaign.title.length > 255) return { error: 'El título admite hasta 255 caracteres' };
  if (!campaign.title && !campaign.image_url && !campaign.body) {
    return { error: 'Debes incluir al menos un título, una imagen o un mensaje' };
  }
  if (campaign.body.length > 4000) return { error: 'El mensaje admite hasta 4000 caracteres' };
  if (!campaign.cta_label || campaign.cta_label.length > 80) return { error: 'El texto del botón admite hasta 80 caracteres' };
  if (campaign.cta_url && !campaign.cta_url.startsWith('/') && !/^https:\/\//i.test(campaign.cta_url)) return { error: 'El enlace debe iniciar con / o usar HTTPS' };
  if (campaign.starts_at && !Number.isFinite(new Date(campaign.starts_at).getTime())) return { error: 'La fecha de inicio no es válida' };
  if (campaign.ends_at && !Number.isFinite(new Date(campaign.ends_at).getTime())) return { error: 'La fecha de cierre no es válida' };
  if (campaign.starts_at && campaign.ends_at && new Date(campaign.ends_at) <= new Date(campaign.starts_at)) return { error: 'La fecha de cierre debe ser posterior al inicio' };
  if (campaign.priority < 0 || campaign.priority > 100) return { error: 'La prioridad debe estar entre 0 y 100' };
  return { campaign };
}

app.get('/api/pedidos/admin/announcements', authenticateToken, requirePermission('Anuncios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at, display_frequency,
             campaign_type, popup_style, audience, priority, coupon_code, views_count, clicks_count,
             published_at, is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements
      WHERE popup_style IS NULL OR popup_style NOT LIKE 'app_banner%'
      ORDER BY updated_at DESC, id DESC
    `);
    res.json({ status: 'ok', announcements: rows.map((row) => announcementForResponse(req, row)) });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/announcements', authenticateToken, requirePermission('Anuncios', 'crear'), async (req, res) => {
  const parsed = parseCampaignInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const c = parsed.campaign;
  try {
    const optimizedImage = await optimizeImageBuffer(c.image_url, { maxWidth: 1280, maxHeight: 800, quality: 82 });
    const { rows } = await pool.query(`
      INSERT INTO pedidos_app_announcements
        (title, image_url, body, cta_label, cta_url, starts_at, ends_at, display_frequency,
         campaign_type, popup_style, audience, priority, coupon_code, is_active, published_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,CASE WHEN $14 THEN NOW() ELSE NULL END)
      RETURNING *
    `, [c.title, optimizedImage, c.body, c.cta_label, c.cta_url, c.starts_at, c.ends_at,
      c.display_frequency, c.campaign_type, c.popup_style, c.audience, c.priority, c.coupon_code, c.is_active]);
    res.status(201).json({ status: 'ok', announcement: announcementForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image_url) }) });
  } catch (error) { sendInternalError(res, error); }
});

app.put('/api/pedidos/admin/announcements/:id', authenticateToken, requirePermission('Anuncios', 'editar'), async (req, res) => {
  const parsed = parseCampaignInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const c = parsed.campaign;
  try {
    const existing = await pool.query('SELECT id, image_url FROM pedidos_app_announcements WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.status(404).json({ error: 'Campaña no encontrada' });
    const imageUrl = isManagedMediaUrl(c.image_url, 'announcements', req.params.id)
      ? existing.rows[0].image_url
      : await optimizeImageBuffer(c.image_url, { maxWidth: 1280, maxHeight: 800, quality: 82 });
    const { rows } = await pool.query(`
      UPDATE pedidos_app_announcements SET title=$1, image_url=$2, body=$3, cta_label=$4,
        cta_url=$5, starts_at=$6, ends_at=$7, display_frequency=$8, campaign_type=$9,
        popup_style=$10, audience=$11, priority=$12, coupon_code=$13, is_active=$14,
        published_at=CASE WHEN $14 AND published_at IS NULL THEN NOW() ELSE published_at END,
        updated_at=NOW()
      WHERE id=$15 RETURNING *
    `, [c.title, imageUrl, c.body, c.cta_label, c.cta_url, c.starts_at, c.ends_at,
      c.display_frequency, c.campaign_type, c.popup_style, c.audience, c.priority, c.coupon_code, c.is_active, req.params.id]);
    res.json({ status: 'ok', announcement: announcementForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image_url) }) });
  } catch (error) { sendInternalError(res, error); }
});

// --- VENTANA DE ANUNCIO INICIAL / SPLASH AD DE LA APP ---
app.get('/api/pedidos/admin/app-splash-ad', authenticateToken, requirePermission('Anuncios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at, display_frequency,
             campaign_type, popup_style, audience, priority, coupon_code, views_count, clicks_count,
             published_at, is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements
      WHERE campaign_type = 'splash_ad' OR popup_style LIKE 'app_splash%' OR (campaign_type = 'modal' AND id = 5)
      ORDER BY id DESC
      LIMIT 1
    `);
    if (rows.length > 0) {
      const splash = announcementForResponse(req, rows[0]);
      let duration = 3;
      const match = String(splash.popup_style || '').match(/interval_(\d+)/);
      if (match) duration = parseInt(match[1], 10);
      return res.json({ status: 'ok', splashAd: { ...splash, duration } });
    }
    res.json({ status: 'ok', splashAd: null });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/app-splash-ad', authenticateToken, requirePermission('Anuncios', 'editar'), async (req, res) => {
  try {
    const { title = '', image_url = '', is_active = true, duration = 3, cta_link = '', cta_url = '' } = req.body;
    const finalCta = cta_url || cta_link || '';
    const popup_style = `app_splash_interval_${duration || 3}`;

    const { rows: existing } = await pool.query(`
      SELECT id, image_url FROM pedidos_app_announcements
      WHERE campaign_type = 'splash_ad' OR popup_style LIKE 'app_splash%' OR (campaign_type = 'modal' AND id = 5)
      ORDER BY id DESC
      LIMIT 1
    `);

    let resultRow;
    if (existing.length > 0) {
      const id = existing[0].id;
      const keepImage = isManagedMediaUrl(image_url, 'announcements', id)
        ? existing[0].image_url
        : await optimizeImageBuffer(image_url, { maxWidth: 1080, maxHeight: 1600, quality: 82 });
      const { rows } = await pool.query(`
        UPDATE pedidos_app_announcements
        SET title = $1, image_url = $2, is_active = $3, popup_style = $4,
            campaign_type = 'splash_ad', cta_url = $5, updated_at = NOW()
        WHERE id = $6
        RETURNING *
      `, [title, keepImage, is_active, popup_style, finalCta, id]);
      resultRow = rows[0];
    } else {
      const { rows } = await pool.query(`
        INSERT INTO pedidos_app_announcements
          (title, image_url, is_active, campaign_type, popup_style, audience, priority, cta_url, published_at)
        VALUES ($1, $2, $3, 'splash_ad', $4, 'all', 100, $5, NOW())
        RETURNING *
      `, [title, await optimizeImageBuffer(image_url, { maxWidth: 1080, maxHeight: 1600, quality: 82 }), is_active, popup_style, finalCta]);
      resultRow = rows[0];
    }

    res.json({
      status: 'ok',
      splashAd: {
        ...announcementForResponse(req, { ...resultRow, has_image: Boolean(resultRow.image_url) }),
        duration: duration || 3
      }
    });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/app-splash-ad', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at,
             display_frequency, campaign_type, popup_style, audience, priority,
             is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements
      WHERE is_active = TRUE
        AND (campaign_type = 'splash_ad' OR popup_style LIKE 'app_splash%' OR (campaign_type = 'modal' AND id = 5))
      ORDER BY id DESC
      LIMIT 1
    `);
    if (rows.length > 0) {
      const splash = announcementForResponse(req, rows[0]);
      let duration = 3;
      const match = String(splash.popup_style || '').match(/interval_(\d+)/);
      if (match) duration = parseInt(match[1], 10);
      return res.json({ status: 'ok', splashAd: { ...splash, duration } });
    }
    res.json({ status: 'ok', splashAd: null });
  } catch (error) { sendInternalError(res, error); }
});

// --- BANNERS EXCLUSIVOS DE LA APP ---
app.get('/api/pedidos/admin/app-banners', authenticateToken, requirePermission('Anuncios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at, display_frequency,
             campaign_type, popup_style, audience, priority, coupon_code, views_count, clicks_count,
             published_at, is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements
      WHERE popup_style LIKE 'app_banner%'
      ORDER BY priority DESC, updated_at DESC, id DESC
    `);
    const banners = rows.map((row) => {
      const banner = announcementForResponse(req, row);
      return {
        ...banner,
        tag: banner.cta_label || 'PROMO APP',
        cta_link: banner.cta_url || ''
      };
    });
    res.json({ status: 'ok', banners });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/app-banners', authenticateToken, requirePermission('Anuncios', 'crear'), async (req, res) => {
  req.body.campaign_type = 'banner';
  req.body.audience = 'all';
  if (!req.body.cta_url && req.body.cta_link) {
    req.body.cta_url = req.body.cta_link;
  }
  if (!req.body.cta_label && req.body.tag) {
    req.body.cta_label = req.body.tag;
  }
  if (!req.body.popup_style || !req.body.popup_style.startsWith('app_banner')) {
    const interval = Math.max(2, Math.min(30, parseInt(req.body.slide_interval || 4, 10)));
    req.body.popup_style = `app_banner_interval_${interval}`;
  }
  const parsed = parseCampaignInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const c = parsed.campaign;
  try {
    const optimizedImage = await optimizeImageBuffer(c.image_url, { maxWidth: 1280, maxHeight: 800, quality: 82 });
    const { rows } = await pool.query(`
      INSERT INTO pedidos_app_announcements
        (title, image_url, body, cta_label, cta_url, starts_at, ends_at, display_frequency,
         campaign_type, popup_style, audience, priority, coupon_code, is_active, published_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,CASE WHEN $14 THEN NOW() ELSE NULL END)
      RETURNING *
    `, [c.title, optimizedImage, c.body, c.cta_label, c.cta_url, c.starts_at, c.ends_at,
      c.display_frequency, 'banner', c.popup_style, 'all', c.priority, c.coupon_code, c.is_active]);
    res.status(201).json({ status: 'ok', banner: announcementForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image_url) }) });
  } catch (error) { sendInternalError(res, error); }
});

// ==========================================
// CUPONES CONFIGURABLES Y REDENCIONES
// (Nota: las rutas /api/pedidos/customer/addresses están consolidadas y protegidas en customer_auth_api.js)
// ==========================================

// Consulta de cupones disponibles (si hay cliente autenticado, filtra sus redenciones; nunca acepta phone/accountId arbitrarios de terceros)
app.get('/api/pedidos/customer/coupons', async (req, res) => {
  try {
    let verifiedAccountId = null;
    let verifiedPhone = null;
    try {
      const {
        deriveCustomerJwtSecret,
        extractCustomerTokenFromRequest,
        verifyCustomerAccessToken,
      } = require('./src/customer-auth-security');
      const { token } = extractCustomerTokenFromRequest(req);
      if (token) {
        const payload = verifyCustomerAccessToken(token, deriveCustomerJwtSecret(JWT_SECRET));
        const sessCheck = await pool.query(
          `SELECT a.id, a.phone, a.phone_verified
           FROM appmobile_customer_sessions s
           JOIN appmobile_customer_accounts a ON a.id = s.customer_account_id
           WHERE s.id = $1 AND s.customer_account_id = $2 AND s.status = 'active' AND s.expires_at > NOW() AND a.status <> 'Bloqueado'
           LIMIT 1`,
          [payload.sid, payload.id]
        );
        if (sessCheck.rows.length > 0) {
          verifiedAccountId = sessCheck.rows[0].id;
          if (sessCheck.rows[0].phone_verified && sessCheck.rows[0].phone) {
            verifiedPhone = sessCheck.rows[0].phone;
          }
        }
      }
    } catch (_) {}

    const { rows: coupons } = await pool.query(`
      SELECT 
        c.id, c.code, c.title, c.description, c.discount_type, 
        c.discount_value, c.min_order_total, c.max_uses_per_customer, 
        c.is_active, c.expires_at,
        COALESCE(r.times_used, 0)::int AS times_used
      FROM appmobile_coupons c
      LEFT JOIN (
        SELECT coupon_id, COUNT(*)::int AS times_used
        FROM appmobile_coupon_redemptions
        WHERE ($1::text IS NOT NULL AND customer_phone = $1)
           OR ($2::int IS NOT NULL AND customer_account_id = $2)
        GROUP BY coupon_id
      ) r ON r.coupon_id = c.id
      WHERE c.is_active = true 
        AND (c.expires_at IS NULL OR c.expires_at > NOW())
      ORDER BY c.id ASC
    `, [verifiedPhone, verifiedAccountId]);

    const availableCoupons = coupons.filter(c => c.times_used < (c.max_uses_per_customer || 1));

    res.json({
      status: 'ok',
      coupons: availableCoupons
    });
  } catch (error) {
    console.error('Error fetching customer coupons:', error);
    sendInternalError(res, error);
  }
});

// Admin: Listar todos los cupones con contador de redenciones
app.get('/api/pedidos/admin/coupons', authenticateToken, requirePermission('Configuracion', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        c.id, c.code, c.title, c.description, c.discount_type,
        c.discount_value, c.min_order_total, c.max_uses_per_customer,
        c.is_active, c.expires_at, c.created_at, c.updated_at,
        COUNT(r.id)::int AS total_redemptions
      FROM appmobile_coupons c
      LEFT JOIN appmobile_coupon_redemptions r ON r.coupon_id = c.id
      GROUP BY c.id
      ORDER BY c.id DESC
    `);
    res.json({ status: 'ok', coupons: rows });
  } catch (error) {
    console.error('Error fetching admin coupons:', error);
    sendInternalError(res, error);
  }
});

// Admin: Crear cupón
app.post('/api/pedidos/admin/coupons', authenticateToken, requirePermission('Configuracion', 'editar'), async (req, res) => {
  try {
    const { code, title, description, discount_type, discount_value, min_order_total, max_uses_per_customer, is_active, expires_at } = req.body;
    if (!code || !title || !discount_type) {
      return res.status(400).json({ status: 'error', error: 'Código, título y tipo de descuento son requeridos.' });
    }
    const cleanCode = String(code).trim().toUpperCase();
    const { rows } = await pool.query(`
      INSERT INTO appmobile_coupons 
        (code, title, description, discount_type, discount_value, min_order_total, max_uses_per_customer, is_active, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `, [
      cleanCode,
      String(title).trim(),
      String(description || '').trim(),
      discount_type,
      Number(discount_value || 0),
      Number(min_order_total || 0),
      Number(max_uses_per_customer || 1),
      is_active !== undefined ? Boolean(is_active) : true,
      expires_at ? new Date(expires_at) : null
    ]);
    res.json({ status: 'ok', coupon: rows[0] });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ status: 'error', error: 'Ya existe un cupón con este código.' });
    }
    console.error('Error creating coupon:', error);
    sendInternalError(res, error);
  }
});

// Admin: Editar cupón
app.put('/api/pedidos/admin/coupons/:id', authenticateToken, requirePermission('Configuracion', 'editar'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { code, title, description, discount_type, discount_value, min_order_total, max_uses_per_customer, is_active, expires_at } = req.body;
    const cleanCode = code ? String(code).trim().toUpperCase() : undefined;

    const { rows } = await pool.query(`
      UPDATE appmobile_coupons
      SET 
        code = COALESCE($1, code),
        title = COALESCE($2, title),
        description = COALESCE($3, description),
        discount_type = COALESCE($4, discount_type),
        discount_value = COALESCE($5, discount_value),
        min_order_total = COALESCE($6, min_order_total),
        max_uses_per_customer = COALESCE($7, max_uses_per_customer),
        is_active = COALESCE($8, is_active),
        expires_at = $9,
        updated_at = NOW()
      WHERE id = $10
      RETURNING *
    `, [
      cleanCode,
      title !== undefined ? String(title).trim() : null,
      description !== undefined ? String(description).trim() : null,
      discount_type,
      discount_value !== undefined ? Number(discount_value) : null,
      min_order_total !== undefined ? Number(min_order_total) : null,
      max_uses_per_customer !== undefined ? Number(max_uses_per_customer) : null,
      is_active !== undefined ? Boolean(is_active) : null,
      expires_at ? new Date(expires_at) : null,
      id
    ]);

    if (rows.length === 0) {
      return res.status(404).json({ status: 'error', error: 'Cupón no encontrado.' });
    }
    res.json({ status: 'ok', coupon: rows[0] });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(400).json({ status: 'error', error: 'Ya existe un cupón con este código.' });
    }
    console.error('Error updating coupon:', error);
    sendInternalError(res, error);
  }
});

// Admin: Alternar estado activo / inactivo
app.patch('/api/pedidos/admin/coupons/:id/toggle', authenticateToken, requirePermission('Configuracion', 'editar'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await pool.query(`
      UPDATE appmobile_coupons
      SET is_active = NOT is_active, updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [id]);
    if (rows.length === 0) {
      return res.status(404).json({ status: 'error', error: 'Cupón no encontrado.' });
    }
    res.json({ status: 'ok', coupon: rows[0] });
  } catch (error) {
    console.error('Error toggling coupon:', error);
    sendInternalError(res, error);
  }
});

// Admin: Eliminar cupón
app.delete('/api/pedidos/admin/coupons/:id', authenticateToken, requirePermission('Configuracion', 'eliminar'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rowCount } = await pool.query('DELETE FROM appmobile_coupons WHERE id = $1', [id]);
    if (!rowCount) {
      return res.status(404).json({ status: 'error', error: 'Cupón no encontrado.' });
    }
    res.json({ status: 'ok', message: 'Cupón eliminado correctamente.' });
  } catch (error) {
    console.error('Error deleting coupon:', error);
    sendInternalError(res, error);
  }
});

app.delete('/api/pedidos/admin/announcements/:id', authenticateToken, requirePermission('Anuncios', 'eliminar'), async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM pedidos_app_announcements WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Campaña no encontrada' });
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

app.patch('/api/pedidos/admin/announcements/:id/toggle', authenticateToken, requirePermission('Anuncios', 'editar'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      UPDATE pedidos_app_announcements
      SET is_active = NOT is_active,
          published_at = CASE WHEN NOT is_active THEN NOW() ELSE published_at END,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Campaña no encontrada' });
    res.json({ status: 'ok', announcement: announcementForResponse(req, { ...rows[0], has_image: Boolean(rows[0].image_url) }) });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/admin/announcement', authenticateToken, requirePermission('Anuncios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, title, body, cta_label, cta_url, starts_at, ends_at,
             display_frequency, popup_style, is_active, updated_at, image_url IS NOT NULL AS has_image
      FROM pedidos_app_announcements ORDER BY updated_at DESC, id DESC LIMIT 1
    `);
    res.json({ status: 'ok', announcement: rows.length ? announcementForResponse(req, rows[0]) : null });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.put('/api/pedidos/admin/announcement', authenticateToken, requirePermission('Anuncios', 'editar'), async (req, res) => {
  const title = String(req.body.title || '').trim();
  const imageUrl = String(req.body.image_url || '');
  const body = String(req.body.body || '').trim();
  const ctaLabel = String(req.body.cta_label || 'Continuar').trim();
  const ctaUrl = String(req.body.cta_url || '').trim();
  const startsAt = req.body.starts_at || null;
  const endsAt = req.body.ends_at || null;
  const displayFrequency = ['always', 'session', 'daily'].includes(req.body.display_frequency)
    ? req.body.display_frequency
    : 'session';

  if (title && title.length > 255) return res.status(400).json({ error: 'El título admite hasta 255 caracteres' });
  if (!title && !imageUrl && !body) {
    return res.status(400).json({ error: 'Debes incluir al menos un título, una imagen o un mensaje' });
  }
  if (body.length > 1000) return res.status(400).json({ error: 'El mensaje admite hasta 1000 caracteres' });
  if (!ctaLabel || ctaLabel.length > 80) return res.status(400).json({ error: 'El texto del botón admite hasta 80 caracteres' });
  if (ctaUrl && !ctaUrl.startsWith('/') && !/^https:\/\//i.test(ctaUrl)) {
    return res.status(400).json({ error: 'El enlace debe iniciar con / o usar HTTPS' });
  }
  if (startsAt && !Number.isFinite(new Date(startsAt).getTime())) return res.status(400).json({ error: 'La fecha de inicio no es válida' });
  if (endsAt && !Number.isFinite(new Date(endsAt).getTime())) return res.status(400).json({ error: 'La fecha de cierre no es válida' });
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
    return res.status(400).json({ error: 'La fecha de cierre debe ser posterior al inicio' });
  }
  try {
    const { rows } = await pool.query('SELECT id FROM pedidos_app_announcements LIMIT 1');
    if (rows.length > 0) {
      const id = rows[0].id;
      const keepStoredImage = isManagedMediaUrl(imageUrl, 'announcements', id);
      const updated = keepStoredImage
        ? await pool.query(
          `UPDATE pedidos_app_announcements
           SET title=$1, body=$2, cta_label=$3, cta_url=$4, starts_at=$5, ends_at=$6,
               display_frequency=$7, is_active=$8, updated_at=CURRENT_TIMESTAMP
           WHERE id=$9 RETURNING *`,
          [title, body, ctaLabel, ctaUrl, startsAt, endsAt, displayFrequency, Boolean(req.body.is_active), id]
        )
        : await pool.query(
          `UPDATE pedidos_app_announcements
           SET title=$1, image_url=$2, body=$3, cta_label=$4, cta_url=$5, starts_at=$6,
               ends_at=$7, display_frequency=$8, is_active=$9, updated_at=CURRENT_TIMESTAMP
           WHERE id=$10 RETURNING *`,
          [title, imageUrl, body, ctaLabel, ctaUrl, startsAt, endsAt, displayFrequency, Boolean(req.body.is_active), id]
        );
      res.json({ status: 'ok', announcement: announcementForResponse(req, { ...updated.rows[0], has_image: Boolean(updated.rows[0].image_url) }) });
    } else {
      const inserted = await pool.query(
        `INSERT INTO pedidos_app_announcements
         (title, image_url, body, cta_label, cta_url, starts_at, ends_at, display_frequency, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [title, imageUrl, body, ctaLabel, ctaUrl, startsAt, endsAt, displayFrequency, Boolean(req.body.is_active)]
      );
      res.status(201).json({ status: 'ok', announcement: announcementForResponse(req, { ...inserted.rows[0], has_image: Boolean(inserted.rows[0].image_url) }) });
    }
  } catch (error) {
    sendInternalError(res, error);
  }
});

// ================= REPORTES =================
function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shiftIsoDate(value, days) {
  const parsed = new Date(`${value}T12:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

function reportPercentageChange(current, previous) {
  const currentValue = Number(current || 0);
  const previousValue = Number(previous || 0);
  if (!previousValue) return currentValue ? 100 : 0;
  return Math.round(((currentValue - previousValue) / Math.abs(previousValue)) * 1000) / 10;
}

function buildReportData(orderRows, purchaseRows, orderCostsRows = [], expenseRows = []) {
  const completedStatuses = new Set(['Completado', 'Entregado']);
  const completedOrders = orderRows.filter((order) => completedStatuses.has(order.status));
  const customers = new Set();
  const salesByDate = {};
  const salesByCategory = {};
  const salesByPayment = {};
  const ordersByStatus = {};
  const salesByProduct = {};
  const topCustomers = {};

  for (const order of orderRows) {
    const status = order.status || 'Sin estado';
    ordersByStatus[status] = (ordersByStatus[status] || 0) + 1;
  }

  for (const order of completedOrders) {
    const total = Number(order.total || 0);
    const name = String(order.customer_name || 'Cliente sin nombre').trim();
    const phone = String(order.customer_phone || '').trim();
    const clientKey = `${name.toLowerCase()}-${phone}`;
    const reportDate = order.report_date;
    customers.add(clientKey);
    salesByDate[reportDate] = (salesByDate[reportDate] || 0) + total;
    const rawMethod = String(order.payment_method || 'Efectivo').trim();
    if (rawMethod.toLowerCase() === 'compartido') {
      let ef = 0;
      let tr = 0;
      if (order.notes) {
        const efMatch = order.notes.match(/\$([\d.,]+)\s*efectivo/i);
        const trMatch = order.notes.match(/\$([\d.,]+)\s*transferencia/i);
        if (efMatch) ef = parseInt(efMatch[1].replace(/[.,]/g, ''), 10);
        if (trMatch) tr = parseInt(trMatch[1].replace(/[.,]/g, ''), 10);
      }
      if (ef + tr > 0) {
        salesByPayment['Efectivo'] = (salesByPayment['Efectivo'] || 0) + ef;
        salesByPayment['Transferencia'] = (salesByPayment['Transferencia'] || 0) + tr;
      } else {
        salesByPayment['Efectivo'] = (salesByPayment['Efectivo'] || 0) + Math.round(total / 2);
        salesByPayment['Transferencia'] = (salesByPayment['Transferencia'] || 0) + (total - Math.round(total / 2));
      }
    } else {
      const displayMethod = rawMethod.toLowerCase() === 'transferencia' ? 'Transferencia' : (rawMethod.toLowerCase() === 'efectivo' ? 'Efectivo' : rawMethod);
      salesByPayment[displayMethod] = (salesByPayment[displayMethod] || 0) + total;
    }

    if (!topCustomers[clientKey]) {
      topCustomers[clientKey] = { name, phone, total: 0, count: 0, products: {}, orderHistory: [] };
    }
    const customer = topCustomers[clientKey];
    customer.total += total;
    customer.count += 1;
    customer.orderHistory.push({ date: order.created_at, total, cart: Array.isArray(order.cart_json) ? order.cart_json : [] });

    const cart = Array.isArray(order.cart_json) ? order.cart_json : [];
    for (const item of cart) {
      const productName = String(item.title || 'Producto');
      const category = String(item.category || 'Otros');
      const quantity = Math.max(0, Number(item.qty || item.quantity || 1));
      const itemTotal = Math.max(0, Number(item.price || 0) * quantity);
      salesByCategory[category] = (salesByCategory[category] || 0) + itemTotal;
      if (!salesByProduct[productName]) salesByProduct[productName] = { name: productName, category, quantity: 0, total: 0 };
      salesByProduct[productName].quantity += quantity;
      salesByProduct[productName].total += itemTotal;
      customer.products[productName] = (customer.products[productName] || 0) + quantity;
    }
  }

  const totalSales = completedOrders.reduce((sum, order) => sum + Number(order.total || 0), 0);
  const deliveryRevenue = completedOrders.reduce((sum, order) => sum + Number(order.delivery_fee || 0), 0);
  const productSales = totalSales - deliveryRevenue;
  const totalPurchases = purchaseRows.reduce((sum, purchase) => sum + Number(purchase.total_amount || purchase.total_cost || 0), 0);
  const totalExpenses = (expenseRows || []).reduce((sum, expense) => sum + Number(expense.amount || 0), 0);
  const externalOrders = completedOrders.filter((order) => String(order.delivery_provider_type || '').startsWith('external_'));
  const allDeliveryOrders = completedOrders.filter((order) =>
    String(order.delivery_type || '').toLowerCase() === 'domicilio' &&
    (String(order.delivery_provider_type || '').startsWith('external_') || order.delivery_user_id != null || (order.driver_name && order.driver_name !== 'Sin mensajero'))
  );
  const externalDeliveryCost = externalOrders.reduce((sum, order) => sum + Number(order.external_delivery_cost || 0), 0);
  const externalDeliveryRevenue = externalOrders.reduce((sum, order) => sum + Number(order.delivery_fee || 0), 0);
  const totalCogs = completedOrders.reduce((sum, order) => sum + Number(order.total_cogs || 0), 0);
  const pendingOrders = orderRows.filter((order) => ['Pendiente Pago', 'Pendiente'].includes(order.status));
  const pendingPaymentTotal = pendingOrders.reduce((sum, order) => sum + Number(order.total || 0), 0);

  // Flujo de caja real: Total dinero cobrado - compras de insumos pagadas - gastos operativos - fletes mensajeros
  const flujoCajaReal = totalSales - totalPurchases - totalExpenses - externalDeliveryCost;
  // Ganancia neta de comida (sin envíos)
  const gananciaNetaComida = productSales - totalPurchases - totalExpenses;
  // Utilidad bruta teórica según recetas (COGS)
  const grossProfit = totalSales - totalCogs - externalDeliveryCost;
  const cancelled = orderRows.filter((order) => order.status === 'Cancelado').length;
  // Group COGS by order_id and product_id
  const cogsByProduct = {};
  for (const cost of orderCostsRows) {
    const key = String(cost.product_title || cost.product_id);
    if (!cogsByProduct[key]) cogsByProduct[key] = { cogs: 0, components: [] };
    cogsByProduct[key].cogs += Number(cost.total_cost || 0);
    if (cost.component_title) {
      cogsByProduct[key].components.push({
        title: cost.component_title,
        qty: Number(cost.quantity),
        unit_cost: Number(cost.unit_cost),
        total_cost: Number(cost.total_cost)
      });
    }
  }

  // Build profitability list for all sold products/combos
  const profitabilityList = Object.values(salesByProduct).map((item) => {
    const cogsData = cogsByProduct[item.name] || { cogs: 0 };
    const cogs = Math.round(cogsData.cogs);
    const profit = Math.round(item.total - cogs);
    const margin = item.total > 0 ? Math.round((profit / item.total) * 1000) / 10 : 0;
    const isCombo = item.category === 'Combos' || item.name.toLowerCase().includes('combo');
    return {
      name: item.name,
      category: item.category,
      is_combo: isCombo,
      quantity: item.quantity,
      revenue: Math.round(item.total),
      cogs,
      profit,
      margin,
    };
  });

  const mostProfitableProduct = [...profitabilityList].filter(p => !p.is_combo).sort((a, b) => b.profit - a.profit)[0] || null;
  const leastProfitableProduct = [...profitabilityList].filter(p => !p.is_combo).sort((a, b) => a.profit - b.profit)[0] || null;
  const mostProfitableCombo = [...profitabilityList].filter(p => p.is_combo).sort((a, b) => b.profit - a.profit)[0] || null;
  const leastProfitableCombo = [...profitabilityList].filter(p => p.is_combo).sort((a, b) => a.profit - b.profit)[0] || null;

  const topProducts = Object.values(salesByProduct).sort((a, b) => b.total - a.total).slice(0, 10);
  const clientList = Object.values(topCustomers).map((customer) => {
    const favoriteProduct = Object.entries(customer.products).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Ninguno';
    return { ...customer, favoriteProduct };
  }).sort((a, b) => b.total - a.total).slice(0, 10);

  return {
    kpis: {
      totalVentas: Math.round(totalSales),
      ventasProductos: Math.round(productSales),
      ingresoDomicilios: Math.round(deliveryRevenue),
      pedidosRealizados: orderRows.length,
      pedidosCompletados: completedOrders.length,
      pedidosCancelados: cancelled,
      pedidosPendientesPago: pendingOrders.length,
      carteraPendienteCobro: Math.round(pendingPaymentTotal),
      clientesAtendidos: customers.size,
      ticketPromedio: completedOrders.length ? Math.round(totalSales / completedOrders.length) : 0,
      flujoCajaReal: Math.round(flujoCajaReal),
      gananciaNetaComida: Math.round(gananciaNetaComida),
      totalCompras: Math.round(totalPurchases),
      totalGastos: Math.round(totalExpenses),
      costoMercanciaVendida: Math.round(totalCogs),
      utilidadBruta: Math.round(grossProfit),
      domiciliosExternos: externalOrders.length,
      costoDomiciliosExternos: Math.round(externalDeliveryCost),
      ingresoDomiciliosExternos: Math.round(externalDeliveryRevenue),
      margenLogisticoExterno: Math.round(externalDeliveryRevenue - externalDeliveryCost),
      margenUtilidad: totalSales ? Math.round((grossProfit / totalSales) * 1000) / 10 : 0,
      margenFlujoCaja: totalSales ? Math.round((flujoCajaReal / totalSales) * 1000) / 10 : 0,
      productoMasRentable: mostProfitableProduct?.name || '—',
      productoMenosRentable: leastProfitableProduct?.name || '—',
      comboMasRentable: mostProfitableCombo?.name || '—',
      comboMenosRentable: leastProfitableCombo?.name || '—',
      tasaFinalizacion: orderRows.length ? Math.round((completedOrders.length / orderRows.length) * 1000) / 10 : 0,
    },
    charts: {
      ventas: Object.entries(salesByDate).sort(([a], [b]) => a.localeCompare(b)).map(([date, ventas]) => ({ date, ventas: Math.round(ventas) })),
      categorias: Object.entries(salesByCategory).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value: Math.round(value) })),
      pagos: Object.entries(salesByPayment).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value: Math.round(value) })),
      estados: Object.entries(ordersByStatus).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value })),
    },
    lists: { 
      productos: topProducts,
      rentabilidad: profitabilityList.sort((a, b) => b.profit - a.profit), 
      clientes: clientList,
      domicilios: (() => {
        const companyStats = {};
        for (const o of externalOrders) {
          const comp = String(o.external_company_name || 'Sin empresa');
          if (!companyStats[comp]) {
            companyStats[comp] = {
              name: comp,
              company_id: o.external_delivery_company_id,
              is_internal: Boolean(comp.includes('Interno') || o.delivery_user_id != null),
              count: 0,
              cost: 0,
              revenue: 0,
              durations: [],
              drivers: new Set(),
            };
          }
          companyStats[comp].count += 1;
          companyStats[comp].cost += Number(o.external_delivery_cost || 0);
          companyStats[comp].revenue += Number(o.delivery_fee || 0);
          if (o.delivery_duration_seconds) companyStats[comp].durations.push(Number(o.delivery_duration_seconds));
          if (o.driver_name && o.driver_name !== 'Sin mensajero') companyStats[comp].drivers.add(o.driver_name);
        }
        return Object.values(companyStats).map(c => ({
          name: c.name,
          company_id: c.company_id,
          is_internal: c.is_internal,
          count: c.count,
          cost: Math.round(c.cost),
          revenue: Math.round(c.revenue),
          margin: Math.round(c.revenue - c.cost),
          drivers_count: c.drivers.size,
          avg_duration_mins: c.durations.length ? Math.round((c.durations.reduce((a, b) => a + b, 0) / c.durations.length) / 60) : null
        })).sort((a, b) => b.count - a.count);
      })(),
      domicilios_empresas: (() => {
        const companyStats = {};
        for (const o of allDeliveryOrders) {
          const comp = String(o.external_company_name || 'Sin empresa');
          if (!companyStats[comp]) {
            companyStats[comp] = {
              name: comp,
              company_id: o.external_delivery_company_id,
              count: 0,
              cost: 0,
              revenue: 0,
              durations: [],
              drivers: new Set(),
            };
          }
          companyStats[comp].count += 1;
          companyStats[comp].cost += Number(o.external_delivery_cost || 0);
          companyStats[comp].revenue += Number(o.delivery_fee || 0);
          if (o.delivery_duration_seconds) companyStats[comp].durations.push(Number(o.delivery_duration_seconds));
          if (o.driver_name && o.driver_name !== 'Sin mensajero') companyStats[comp].drivers.add(o.driver_name);
        }
        return Object.values(companyStats).map(c => ({
          name: c.name,
          company_id: c.company_id,
          count: c.count,
          cost: Math.round(c.cost),
          revenue: Math.round(c.revenue),
          margin: Math.round(c.revenue - c.cost),
          drivers_count: c.drivers.size,
          avg_duration_mins: c.durations.length ? Math.round((c.durations.reduce((a, b) => a + b, 0) / c.durations.length) / 60) : null
        })).sort((a, b) => b.count - a.count);
      })(),
      domicilios_mensajeros: (() => {
        const driverStats = {};
        for (const o of allDeliveryOrders) {
          const driverName = String(o.driver_name || 'Sin mensajero');
          const compName = String(o.external_company_name || 'Sin empresa');
          const driverKey = `${driverName}-${compName}`;
          if (!driverStats[driverKey]) {
            driverStats[driverKey] = {
              name: driverName,
              company: compName,
              is_internal: Boolean(o.delivery_user_id != null || compName.includes('Interno')),
              phone: o.driver_phone || '',
              plate: o.driver_plate || '—',
              vehicle_type: o.driver_vehicle_type || 'Moto',
              count: 0,
              cost: 0,
              revenue: 0,
              durations: []
            };
          }
          driverStats[driverKey].count += 1;
          driverStats[driverKey].cost += Number(o.external_delivery_cost || 0);
          driverStats[driverKey].revenue += Number(o.delivery_fee || 0);
          if (o.delivery_duration_seconds) driverStats[driverKey].durations.push(Number(o.delivery_duration_seconds));
        }
        return Object.values(driverStats).map(d => ({
          ...d,
          cost: Math.round(d.cost),
          revenue: Math.round(d.revenue),
          margin: Math.round(d.revenue - d.cost),
          avg_duration_mins: d.durations.length ? Math.round((d.durations.reduce((a, b) => a + b, 0) / d.durations.length) / 60) : null
        })).sort((a, b) => b.count - a.count);
      })(),
      domicilios_detalle: allDeliveryOrders.map(o => ({
        id: o.id,
        date: o.created_at,
        delivered_at: o.delivered_at,
        customer_name: o.customer_name || 'Sin nombre',
        customer_phone: o.customer_phone || '',
        destination: [o.barrio, o.address].filter(Boolean).join(', ') || 'Sin dirección registrada',
        company_name: o.external_company_name || 'Sin empresa',
        is_internal: Boolean(o.delivery_user_id != null || String(o.external_company_name || '').includes('Interno')),
        driver_name: o.driver_name || 'Sin mensajero',
        driver_phone: o.driver_phone || '',
        driver_plate: o.driver_plate || '—',
        driver_vehicle_type: o.driver_vehicle_type || 'Moto',
        fee: Number(o.delivery_fee || 0),
        cost: Number(o.external_delivery_cost || 0),
        margin: Number(o.delivery_fee || 0) - Number(o.external_delivery_cost || 0),
        status: o.status,
        duration_mins: o.delivery_duration_seconds ? Math.max(1, Math.round(o.delivery_duration_seconds / 60)) : null
      })).sort((a, b) => b.id - a.id)
    },
  };
}

app.get('/api/pedidos/admin/reports', authenticateToken, requirePermission('Reportes', 'ver'), async (req, res) => {
  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
    const from = String(req.query.from || shiftIsoDate(today, -29));
    const to = String(req.query.to || today);
    if (!validIsoDate(from) || !validIsoDate(to) || from > to) {
      return res.status(400).json({ status: 'error', error: 'El rango de fechas no es válido' });
    }
    const days = Math.round((new Date(`${to}T12:00:00Z`) - new Date(`${from}T12:00:00Z`)) / 86400000) + 1;
    if (days > 366) return res.status(400).json({ status: 'error', error: 'El reporte admite un máximo de 366 días' });
    const previousTo = shiftIsoDate(from, -1);
    const previousFrom = shiftIsoDate(previousTo, -(days - 1));
    const orderSql = `
      SELECT o.id, o.customer_name, o.customer_phone, o.payment_method, o.total, o.cart_json, o.status,
             o.delivery_fee, o.delivery_provider_type, o.external_delivery_cost, COALESCE(o.total_cogs, 0) as total_cogs,
             o.created_at, o.delivered_at, o.delivery_duration_seconds, o.address, o.barrio,
             o.external_delivery_company_id, o.external_driver_id, o.delivery_user_id, o.delivery_type,
             COALESCE(c.name, CASE WHEN o.delivery_user_id IS NOT NULL THEN 'Interno (Flota Propia)' ELSE 'Sin empresa' END) AS external_company_name,
             COALESCE(d.name, o.external_driver_name, u.name, 'Sin mensajero') AS driver_name,
             COALESCE(d.phone, o.external_driver_phone, u.phone, '') AS driver_phone,
             COALESCE(d.vehicle_plate, o.external_vehicle_id, dp.plate, '—') AS driver_plate,
             COALESCE(d.vehicle_type, dp.vehicle_type, 'Moto') AS driver_vehicle_type,
             TO_CHAR(o.created_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD') AS report_date
      FROM pedidos_app_orders o
      LEFT JOIN pedidos_app_delivery_companies c ON c.id = o.external_delivery_company_id
      LEFT JOIN pedidos_app_delivery_company_drivers d ON d.id = o.external_driver_id
      LEFT JOIN pedidos_app_users u ON u.id = o.delivery_user_id
      LEFT JOIN pedidos_app_delivery_profiles dp ON dp.user_id = o.delivery_user_id
      WHERE (o.created_at AT TIME ZONE 'America/Bogota')::date BETWEEN $1::date AND $2::date
      ORDER BY o.created_at ASC`;
    const purchaseSql = `
      SELECT COALESCE(total_cost, 0) AS total_amount FROM pedidos_app_inventory_purchases
      WHERE purchase_date BETWEEN $1::date AND $2::date`;
    const expenseSql = `
      SELECT amount, category, description, expense_date FROM pedidos_app_expenses
      WHERE expense_date BETWEEN $1::date AND $2::date`;

    const [ordersResult, purchasesResult, expensesResult, previousOrdersResult, previousPurchasesResult, previousExpensesResult, inventoryResult] = await Promise.all([
      pool.query(orderSql, [from, to]),
      pool.query(purchaseSql, [from, to]),
      pool.query(expenseSql, [from, to]),
      pool.query(orderSql, [previousFrom, previousTo]),
      pool.query(purchaseSql, [previousFrom, previousTo]),
      pool.query(expenseSql, [previousFrom, previousTo]),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE track_stock = TRUE AND COALESCE(stock, 0) <= 0)::int AS out_of_stock,
          COUNT(*) FILTER (WHERE track_stock = TRUE AND COALESCE(stock, 0) > 0 AND stock <= COALESCE(low_stock_threshold, 5))::int AS low_stock
        FROM pedidos_app_products WHERE status = 'Activo'`),
    ]);

    const orderIds = ordersResult.rows.filter(o => ['Completado', 'Entregado'].includes(o.status)).map(o => o.id);
    let orderCostsRows = [];
    if (orderIds.length > 0) {
      const costsRes = await pool.query(`
        SELECT c.*, p.title AS product_title, p_comp.title AS component_title
        FROM pedidos_app_order_item_costs c
        JOIN pedidos_app_products p ON p.id = c.product_id
        LEFT JOIN pedidos_app_products p_comp ON p_comp.id = c.component_product_id
        WHERE c.order_id = ANY($1::int[])
      `, [orderIds]);
      orderCostsRows = costsRes.rows;
    }

    const prevOrderIds = previousOrdersResult.rows.filter(o => ['Completado', 'Entregado'].includes(o.status)).map(o => o.id);
    let prevOrderCostsRows = [];
    if (prevOrderIds.length > 0) {
      const prevCostsRes = await pool.query(`
        SELECT c.*, p.title AS product_title, p_comp.title AS component_title
        FROM pedidos_app_order_item_costs c
        JOIN pedidos_app_products p ON p.id = c.product_id
        LEFT JOIN pedidos_app_products p_comp ON p_comp.id = c.component_product_id
        WHERE c.order_id = ANY($1::int[])
      `, [prevOrderIds]);
      prevOrderCostsRows = prevCostsRes.rows;
    }

    const current = buildReportData(ordersResult.rows, purchasesResult.rows, orderCostsRows, expensesResult.rows);
    const previous = buildReportData(previousOrdersResult.rows, previousPurchasesResult.rows, prevOrderCostsRows, previousExpensesResult.rows);
    const trendKeys = ['totalVentas', 'pedidosRealizados', 'clientesAtendidos', 'ticketPromedio', 'utilidadBruta', 'flujoCajaReal'];
    const trends = Object.fromEntries(trendKeys.map((key) => [key, reportPercentageChange(current.kpis[key], previous.kpis[key])]));

    res.json({
      status: 'ok',
      ...current,
      trends,
      alerts: inventoryResult.rows[0] || { out_of_stock: 0, low_stock: 0 },
      meta: { from, to, previousFrom, previousTo, days, timezone: 'America/Bogota' },
    });
  } catch (error) {
    console.error('Error generating reports:', error);
    sendInternalError(res, error);
  }
});

// ================= GASTOS =================
app.get('/api/pedidos/admin/expenses', authenticateToken, requirePermission('Gastos', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pedidos_app_expenses ORDER BY expense_date DESC, id DESC');
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar los gastos.', { component: 'expenses' });
  }
});

app.post('/api/pedidos/admin/expenses', authenticateToken, requirePermission('Gastos', 'crear'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { category, description, amount, subtotal, iva, iva_percentage, expense_date, payment_method, receipt_url, items, provider } = req.body;
    
    let parsedItems = [];
    if (typeof items === 'string') {
      try { parsedItems = JSON.parse(items); } catch(e){}
    } else if (Array.isArray(items)) {
      parsedItems = items;
    }

    const cleanAmount = Number(amount) || 0;
    const cleanSubtotal = Number(subtotal) || 0;
    const cleanIva = Number(iva) || 0;
    const cleanIvaPercentage = Number(iva_percentage) || 0;

    const { rows } = await client.query(
      `INSERT INTO pedidos_app_expenses (category, description, amount, subtotal, iva, iva_percentage, expense_date, payment_method, receipt_url, items, provider) 
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, CURRENT_DATE), COALESCE($8, 'Efectivo'), $9, $10, $11) RETURNING *`,
      [category, description, cleanAmount, cleanSubtotal, cleanIva, cleanIvaPercentage, expense_date || null, payment_method || 'Efectivo', receipt_url || null, JSON.stringify(parsedItems), provider || null]
    );
    const expense = rows[0];

    // Gastos Operativos: 100% desacoplado de inventario (no altera stock ni Kardex)
    await client.query('COMMIT');
    res.json({ status: 'ok', data: expense });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, err, 'No fue posible registrar el gasto.', { component: 'expenses' });
  } finally {
    client.release();
  }
});

app.put('/api/pedidos/admin/expenses/:id', authenticateToken, requirePermission('Gastos', 'editar'), async (req, res) => {
  try {
    const { id } = req.params;
    const { category, description, amount, subtotal, iva, iva_percentage, expense_date, payment_method, receipt_url, items, provider } = req.body;
    const cleanAmount = Number(amount) || 0;
    const cleanSubtotal = Number(subtotal) || 0;
    const cleanIva = Number(iva) || 0;
    const cleanIvaPercentage = Number(iva_percentage) || 0;
    const { rows } = await pool.query(
      `UPDATE pedidos_app_expenses SET category = $1, description = $2, amount = $3, subtotal = $4, iva = $5, iva_percentage = $6, expense_date = COALESCE($7, CURRENT_DATE), payment_method = COALESCE($8, 'Efectivo'), receipt_url = $9, items = $10, provider = $11 WHERE id = $12 RETURNING *`,
      [category, description, cleanAmount, cleanSubtotal, cleanIva, cleanIvaPercentage, expense_date || null, payment_method || 'Efectivo', receipt_url || null, items ? (typeof items === 'string' ? items : JSON.stringify(items)) : '[]', provider || null, id]
    );
    res.json({ status: 'ok', data: rows[0] });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible actualizar el gasto.', { component: 'expenses' });
  }
});

app.delete('/api/pedidos/admin/expenses/:id', authenticateToken, requirePermission('Gastos', 'eliminar'), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM pedidos_app_expenses WHERE id = $1', [id]);
    res.json({ status: 'ok' });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible eliminar el gasto.', { component: 'expenses' });
  }
});

// ================= CIERRES CONTABLES =================
function validateClosurePeriod(startDate, endDate) {
  if (!validIsoDate(startDate) || !validIsoDate(endDate)) return 'Las fechas del cierre no son válidas';
  if (startDate > endDate) return 'La fecha inicial debe ser anterior o igual a la final';
  const days = Math.round((new Date(`${endDate}T12:00:00Z`) - new Date(`${startDate}T12:00:00Z`)) / 86400000);
  if (days > 366) return 'Un cierre no puede abarcar más de 366 días';
  return '';
}

async function buildClosurePreview(startDate, endDate, db = pool) {
  const [ordersRes, cancelledRes, expensesRes, invRes] = await Promise.all([
    db.query(`SELECT id, total, payment_method, cart_json, delivery_provider_type, external_delivery_cost, COALESCE(total_cogs, 0) AS total_cogs
      FROM pedidos_app_orders
      WHERE (created_at AT TIME ZONE 'America/Bogota')::date BETWEEN $1 AND $2
        AND status IN ('Entregado', 'Completado')`, [startDate, endDate]),
    db.query(`SELECT COUNT(*)::int AS count FROM pedidos_app_orders
      WHERE (created_at AT TIME ZONE 'America/Bogota')::date BETWEEN $1 AND $2 AND status = 'Cancelado'`, [startDate, endDate]),
    db.query('SELECT category, amount FROM pedidos_app_expenses WHERE expense_date BETWEEN $1 AND $2', [startDate, endDate]),
    db.query(`SELECT name AS product_name, unit, COALESCE(stock, 0)::numeric AS quantity,
      ROUND(COALESCE(stock, 0)::numeric * COALESCE(unit_cost, average_cost, 0)::numeric, 2) AS value
      FROM pedidos_app_inventory WHERE track_stock = TRUE
      UNION ALL
      SELECT title AS product_name, COALESCE(inventory_unit, 'unidad') AS unit, COALESCE(stock, 0)::numeric AS quantity,
      ROUND(COALESCE(stock, 0)::numeric * COALESCE(inventory_unit_cost, average_cost, 0)::numeric, 2) AS value
      FROM pedidos_app_products WHERE track_stock = TRUE AND stock > 0
      ORDER BY product_name`),
  ]);

  const metodosPago = {};
  const categoriasVentas = {};
  let totalVentas = 0;
  const orderIds = [];

  for (const order of ordersRes.rows) {
    orderIds.push(order.id);
    const total = Number(order.total || 0);
    totalVentas += total;
    const rawMethod = String(order.payment_method || 'Efectivo').trim();
    if (rawMethod.toLowerCase() === 'compartido') {
      let ef = 0;
      let tr = 0;
      if (order.notes) {
        const efMatch = order.notes.match(/\$([\d.,]+)\s*efectivo/i);
        const trMatch = order.notes.match(/\$([\d.,]+)\s*transferencia/i);
        if (efMatch) ef = parseInt(efMatch[1].replace(/[.,]/g, ''), 10);
        if (trMatch) tr = parseInt(trMatch[1].replace(/[.,]/g, ''), 10);
      }
      if (ef + tr > 0) {
        metodosPago['Efectivo'] = (metodosPago['Efectivo'] || 0) + ef;
        metodosPago['Transferencia'] = (metodosPago['Transferencia'] || 0) + tr;
      } else {
        metodosPago['Efectivo'] = (metodosPago['Efectivo'] || 0) + Math.round(total / 2);
        metodosPago['Transferencia'] = (metodosPago['Transferencia'] || 0) + (total - Math.round(total / 2));
      }
    } else {
      const displayMethod = rawMethod.toLowerCase() === 'transferencia' ? 'Transferencia' : (rawMethod.toLowerCase() === 'efectivo' ? 'Efectivo' : rawMethod);
      metodosPago[displayMethod] = (metodosPago[displayMethod] || 0) + total;
    }
    const cart = Array.isArray(order.cart_json) ? order.cart_json : [];
    for (const item of cart) {
      const quantity = Math.max(0, Number(item.quantity || item.qty || 1));
      const category = String(item.category || 'General');
      categoriasVentas[category] = (categoriasVentas[category] || 0) + Number(item.price || 0) * quantity;
    }
  }

  let totalCostoProduccion = 0;
  const desgloseCostos = {};

  if (orderIds.length > 0) {
    // 1. Obtener costos registrados por producto en pedidos_app_order_item_costs
    const itemCostsRes = await db.query(`
      SELECT 
        c.order_id,
        c.product_id,
        COALESCE(p.title, 'Producto') AS product_title,
        SUM(c.total_cost) AS total_cost
      FROM pedidos_app_order_item_costs c
      LEFT JOIN pedidos_app_products p ON p.id = c.product_id
      WHERE c.order_id = ANY($1::int[])
      GROUP BY c.order_id, c.product_id, p.title
    `, [orderIds]);

    const costedOrders = new Set();
    for (const row of itemCostsRes.rows) {
      costedOrders.add(row.order_id);
      const title = row.product_title || 'Producto';
      const cost = Math.round(Number(row.total_cost || 0));
      if (cost > 0) {
        desgloseCostos[title] = (desgloseCostos[title] || 0) + cost;
        totalCostoProduccion += cost;
      }
    }

    // 2. Para pedidos o ítems que no tengan registro en order_item_costs, calcular desde recetas e insumos
    const recipeCostsRes = await db.query(`
      SELECT 
        p.id AS product_id,
        p.title,
        COALESCE(p.inventory_unit_cost, 0) AS direct_unit_cost,
        COALESCE(SUM(pr.quantity * COALESCE(inv.unit_cost, inv.average_cost, 0)), 0) AS recipe_unit_cost
      FROM pedidos_app_products p
      LEFT JOIN pedidos_app_product_recipes pr ON pr.product_id = p.id
      LEFT JOIN pedidos_app_inventory inv ON inv.id = pr.inventory_id
      GROUP BY p.id, p.title, p.inventory_unit_cost
    `);

    const productCostMap = {};
    for (const r of recipeCostsRes.rows) {
      const unitCost = Number(r.recipe_unit_cost) > 0 ? Number(r.recipe_unit_cost) : Number(r.direct_unit_cost);
      productCostMap[String(r.product_id)] = { title: r.title, unitCost };
      if (r.title) productCostMap[r.title.toLowerCase().trim()] = { title: r.title, unitCost };
    }

    // 3. Revisar pedidos sin costeo detallado en order_item_costs
    for (const order of ordersRes.rows) {
      if (costedOrders.has(order.id)) continue;

      const cart = Array.isArray(order.cart_json) ? order.cart_json : [];
      let orderComputedCost = 0;

      for (const item of cart) {
        const id = String(item.id || item.product_id || item.productId || '');
        const title = String(item.title || item.name || 'Producto').trim();
        const qty = Math.max(0, Number(item.quantity || item.qty || 1));
        const matched = productCostMap[id] || productCostMap[title.toLowerCase()];
        const unitCost = matched ? matched.unitCost : 0;
        const lineCost = Math.round(unitCost * qty);

        if (lineCost > 0) {
          const itemTitle = matched?.title || title;
          desgloseCostos[itemTitle] = (desgloseCostos[itemTitle] || 0) + lineCost;
          orderComputedCost += lineCost;
        }
      }

      // Si el pedido tiene total_cogs precalculado y los ítems no tenían receta registrada
      const orderCogs = Math.round(Number(order.total_cogs || 0));
      if (orderComputedCost === 0 && orderCogs > 0) {
        const fallbackTitle = cart[0]?.title || 'Productos varios';
        desgloseCostos[fallbackTitle] = (desgloseCostos[fallbackTitle] || 0) + orderCogs;
        totalCostoProduccion += orderCogs;
      } else {
        totalCostoProduccion += orderComputedCost;
      }
    }
  }

  let totalGastos = 0;
  const desgloseGastos = {};
  for (const expense of expensesRes.rows) {
    const amount = Number(expense.amount || 0);
    totalGastos += amount;
    const category = expense.category || 'Otros';
    desgloseGastos[category] = (desgloseGastos[category] || 0) + amount;
  }

  const costoDomiciliosExternos = ordersRes.rows.reduce((sum, order) =>
    sum + (String(order.delivery_provider_type || '').startsWith('external_') ? Number(order.external_delivery_cost || 0) : 0), 0);
  if (costoDomiciliosExternos > 0) {
    totalGastos += costoDomiciliosExternos;
    desgloseGastos['Operadores logísticos externos'] = costoDomiciliosExternos;
  }

  const inventarioSnapshot = invRes.rows.map((row) => ({
    name: row.product_name,
    unit: row.unit,
    quantity: Number(row.quantity),
    value: Math.round(Number(row.value || 0))
  }));
  const totalInventarioValorizado = inventarioSnapshot.reduce((sum, item) => sum + item.value, 0);

  const efectivoEsperado = Object.entries(metodosPago).reduce((sum, [method, value]) =>
    sum + (/efectivo/i.test(method) ? Number(value) : 0), 0);

  return {
    totalVentas,
    totalPedidos: ordersRes.rows.length,
    pedidosCancelados: cancelledRes.rows[0].count,
    totalCostoProduccion,
    totalGastos,
    costoDomiciliosExternos,
    utilidadNeta: totalVentas - totalCostoProduccion - totalGastos,
    margenBruto: totalVentas ? Math.round(((totalVentas - totalCostoProduccion) / totalVentas) * 1000) / 10 : 0,
    efectivoEsperado,
    metodosPago,
    categoriasVentas,
    desgloseCostos,
    desgloseGastos,
    inventarioSnapshot,
    totalInventarioValorizado
  };
}

app.get('/api/pedidos/admin/closures/preview', authenticateToken, requirePermission('Cierre Contable', 'ver'), async (req, res) => {
  const { startDate, endDate } = req.query;
  const invalid = validateClosurePeriod(startDate, endDate);
  if (invalid) return res.status(400).json({ error: invalid });
  try { res.json({ status: 'ok', data: await buildClosurePreview(startDate, endDate) }); }
  catch (err) { return sendInternalError(res, err, 'No fue posible generar la vista previa del cierre.', { component: 'closures' }); }
});

app.post('/api/pedidos/admin/closures', authenticateToken, requirePermission('Cierre Contable', 'cerrar_caja'), async (req, res) => {
  const { startDate, endDate } = req.body;
  const invalid = validateClosurePeriod(startDate, endDate);
  if (invalid) return res.status(400).json({ error: invalid });
  const notes = String(req.body.notes || '').trim().slice(0, 2000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('distrito-accounting-closure'))");
    const overlap = await client.query(`SELECT id FROM pedidos_app_closures
      WHERE status='Cerrado' AND NOT (end_date < $1 OR start_date > $2) LIMIT 1`, [startDate, endDate]);
    if (overlap.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `El período se cruza con el cierre #${overlap.rows[0].id}` });
    }
    const summary = await buildClosurePreview(startDate, endDate, client);
    const cashCounted = req.body.cashCounted === '' || req.body.cashCounted == null
      ? summary.efectivoEsperado : Math.round(Number(req.body.cashCounted));
    if (!Number.isFinite(cashCounted) || cashCounted < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'El efectivo contado no es válido' });
    }
    summary.efectivoContado = cashCounted;
    summary.diferenciaEfectivo = cashCounted - summary.efectivoEsperado;
    const { rows } = await client.query(`INSERT INTO pedidos_app_closures
      (start_date, end_date, total_sales, total_costs, total_expenses, net_profit,
       summary_json, closed_by, orders_count, cancelled_orders, cash_expected,
       cash_counted, cash_difference, notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [startDate, endDate, summary.totalVentas, summary.totalCostoProduccion, summary.totalGastos,
      summary.utilidadNeta, JSON.stringify(summary), req.user?.username || req.body.closedBy || 'Administrador',
      summary.totalPedidos, summary.pedidosCancelados, summary.efectivoEsperado, cashCounted,
      summary.diferenciaEfectivo, notes]);
    await client.query('COMMIT');
    res.status(201).json({ status: 'ok', data: rows[0] });
  } catch (err) { await client.query('ROLLBACK').catch(() => {}); return sendInternalError(res, err, 'No fue posible registrar el cierre contable.', { component: 'closures' }); }
  finally { client.release(); }
});

app.get('/api/pedidos/admin/closures', authenticateToken, requirePermission('Cierre Contable', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pedidos_app_closures ORDER BY id DESC');
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar los cierres contables.', { component: 'closures' });
  }
});

app.put('/api/pedidos/admin/closures/:id/reopen', authenticateToken, requirePermission('Cierre Contable', 'cerrar_caja'), async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (reason.length < 5) return res.status(400).json({ error: 'Indica el motivo de reapertura (mínimo 5 caracteres)' });
  try {
    const { id } = req.params;
    const { rows } = await pool.query(`UPDATE pedidos_app_closures SET status='Abierto', reopened_at=NOW(),
      reopened_by=$2, reopen_reason=$3 WHERE id=$1 AND status='Cerrado' RETURNING *`,
    [id, req.user?.username || 'Administrador', reason.slice(0, 1000)]);
    if (!rows.length) return res.status(404).json({ error: 'Cierre no encontrado o ya está abierto' });
    res.json({ status: 'ok', data: rows[0] });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible reabrir el cierre contable.', { component: 'closures' });
  }
});

// ================= PERFIL =================
app.get('/api/pedidos/admin/profile', authenticateToken, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT u.id, u.username, u.email, u.phone, u.photo_url, u.branch, u.created_at, u.last_access, r.name as role_name
      FROM pedidos_app_users u
      LEFT JOIN pedidos_app_roles r ON u.role_id = r.id
      WHERE u.id = $1
    `, [req.user.id]);
    res.json({ status: 'ok', data: rows[0] });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar el perfil.', { component: 'profile' });
  }
});

app.put('/api/pedidos/admin/profile/password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `La nueva contraseña debe tener mínimo ${MIN_PASSWORD_LENGTH} caracteres` });
    const { rows } = await pool.query("SELECT password_hash FROM pedidos_app_users WHERE id = $1", [req.user.id]);
    const valid = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'La contraseña actual es incorrecta' });

    const newHash = await bcrypt.hash(newPassword, 10);
    await pool.query("UPDATE pedidos_app_users SET password_hash = $1, must_change_password = FALSE WHERE id = $2", [newHash, req.user.id]);
    await pool.query("INSERT INTO pedidos_app_audit_logs (user_id, action) VALUES ($1, 'Cambio de Contraseña')", [req.user.id]);
    res.json({ status: 'ok' });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible actualizar la contraseña.', { component: 'profile' });
  }
});

// ================= AUDITORÍA Y SESIONES =================
app.get('/api/pedidos/admin/audit', authenticateToken, requirePermission('Auditoria', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT a.*, u.username
      FROM pedidos_app_audit_logs a
      LEFT JOIN pedidos_app_users u ON a.user_id = u.id
      ORDER BY a.created_at DESC LIMIT 200
    `);
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar los registros de auditoría.', { component: 'audit' });
  }
});

app.get('/api/pedidos/admin/sessions', authenticateToken, requirePermission('Usuarios', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT s.*, u.username, r.name as role_name
      FROM pedidos_app_sessions s
      LEFT JOIN pedidos_app_users u ON s.user_id = u.id
      LEFT JOIN pedidos_app_roles r ON u.role_id = r.id
      ORDER BY 
        CASE WHEN s.status = 'Activa' THEN 1 ELSE 2 END,
        s.last_active DESC 
      LIMIT 100
    `);
    res.json({ status: 'ok', data: rows });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible consultar las sesiones.', { component: 'sessions' });
  }
});

app.get('/api/pedidos/admin/profile/sessions', authenticateToken, async (req, res) => {
  try {
    await expireInactiveSessions(pool, req.user.id);
    const { rows } = await pool.query(`
      SELECT id, device_name, browser, os, ip, location, status, created_at, last_active,
             expires_at, token_jti = $2 AS is_current
      FROM pedidos_app_sessions
      WHERE user_id = $1
      ORDER BY (status = 'Activa') DESC, last_active DESC
      LIMIT 20
    `, [req.user.id, req.user.jti]);
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.delete('/api/pedidos/admin/profile/sessions/:id', authenticateToken, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      UPDATE pedidos_app_sessions
      SET status = 'Cerrada desde perfil', revoked_at = NOW()
      WHERE id = $1 AND user_id = $2 AND status = 'Activa'
      RETURNING token_jti = $3 AS was_current
    `, [req.params.id, req.user.id, req.user.jti]);
    if (!rows.length) return res.status(404).json({ error: 'Sesión activa no encontrada' });
    await logActivity(req.user.id, 'Perfil', 'Cerrar sesión', `Sesión ID: ${req.params.id}`, req.ip, '', '', {});
    res.json({ status: 'ok', was_current: rows[0].was_current });
  } catch (error) {
    sendInternalError(res, error);
  }
});

app.delete('/api/pedidos/admin/sessions/:id', authenticateToken, requirePermission('Usuarios', 'eliminar'), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query("UPDATE pedidos_app_sessions SET status = 'Cerrada por administrador' WHERE id = $1", [id]);
    await pool.query("INSERT INTO pedidos_app_audit_logs (user_id, action, details) VALUES ($1, 'Forzar Cierre de Sesión', $2)", [req.user.id, `Sesión ID: ${id}`]);
    res.json({ status: 'ok' });
  } catch (err) {
    return sendInternalError(res, err, 'No fue posible cerrar la sesión.', { component: 'sessions' });
  }
});

app.put('/api/pedidos/admin/profile/info', authenticateToken, async (req, res) => {
  try {
    const { email, phone, photo_url } = req.body;
    await pool.query(
      "UPDATE pedidos_app_users SET email = $1, phone = $2, photo_url = $3 WHERE id = $4",
      [email, phone, photo_url, req.user.id]
    );
    res.json({ status: 'ok', message: 'Perfil actualizado' });
  } catch (error) {
    sendInternalError(res, error);
  }
});

// ================= SEGURIDAD Y USUARIOS =================
async function syncDeliveryCapacity(client, userId, roleId, requestedCapacity) {
  const { rows } = await client.query('SELECT name FROM pedidos_app_roles WHERE id = $1', [roleId]);
  if (!rows.length) {
    const error = new Error('El rol seleccionado no existe');
    error.statusCode = 400;
    throw error;
  }
  if (!DELIVERY_ROLES.has(rows[0].name)) return null;
  if (requestedCapacity !== undefined && requestedCapacity !== null && requestedCapacity !== '') {
    const parsed = Number(requestedCapacity);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
      const error = new Error('La capacidad del domiciliario debe estar entre 1 y 5 pedidos');
      error.statusCode = 400;
      throw error;
    }
  }
  const defaults = await client.query('SELECT default_max_driver_capacity FROM pedidos_app_settings WHERE id=1');
  const defaultCapacity = normalizeMaxActiveOrders(defaults.rows[0]?.default_max_driver_capacity, DEFAULT_MAX_ACTIVE_ORDERS);
  const capacity = normalizeMaxActiveOrders(requestedCapacity, defaultCapacity);
  await client.query(`
    INSERT INTO pedidos_app_delivery_profiles (user_id, max_active_orders)
    VALUES ($1, $2)
    ON CONFLICT (user_id) DO UPDATE
    SET max_active_orders = EXCLUDED.max_active_orders, updated_at = NOW()
  `, [userId, capacity]);
  return capacity;
}

app.get('/api/pedidos/admin/users', authenticateToken, requirePermission('Usuarios', 'ver'), async (req, res) => {
  try {
    await expireInactiveSessions(pool);
    const { rows } = await pool.query(`
      SELECT u.id, u.username, u.name, u.last_name, u.document, u.email, u.phone,
             u.status, u.role, u.role_id, u.must_change_password, u.last_access,
             u.max_active_sessions, u.session_idle_minutes, r.name AS role_name,
             u.external_company_id, comp.name AS external_company_name,
             COALESCE(profile.max_active_orders, $1)::int AS max_active_orders,
             (SELECT COUNT(*)::int FROM pedidos_app_orders active_order
              WHERE active_order.delivery_user_id = u.id
                AND active_order.delivery_status = ANY($2::text[])) AS active_delivery_orders,
             COUNT(s.id) FILTER (WHERE s.status = 'Activa')::int AS active_sessions
      FROM pedidos_app_users u
      LEFT JOIN pedidos_app_roles r ON u.role_id = r.id
      LEFT JOIN pedidos_app_delivery_profiles profile ON profile.user_id = u.id
      LEFT JOIN pedidos_app_delivery_companies comp ON comp.id = u.external_company_id
      LEFT JOIN pedidos_app_sessions s ON s.user_id = u.id
      GROUP BY u.id, r.name, profile.max_active_orders, comp.name
      ORDER BY COALESCE(u.name, u.username), u.username
    `, [DEFAULT_MAX_ACTIVE_ORDERS, COMMITTED_DELIVERY_STATUSES]);
    res.json({ status: 'ok', data: rows });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/users', authenticateToken, requirePermission('Usuarios', 'crear'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { username, password, email, phone, role_id, name, last_name, document, status, max_active_orders } = req.body;
    if (!username?.trim() || !password || !role_id) return res.status(400).json({ error: 'Usuario, contraseña y rol son obligatorios' });
    if (password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `La contraseña temporal debe tener mínimo ${MIN_PASSWORD_LENGTH} caracteres` });
    const hash = await bcrypt.hash(password, 10);
    await client.query('BEGIN');
    const { rows } = await client.query(`
      INSERT INTO pedidos_app_users
        (username, password_hash, email, phone, role_id, name, last_name, document, status, must_change_password)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true)
      RETURNING id, username
    `, [username.trim(), hash, email || null, phone || null, role_id, name || null, last_name || null, document || null, status || 'Activo']);
    const deliveryCapacity = await syncDeliveryCapacity(client, rows[0].id, role_id, max_active_orders);
    await client.query('COMMIT');
    const { password: _password, ...auditData } = req.body;
    await logActivity(req.user.id, 'Usuarios', 'Crear', `Usuario creado: ${username}`, req.ip, '', '', auditData);
    res.json({ status: 'ok', data: { ...rows[0], max_active_orders: deliveryCapacity } });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ error: 'El usuario, correo o documento ya está registrado' });
    return sendInternalError(res, error, 'No fue posible crear el usuario.', { component: 'users' });
  } finally { client.release(); }
});

app.put('/api/pedidos/admin/users/:id', authenticateToken, requirePermission('Usuarios', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { username, email, phone, role_id, name, last_name, document, status, password, must_change_password, max_active_orders } = req.body;
    if (!username?.trim() || !role_id) return res.status(400).json({ error: 'Usuario y rol son obligatorios' });
    if (password && password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `La contraseña debe tener mínimo ${MIN_PASSWORD_LENGTH} caracteres` });
    const passwordHash = password ? await bcrypt.hash(password, 10) : null;
    await client.query('BEGIN');
    const updated = await client.query(`
      UPDATE pedidos_app_users
      SET username=$1, email=$2, phone=$3, role_id=$4, name=$5, last_name=$6,
          document=$7, status=$8,
          password_hash=COALESCE($9, password_hash),
          must_change_password=CASE WHEN $9 IS NOT NULL THEN TRUE ELSE COALESCE($10, must_change_password) END
      WHERE id=$11
      RETURNING id
    `, [username.trim(), email || null, phone || null, role_id, name || null, last_name || null,
      document || null, status || 'Activo', passwordHash, must_change_password, id]);
    if (!updated.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }
    const deliveryCapacity = await syncDeliveryCapacity(client, id, role_id, max_active_orders);
    if (status && status !== 'Activo') {
      await client.query("UPDATE pedidos_app_sessions SET status='Cerrada por desactivación', revoked_at=NOW() WHERE user_id=$1 AND status='Activa'", [id]);
    }
    if (deliveryCapacity !== null) {
      await deliveryOrderService.appendDomainEvent(client, 'driver_capacity_updated', 'driver', id, {
        driverId: Number(id), userId: Number(id), capacity: deliveryCapacity,
      });
    }
    await client.query('COMMIT');
    const { password: _password, ...auditData } = req.body;
    await logActivity(req.user.id, 'Usuarios', 'Editar', `Usuario editado ID: ${id}`, req.ip, '', '', auditData);
    res.json({ status: 'ok', max_active_orders: deliveryCapacity });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '23505') return res.status(409).json({ error: 'El usuario, correo o documento ya está registrado' });
    return sendInternalError(res, error, 'No fue posible actualizar el usuario.', { component: 'users' });
  } finally { client.release(); }
});

app.delete('/api/pedidos/admin/users/:id', authenticateToken, requirePermission('Usuarios', 'eliminar'), async (req, res) => {
  try {
    if (Number(req.params.id) === Number(req.user.id)) return res.status(400).json({ error: 'No puedes desactivar tu propio usuario' });
    const { rows } = await pool.query(`
      UPDATE pedidos_app_users SET status='Inactivo' WHERE id=$1 RETURNING id
    `, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
    await pool.query("UPDATE pedidos_app_sessions SET status='Cerrada por desactivación', revoked_at=NOW() WHERE user_id=$1 AND status='Activa'", [req.params.id]);
    await logActivity(req.user.id, 'Usuarios', 'Desactivar', `Usuario ID: ${req.params.id}`, req.ip, '', '', {});
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/admin/roles', authenticateToken, requirePermission('Roles', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.*, COUNT(u.id)::int AS users_count
      FROM pedidos_app_roles r
      LEFT JOIN pedidos_app_users u ON u.role_id = r.id AND u.status = 'Activo'
      GROUP BY r.id ORDER BY r.is_system_role DESC, r.name
    `);
    res.json({ status: 'ok', data: rows });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/admin/roles-meta', authenticateToken, requirePermission('Roles', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT id, module, action, description
      FROM pedidos_app_permissions
      WHERE module NOT IN ('Recetas', 'Rendimientos')
      ORDER BY module, action
    `);
    res.json({ status: 'ok', data: rows });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/roles', authenticateToken, requirePermission('Roles', 'crear'), async (req, res) => {
  try {
    const { name, description } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'El nombre del rol es obligatorio' });
    const { rows } = await pool.query('INSERT INTO pedidos_app_roles (name, description) VALUES ($1, $2) RETURNING *', [name, description]);
    await logActivity(req.user.id, 'Roles', 'Crear', `Rol creado: ${name}`, req.ip, '', '', req.body);
    res.json({ status: 'ok', data: rows[0] });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Ya existe un rol con ese nombre' });
    return sendInternalError(res, error, 'No fue posible crear el rol.', { component: 'roles' });
  }
});

app.put('/api/pedidos/admin/roles/:id', authenticateToken, requirePermission('Roles', 'editar'), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description } = req.body;
    const { rows: current } = await pool.query('SELECT is_system_role, name FROM pedidos_app_roles WHERE id=$1', [id]);
    if (!current.length) return res.status(404).json({ error: 'Rol no encontrado' });
    const safeName = current[0].is_system_role ? current[0].name : name;
    await pool.query('UPDATE pedidos_app_roles SET name=$1, description=$2 WHERE id=$3', [safeName, description, id]);
    await logActivity(req.user.id, 'Roles', 'Editar', `Rol editado ID: ${id}`, req.ip, '', '', req.body);
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

app.delete('/api/pedidos/admin/roles/:id', authenticateToken, requirePermission('Roles', 'eliminar'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.is_system_role, COUNT(u.id)::int AS users_count
      FROM pedidos_app_roles r LEFT JOIN pedidos_app_users u ON u.role_id=r.id
      WHERE r.id=$1 GROUP BY r.id
    `, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Rol no encontrado' });
    if (rows[0].is_system_role || rows[0].users_count > 0) return res.status(409).json({ error: 'No se puede eliminar un rol del sistema o asignado a usuarios' });
    await pool.query('DELETE FROM pedidos_app_roles WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

app.get('/api/pedidos/admin/roles/:id/permissions', authenticateToken, requirePermission('Roles', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT p.module || ':' || p.action AS permission
      FROM pedidos_app_role_permissions rp
      JOIN pedidos_app_permissions p ON p.id = rp.permission_id
      WHERE rp.role_id = $1
      ORDER BY p.module, p.action
    `, [req.params.id]);
    res.json({ status: 'ok', data: rows.map(r => r.permission) });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/roles/:id/permissions', authenticateToken, requirePermission('Roles', 'editar'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { permissions } = req.body;
    if (!Array.isArray(permissions)) return res.status(400).json({ error: 'Permisos inválidos' });
    const uniquePermissions = [...new Set(permissions.map(String))];
    const { rows } = await client.query(`
      SELECT id, module || ':' || action AS permission
      FROM pedidos_app_permissions
      WHERE module || ':' || action = ANY($1::text[])
    `, [uniquePermissions]);
    if (rows.length !== uniquePermissions.length) {
      return res.status(400).json({ error: 'La selección contiene permisos desconocidos' });
    }

    await client.query('BEGIN');
    await client.query('DELETE FROM pedidos_app_role_permissions WHERE role_id=$1', [req.params.id]);
    for (const permission of rows) {
      await client.query(
        'INSERT INTO pedidos_app_role_permissions (role_id, permission_id) VALUES ($1, $2)',
        [req.params.id, permission.id]
      );
    }
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible actualizar los permisos del rol.', { component: 'roles' });
  } finally {
    client.release();
  }
});

app.get('/api/pedidos/admin/permissions', authenticateToken, requirePermission('Permisos', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pedidos_app_permissions');
    res.json({ status: 'ok', data: rows });
  } catch (error) { sendInternalError(res, error); }
});

app.post('/api/pedidos/admin/permissions', authenticateToken, requirePermission('Permisos', 'crear'), async (req, res) => {
  try {
    const { module, action, description } = req.body;
    const { rows } = await pool.query('INSERT INTO pedidos_app_permissions (module, action, description) VALUES ($1, $2, $3) RETURNING *', [module, action, description]);
    res.json({ status: 'ok', data: rows[0] });
  } catch (error) { sendInternalError(res, error); }
});

app.put('/api/pedidos/admin/permissions/:id', authenticateToken, requirePermission('Permisos', 'editar'), async (req, res) => {
  try {
    const { module, action, description } = req.body;
    await pool.query('UPDATE pedidos_app_permissions SET module=$1, action=$2, description=$3 WHERE id=$4', [module, action, description, req.params.id]);
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

app.delete('/api/pedidos/admin/permissions/:id', authenticateToken, requirePermission('Permisos', 'eliminar'), async (req, res) => {
  try {
    await pool.query('DELETE FROM pedidos_app_permissions WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (error) { sendInternalError(res, error); }
});

const PORT = process.env.PORT || 3001;
const horariosApi = require('./horarios_api')(app, pool, authenticateToken);
getHorariosStatus = horariosApi.getHorariosStatus;

deliveryRealtime = require('./delivery_api')(app, {
  pool,
  whatsappClient,
  authenticateToken,
  requirePermission,
  trackingLimiter,
  minPasswordLength: MIN_PASSWORD_LENGTH,
  webpush,
  publicVapidKey,
  authorizeTrackingAccess,
  trackingSecret: JWT_SECRET,
  deliveryOrderService,
  publishEphemeral: async (eventName, payload) => {
    const eventId = crypto.randomUUID();
    await pool.query(`
      INSERT INTO pedidos_app_domain_events
        (event_id,aggregate_type,aggregate_id,event_type,payload)
      VALUES ($1,'realtime',$2,$3,$4::jsonb)
    `, [eventId, String(payload.deliveryUserId || payload.orderId || 'global'), eventName,
      JSON.stringify({ ...payload, eventId })]);
  },
});
require('./external_delivery_api')(app, {
  pool,
  whatsappClient,
  authenticateToken,
  requirePermission,
});
require('./crm_api')(app, {
  pool,
  authenticateToken,
  requirePermission,
  whatsappClient,
  crmWorker,
  normalizeOrderCart,
  reserveProductStock,
  deliveryOrderService,
  validateOrderPayment,
  issueTrackingToken,
  JWT_SECRET,
  getHorariosStatus,
});
require('./inventory_advanced_api')(app, {
  pool,
  authenticateToken,
});
require('./rappi_api')(app, {
  pool,
  authenticateToken,
  deliveryOrderService,
});
require('./nomina_api')(app, {
  pool,
  authenticateToken,
  requirePermission,
  logActivity,
});
require('./src/ai_api')(app, {
  pool,
  authenticateToken,
  requirePermission,
});
require('./print_agent_api')(app, {
  pool,
  authenticateToken,
  requirePermission,
});
const customerAuth = require('./customer_auth_api')(app, {
  pool,
  JWT_SECRET,
  transporter,
  whatsappClient,
  authenticateAdminToken: authenticateToken,
  requirePermission,
});
require('./stories_api')(app, {
  pool,
  JWT_SECRET,
  authenticateCustomerToken: customerAuth.authenticateCustomerToken,
  optionalCustomerAuth: customerAuth.optionalCustomerAuth,
  authenticateAdminToken: authenticateToken,
});
require('./modo_chef_api')(app, {
  pool,
  authenticateAdminToken: authenticateToken,
  invalidateInitCache,
});

const deliveryOutbox = createOutboxDispatcher({
  pool,
  onEvent: async (event) => {
    await crmWorker.handleDomainEvent(event);
    const payload = {
      ...(event.payload || {}),
      eventId: event.event_id,
      occurredAt: event.occurred_at,
    };
    if (event.event_type === 'session_revoked') {
      deliveryRealtime.publish('session_revoked', payload, (connectedClient) => (
        Number(connectedClient.userId) === Number(payload.userId)
      ));
    } else if (event.aggregate_type === 'realtime' && event.event_type === 'delivery_location') {
      deliveryRealtime.publish('delivery_location', payload, (connectedClient) => {
        const orderIds = Array.isArray(payload.orderIds) ? payload.orderIds.map(Number) : [Number(payload.orderId)];
        if (connectedClient.kind === 'tracking') return orderIds.includes(Number(connectedClient.orderId));
        if (DELIVERY_ROLES.has(connectedClient.role)) return Number(connectedClient.userId) === Number(payload.deliveryUserId);
        return true;
      });
    } else if (event.aggregate_type === 'order') {
      deliveryRealtime.publish(event.event_type, payload);
      if (event.event_type === 'order_reserved') deliveryRealtime.publish('order_available', payload);
      if (event.event_type === 'order_accepted') deliveryRealtime.publish('order_assigned', payload);
      deliveryRealtime.publish('order_updated', payload);
    } else if (event.aggregate_type === 'driver') {
      deliveryRealtime.publish(event.event_type, payload);
      deliveryRealtime.publish('driver_presence', payload);
    } else {
      deliveryRealtime.publish(event.event_type, payload);
    }
  },
});
deliveryOutbox.start()
  .then(() => { outboxReady = true; })
  .catch((error) => {
    outboxReady = false;
    console.error(JSON.stringify({ level: 'error', component: 'outbox-start', message: error.message }));
  });
crmWorker.start()
  .then(() => { crmWorkerReady = true; })
  .catch((error) => {
    crmWorkerReady = false;
    console.error(JSON.stringify({ level: 'error', component: 'crm-worker-start', message: error.message }));
  });


// =========================================================================
// NUEVOS ENDPOINTS: COMBOS E INVENTARIO / COMPRAS
// =========================================================================

// --- COMBOS ---
app.get('/api/pedidos/admin/combos', authenticateToken, requirePermission('Productos', 'ver'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        cc.combo_product_id,
        p_combo.title AS combo_title,
        p_combo.price AS combo_price,
        p_combo.track_stock AS combo_track_stock,
        JSON_AGG(
          JSON_BUILD_OBJECT(
            'id', cc.id,
            'component_product_id', cc.component_product_id,
            'component_title', p_comp.title,
            'quantity', cc.quantity,
            'track_stock', p_comp.track_stock,
            'average_cost', p_comp.average_cost,
            'stock', p_comp.stock
          ) ORDER BY cc.id ASC
        ) AS components
      FROM pedidos_app_combo_components cc
      JOIN pedidos_app_products p_combo ON p_combo.id = cc.combo_product_id
      JOIN pedidos_app_products p_comp ON p_comp.id = cc.component_product_id
      GROUP BY cc.combo_product_id, p_combo.title, p_combo.price, p_combo.track_stock
      ORDER BY p_combo.title ASC
    `);
    res.json({ status: 'ok', combos: rows });
  } catch (error) {
    console.error('Error fetching combos:', error);
    res.status(500).json({ status: 'error', error: 'Error al consultar combos' });
  }
});

app.get('/api/pedidos/admin/combos/:id', authenticateToken, requirePermission('Productos', 'ver'), async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = await pool.query(`
      SELECT 
        cc.id,
        cc.combo_product_id,
        cc.component_product_id,
        cc.quantity,
        p.title AS component_title,
        p.track_stock,
        p.stock,
        p.average_cost
      FROM pedidos_app_combo_components cc
      JOIN pedidos_app_products p ON p.id = cc.component_product_id
      WHERE cc.combo_product_id::text = $1
      ORDER BY cc.id ASC
    `, [id]);
    res.json({ status: 'ok', components: rows });
  } catch (error) {
    console.error('Error fetching combo components:', error);
    res.status(500).json({ status: 'error', error: 'Error al consultar componentes del combo' });
  }
});

app.post('/api/pedidos/admin/combos', authenticateToken, requirePermission('Productos', 'crear'), async (req, res) => {
  const { combo_product_id, components } = req.body;

  if (!combo_product_id) {
    return res.status(400).json({ status: 'error', error: 'El producto combo es obligatorio.' });
  }
  if (!Array.isArray(components) || components.length === 0) {
    return res.status(400).json({ status: 'error', error: 'Debes incluir al menos un componente en el combo.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Validar existencia del combo padre
    const { rows: comboExists } = await client.query(
      'SELECT id, title FROM pedidos_app_products WHERE id::text = $1',
      [combo_product_id]
    );
    if (!comboExists.length) {
      throw httpError(400, 'El producto combo seleccionado no existe.');
    }

    // 2. Validar que el combo no sea componente de otro combo (profundidad = 1)
    const { rows: isChildOfAnother } = await client.query(
      'SELECT 1 FROM pedidos_app_combo_components WHERE component_product_id::text = $1',
      [combo_product_id]
    );
    if (isChildOfAnother.length > 0) {
      throw httpError(400, 'Este producto ya es componente de otro combo y no puede convertirse en combo (no se permite anidación).');
    }

    const seenComponents = new Set();

    for (const comp of components) {
      const compId = String(comp.component_product_id || comp.id || '');
      const qty = Number(comp.quantity || comp.qty || 0);

      // Regla: cantidad > 0 y entero
      if (!Number.isInteger(qty) || qty <= 0) {
        throw httpError(400, 'Cada componente debe tener una cantidad entera mayor a cero.');
      }

      // Regla: no componente de sí mismo
      if (compId === String(combo_product_id)) {
        throw httpError(400, 'Un producto no puede ser componente de sí mismo.');
      }

      // Regla: no duplicados
      if (seenComponents.has(compId)) {
        throw httpError(400, 'No se permiten componentes duplicados en el mismo combo.');
      }
      seenComponents.add(compId);

      // Regla: producto existente
      const { rows: compExists } = await client.query(
        'SELECT id, title FROM pedidos_app_products WHERE id::text = $1',
        [compId]
      );
      if (!compExists.length) {
        throw httpError(400, `El componente con ID ${compId} no existe.`);
      }

      // Regla: el componente no puede ser un combo a su vez (no anidación circular ni multinivel)
      const { rows: compIsCombo } = await client.query(
        'SELECT 1 FROM pedidos_app_combo_components WHERE combo_product_id::text = $1',
        [compId]
      );
      if (compIsCombo.length > 0) {
        throw httpError(400, `El producto "${compExists[0].title}" ya es un combo. No se permite anidar combos dentro de combos.`);
      }
    }

    // Limpiar componentes anteriores
    await client.query('DELETE FROM pedidos_app_combo_components WHERE combo_product_id::text = $1', [combo_product_id]);

    // Insertar nuevos componentes
    for (const comp of components) {
      const compId = String(comp.component_product_id || comp.id || '');
      const qty = Number(comp.quantity || comp.qty || 0);

      await client.query(
        `INSERT INTO pedidos_app_combo_components (combo_product_id, component_product_id, quantity)
         VALUES ($1, $2, $3)`,
        [combo_product_id, compId, qty]
      );
    }

    await client.query('COMMIT');
    res.json({ status: 'ok', message: 'Combo configurado correctamente.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible configurar el combo.', { component: 'combos' });
  } finally {
    client.release();
  }
});

app.delete('/api/pedidos/admin/combos/:id', authenticateToken, requirePermission('Productos', 'eliminar'), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query('DELETE FROM pedidos_app_combo_components WHERE combo_product_id::text = $1', [id]);
    res.json({ status: 'ok', message: 'Configuración de combo eliminada.' });
  } catch (error) {
    console.error('Error deleting combo:', error);
    res.status(500).json({ status: 'error', error: 'Error al eliminar configuración del combo' });
  }
});



// --- RECETAS ---
app.get('/api/pedidos/admin/recipes', authenticateToken, requirePermission('Inventario', 'recetas'), async (req, res) => {
  try {
    const { product_id } = req.query;
    let query = `SELECT pr.*, inv.name AS inventory_title, inv.unit AS inventory_unit, COALESCE(inv.average_cost, 0) AS inventory_average_cost 
                 FROM pedidos_app_product_recipes pr
                 JOIN pedidos_app_inventory inv ON pr.inventory_id = inv.id`;
    const params = [];
    if (product_id) {
      query += ' WHERE pr.product_id::text = $1';
      params.push(product_id);
    }
    const { rows } = await pool.query(query, params);
    res.json({ status: 'ok', recipes: rows });
  } catch (error) {
    res.status(500).json({ status: 'error', error: 'Error al consultar recetas' });
  }
});

app.post('/api/pedidos/admin/recipes', authenticateToken, requirePermission('Inventario', 'recetas'), async (req, res) => {
  const { product_id, inventory_id, quantity, is_controlled } = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO pedidos_app_product_recipes (product_id, inventory_id, quantity, is_controlled)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (product_id, inventory_id) DO UPDATE SET quantity = $3, is_controlled = $4, updated_at = NOW()
       RETURNING *`,
      [product_id, inventory_id, quantity, is_controlled !== false]
    );
    res.json({ status: 'ok', recipe: rows[0] });
  } catch (error) {
    if (error.code === '23503' || error.code === '22P02') {
      return res.status(400).json({ status: 'error', error: 'El producto o insumo especificado no es válido.' });
    }
    return sendInternalError(res, error, 'No fue posible guardar la receta.', { component: 'recipes' });
  }
});

app.put('/api/pedidos/admin/recipes/:id', authenticateToken, requirePermission('Inventario', 'recetas'), async (req, res) => {
  try {
    const qty = Number(req.body?.quantity);
    if (!Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ status: 'error', error: 'La cantidad debe ser mayor a cero.' });
    }
    const { rows } = await pool.query(
      `UPDATE pedidos_app_product_recipes
       SET quantity = $1,
           is_controlled = COALESCE($2, is_controlled),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [qty, typeof req.body?.is_controlled === 'boolean' ? req.body.is_controlled : null, req.params.id]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', error: 'Ítem de receta no encontrado.' });
    }
    return res.json({ status: 'ok', recipe: rows[0] });
  } catch (error) {
    return sendInternalError(res, error, 'No fue posible actualizar la cantidad en la receta.', { component: 'recipes' });
  }
});

app.delete('/api/pedidos/admin/recipes/:id', authenticateToken, requirePermission('Inventario', 'recetas'), async (req, res) => {
  try {
    await pool.query('DELETE FROM pedidos_app_product_recipes WHERE id = $1', [req.params.id]);
    res.json({ status: 'ok', message: 'Receta eliminada' });
  } catch (error) {
    res.status(500).json({ status: 'error', error: 'Error al eliminar receta' });
  }
});

// Copiar / Duplicar receta técnica de un producto a otro
app.post('/api/pedidos/admin/recipes/copy', authenticateToken, requirePermission('Inventario', 'recetas'), async (req, res) => {
  const { source_product_id, target_product_id, mode } = req.body;
  if (!source_product_id || !target_product_id) {
    return res.status(400).json({ status: 'error', error: 'Debes indicar el producto origen y el producto destino.' });
  }
  if (String(source_product_id) === String(target_product_id)) {
    return res.status(400).json({ status: 'error', error: 'El producto destino no puede ser el mismo producto origen.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Obtener la receta origen
    const { rows: sourceItems } = await client.query(
      `SELECT inventory_id, quantity, is_controlled 
       FROM pedidos_app_product_recipes 
       WHERE product_id::text = $1`,
      [source_product_id]
    );

    if (!sourceItems.length) {
      throw httpError(400, 'El producto origen no tiene una receta técnica configurada.');
    }

    // 2. Si el modo es 'replace' (por defecto), eliminar la receta actual del producto destino
    const copyMode = mode || 'replace';
    if (copyMode === 'replace') {
      await client.query('DELETE FROM pedidos_app_product_recipes WHERE product_id::text = $1', [target_product_id]);
    }

    // 3. Insertar los insumos clonados
    for (const item of sourceItems) {
      await client.query(
        `INSERT INTO pedidos_app_product_recipes (product_id, inventory_id, quantity, is_controlled)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, inventory_id) DO UPDATE SET quantity = $3, is_controlled = $4, updated_at = NOW()`,
        [target_product_id, item.inventory_id, item.quantity, item.is_controlled]
      );
    }

    await client.query('COMMIT');

    const { rows: updatedRows } = await pool.query(
      `SELECT pr.*, inv.name AS inventory_title, inv.unit AS inventory_unit, COALESCE(inv.average_cost, 0) AS inventory_average_cost 
       FROM pedidos_app_product_recipes pr
       JOIN pedidos_app_inventory inv ON pr.inventory_id = inv.id
       WHERE pr.product_id::text = $1`,
      [target_product_id]
    );

    res.json({ status: 'ok', copied_count: sourceItems.length, recipes: updatedRows });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible copiar la receta.', { component: 'recipes' });
  } finally {
    client.release();
  }
});


// --- RENTABILIDAD Y COSTOS ---
app.get('/api/pedidos/admin/profitability', authenticateToken, requirePermission('Inventario', 'rentabilidad'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT 
        p.id,
        p.title,
        p.category,
        p.price,
        p.has_discount,
        p.original_price,
        p.discount_type,
        p.discount_value,
        p.status,
        COALESCE(
          (
            SELECT SUM(pr.quantity * COALESCE(inv.average_cost, inv.unit_cost, 0))
            FROM pedidos_app_product_recipes pr
            JOIN pedidos_app_inventory inv ON inv.id = pr.inventory_id
            WHERE pr.product_id = p.id AND pr.is_controlled = true
          ), 0
        )::numeric AS recipe_cost,
        COALESCE(
          (
            SELECT COUNT(*)::int
            FROM pedidos_app_product_recipes pr
            WHERE pr.product_id = p.id AND pr.is_controlled = true
          ), 0
        ) AS ingredients_count,
        COALESCE(
          (
            SELECT COUNT(*)::int
            FROM pedidos_app_product_recipes pr
            JOIN pedidos_app_inventory inv ON inv.id = pr.inventory_id
            WHERE pr.product_id = p.id AND pr.is_controlled = true
              AND COALESCE(inv.average_cost, inv.unit_cost, 0) <= 0
          ), 0
        ) AS zero_cost_ingredients_count,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', pr.id,
                'inventory_id', inv.id,
                'name', inv.name,
                'unit', inv.unit,
                'quantity', pr.quantity,
                'average_cost', COALESCE(inv.average_cost, inv.unit_cost, 0),
                'subtotal_cost', ROUND((pr.quantity * COALESCE(inv.average_cost, inv.unit_cost, 0))::numeric, 2)
              ) ORDER BY inv.name ASC
            )
            FROM pedidos_app_product_recipes pr
            JOIN pedidos_app_inventory inv ON inv.id = pr.inventory_id
            WHERE pr.product_id = p.id AND pr.is_controlled = true
          ), '[]'::json
        ) AS ingredients
      FROM pedidos_app_products p
      ORDER BY p.category ASC, p.title ASC
    `);

    const profitability = rows.map(prod => {
      const activePrice = Number(prod.price) || 0;
      const origNum = prod.original_price !== null && prod.original_price !== undefined
        ? Number(prod.original_price)
        : 0;
      const hasDiscount = Boolean(prod.has_discount) && origNum > activePrice;
      const regularPrice = hasDiscount ? origNum : activePrice;
      const cost = Math.round(Number(prod.recipe_cost) * 100) / 100;
      const profit = activePrice - cost;
      const margin = activePrice > 0 ? Math.round((profit / activePrice) * 1000) / 10 : 0;
      const regularProfit = regularPrice - cost;
      const regularMargin = regularPrice > 0 ? Math.round((regularProfit / regularPrice) * 1000) / 10 : 0;
      const discountPercent = hasDiscount && regularPrice > 0
        ? Math.round(((regularPrice - activePrice) / regularPrice) * 100)
        : 0;

      return {
        id: prod.id,
        product_id: prod.id,
        title: prod.title,
        product_title: prod.title,
        category: prod.category || 'General',
        price: activePrice,
        sale_price: activePrice,
        has_discount: hasDiscount,
        original_price: hasDiscount ? regularPrice : null,
        discount_percent: discountPercent,
        regular_profit: regularProfit,
        regular_margin: regularMargin,
        cost,
        recipe_cost: cost,
        profit,
        gross_profit: profit,
        margin,
        margin_percent: margin,
        ingredients_count: prod.ingredients_count,
        zero_cost_ingredients_count: Number(prod.zero_cost_ingredients_count) || 0,
        has_recipe: prod.ingredients_count > 0,
        ingredients: prod.ingredients || [],
        status: prod.status || 'Activo'
      };
    });

    res.json({ status: 'ok', data: profitability });
  } catch (error) {
    sendInternalError(res, error);
  }
});

// --- COMPRAS DE INVENTARIO Y PROVEEDORES INTELIGENTES ---
async function getCanonicalSupplierName(clientOrPool, rawSupplier) {
  if (!rawSupplier || !rawSupplier.trim()) return 'General';
  const clean = rawSupplier.trim().replace(/\s+/g, ' ');
  const { rows } = await clientOrPool.query(
    `SELECT DISTINCT supplier FROM pedidos_app_inventory_purchases 
     WHERE LOWER(TRIM(supplier)) = LOWER($1) LIMIT 1`,
    [clean]
  );
  if (rows.length > 0 && rows[0].supplier) {
    return rows[0].supplier.trim();
  }
  return clean;
}

app.get('/api/pedidos/admin/inventory-suppliers', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT TRIM(supplier) AS supplier, COUNT(*)::int AS purchases_count, MAX(purchase_date) AS last_purchase
      FROM pedidos_app_inventory_purchases
      WHERE supplier IS NOT NULL AND TRIM(supplier) <> ''
      GROUP BY TRIM(supplier)
      ORDER BY purchases_count DESC, supplier ASC
    `);
    res.json({ status: 'ok', suppliers: rows.map(r => r.supplier), data: rows });
  } catch (error) {
    res.status(500).json({ status: 'error', error: 'Error al consultar proveedores' });
  }
});

app.get('/api/pedidos/admin/inventory-purchases', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  try {
    const { supplier, inventory_id, date_from, date_to, search, limit = 250 } = req.query;
    const conditions = [];
    const params = [];

    if (supplier && supplier !== 'ALL') {
      params.push(supplier.trim());
      conditions.push(`p.supplier ILIKE $${params.length}`);
    }

    if (inventory_id) {
      params.push(inventory_id);
      conditions.push(`p.inventory_id = $${params.length}`);
    }

    if (date_from) {
      params.push(date_from);
      conditions.push(`p.purchase_date >= $${params.length}::date`);
    }

    if (date_to) {
      params.push(date_to);
      conditions.push(`p.purchase_date <= $${params.length}::date`);
    }

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      conditions.push(`(inv.name ILIKE $${params.length} OR p.supplier ILIKE $${params.length} OR p.notes ILIKE $${params.length} OR p.id::text ILIKE $${params.length})`);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(Math.min(1000, Number(limit) || 250));

    const query = `
      SELECT p.*, to_char(p.purchase_date, 'YYYY-MM-DD') AS purchase_date, inv.name AS inventory_title, inv.unit AS inventory_unit
      FROM pedidos_app_inventory_purchases p
      JOIN pedidos_app_inventory inv ON inv.id = p.inventory_id
      ${whereClause}
      ORDER BY p.purchase_date DESC, p.id DESC
      LIMIT $${params.length}
    `;

    const { rows } = await pool.query(query, params);
    res.json({ status: 'ok', purchases: rows, data: rows });
  } catch (error) {
    res.status(500).json({ status: 'error', error: 'Error al consultar compras' });
  }
});

async function executeInventoryPurchaseLine(client, linePayload, username = 'Sistema') {
  const {
    inventory_id,
    quantity,
    purchase_unit,
    unit_cost,
    total_cost,
    supplier,
    purchase_date,
    notes,
    invoice_url,
    receipt_url,
    reset_negative_stock,
  } = linePayload;

  const rawQty = Number(quantity);
  if (!inventory_id || !Number.isFinite(rawQty) || rawQty <= 0) {
    throw httpError(400, 'Cada línea de compra debe tener insumo y cantidad mayor a cero.');
  }

  const { rows: invRows } = await client.query(
    'SELECT id, name, unit, stock, track_stock, average_cost, purchase_unit, conversion_factor FROM pedidos_app_inventory WHERE id::text = $1 FOR UPDATE',
    [inventory_id]
  );
  if (!invRows.length) throw httpError(400, 'El insumo seleccionado no existe.');

  const inv = invRows[0];
  const baseUnit = (inv.unit || 'unidad').toLowerCase().trim();
  const pUnit = (purchase_unit || baseUnit).toLowerCase().trim();

  let conversionMultiplier = 1;
  if (inv.conversion_factor && Number(inv.conversion_factor) > 1 && (pUnit === (inv.purchase_unit || '').toLowerCase().trim() || ['caja', 'paca', 'paquete', 'bolsa'].includes(pUnit))) {
    conversionMultiplier = Number(inv.conversion_factor);
  } else if (['gramos', 'g'].includes(baseUnit)) {
    if (['kg', 'kilogramos', 'kilos', 'kilo'].includes(pUnit)) conversionMultiplier = 1000;
    else if (['lb', 'libras', 'libra'].includes(pUnit)) conversionMultiplier = 500;
    else if (['gramos', 'g'].includes(pUnit)) conversionMultiplier = 1;
    else throw httpError(400, `La unidad de compra "${pUnit}" no es compatible con "${inv.name}" (${baseUnit}). Usa Kg o gramos.`);
  } else if (['mililitros', 'ml'].includes(baseUnit)) {
    if (['l', 'litros', 'litro'].includes(pUnit)) conversionMultiplier = 1000;
    else if (['mililitros', 'ml'].includes(pUnit)) conversionMultiplier = 1;
    else throw httpError(400, `La unidad de compra "${pUnit}" no es compatible con "${inv.name}" (${baseUnit}). Usa Litros o ml.`);
  } else if (['unidad', 'unidades', 'unid'].includes(baseUnit)) {
    if (['unidad', 'unidades', 'unid'].includes(pUnit)) conversionMultiplier = 1;
    else if (['docena', 'docenas'].includes(pUnit)) conversionMultiplier = 12;
    else if (['kg', 'g', 'l', 'ml'].includes(pUnit)) {
      throw httpError(400, `No es posible convertir "${pUnit}" a unidades físicas en "${inv.name}" sin factor de conversión.`);
    }
  }

  const convertedQty = rawQty * conversionMultiplier;
  let finalTotalCost = Number(total_cost);
  const inputUnitCost = Number(unit_cost);

  if (Number.isFinite(finalTotalCost) && finalTotalCost > 0) {
    // Costo total provisto
  } else if (Number.isFinite(inputUnitCost) && inputUnitCost >= 0) {
    finalTotalCost = rawQty * inputUnitCost;
  } else {
    throw httpError(400, `Debes indicar el costo total o unitario para "${inv.name}".`);
  }

  const finalUnitCostBase = Math.round((finalTotalCost / convertedQty) * 10000) / 10000;
  let currentStock = Number(inv.stock) || 0;
  const currentAvgCost = Number(inv.average_cost) || 0;

  // Si estaba en negativo y el usuario marcó reiniciar en 0 antes de sumar la compra, auditar la corrección a 0
  if (reset_negative_stock && currentStock < 0) {
    const negDelta = Math.abs(currentStock);
    await client.query(
      `INSERT INTO pedidos_app_product_stock_movements
        (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, reason, created_by)
       VALUES ($1, 'CORRECCION', $2, 0, $3, 0, $4, $5)`,
      [
        inv.id,
        negDelta,
        currentAvgCost,
        `Reinicio de saldo negativo (${currentStock} -> 0 ${baseUnit}) previo a ingreso de compra nueva`,
        username,
      ]
    );
    currentStock = 0;
  }

  let newAvgCost = finalUnitCostBase;
  if (currentStock > 0) {
    newAvgCost = Math.round((((currentStock * currentAvgCost) + finalTotalCost) / (currentStock + convertedQty)) * 10000) / 10000;
  }
  const newStock = currentStock + convertedQty;

  let supplierId = null;
  if (supplier && supplier.trim()) {
    const { rows: supMatch } = await client.query(
      'SELECT id FROM pedidos_app_suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1',
      [supplier.trim()]
    );
    if (supMatch.length > 0) supplierId = supMatch[0].id;
  }

  const normalizedSupplier = await getCanonicalSupplierName(client, supplier);

  const purchaseNotes = [
    notes?.trim(),
    conversionMultiplier !== 1 ? `Conversión: ${rawQty} ${pUnit} = ${convertedQty} ${baseUnit} ($${finalUnitCostBase}/${baseUnit})` : null,
  ].filter(Boolean).join(' | ');

  const finalInvoiceUrl = (invoice_url || receipt_url || '').trim() || null;

  const { rows: purchaseRows } = await client.query(
    `INSERT INTO pedidos_app_inventory_purchases 
      (inventory_id, quantity, unit_cost, total_cost, supplier, supplier_id, purchase_date, notes, created_by, invoice_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [
      inv.id,
      convertedQty,
      finalUnitCostBase,
      finalTotalCost,
      normalizedSupplier,
      supplierId,
      purchase_date ? String(purchase_date).slice(0, 10) : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date()),
      purchaseNotes,
      username,
      finalInvoiceUrl,
    ]
  );

  await client.query(
    `UPDATE pedidos_app_inventory
     SET stock = $1,
         average_cost = $2,
         unit_cost = $3,
         supplier = CASE WHEN $4 <> 'General' THEN $4 ELSE COALESCE(supplier, $4) END,
         updated_at = NOW()
     WHERE id = $5`,
    [newStock, newAvgCost, finalUnitCostBase, normalizedSupplier, inv.id]
  );

  const movementReason = `Compra ${normalizedSupplier}: ${rawQty} ${pUnit} (${conversionMultiplier !== 1 ? '+' + convertedQty + ' ' + baseUnit : '+' + convertedQty})`;

  await client.query(
    `INSERT INTO pedidos_app_product_stock_movements (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, reason, purchase_id, created_by)
     VALUES ($1, 'COMPRA', $2, $3, $4, $5, $6, $7, $8)`,
    [inv.id, convertedQty, newStock, finalUnitCostBase, finalTotalCost, movementReason, purchaseRows[0].id, username]
  );

  return purchaseRows[0];
}

app.post('/api/pedidos/admin/inventory-purchases', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  const rawQty = Number(req.body?.quantity);
  if (!Number.isFinite(rawQty) || rawQty <= 0) {
    return res.status(400).json({ status: 'error', error: 'La cantidad debe ser mayor a cero' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const purchase = await executeInventoryPurchaseLine(client, req.body, req.user?.username || 'Sistema');
    await client.query('COMMIT');
    return res.json({ status: 'ok', purchase });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible registrar la compra de inventario.', { component: 'inventory-purchases' });
  } finally {
    client.release();
  }
});

// --- REGISTRO ATÓMICO DE FACTURA MULTI-INSUMO ---
app.post('/api/pedidos/admin/inventory-purchases/batch', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  const { supplier, purchase_date, notes, invoice_url, receipt_url, reset_negative_stock, items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return res.status(400).json({ status: 'error', error: 'Debes incluir al menos 1 insumo (máximo 50) en la factura.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const createdPurchases = [];
    const username = req.user?.username || 'Sistema';

    for (const line of items) {
      const mergedNotes = [notes?.trim(), line?.notes?.trim()].filter(Boolean).join(' · ');
      const created = await executeInventoryPurchaseLine(
        client,
        {
          inventory_id: line.inventory_id,
          quantity: line.quantity,
          purchase_unit: line.purchase_unit,
          unit_cost: line.unit_cost,
          total_cost: line.total_cost,
          supplier,
          purchase_date,
          notes: mergedNotes,
          invoice_url,
          receipt_url,
          reset_negative_stock: Boolean(reset_negative_stock || line.reset_negative_stock),
        },
        username
      );
      createdPurchases.push(created);
    }

    await client.query('COMMIT');
    return res.json({
      status: 'ok',
      count: createdPurchases.length,
      purchases: createdPurchases,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible registrar la factura multi-insumo.', { component: 'inventory-purchases' });
  } finally {
    client.release();
  }
});

// --- ANULACIÓN SEGURA DE COMPRA CON REVERSIÓN EN KARDEX ---
app.delete('/api/pedidos/admin/inventory-purchases/:id', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  const { id } = req.params;
  const reason = String(req.body?.reason || req.query?.reason || 'Compra anulada por error de registro').trim().slice(0, 240);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: purRows } = await client.query(
      'SELECT * FROM pedidos_app_inventory_purchases WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (!purRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', error: 'La compra ya no existe.' });
    }
    const pur = purRows[0];

    const { rows: invRows } = await client.query(
      'SELECT id, name, unit, stock, average_cost FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE',
      [pur.inventory_id]
    );
    if (invRows.length > 0) {
      const inv = invRows[0];
      const qtyToReverse = Number(pur.quantity) || 0;
      const newStock = (Number(inv.stock) || 0) - qtyToReverse;

      await client.query(
        'UPDATE pedidos_app_inventory SET stock = $1, updated_at = NOW() WHERE id = $2',
        [newStock, inv.id]
      );

      await client.query(
        `INSERT INTO pedidos_app_product_stock_movements
          (inventory_id, movement_type, quantity, balance_after, unit_cost, total_cost, reason, created_by)
         VALUES ($1, 'CORRECCION', $2, $3, $4, $5, $6, $7)`,
        [
          inv.id,
          -qtyToReverse,
          newStock,
          Number(pur.unit_cost) || 0,
          Number(pur.total_cost) || 0,
          `Anulación Compra #${pur.id} (${pur.supplier || 'General'}): -${qtyToReverse} ${inv.unit || ''}. Motivo: ${reason}`,
          req.user?.username || 'Sistema',
        ]
      );
    }

    await client.query('DELETE FROM pedidos_app_inventory_purchases WHERE id = $1', [id]);
    await client.query('COMMIT');
    return res.json({ status: 'ok', message: 'Compra anulada y stock revertido en Kardex.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible anular la compra.', { component: 'inventory-purchases' });
  } finally {
    client.release();
  }
});

// --- EDICIÓN SEGURA DE COMPRAS DE INVENTARIO ---
app.put('/api/pedidos/admin/inventory-purchases/:id', authenticateToken, requirePermission('Inventario', 'compras'), async (req, res) => {
  const { id } = req.params;
  const { quantity, purchase_unit, unit_cost, total_cost, supplier, purchase_date, notes, edit_reason, invoice_url, receipt_url } = req.body;
  
  const rawQty = Number(quantity);
  if (!Number.isFinite(rawQty) || rawQty <= 0) {
    return res.status(400).json({ status: 'error', error: 'La cantidad debe ser mayor a cero' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    // 1. Obtener la compra original
    const { rows: purRows } = await client.query(
      `SELECT p.*, inv.name AS inventory_title, inv.unit AS inventory_unit
       FROM pedidos_app_inventory_purchases p
       JOIN pedidos_app_inventory inv ON inv.id = p.inventory_id
       WHERE p.id = $1 FOR UPDATE`,
      [id]
    );
    if (!purRows.length) throw httpError(400, 'La compra no existe.');
    const originalPurchase = purRows[0];
    const inventoryId = originalPurchase.inventory_id;

    // 2. Obtener insumo actual
    const { rows: invRows } = await client.query(
      'SELECT id, name, unit, stock, track_stock, average_cost FROM pedidos_app_inventory WHERE id = $1 FOR UPDATE',
      [inventoryId]
    );
    if (!invRows.length) throw httpError(400, 'Insumo no encontrado.');
    const inv = invRows[0];

    const baseUnit = (inv.unit || 'unidad').toLowerCase().trim();
    const pUnit = (purchase_unit || baseUnit).toLowerCase().trim();

    // Reglas de conversión de unidades
    let conversionMultiplier = 1;
    if (['gramos', 'g'].includes(baseUnit)) {
      if (['kg', 'kilogramos', 'kilos', 'kilo'].includes(pUnit)) conversionMultiplier = 1000;
      else if (['lb', 'libras', 'libra'].includes(pUnit)) conversionMultiplier = 500;
      else if (['gramos', 'g'].includes(pUnit)) conversionMultiplier = 1;
      else throw httpError(400, `La unidad de compra "${pUnit}" no es compatible con la unidad base "${baseUnit}".`);
    } else if (['mililitros', 'ml'].includes(baseUnit)) {
      if (['l', 'litros', 'litro'].includes(pUnit)) conversionMultiplier = 1000;
      else if (['mililitros', 'ml'].includes(pUnit)) conversionMultiplier = 1;
      else throw httpError(400, `La unidad de compra "${pUnit}" no es compatible con la unidad base "${baseUnit}".`);
    } else if (['unidad', 'unidades', 'unid'].includes(baseUnit)) {
      if (['unidad', 'unidades', 'unid'].includes(pUnit)) conversionMultiplier = 1;
      else if (['docena', 'docenas'].includes(pUnit)) conversionMultiplier = 12;
    }

    const newConvertedQty = rawQty * conversionMultiplier;
    let newFinalTotalCost = Number(total_cost);
    let inputUnitCost = Number(unit_cost);

    if (Number.isFinite(newFinalTotalCost) && newFinalTotalCost > 0) {
      // Tomamos el costo total
    } else if (Number.isFinite(inputUnitCost) && inputUnitCost >= 0) {
      newFinalTotalCost = rawQty * inputUnitCost;
    } else {
      throw httpError(400, 'Debes indicar el costo total o el costo unitario de la compra.');
    }

    const newUnitCostBase = Math.round((newFinalTotalCost / newConvertedQty) * 10000) / 10000;

    const oldQty = Number(originalPurchase.quantity) || 0;
    const oldTotalCost = Number(originalPurchase.total_cost) || 0;
    const currentStock = Number(inv.stock) || 0;
    const currentAvgCost = Number(inv.average_cost) || 0;

    const deltaQty = newConvertedQty - oldQty;
    const deltaCost = newFinalTotalCost - oldTotalCost;
    const newStock = currentStock + deltaQty;

    // Validación de seguridad física
    if (newStock < 0) {
      throw httpError(400, `No es posible reducir la compra a ${newConvertedQty} ${baseUnit}: el insumo ya fue consumido y el stock actual (${currentStock} ${baseUnit}) quedaría negativo (${newStock} ${baseUnit}).`);
    }

    // Recálculo seguro de costo promedio ponderado
    let newAvgCost = currentAvgCost;
    if (newStock > 0) {
      const currentVal = currentStock * currentAvgCost;
      const adjustedVal = Math.max(0, currentVal + deltaCost);
      newAvgCost = Math.round((adjustedVal / newStock) * 10000) / 10000;
    } else {
      newAvgCost = newUnitCostBase;
    }

    const normalizedSupplier = await getCanonicalSupplierName(client, supplier || originalPurchase.supplier);

    const invoiceUrlToSet = invoice_url !== undefined
      ? ((invoice_url || '').trim() || null)
      : (receipt_url !== undefined ? ((receipt_url || '').trim() || null) : originalPurchase.invoice_url);

    // Historial de edición de auditoría
    const historyEntry = {
      edited_at: new Date().toISOString(),
      edited_by: req.user?.username || 'Sistema',
      reason: edit_reason?.trim() || 'Ajuste de compra',
      previous: {
        quantity: oldQty,
        unit_cost: originalPurchase.unit_cost,
        total_cost: oldTotalCost,
        supplier: originalPurchase.supplier,
        purchase_date: originalPurchase.purchase_date,
        notes: originalPurchase.notes,
        invoice_url: originalPurchase.invoice_url,
      },
      new_values: {
        quantity: newConvertedQty,
        unit_cost: newUnitCostBase,
        total_cost: newFinalTotalCost,
        supplier: normalizedSupplier,
        purchase_date: purchase_date ? String(purchase_date).slice(0, 10) : originalPurchase.purchase_date,
        notes: notes?.trim(),
        invoice_url: invoiceUrlToSet,
      },
      delta: {
        quantity: deltaQty,
        cost: deltaCost,
      }
    };

    const updatedNotes = [
      notes?.trim() || originalPurchase.notes,
      conversionMultiplier !== 1 ? `Conversión: ${rawQty} ${pUnit} = ${newConvertedQty} ${baseUnit} ($${newUnitCostBase}/${baseUnit})` : null,
      `[Modificado ${new Date().toLocaleDateString('es-CO')} por ${req.user?.username || 'Sistema'}]`
    ].filter(Boolean).join(' | ');

    // 3. Actualizar la compra
    const { rows: updatedPurchases } = await client.query(
      `UPDATE pedidos_app_inventory_purchases
       SET quantity = $1,
           unit_cost = $2,
           total_cost = $3,
           supplier = $4,
           purchase_date = COALESCE($5, purchase_date),
           notes = $6,
           updated_at = NOW(),
           edit_history = COALESCE(edit_history, '[]'::jsonb) || $7::jsonb,
           invoice_url = $8
       WHERE id = $9 RETURNING *`,
      [
        newConvertedQty,
        newUnitCostBase,
        newFinalTotalCost,
        normalizedSupplier,
        purchase_date ? String(purchase_date).slice(0, 10) : null,
        updatedNotes,
        JSON.stringify([historyEntry]),
        invoiceUrlToSet,
        id
      ]
    );

    // 4. Actualizar insumo
    await client.query(
      `UPDATE pedidos_app_inventory
       SET stock = $1, average_cost = $2, unit_cost = $3, updated_at = NOW()
       WHERE id = $4`,
      [newStock, newAvgCost, newUnitCostBase, inventoryId]
    );

    // 5. Kardex de auditoría
    const kardexReason = `Edición Compra #${id} (${normalizedSupplier}): ${oldQty} -> ${newConvertedQty} ${baseUnit} (${deltaQty >= 0 ? '+' : ''}${deltaQty} ${baseUnit}, costo $${Math.round(oldTotalCost).toLocaleString('es-CO')} -> $${Math.round(newFinalTotalCost).toLocaleString('es-CO')}). Motivo: ${edit_reason?.trim() || 'Ajuste de compra'}`;

    await client.query(
      `INSERT INTO pedidos_app_product_stock_movements 
        (inventory_id, movement_type, quantity, balance_after, reason, purchase_id, created_by)
       VALUES ($1, 'CORRECCION', $2, $3, $4, $5, $6)`,
      [
        inventoryId,
        deltaQty,
        newStock,
        kardexReason,
        id,
        req.user?.username || 'Sistema'
      ]
    );

    await client.query('COMMIT');
    res.json({
      status: 'ok',
      message: 'Compra actualizada correctamente',
      purchase: updatedPurchases[0],
      delta: { quantity: deltaQty, cost: deltaCost },
      balance_after: newStock,
      average_cost: newAvgCost
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible actualizar la compra de inventario.', { component: 'inventory-purchases' });
  } finally {
    client.release();
  }
});

// --- AJUSTES AUDITABLES DE INVENTARIO (MERMA, DAÑO, VENCIDO, CONTEO FISICO) ---
app.post('/api/pedidos/admin/inventory-adjustments', authenticateToken, requirePermission('Inventario', 'ajustar_stock'), async (req, res) => {
  const { inventory_id, adjustment_type, quantity, reason } = req.body;
  const validTypes = ['MERMA', 'VENCIDO', 'DAÑO', 'PERDIDA', 'CONTEO_FISICO', 'CORRECCION', 'AJUSTE', 'DEVOLUCION'];
  const type = String(adjustment_type || 'AJUSTE').toUpperCase().trim();
  if (!validTypes.includes(type)) {
    return res.status(400).json({ status: 'error', error: `Tipo de ajuste inválido. Opciones: ${validTypes.join(', ')}` });
  }

  const rawQty = Number(quantity);
  if (!Number.isFinite(rawQty) || rawQty === 0) {
    return res.status(400).json({ status: 'error', error: 'La cantidad del ajuste no puede ser cero' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: invRows } = await client.query('SELECT id, name, unit, stock FROM pedidos_app_inventory WHERE id::text = $1 FOR UPDATE', [inventory_id]);
    if (!invRows.length) throw httpError(400, 'El insumo no existe.');

    const inv = invRows[0];
    const prevStock = Number(inv.stock) || 0;
    
    // Mermas, vencidos, daños, pérdidas o dirección explícita de resta descuentan
    let delta = rawQty;
    const direction = String(req.body.direction || '').toUpperCase();
    if (direction === 'SUBTRACT' || direction === 'RESTAR' || ['MERMA', 'VENCIDO', 'DAÑO', 'PERDIDA'].includes(type) || (type === 'AJUSTE' && rawQty < 0)) {
      delta = -Math.abs(rawQty);
    } else if (direction === 'ADD' || direction === 'SUMAR') {
      delta = Math.abs(rawQty);
    }

    const newStock = Math.max(0, prevStock + delta);
    const actualDelta = newStock - prevStock;

    await client.query('UPDATE pedidos_app_inventory SET stock = $1, updated_at = NOW() WHERE id = $2', [newStock, inv.id]);

    const fullReason = `${type}: ${reason?.trim() || 'Ajuste operativo'} (${actualDelta > 0 ? '+' : ''}${actualDelta} ${inv.unit || ''})`;

    await client.query(
      `INSERT INTO pedidos_app_product_stock_movements (inventory_id, movement_type, quantity, balance_after, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [inv.id, type, actualDelta, newStock, fullReason, req.user?.username || 'Sistema']
    );

    await client.query('COMMIT');
    res.json({ status: 'ok', balance_after: newStock, delta: actualDelta });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return sendInternalError(res, error, 'No fue posible registrar el ajuste de inventario.', { component: 'inventory-adjustments' });
  } finally {
    client.release();
  }
});

// --- KARDEX ENRIQUECIDO CON TRAZABILIDAD Y FILTROS ---
app.get('/api/pedidos/admin/stock-movements', authenticateToken, requirePermission('Inventario', 'kardex'), async (req, res) => {
  try {
    const { inventory_id, movement_type, date_from, date_to, search, limit = 150 } = req.query;
    let query = `
      SELECT 
        m.id,
        m.movement_type,
        m.quantity,
        m.balance_after,
        m.reason,
        m.created_by,
        m.created_at,
        m.order_id,
        m.purchase_id,
        m.inventory_id,
        m.product_id,
        inv.name AS inventory_title,
        inv.unit AS inventory_unit,
        p.title AS sold_product_title,
        p.category AS sold_product_category,
        o.customer_name,
        o.customer_phone,
        o.status AS order_status,
        o.total AS order_total,
        o.created_at AS order_created_at,
        pur.supplier AS purchase_supplier,
        pur.unit_cost AS purchase_unit_cost,
        pur.total_cost AS purchase_total_cost,
        pur.purchase_date AS purchase_date
      FROM pedidos_app_product_stock_movements m
      JOIN pedidos_app_inventory inv ON inv.id = m.inventory_id
      LEFT JOIN pedidos_app_products p ON p.id = m.product_id
      LEFT JOIN pedidos_app_orders o ON o.id = m.order_id
      LEFT JOIN pedidos_app_inventory_purchases pur ON pur.id = m.purchase_id
      WHERE 1=1
    `;
    const params = [];

    if (inventory_id) {
      params.push(inventory_id);
      query += ` AND m.inventory_id::text = $${params.length}`;
    }

    if (movement_type && movement_type !== 'ALL') {
      params.push(movement_type.toUpperCase().trim());
      query += ` AND UPPER(m.movement_type) = $${params.length}`;
    }

    if (date_from) {
      params.push(date_from);
      query += ` AND m.created_at >= $${params.length}::date`;
    }

    if (date_to) {
      params.push(date_to);
      query += ` AND m.created_at < ($${params.length}::date + INTERVAL '1 day')`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND (LOWER(inv.name) LIKE $${params.length} OR LOWER(COALESCE(m.reason, '')) LIKE $${params.length} OR LOWER(COALESCE(o.customer_name, '')) LIKE $${params.length} OR LOWER(COALESCE(pur.supplier, '')) LIKE $${params.length})`;
    }

    params.push(Math.min(Number(limit) || 150, 1000));
    query += ` ORDER BY m.created_at DESC, m.id DESC LIMIT $${params.length}`;

    const { rows } = await pool.query(query, params);
    res.json({ status: 'ok', movements: rows });
  } catch (error) {
    console.error('Error al consultar movimientos:', error);
    res.status(500).json({ status: 'error', error: 'Error al consultar movimientos' });
  }
});

app.use('/api/pedidos', (req, res) => {
  res.status(404).json({ error: 'Ruta API no encontrada' });
});

app.use((error, req, res, next) => {
  if (!req.path.startsWith('/api/pedidos')) return next(error);
  console.error('Error HTTP no controlado:', redactSensitiveText(error?.message || error));
  if (isClientError(error)) {
    return res.status(error.statusCode).json({ error: 'Solicitud inválida o mal formada' });
  }
  return res.status(500).json({ error: 'No fue posible procesar la solicitud' });
});

if (!process.env.VERCEL && require.main === module) {
  app.listen(PORT, () => {
    console.log(`Servidor backend corriendo en http://localhost:${PORT}`);
  });
}

app.normalizeOrderCart = normalizeOrderCart;
app.CHEF_INGREDIENTS_CATALOG = CHEF_INGREDIENTS_CATALOG;
app.invalidateInitCache = invalidateInitCache;
app.getInitCacheStats = getInitCacheStats;

module.exports = app;
