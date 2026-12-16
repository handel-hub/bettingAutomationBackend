-- Migration 022: Enforce 1:1 installation_id <-> public_key_hex binding at DB constraint level
-- Prevents concurrent registration races from creating duplicate/conflicting records for the same installation_id.

CREATE UNIQUE INDEX IF NOT EXISTS idx_machines_installation_unique
  ON machines(installation_id);
