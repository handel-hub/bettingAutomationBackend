-- 012_web_sessions_and_catalog.sql
-- Supports web/headless sessions without a desktop machine_id (INT-001)
-- and adds consumer app catalogue + R2 release build metadata (INT-005, INT-006).

ALTER TABLE public.sessions
  ALTER COLUMN machine_id DROP NOT NULL;

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS session_type VARCHAR(20) NOT NULL DEFAULT 'DESKTOP';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sessions_session_type_check'
  ) THEN
    ALTER TABLE public.sessions
      ADD CONSTRAINT sessions_session_type_check
      CHECK (session_type IN ('DESKTOP', 'WEB'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.apps (
  id VARCHAR(64) PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  category VARCHAR(64),
  summary TEXT,
  icon_url TEXT,
  screenshots JSONB NOT NULL DEFAULT '[]'::jsonb,
  rating_average NUMERIC(3, 2),
  rating_count INTEGER NOT NULL DEFAULT 0,
  platforms TEXT[] NOT NULL DEFAULT ARRAY['windows']::text[],
  is_active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.app_releases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id VARCHAR(64) NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
  version VARCHAR(50) NOT NULL,
  released_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_latest BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (app_id, version)
);

CREATE TABLE IF NOT EXISTS public.app_release_builds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id UUID NOT NULL REFERENCES public.app_releases(id) ON DELETE CASCADE,
  platform VARCHAR(20) NOT NULL CHECK (platform IN ('windows', 'macos', 'android', 'ios')),
  r2_key TEXT NOT NULL,
  filename VARCHAR(255) NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  sha256 VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (release_id, platform)
);
