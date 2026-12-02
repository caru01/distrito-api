-- rollback_055_align_catalog_schema_and_indexes.sql
-- Elimina únicamente los índices creados en 055 (conservando columnas por seguridad de datos).

DROP INDEX IF EXISTS idx_pedidos_orders_status_created;
DROP INDEX IF EXISTS idx_pedidos_announcements_active_priority;
DROP INDEX IF EXISTS idx_pedidos_categories_status_sort;
DROP INDEX IF EXISTS idx_pedidos_products_status_sort;

DELETE FROM pedidos_app_schema_migrations WHERE name = '055_align_catalog_schema_and_indexes.sql';
