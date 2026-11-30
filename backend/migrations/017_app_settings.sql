-- Settings an admin changes in the app (Admin dashboard), instead of in .env.
-- One row per group ('ai', 'watch'); a missing row or key falls back to the .env value.
CREATE TABLE app_settings (
  key         text PRIMARY KEY CHECK (key IN ('ai', 'watch')),
  value       jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  updated_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
