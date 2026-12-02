-- Migration: 054_centralized_customer_identity_and_security.sql
-- Propósito:
--   1. Reconciliar esquema real de Neon (email_verified) y relajar NOT NULL en phone/password_hash para cuentas Google.
--   2. Incorporar identidad centralizada multi-proveedor (appmobile_customer_identities con Google sub inmutable).
--   3. Incorporar gestión profesional de sesiones de clientes (appmobile_customer_sessions con rotación y detección de reuso).
--   4. Fortalecer OTP telefónico y recuperación de contraseña (hashes SHA-256, intentos máximos, bloqueo temporal).
--   5. Relacionar pedidos (pedidos_app_orders) con customer_account_id y customer_type (authenticated/registered/guest).
--   6. Añadir estado, bloqueo y último acceso para administración centralizada en distrito-admin.
--
-- Reglas cumplidas:
--   - Incremental, idempotente y no destructiva (sin DROP TABLE ni borrado de datos).
--   - Conserva cuentas, contraseñas, direcciones, pedidos, cupones y CRM existentes.
--   - Reconciliación histórica conservadora (solo coincidencias exactas 1-a-1 no ambiguas).

-- 1. Evolución compatible de appmobile_customer_accounts
ALTER TABLE appmobile_customer_accounts ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE appmobile_customer_accounts ALTER COLUMN password_hash DROP NOT NULL;

ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS reset_token_hash VARCHAR(128);
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'Activo';
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS blocked_reason TEXT;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS blocked_by INTEGER;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS auth_method VARCHAR(30) NOT NULL DEFAULT 'password';
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS last_login_platform VARCHAR(30);
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS crm_customer_id INTEGER REFERENCES pedidos_app_customers(id) ON DELETE SET NULL;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS reset_token_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE appmobile_customer_accounts ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_customer_accounts_status ON appmobile_customer_accounts(status);
CREATE INDEX IF NOT EXISTS idx_customer_accounts_auth_method ON appmobile_customer_accounts(auth_method);
CREATE INDEX IF NOT EXISTS idx_customer_accounts_created_at ON appmobile_customer_accounts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_accounts_crm_customer ON appmobile_customer_accounts(crm_customer_id) WHERE crm_customer_id IS NOT NULL;

-- 2. Tabla de identidades vinculadas por proveedor (Google sub, Password, futuros proveedores)
CREATE TABLE IF NOT EXISTS appmobile_customer_identities (
    id SERIAL PRIMARY KEY,
    customer_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    provider VARCHAR(30) NOT NULL,
    provider_subject VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    display_name VARCHAR(255),
    avatar_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_customer_identities_provider_subject UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS idx_customer_identities_account ON appmobile_customer_identities(customer_account_id);
CREATE INDEX IF NOT EXISTS idx_customer_identities_email ON appmobile_customer_identities(LOWER(email)) WHERE email IS NOT NULL;

-- Backfill idempotente de cuentas existentes con contraseña hacia appmobile_customer_identities
INSERT INTO appmobile_customer_identities (customer_account_id, provider, provider_subject, email, email_verified, display_name, created_at, last_used_at)
SELECT
    a.id,
    'password',
    'account:' || a.id::text,
    a.email,
    COALESCE(a.email_verified, FALSE),
    a.name,
    COALESCE(a.created_at, NOW()),
    COALESCE(a.updated_at, NOW())
FROM appmobile_customer_accounts a
WHERE a.password_hash IS NOT NULL AND a.password_hash <> ''
ON CONFLICT (provider, provider_subject) DO NOTHING;

-- 3. Tabla de sesiones de clientes con Refresh Token rotativo y detección de reuso
CREATE TABLE IF NOT EXISTS appmobile_customer_sessions (
    id UUID PRIMARY KEY,
    customer_account_id INTEGER NOT NULL REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE,
    family_id UUID NOT NULL,
    refresh_token_hash VARCHAR(128) NOT NULL UNIQUE,
    platform VARCHAR(30) NOT NULL DEFAULT 'mobile',
    device_name VARCHAR(150),
    user_agent TEXT,
    ip_address VARCHAR(64),
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    expires_at TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ,
    revoked_reason VARCHAR(100),
    replaced_by_session_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_sessions_account_status ON appmobile_customer_sessions(customer_account_id, status);
CREATE INDEX IF NOT EXISTS idx_customer_sessions_family ON appmobile_customer_sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_customer_sessions_expires ON appmobile_customer_sessions(expires_at);

-- 4. Fortalecimiento de verificaciones telefónicas OTP
ALTER TABLE appmobile_phone_verifications ALTER COLUMN code TYPE VARCHAR(128);
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS customer_account_id INTEGER REFERENCES appmobile_customer_accounts(id) ON DELETE CASCADE;
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS purpose VARCHAR(30) NOT NULL DEFAULT 'register';
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5;
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE appmobile_phone_verifications ADD COLUMN IF NOT EXISTS verification_token_hash VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_phone_verif_token_hash ON appmobile_phone_verifications(verification_token_hash) WHERE verification_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_phone_verif_phone_purpose ON appmobile_phone_verifications(phone, purpose, created_at DESC);

-- 5. Relación centralizada con pedidos (pedidos_app_orders)
ALTER TABLE pedidos_app_orders ADD COLUMN IF NOT EXISTS customer_account_id INTEGER REFERENCES appmobile_customer_accounts(id) ON DELETE SET NULL;
ALTER TABLE pedidos_app_orders ADD COLUMN IF NOT EXISTS customer_type VARCHAR(20) NOT NULL DEFAULT 'guest';

CREATE INDEX IF NOT EXISTS idx_orders_customer_account_id ON pedidos_app_orders(customer_account_id) WHERE customer_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_customer_type ON pedidos_app_orders(customer_type);

-- Conciliación histórica conservadora (solo coincidencias exactas 1-a-1 por teléfono normalizado no ambiguo)
WITH unique_account_phones AS (
    SELECT
        regexp_replace(COALESCE(phone, ''), '\D', '', 'g') AS digits,
        MIN(id) AS account_id
    FROM appmobile_customer_accounts
    WHERE phone IS NOT NULL AND length(regexp_replace(phone, '\D', '', 'g')) >= 10
    GROUP BY 1
    HAVING COUNT(*) = 1
)
UPDATE pedidos_app_orders o
SET customer_account_id = u.account_id,
    customer_type = CASE WHEN o.customer_type = 'guest' THEN 'registered' ELSE o.customer_type END
FROM unique_account_phones u
WHERE o.customer_account_id IS NULL
  AND o.customer_phone IS NOT NULL
  AND regexp_replace(o.customer_phone, '\D', '', 'g') = u.digits;

-- Índice de apoyo en redenciones de cupones
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_account ON appmobile_coupon_redemptions(customer_account_id) WHERE customer_account_id IS NOT NULL;
