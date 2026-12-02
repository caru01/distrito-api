-- 055_align_catalog_schema_and_indexes.sql
-- Reconcilia columnas existentes en producción que faltaban en migraciones versionadas
-- (adicionales_ids, units_count, popup_style y ajustes app_*) y añade índices de lectura para /api/pedidos/init.

ALTER TABLE pedidos_app_products
  ADD COLUMN IF NOT EXISTS adicionales_ids TEXT[] DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS units_count INTEGER DEFAULT 1;

ALTER TABLE pedidos_app_announcements
  ADD COLUMN IF NOT EXISTS popup_style VARCHAR(100) DEFAULT 'modern_card';

ALTER TABLE pedidos_app_settings
  ADD COLUMN IF NOT EXISTS app_logo TEXT,
  ADD COLUMN IF NOT EXISTS app_name VARCHAR(150) DEFAULT 'Distric House',
  ADD COLUMN IF NOT EXISTS app_page_title VARCHAR(150) DEFAULT 'Distric House App',
  ADD COLUMN IF NOT EXISTS app_hero_title VARCHAR(255) DEFAULT 'Tus hamburguesas favoritas a un toque',
  ADD COLUMN IF NOT EXISTS app_hero_subtitle VARCHAR(255) DEFAULT 'Pide en segundos con entrega rápida y seguimiento en vivo.',
  ADD COLUMN IF NOT EXISTS app_primary_color VARCHAR(30) DEFAULT '#B30401',
  ADD COLUMN IF NOT EXISTS app_background_color VARCHAR(30) DEFAULT '#0D0D0F',
  ADD COLUMN IF NOT EXISTS app_surface_color VARCHAR(30) DEFAULT '#1C1C22',
  ADD COLUMN IF NOT EXISTS app_text_color VARCHAR(30) DEFAULT '#FFFFFF',
  ADD COLUMN IF NOT EXISTS app_font_family VARCHAR(60) DEFAULT 'modern',
  ADD COLUMN IF NOT EXISTS app_card_style VARCHAR(60) DEFAULT 'rounded',
  ADD COLUMN IF NOT EXISTS app_is_active BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS app_maintenance_message TEXT DEFAULT 'Estamos realizando mejoras en nuestra app. Vuelve a intentar en unos minutos.',
  ADD COLUMN IF NOT EXISTS app_min_order INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS app_delivery_cost INTEGER,
  ADD COLUMN IF NOT EXISTS app_min_version VARCHAR(30) DEFAULT '1.0.0',
  ADD COLUMN IF NOT EXISTS app_current_version VARCHAR(30) DEFAULT '1.0.0',
  ADD COLUMN IF NOT EXISTS app_download_url TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS app_support_phone VARCHAR(40) DEFAULT '',
  ADD COLUMN IF NOT EXISTS app_show_chef_3d BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS app_welcome_discount_enabled BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS app_welcome_discount_text TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS app_allow_cash BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS app_allow_nequi BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS app_allow_transfer BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS app_banner_interval INTEGER DEFAULT 4;

CREATE INDEX IF NOT EXISTS idx_pedidos_products_status_sort
  ON pedidos_app_products (status, sort_order ASC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_pedidos_categories_status_sort
  ON pedidos_app_categories (status, sort_order ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_pedidos_announcements_active_priority
  ON pedidos_app_announcements (is_active, priority DESC, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_pedidos_orders_status_created
  ON pedidos_app_orders (status, created_at DESC);
