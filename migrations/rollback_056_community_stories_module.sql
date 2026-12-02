-- rollback_056_community_stories_module.sql
DROP TABLE IF EXISTS appmobile_story_reports;
DROP TABLE IF EXISTS appmobile_story_reactions;
DROP TABLE IF EXISTS appmobile_story_views;
DROP TABLE IF EXISTS appmobile_stories;
DROP TABLE IF EXISTS appmobile_story_media;

DELETE FROM pedidos_app_permissions WHERE module = 'Historias';
DELETE FROM pedidos_app_schema_migrations WHERE name = '056_community_stories_module.sql';
