-- The live AIS feed can be started and stopped from the Admin dashboard (settings group 'ingest').
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_key_check;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_key_check CHECK (key IN ('ai', 'watch', 'storage', 'ingest'));
