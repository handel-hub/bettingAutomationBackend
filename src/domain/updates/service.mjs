// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { getPresignedDownloadUrl, headObject } from '../../adapters/storage/r2.mjs';
import { logEvent } from '../audit/service.mjs';

export const generatePresignedDownloadUrl = getPresignedDownloadUrl;
export const verifyArtifactExists = headObject;

export const SUPPORTED_CHANNELS = ['stable', 'beta'];
export const SUPPORTED_PLATFORMS = ['win32', 'darwin', 'linux'];
export const SUPPORTED_ARCHES = ['x64', 'arm64', 'ia32'];

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonicalize(value[key]);
  }
  return sorted;
}

/**
 * Builds deterministic canonical buffer for desktop release manifest signing & verification.
 * Intentionally excludes volatile presigned URL query params so signatures cover immutable artifact identity.
 * @param {object} release
 * @returns {Buffer}
 */
export function buildCanonicalReleasePayload(release) {
  const payload = {
    version: String(release.version),
    channel: String(release.channel || 'stable'),
    platform: String(release.platform || 'win32'),
    arch: String(release.arch || 'x64'),
    sha256: String(release.sha256 || '').toLowerCase(),
    sha512: String(release.sha512 || ''),
    sizeBytes: Number(release.sizeBytes),
    minSupportedVersion: release.minSupportedVersion ?? null,
    releaseDate: new Date(release.releaseDate || Date.now()).toISOString(),
  };
  return Buffer.from(JSON.stringify(canonicalize(payload)), 'utf8');
}

function createCatalogError(message, code, status) {
  const err = /** @type {any} */ (new Error(message));
  err.code = code;
  err.status = status;
  return err;
}

function assertHttpsUrl(rawUrl, label = 'URL') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw createCatalogError(`Invalid ${label}`, 'VALIDATION_ERROR', 400);
  }
  if (parsed.protocol !== 'https:') {
    throw createCatalogError(`${label} must use HTTPS`, 'VALIDATION_ERROR', 400);
  }
  return parsed.toString();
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
  const platform = deps.platform || 'win32';
  const arch = deps.arch || 'x64';
  if (!SUPPORTED_CHANNELS.includes(channel) || !SUPPORTED_PLATFORMS.includes(platform) || !SUPPORTED_ARCHES.includes(arch)) {
    throw createCatalogError('Unsupported channel, platform, or architecture', 'UNSUPPORTED_PLATFORM', 400);
  }

  const res = await pool.query(
    `SELECT version_id, sha512, size_bytes, object_key, artifact_url, staging_percentage, created_at
     FROM system_versions
     WHERE channel = $1
       AND is_available = true
       AND revoked_at IS NULL
       AND sha512 IS NOT NULL
       AND (object_key IS NOT NULL OR artifact_url IS NOT NULL)
       AND (platform = $2 OR platform IS NULL)
       AND (arch = $3 OR arch IS NULL)
     ORDER BY created_at DESC
     LIMIT 1`,
    [channel, platform, arch]
  );

  if (!res.rows.length) return null;
  const row = res.rows[0];
  const downloadUrl = row.object_key
    ? await (deps.generatePresignedDownloadUrl || generatePresignedDownloadUrl)(row.object_key, deps)
    : row.artifact_url;

  return formatLatestYml({
    version: row.version_id,
    presignedUrl: downloadUrl,
    sha512: row.sha512,
    sizeBytes: row.size_bytes,
    releaseDate: row.created_at,
    stagingPercentage: row.staging_percentage,
  });
}

/**
 * Queries the structured JSON desktop update feed consumed by BackendClient.getUpdateFeed().
 * Returns empty no-update envelope when no validated release exists; never returns unsigned/incomplete rows or private keys.
 * @param {{ channel?: string, platform?: string, arch?: string }} [query]
 * @param {object} [deps]
 */
export async function getLatestUpdateFeed(query = {}, deps = {}) {
  const channel = String(query.channel || 'stable').trim().toLowerCase();
  const platform = String(query.platform || 'win32').trim().toLowerCase();
  const arch = String(query.arch || 'x64').trim().toLowerCase();

  if (!SUPPORTED_CHANNELS.includes(channel)) {
    throw createCatalogError(`Unsupported update channel: ${channel}`, 'UNSUPPORTED_CHANNEL', 400);
  }
  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    throw createCatalogError(`Unsupported desktop platform: ${platform}`, 'UNSUPPORTED_PLATFORM', 400);
  }
  if (!SUPPORTED_ARCHES.includes(arch)) {
    throw createCatalogError(`Unsupported desktop architecture: ${arch}`, 'UNSUPPORTED_PLATFORM', 400);
  }

  const pool = deps.pool || getPool();
  const res = await pool.query(
    `SELECT version_id, channel, platform, arch, sha256, sha512, size_bytes,
            object_key, artifact_url, signature, signature_key_version,
            min_supported_version, staging_percentage, release_notes, created_at
     FROM system_versions
     WHERE channel = $1
       AND platform = $2
       AND arch = $3
       AND is_available = true
       AND revoked_at IS NULL
       AND sha512 IS NOT NULL
       AND sha256 IS NOT NULL
       AND signature IS NOT NULL
       AND size_bytes > 0
       AND (object_key IS NOT NULL OR artifact_url IS NOT NULL)
     ORDER BY created_at DESC
     LIMIT 1`,
    [channel, platform, arch]
  );

  if (!res.rows.length) {
    return {
      status: 'no_update',
      available: false,
      channel,
      platform,
      arch,
      release: null,
    };
  }

  const row = res.rows[0];
  const rawArtifactUrl = row.object_key
    ? await (deps.generatePresignedDownloadUrl || generatePresignedDownloadUrl)(row.object_key, deps)
    : row.artifact_url;
  const artifactUrl = assertHttpsUrl(rawArtifactUrl, 'artifactUrl');

  return {
    status: 'update_available',
    available: true,
    channel: row.channel,
    platform: row.platform,
    arch: row.arch,
    release: {
      version: row.version_id,
      channel: row.channel,
      platform: row.platform,
      arch: row.arch,
      artifactUrl,
      sha256: String(row.sha256).toLowerCase(),
      sha512: row.sha512,
      sizeBytes: Number(row.size_bytes),
      signature: row.signature,
      signatureAlgorithm: 'ed25519',
      keyVersion: row.signature_key_version ? Number(row.signature_key_version) : 1,
      releaseDate: new Date(row.created_at).toISOString(),
      minSupportedVersion: row.min_supported_version || null,
      stagingPercentage: Number(row.staging_percentage ?? 100),
      releaseNotes: row.release_notes || '',
    },
  };
}

