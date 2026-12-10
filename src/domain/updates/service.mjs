// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { getPresignedDownloadUrl, headObject } from '../../adapters/storage/r2.mjs';

export const generatePresignedDownloadUrl = getPresignedDownloadUrl;
export const verifyArtifactExists = headObject;

/**
 * Formats an electron-updater compatible latest.yml YAML string.
 */
export function formatLatestYml({ version, presignedUrl, sha512, sizeBytes, releaseDate, stagingPercentage }) {
  const lines = [
    `version: ${version}`,
    'files:',
    `  - url: ${presignedUrl}`,
    `    sha512: ${sha512}`,
    `    size: ${Number(sizeBytes)}`,
    `path: ${presignedUrl}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date(releaseDate || Date.now()).toISOString()}'`,
  ];
  if (typeof stagingPercentage === 'number' && stagingPercentage >= 0 && stagingPercentage < 100) {
    lines.push(`stagingPercentage: ${stagingPercentage}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Queries the latest active release for a channel and returns latest.yml YAML.
 * @param {string} channel
 * @param {object} [deps]
 */
export async function getLatestManifestYaml(channel = 'stable', deps = {}) {
  const pool = deps.pool || getPool();
  const res = await pool.query(
    `SELECT version_id, sha512, size_bytes, object_key, staging_percentage, created_at
     FROM system_versions
     WHERE channel = $1 AND is_available = true AND revoked_at IS NULL AND object_key IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [channel]
  );

  if (!res.rows.length) return null;
  const row = res.rows[0];
  const presignedUrl = await generatePresignedDownloadUrl(row.object_key, deps);

  return formatLatestYml({
    version: row.version_id,
    presignedUrl,
    sha512: row.sha512,
    sizeBytes: row.size_bytes,
    releaseDate: row.created_at,
    stagingPercentage: row.staging_percentage,
  });
}

/**
 * Registers and activates a new release after verifying the artifact exists in R2/S3.
 */
export async function registerRelease(payload, deps = {}) {
  const {
    version,
    channel = 'stable',
    sha512,
    sizeBytes,
    objectKey,
    releaseNotes = '',
    minSupportedVersion = null,
    stagingPercentage = 100,
  } = payload;

  await verifyArtifactExists(objectKey, deps);

  const pool = deps.pool || getPool();
  const res = await pool.query(
    `INSERT INTO system_versions (
       version_id, channel, is_current, is_available, sha512, size_bytes,
       object_key, min_supported_version, staging_percentage, release_notes, revoked_at
     ) VALUES ($1, $2, false, true, $3, $4, $5, $6, $7, $8, NULL)
     ON CONFLICT (version_id) DO UPDATE SET
       channel = EXCLUDED.channel,
       is_available = true,
       sha512 = EXCLUDED.sha512,
       size_bytes = EXCLUDED.size_bytes,
       object_key = EXCLUDED.object_key,
       min_supported_version = EXCLUDED.min_supported_version,
       staging_percentage = EXCLUDED.staging_percentage,
       release_notes = EXCLUDED.release_notes,
       revoked_at = NULL,
       updated_at = now()
     RETURNING version_id, channel, sha512, size_bytes, object_key, staging_percentage`,
    [version, channel, sha512, Number(sizeBytes), objectKey, minSupportedVersion, stagingPercentage, releaseNotes]
  );

  return res.rows[0];
}
