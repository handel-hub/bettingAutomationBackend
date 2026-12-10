-- 010_injector_releases.sql
-- Stores signed remote browser injector releases and compatibility bounds.

CREATE TABLE IF NOT EXISTS injector_releases (
  release_id TEXT PRIMARY KEY,
  injector_version TEXT NOT NULL,
  min_app_version TEXT NOT NULL,
  max_app_version TEXT,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  object_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  release_date TIMESTAMPTZ NOT NULL,
  is_available BOOLEAN NOT NULL DEFAULT true,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_injector_releases_active
  ON injector_releases (is_available, created_at DESC)
  WHERE revoked_at IS NULL;
