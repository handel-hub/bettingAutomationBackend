// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { getPresignedDownloadUrl, headObject } from '../../adapters/storage/r2.mjs';

const INJECTOR_PRESIGN_TTL_SECONDS = 60;

function parseSemver(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function isAppCompatible(appVersion, minAppVersion, maxAppVersion = null) {
  const minCmp = compareSemver(appVersion, minAppVersion);
  if (minCmp === null || minCmp < 0) return false;
  if (maxAppVersion) {
    const maxCmp = compareSemver(appVersion, maxAppVersion);
    if (maxCmp === null || maxCmp > 0) return false;
  }
  return true;
}

/**
 * Checks whether an operator account holds an active VALID license.
 * @param {string} accountId
 * @param {object} [deps]
 */
export async function hasActiveLicense(accountId, deps = {}) {
  const pool = deps.pool || getPool();
  const res = await pool.query(
    `SELECT license_id FROM licenses
     WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now())
     ORDER BY issued_at DESC LIMIT 1`,
    [accountId]
  );
  return res.rows.length > 0;
}

/**
 * Resolves the latest compatible, non-revoked injector release and issues a 60s R2 presigned URL.
 * @param {string} appVersion
 * @param {object} [deps]
 */
export async function getAuthorizedInjectorRelease(appVersion, deps = {}) {
  const pool = deps.pool || getPool();
  const res = await pool.query(
    `SELECT release_id, injector_version, min_app_version, max_app_version,
            sha256, size_bytes, object_key, signature, release_date
     FROM injector_releases
     WHERE is_available = true AND revoked_at IS NULL
     ORDER BY created_at DESC
     LIMIT 25`
  );

  const match = res.rows.find((r) => isAppCompatible(appVersion, r.min_app_version, r.max_app_version));
  if (!match) return null;

  const presignedUrl = await getPresignedDownloadUrl(match.object_key, {
    ...deps,
    expiresIn: deps.expiresIn || INJECTOR_PRESIGN_TTL_SECONDS,
  });

  return {
    manifest: {
      releaseId: match.release_id,
      injectorVersion: match.injector_version,
      minAppVersion: match.min_app_version,
      maxAppVersion: match.max_app_version,
      sha256: match.sha256,
      sizeBytes: Number(match.size_bytes),
      objectKey: match.object_key,
      releaseDate: new Date(match.release_date).toISOString(),
      signature: match.signature,
    },
    presignedUrl,
    expiresInSeconds: deps.expiresIn || INJECTOR_PRESIGN_TTL_SECONDS,
  };
}

/**
 * Registers an already-signed injector release after verifying the artifact exists in R2.
 * @param {object} manifest
 * @param {object} [deps]
 */
export async function registerInjectorRelease(manifest, deps = {}) {
  await (deps.headObject || headObject)(manifest.objectKey, deps);
  const pool = deps.pool || getPool();
  const res = await pool.query(
    `INSERT INTO injector_releases (
       release_id, injector_version, min_app_version, max_app_version,
       sha256, size_bytes, object_key, signature, release_date, is_available, revoked_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, NULL)
     ON CONFLICT (release_id) DO UPDATE SET
       is_available = true,
       revoked_at = NULL,
       updated_at = now()
     RETURNING release_id, injector_version, min_app_version, sha256, object_key`,
    [
      manifest.releaseId,
      manifest.injectorVersion,
      manifest.minAppVersion,
      manifest.maxAppVersion ?? null,
      manifest.sha256,
      Number(manifest.sizeBytes),
      manifest.objectKey,
      manifest.signature,
      manifest.releaseDate,
    ]
  );
  return res.rows[0];
}

export async function revokeInjectorRelease(releaseId, deps = {}) {
  const pool = deps.pool || getPool();
  const res = await pool.query(
    `UPDATE injector_releases
     SET is_available = false, revoked_at = now(), updated_at = now()
     WHERE release_id = $1
     RETURNING release_id, revoked_at`,
    [releaseId]
  );
  return res.rows[0] || null;
}
