const crypto = require('crypto');

const DEFAULT_INIT_TTL_MS = Number(process.env.INIT_CACHE_TTL_MS) > 0
  ? Number(process.env.INIT_CACHE_TTL_MS)
  : 45_000;

const DEFAULT_SALES_TTL_MS = Number(process.env.SALES_CACHE_TTL_MS) > 0
  ? Number(process.env.SALES_CACHE_TTL_MS)
  : 300_000;

let snapshotData = null;
let snapshotExpiresAt = 0;
let snapshotInflight = null;
let snapshotGeneration = 0;
let snapshotRevision = 1;

let salesMapData = null;
let salesExpiresAt = 0;
let salesInflight = null;
let salesGeneration = 0;

const renderedCache = new Map();
const MAX_RENDERED_ENTRIES = 16;

let horariosInvalidator = null;
const invalidationListeners = new Set();

function subscribeInitInvalidation(listener) {
  if (typeof listener !== 'function') return () => {};
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

function registerHorariosInvalidator(fn) {
  if (typeof fn === 'function') {
    horariosInvalidator = fn;
  }
}

function invalidateInitCache({ includeSales = false, includeHorarios = false } = {}) {
  snapshotGeneration += 1;
  snapshotRevision += 1;
  snapshotData = null;
  snapshotExpiresAt = 0;
  snapshotInflight = null;
  renderedCache.clear();

  if (includeSales) {
    salesGeneration += 1;
    salesMapData = null;
    salesExpiresAt = 0;
    salesInflight = null;
  }

  if (includeHorarios && horariosInvalidator) {
    horariosInvalidator();
  }

  const eventPayload = { revision: snapshotRevision, at: Date.now() };
  for (const listener of invalidationListeners) {
    try {
      listener(eventPayload);
    } catch (_) {}
  }
}

async function getSalesCountMap(pool) {
  const now = Date.now();
  if (salesMapData && now < salesExpiresAt) {
    return salesMapData;
  }
  if (salesInflight) {
    return salesInflight;
  }

  const genAtStart = salesGeneration;
  salesInflight = (async () => {
    try {
      const { rows } = await pool.query(`
        SELECT
          item->>'id' AS prod_id,
          SUM(COALESCE((item->>'quantity')::numeric, (item->>'qty')::numeric, 1))::int AS total_sold
        FROM pedidos_app_orders o,
             jsonb_array_elements(o.cart_json) AS item
        WHERE o.status != 'Cancelado'
        GROUP BY item->>'id'
      `);
      const map = new Map();
      for (const r of rows) {
        if (r.prod_id) {
          map.set(String(r.prod_id), Number(r.total_sold) || 0);
        }
      }
      if (genAtStart === salesGeneration) {
        salesMapData = map;
        salesExpiresAt = Date.now() + DEFAULT_SALES_TTL_MS;
      }
      return map;
    } catch (_) {
      return salesMapData || new Map();
    } finally {
      if (genAtStart === salesGeneration) {
        salesInflight = null;
      }
    }
  })();

  return salesInflight;
}

async function getCatalogSnapshot(pool) {
  const now = Date.now();
  if (snapshotData && now < snapshotExpiresAt) {
    return snapshotData;
  }
  if (snapshotInflight) {
    return snapshotInflight;
  }

  const genAtStart = snapshotGeneration;
  snapshotInflight = (async () => {
    try {
      const [productsRes, categoriesRes, settingsRes, announcementsRes, salesMap, chefCfgRes, chefItemsRes] = await Promise.all([
        pool.query(`
          SELECT p.id, p.title, p.description, p.price, p.category, p.status, p.is_active, p.is_featured,
                 p.has_discount, p.original_price, p.discount_type, p.discount_value,
                 p.stock, p.track_stock, p.low_stock_threshold, p.inventory_unit, p.barcode,
                 p.rating_sum, p.rating_count, p.created_at, p.updated_at, p.sort_order, p.adicionales_ids, p.units_count,
                 p.image IS NOT NULL AS has_image
          FROM pedidos_app_products p
          WHERE (p.status = 'Activo' OR p.status IS NULL)
            AND (p.category IS NULL OR p.category = '' OR p.category IN (SELECT name FROM pedidos_app_categories WHERE status = 'Activa'))
          ORDER BY p.sort_order ASC, p.created_at DESC, p.id DESC
        `),
        pool.query("SELECT * FROM pedidos_app_categories WHERE status = 'Activa' ORDER BY sort_order ASC, id ASC"),
        pool.query('SELECT * FROM pedidos_app_settings LIMIT 1').catch(() => ({ rows: [] })),
        pool.query(`
          SELECT id, title, body, cta_label, cta_url, starts_at, ends_at,
                 display_frequency, campaign_type, popup_style, audience, priority, coupon_code,
                 views_count, clicks_count, is_active, updated_at, image_url IS NOT NULL AS has_image
          FROM pedidos_app_announcements
          WHERE is_active = TRUE
            AND audience IN ('all', 'new', 'returning', 'app')
          ORDER BY priority DESC, updated_at DESC, id DESC
        `).catch(() => ({ rows: [] })),
        getSalesCountMap(pool),
        pool.query('SELECT welcome_title, welcome_message, enable_burger, enable_hotdog, enable_salchipapa FROM pedidos_app_chef_config WHERE id = 1 LIMIT 1').catch(() => ({ rows: [] })),
        pool.query(`
          SELECT id, name, subtitle, group_id, price, max_qty, product_types, icon_key, image_url, sort_order
          FROM pedidos_app_chef_items
          WHERE is_active = TRUE
          ORDER BY sort_order ASC, created_at ASC, name ASC
        `).catch(() => ({ rows: [] })),
      ]);

      const products = productsRes.rows.map((p) => ({
        ...p,
        sales_count: salesMap.get(String(p.id)) || 0,
      }));

      const settingsRow = settingsRes.rows.length > 0
        ? settingsRes.rows[0]
        : { whatsapp_number: '', nequi_number: '', bancolombia_number: '' };

      const result = {
        revision: snapshotRevision,
        products,
        categories: categoriesRes.rows,
        settingsRow,
        announcements: announcementsRes.rows,
        chefConfig: chefCfgRes.rows[0] || null,
        chefItems: chefItemsRes.rows || [],
        fetchedAt: Date.now(),
      };

      if (genAtStart === snapshotGeneration) {
        snapshotData = result;
        snapshotExpiresAt = Date.now() + DEFAULT_INIT_TTL_MS;
      }

      return result;
    } finally {
      if (genAtStart === snapshotGeneration) {
        snapshotInflight = null;
      }
    }
  })();

  return snapshotInflight;
}

function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const raw = String(headerValue).trim();
  if (raw === '*') return true;
  const cleanTarget = etag.replace(/^W\//i, '').trim();
  return raw
    .split(',')
    .map((part) => part.trim().replace(/^W\//i, '').trim())
    .includes(cleanTarget);
}

function buildRenderedInit({
  req,
  snapshot,
  scheduleStatus,
  productForResponse,
  settingsForResponse,
  announcementForResponse,
}) {
  const origin = `${req.protocol}://${req.get('host')}`;
  const now = Date.now();

  const activeAnnouncements = (snapshot.announcements || []).filter((r) => {
    const startsAt = r.starts_at ? new Date(r.starts_at).getTime() : null;
    const endsAt = r.ends_at ? new Date(r.ends_at).getTime() : null;
    return Boolean(r.is_active)
      && (!startsAt || startsAt <= now)
      && (!endsAt || endsAt >= now);
  });

  const visibleKey = activeAnnouncements
    .map((r) => `${r.id}:${r.updated_at ? new Date(r.updated_at).getTime() : 0}`)
    .join(',');

  const schedStateKey = scheduleStatus
    ? `${Boolean(scheduleStatus.isOpen)}|${scheduleStatus.statusText || ''}|${scheduleStatus.currentSchedule?.id ?? 'none'}|${scheduleStatus.currentSchedule?.open_time ?? ''}-${scheduleStatus.currentSchedule?.close_time ?? ''}|${scheduleStatus.config?.pre_open_minutes ?? 0}:${scheduleStatus.config?.auto_close_minutes ?? 0}`
    : 'no-sched';

  const cacheKey = `${origin}|rev:${snapshot.revision}|ann:${visibleKey}|sched:${schedStateKey}`;
  const cached = renderedCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const announcementRow = activeAnnouncements.find(
    (r) => r.campaign_type === 'modal' && !(r.popup_style && r.popup_style.startsWith('app_banner'))
  ) || null;
  const promoCardsRows = activeAnnouncements.filter((r) => r.campaign_type === 'promo_card');
  const promoCardRow = promoCardsRows[0] || null;
  const appBannersRows = activeAnnouncements.filter(
    (r) => r.popup_style && r.popup_style.startsWith('app_banner')
  );
  const appSplashAdRow = activeAnnouncements.find(
    (r) => r.campaign_type === 'splash_ad'
      || (r.popup_style && r.popup_style.startsWith('app_splash'))
      || (r.campaign_type === 'modal' && r.id === 5)
  ) || announcementRow || null;

  let appBannerInterval = 4;
  const settingsInterval = Number(snapshot.settingsRow?.app_banner_interval);
  if (Number.isFinite(settingsInterval) && settingsInterval >= 2 && settingsInterval <= 30) {
    appBannerInterval = Math.round(settingsInterval);
  } else if (appBannersRows.length > 0) {
    const match = String(appBannersRows[0].popup_style || '').match(/interval_(\d+)/);
    if (match) appBannerInterval = Math.max(2, Math.min(30, parseInt(match[1], 10)));
  }

  const payload = {
    status: 'ok',
    revision: snapshot.revision,
    products: snapshot.products.map((product) => productForResponse(req, { ...product })),
    categories: snapshot.categories,
    settings: settingsForResponse(req, snapshot.settingsRow),
    announcement: announcementForResponse(req, announcementRow ? { ...announcementRow } : null),
    appSplashAd: announcementForResponse(req, appSplashAdRow ? { ...appSplashAdRow } : null),
    promoCard: announcementForResponse(req, promoCardRow ? { ...promoCardRow } : null),
    promoCards: promoCardsRows.map((r) => announcementForResponse(req, { ...r })),
    appBanners: appBannersRows.map((r) => {
      const formatted = announcementForResponse(req, { ...r });
      return formatted
        ? {
            ...formatted,
            tag: formatted.cta_label || 'PROMO APP',
            cta_link: formatted.cta_url || '',
          }
        : formatted;
    }),
    appBannerInterval,
    chefConfig: snapshot.chefConfig || null,
    chefItems: snapshot.chefItems || [],
    scheduleStatus,
  };

  // ETag estable basado en el contenido funcional (excluyendo localNow que cambia cada minuto sin alterar estado)
  const payloadForHash = {
    ...payload,
    scheduleStatus: scheduleStatus
      ? { ...scheduleStatus, localNow: undefined }
      : null,
  };
  const hash = crypto
    .createHash('sha1')
    .update(JSON.stringify(payloadForHash))
    .digest('hex')
    .slice(0, 20);
  const etag = `"init-${snapshot.revision}-${hash}"`;
  const jsonBody = JSON.stringify(payload);

  const entry = { etag, jsonBody, payload };
  if (renderedCache.size >= MAX_RENDERED_ENTRIES) {
    const firstKey = renderedCache.keys().next().value;
    if (firstKey !== undefined) renderedCache.delete(firstKey);
  }
  renderedCache.set(cacheKey, entry);
  return entry;
}

function createInitInvalidationMiddleware() {
  const ORDER_MUTATION_RE = /^\/(checkout|admin\/orders|delivery\/)/i;
  const HORARIO_MUTATION_RE = /^\/admin\/horarios/i;
  const CATALOG_MUTATION_RE = /^\/(rate|stories|admin\/(products|categories|product-stock|settings|announcement|announcements|app-splash-ad|app-banners|combos|inventory|inventory-purchases|inventory-adjustments|stories|modo-chef|trivia|coupons|app))/i;

  return function initInvalidationMiddleware(req, res, next) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    const subPath = req.path || '';
    const isOrder = ORDER_MUTATION_RE.test(subPath);
    const isHorario = HORARIO_MUTATION_RE.test(subPath);
    const isCatalog = CATALOG_MUTATION_RE.test(subPath);

    if (isOrder || isHorario || isCatalog) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 400) {
          invalidateInitCache({
            includeSales: isOrder,
            includeHorarios: isHorario,
          });
        }
      });
    }
    return next();
  };
}

function getInitCacheStats() {
  return {
    revision: snapshotRevision,
    hasSnapshot: Boolean(snapshotData && Date.now() < snapshotExpiresAt),
    hasSalesCache: Boolean(salesMapData && Date.now() < salesExpiresAt),
    renderedEntries: renderedCache.size,
  };
}

module.exports = {
  getCatalogSnapshot,
  getSalesCountMap,
  buildRenderedInit,
  matchesIfNoneMatch,
  invalidateInitCache,
  subscribeInitInvalidation,
  registerHorariosInvalidator,
  createInitInvalidationMiddleware,
  getInitCacheStats,
};
