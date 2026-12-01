-- Storage retention becomes an admin setting too (Admin dashboard → Storage).
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_key_check;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_key_check CHECK (key IN ('ai', 'watch', 'storage'));
-- Old alerts and audit entries are now deleted by age; these make that cheap.
CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log (created_at);
