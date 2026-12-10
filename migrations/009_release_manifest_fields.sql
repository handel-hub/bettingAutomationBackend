-- 009_release_manifest_fields.sql
-- Extends system_versions to support Electron NSIS latest.yml metadata and private R2/S3 object keys.

ALTER TABLE system_versions
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'stable',
  ADD COLUMN IF NOT EXISTS sha512 TEXT,
  ADD COLUMN IF NOT EXISTS size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS object_key TEXT,
  ADD COLUMN IF NOT EXISTS min_supported_version TEXT,
  ADD COLUMN IF NOT EXISTS staging_percentage INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_system_versions_channel_available
  ON system_versions (channel, is_available, created_at DESC)
  WHERE revoked_at IS NULL;
