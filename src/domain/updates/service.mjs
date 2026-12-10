// @ts-check
import { S3Client, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getPool } from '../../persistence/connection.mjs';

const PRESIGN_EXPIRES_SECONDS = 900; // 15 minutes

function createR2Client() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 storage credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) are not configured.');
  }
  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
}

/**
 * Generates a short-lived presigned GET URL for a private R2/S3 release object.
 * @param {string} objectKey
 * @param {object} [deps]
 */
export async function generatePresignedDownloadUrl(objectKey, deps = {}) {
  const bucket = deps.bucket || process.env.R2_BUCKET;
  if (!bucket) throw new Error('R2_BUCKET is not configured.');
  const client = deps.s3Client || createR2Client();
  const signUrl = deps.getSignedUrl || getSignedUrl;
  const cmd = new GetObjectCommand({ Bucket: bucket, Key: objectKey });
  return signUrl(client, cmd, { expiresIn: deps.expiresIn || PRESIGN_EXPIRES_SECONDS });
}

/**
 * Verifies that an artifact exists in R2/S3 before registering a release.
 * @param {string} objectKey
 * @param {object} [deps]
 */
export async function verifyArtifactExists(objectKey, deps = {}) {
  const bucket = deps.bucket || process.env.R2_BUCKET;
  if (!bucket) throw new Error('R2_BUCKET is not configured.');
  const client = deps.s3Client || createR2Client();
  await client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
}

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
