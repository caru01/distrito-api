-- 056_community_stories_module.sql
-- Módulo de Historias Comunitarias (24h estilo Instagram) para DISTRIC HOUSE.
-- Regla estricta: Los archivos multimedia NO se almacenan en PostgreSQL; aquí solo se guardan
-- metadatos, claves de almacenamiento de objetos, estados, vistas, reacciones y reportes.

CREATE TABLE IF NOT EXISTS appmobile_story_media (
    id UUID PRIMARY KEY,
    owner_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    storage_driver VARCHAR(30) NOT NULL DEFAULT 'local',
    bucket VARCHAR(120),
    object_key TEXT NOT NULL UNIQUE,
    public_url TEXT,
    thumbnail_key TEXT,
    media_type VARCHAR(16) NOT NULL CHECK (media_type IN ('image', 'video')),
    mime_type VARCHAR(80) NOT NULL,
    byte_size BIGINT NOT NULL CHECK (byte_size > 0),
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    sha256 VARCHAR(64) NOT NULL,
    storage_status VARCHAR(20) NOT NULL DEFAULT 'ready' CHECK (storage_status IN ('ready', 'deleted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_story_media_owner ON appmobile_story_media(owner_account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_story_media_status ON appmobile_story_media(storage_status);

CREATE TABLE IF NOT EXISTS appmobile_stories (
    id UUID PRIMARY KEY,
    customer_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    media_id UUID NOT NULL REFERENCES appmobile_story_media(id) ON DELETE RESTRICT,
    caption VARCHAR(280),
    idempotency_key VARCHAR(80),
    status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden', 'deleted', 'expired')),
    views_count INTEGER NOT NULL DEFAULT 0,
    reactions_count INTEGER NOT NULL DEFAULT 0,
    reports_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
    moderated_by INTEGER REFERENCES pedidos_app_users(id) ON DELETE SET NULL,
    moderated_at TIMESTAMPTZ,
    moderation_reason TEXT,
    CONSTRAINT uq_stories_account_idempotency UNIQUE (customer_account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_stories_active_feed ON appmobile_stories(status, expires_at DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_author ON appmobile_stories(customer_account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_expiration_cleanup ON appmobile_stories(expires_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS appmobile_story_views (
    story_id UUID NOT NULL REFERENCES appmobile_stories(id) ON DELETE CASCADE,
    viewer_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (story_id, viewer_account_id)
);

CREATE INDEX IF NOT EXISTS idx_story_views_viewer ON appmobile_story_views(viewer_account_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_story_views_story_time ON appmobile_story_views(story_id, viewed_at DESC);

CREATE TABLE IF NOT EXISTS appmobile_story_reactions (
    story_id UUID NOT NULL REFERENCES appmobile_stories(id) ON DELETE CASCADE,
    reactor_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    emoji VARCHAR(16) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (story_id, reactor_account_id)
);

CREATE INDEX IF NOT EXISTS idx_story_reactions_story ON appmobile_story_reactions(story_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS appmobile_story_reports (
    id SERIAL PRIMARY KEY,
    story_id UUID NOT NULL REFERENCES appmobile_stories(id) ON DELETE CASCADE,
    reporter_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    reason VARCHAR(60) NOT NULL DEFAULT 'inappropriate',
    details VARCHAR(300),
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'dismissed')),
    reviewed_by INTEGER REFERENCES pedidos_app_users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_story_report_per_user UNIQUE (story_id, reporter_account_id)
);

CREATE INDEX IF NOT EXISTS idx_story_reports_status ON appmobile_story_reports(status, created_at DESC);

-- Permisos administrativos para moderación de Historias
INSERT INTO pedidos_app_permissions (module, action, description)
SELECT v.module, v.action, v.description
FROM (VALUES
  ('Historias', 'ver', 'Consultar historias publicadas, reportes y métricas de comunidad'),
  ('Historias', 'moderar', 'Ocultar, restaurar o eliminar historias y gestionar reportes')
) AS v(module, action, description)
WHERE NOT EXISTS (
  SELECT 1 FROM pedidos_app_permissions p WHERE p.module = v.module AND p.action = v.action
);

INSERT INTO pedidos_app_role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM pedidos_app_roles r
CROSS JOIN pedidos_app_permissions p
WHERE r.name IN ('Administrador', 'Superadmin', 'Gerente')
  AND p.module = 'Historias'
ON CONFLICT DO NOTHING;
