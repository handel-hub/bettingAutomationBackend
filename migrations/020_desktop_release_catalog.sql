-- 020_desktop_release_catalog.sql
-- Completes system_versions desktop release catalog schema (platform, arch, sha256,
-- HTTPS artifact URL, Ed25519 manifest signature, key version, and updated_at).
-- Intentionally seeds NO fake releases; releases must be registered explicitly via admin API.

ALTER TABLE system_versions
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'win32',
  ADD COLUMN IF NOT EXISTS arch TEXT NOT NULL DEFAULT 'x64',
  ADD COLUMN IF NOT EXISTS sha256 TEXT,
  ADD COLUMN IF NOT EXISTS artifact_url TEXT,
  ADD COLUMN IF NOT EXISTS signature TEXT,
  ADD COLUMN IF NOT EXISTS signature_key_version INTEGER;

CREATE INDEX IF NOT EXISTS idx_system_versions_feed_lookup
  ON system_versions (channel, platform, arch, is_available, created_at DESC)
  WHERE revoked_at IS NULL;
