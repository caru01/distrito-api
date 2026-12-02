-- Rollback de 054_centralized_customer_identity_and_security.sql
-- Ejecutar solo si se requiere revertir antes de producción. No elimina cuentas ni pedidos existentes.

BEGIN;

DROP INDEX IF EXISTS idx_coupon_redemptions_account;
DROP INDEX IF EXISTS idx_orders_customer_type;
DROP INDEX IF EXISTS idx_orders_customer_account_id;
ALTER TABLE pedidos_app_orders DROP COLUMN IF EXISTS customer_type;
ALTER TABLE pedidos_app_orders DROP COLUMN IF EXISTS customer_account_id;

DROP INDEX IF EXISTS idx_phone_verif_phone_purpose;
DROP INDEX IF EXISTS idx_phone_verif_token_hash;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS verification_token_hash;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS verified_at;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS max_attempts;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS attempts;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS purpose;
ALTER TABLE appmobile_phone_verifications DROP COLUMN IF EXISTS customer_account_id;

DROP TABLE IF EXISTS appmobile_customer_sessions;
DROP TABLE IF EXISTS appmobile_customer_identities;

DROP INDEX IF EXISTS idx_customer_accounts_crm_customer;
DROP INDEX IF EXISTS idx_customer_accounts_created_at;
DROP INDEX IF EXISTS idx_customer_accounts_auth_method;
DROP INDEX IF EXISTS idx_customer_accounts_status;

ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS locked_until;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS failed_login_attempts;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS reset_token_attempts;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS crm_customer_id;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS last_login_platform;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS last_login_at;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS auth_method;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS blocked_by;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS blocked_reason;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS blocked_at;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS status;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS avatar_url;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS reset_token_hash;
ALTER TABLE appmobile_customer_accounts DROP COLUMN IF EXISTS phone_verified;

DELETE FROM pedidos_app_schema_migrations WHERE name = '054_centralized_customer_identity_and_security.sql';

COMMIT;