/**
 * Registers and activates a desktop release after validating metadata and storage artifact existence.
 * Never exposes private signing keys.
 */
export async function registerRelease(payload, deps = {}) {
  const {
    version,
    channel = 'stable',
    platform = 'win32',
    arch = 'x64',
    sha256 = null,
    sha512,
    sizeBytes,
    objectKey = null,
    artifactUrl = null,
    signature = null,
    signatureKeyVersion = 1,
    releaseDate = new Date().toISOString(),
    releaseNotes = '',
    minSupportedVersion = null,
    stagingPercentage = 100,
    adminId = null,
  } = payload;

  if (!SUPPORTED_CHANNELS.includes(channel)) {
    throw createCatalogError(`Unsupported release channel: ${channel}`, 'VALIDATION_ERROR', 400);
  }
  if (!SUPPORTED_PLATFORMS.includes(platform)) {
    throw createCatalogError(`Unsupported platform: ${platform}`, 'UNSUPPORTED_PLATFORM', 400);
  }
  if (!SUPPORTED_ARCHES.includes(arch)) {
    throw createCatalogError(`Unsupported architecture: ${arch}`, 'UNSUPPORTED_PLATFORM', 400);
  }
  if (!objectKey && !artifactUrl) {
    throw createCatalogError('Either objectKey or HTTPS artifactUrl is required', 'VALIDATION_ERROR', 400);
  }

  const safeArtifactUrl = artifactUrl ? assertHttpsUrl(artifactUrl, 'artifactUrl') : null;
  if (objectKey) {
    await (deps.verifyArtifactExists || verifyArtifactExists)(objectKey, deps);
  }

  let effectiveSignature = signature;
  let effectiveKeyVersion = signatureKeyVersion;
  if (!effectiveSignature && typeof deps.signManifest === 'function') {
    const signed = await deps.signManifest(
      buildCanonicalReleasePayload({
        version,
        channel,
        platform,
        arch,
        sha256,
        sha512,
        sizeBytes,
        minSupportedVersion,
        releaseDate,
      })
    );
    effectiveSignature = signed.signatureHex || signed.signature || null;
    effectiveKeyVersion = signed.keyVersion || effectiveKeyVersion;
  }

  const pool = deps.pool || getPool();
  const res = await pool.query(
    `INSERT INTO system_versions (
       version_id, channel, platform, arch, is_current, is_available,
       sha256, sha512, size_bytes, object_key, artifact_url,
       signature, signature_key_version, min_supported_version,
       staging_percentage, release_notes, revoked_at, created_at
     ) VALUES ($1, $2, $3, $4, false, true, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NULL, $15)
     ON CONFLICT (version_id) DO UPDATE SET
       channel = EXCLUDED.channel,
       platform = EXCLUDED.platform,
       arch = EXCLUDED.arch,
       is_available = true,
       sha256 = EXCLUDED.sha256,
       sha512 = EXCLUDED.sha512,
       size_bytes = EXCLUDED.size_bytes,
       object_key = EXCLUDED.object_key,
       artifact_url = EXCLUDED.artifact_url,
       signature = EXCLUDED.signature,
       signature_key_version = EXCLUDED.signature_key_version,
       min_supported_version = EXCLUDED.min_supported_version,
       staging_percentage = EXCLUDED.staging_percentage,
       release_notes = EXCLUDED.release_notes,
       revoked_at = NULL,
       updated_at = now()
     RETURNING version_id, channel, platform, arch, sha256, sha512, size_bytes,
               artifact_url, signature, signature_key_version,
               min_supported_version, staging_percentage, release_notes, created_at`,
    [
      version,
      channel,
      platform,
      arch,
      sha256 ? String(sha256).toLowerCase() : null,
      sha512,
      Number(sizeBytes),
      objectKey,
      safeArtifactUrl,
      effectiveSignature,
      effectiveKeyVersion,
      minSupportedVersion,
      stagingPercentage,
      releaseNotes,
      releaseDate,
    ]
  );

  if (adminId) {
    await logEvent(pool, {
      eventType: 'ADMIN_ACTION',
      severity: 'MEDIUM',
      actorType: 'ADMIN',
      actorId: adminId,
      result: 'SUCCESS',
      reason: 'desktop_release_registered',
      metadata: { version, channel, platform, arch, sha256 },
    }).catch(() => {});
  }

  return res.rows[0];
}
