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

## Automated Consumer Catalog Registration (`POST /api/v1/apps/admin/releases`)

- **Endpoint:** `POST /api/v1/apps/admin/releases`
- **Authorization:** `Authorization: Bearer <SUPER_ADMIN_SESSION_TOKEN>` (`SUPER_ADMIN` role required; returns `401` if unauthenticated, `403` if insufficient role).
- **R2 Object-Key Format:** Must match immutable versioned path `releases/<platform>/<arch>/<version>/<filename>` (no `..`, `//`, `\`, or `http(s)://` URLs).
- **R2 & SHA-256 Verification Behavior:**
  - Calls R2 `headObject(r2Key)` before writing to PostgreSQL (`404 ARTIFACT_NOT_FOUND` if missing, `502 STORAGE_ERROR` on storage failure).
  - Enforces `ContentLength === sizeBytes` (`409 SIZE_MISMATCH` if unequal).
  - If R2 object metadata (`Metadata.sha256` or `ChecksumSHA256`) is present and mismatches `sha256`, rejects with `409 CHECKSUM_MISMATCH`.
  - If R2 metadata omits a SHA-256 digest, the endpoint does **not** download the binary or claim cryptographic verification; it records `checksumVerified: false` and `checksumVerification: "head_size_only"`. (Desktop CI should set `--metadata sha256=<HEX>` when uploading to R2 to enable `r2_metadata_sha256` verification.)
- **Idempotency & Semver Latest Rules:**
  - Runs inside a `SERIALIZABLE` transaction across `apps`, `app_releases`, `app_release_builds`, and `security_events` (`ADMIN_ACTION`).
  - Identical repeat registration returns `200` with `idempotent: true`.
  - Conflicting build metadata (`r2Key`, `filename`, `sizeBytes`, or `sha256`) for an existing `(app, version, platform)` returns `409 RELEASE_BUILD_CONFLICT` without overwriting.
  - `is_latest` is set `true` only when the registered `version` is strictly newer (by semver) than existing releases for that app; older backfills preserve the current latest release.

### Request Schema (`.strict()` — unknown fields return `400 VALIDATION_ERROR`)

```json
{
  "slug": "handel-desktop",
  "name": "HANDEL Desktop",
  "version": "1.0.0",
  "platform": "windows",
  "r2Key": "releases/windows/x64/1.0.0/HANDEL-Setup-1.0.0.exe",
  "filename": "HANDEL-Setup-1.0.0.exe",
  "sizeBytes": 94371840,
  "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "notes": ["Initial production release"],
  "category": "Trading",
  "summary": "HANDEL desktop workstation",
  "iconUrl": "https://handel.bid/icon.png"
}
```

### Response Schema (`201 Created` on new build, `200 OK` on idempotent repeat)

```json
{
  "idempotent": false,
  "checksumVerified": true,
  "checksumVerification": "r2_metadata_sha256",
  "app": { "id": "handel-desktop", "slug": "handel-desktop", "name": "HANDEL Desktop", "platforms": ["windows"], "isActive": true },
  "release": { "id": "...", "version": "1.0.0", "isLatest": true, "releasedAt": "...", "notes": ["Initial production release"] },
  "build": { "id": "...", "platform": "windows", "r2Key": "releases/windows/x64/1.0.0/HANDEL-Setup-1.0.0.exe", "filename": "HANDEL-Setup-1.0.0.exe", "sizeBytes": 94371840, "sha256": "aaaa..." }
}
```

### CI Integration

After uploading the immutable versioned artifact to R2 with `--metadata sha256=$SHA256`, the desktop release workflow calls `POST https://api.handel.bid/api/v1/apps/admin/releases` with a `SUPER_ADMIN` token, then verifies `GET /api/v1/apps` includes the new release.
