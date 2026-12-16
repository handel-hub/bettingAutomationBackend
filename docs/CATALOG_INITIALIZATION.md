# Application & Release Catalog Initialization (Deployment Prerequisite)

## Behavior on Clean Migrations

Running `migrations/001_initial_schema.sql` through `migrations/018_stage6_checkout_reconciliation.sql`:

- Seeds subscription catalog tables (`subscription_plans` and `plan_entitlements` in `005_target_architecture_upgrade.sql`).
- Intentionally leaves consumer application catalog tables (`apps`, `app_releases`, `app_release_builds` created in `012_web_sessions_and_catalog.sql`) **empty** (`GET /api/v1/apps` returns HTTP `200` with `[]`).

Real consumer download binaries (`app_release_builds.r2_key`, `size_bytes`, and `sha256`) are tied to uploaded Cloudflare R2/S3 artifacts. Synthetic/placeholder release rows or fabricated checksums are **never** seeded into clean databases.

## Production Launch Prerequisite

Before exposing `/apps/*` or `/download/*` in production or running seeded catalog checks (`EXPECT_SEEDED_CATALOG=true`), upload verified release artifacts to the configured R2/S3 bucket and register the matching catalog records transactionally in PostgreSQL:

1. Upload binary artifacts to R2/S3 and record each artifact's exact `r2_key`, byte length (`size_bytes > 0`), and `sha256` digest.
2. Within a database transaction:
   - Insert/upsert the application row into `public.apps` (`id`, `slug`, `name`, `platforms`, `is_active`, etc.).
   - Demote prior `is_latest = true` rows for that `app_id` in `public.app_releases`, then insert the new release (`is_latest = true`).
   - Insert platform build rows into `public.app_release_builds` (`windows` / `macos` / `android` / `ios`) referencing the release UUID and real R2 key/metadata.
3. Verify:
   - `GET /api/v1/apps` returns the published application entry.
   - `GET /api/v1/apps/:slug` returns HTTP `200` with valid build metadata.
   - `POST /api/v1/downloads` (for an active subscriber) issues a valid `Cache-Control: no-store` presigned URL pointing to the uploaded R2 object.

## Desktop Electron Auto-Update Channel (`system_versions`)

Workstation updater feeds (`GET /api/v1/updates/:channel/latest.yml`) are registered separately via `POST /api/v1/updates/admin/releases` (`SUPER_ADMIN` JWT + R2 `HeadObject` verification in `src/domain/updates/service.mjs`).
