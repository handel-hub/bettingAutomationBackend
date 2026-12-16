import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { headObject } from '../../adapters/storage/r2.mjs';
import { logEvent } from '../audit/service.mjs';

export const SUPPORTED_CONSUMER_PLATFORMS = ['windows', 'macos', 'android', 'ios'];

function createCatalogError(message, code, status) {
  const err = /** @type {any} */ (new Error(message));
  err.code = code;
  err.status = status;
  err.statusCode = status;
  return err;
}

function parseSemverTuple(version) {
  const m = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || null,
  };
}

export function compareSemver(a, b) {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

function extractHeadSha256(headRes) {
  if (!headRes || typeof headRes !== 'object') return null;
  const meta = headRes.Metadata && typeof headRes.Metadata === 'object' ? headRes.Metadata : {};
  const rawMetaSha = meta.sha256 || meta['x-amz-meta-sha256'];
  if (typeof rawMetaSha === 'string' && /^[0-9a-f]{64}$/i.test(rawMetaSha.trim())) {
    return rawMetaSha.trim().toLowerCase();
  }
  if (typeof headRes.ChecksumSHA256 === 'string' && headRes.ChecksumSHA256.trim()) {
    const buf = Buffer.from(headRes.ChecksumSHA256.trim(), 'base64');
    if (buf.length === 32) {
      return buf.toString('hex').toLowerCase();
    }
  }
  return null;
}

export function validateConsumerR2Key({ r2Key, platform, version, filename }) {
  if (typeof r2Key !== 'string' || !r2Key.trim()) {
    throw createCatalogError('r2Key is required', 'VALIDATION_ERROR', 400);
  }
  if (r2Key.includes('..') || r2Key.includes('\\') || r2Key.includes('//') || /^https?:\/\//i.test(r2Key)) {
    throw createCatalogError('r2Key must be a safe immutable R2 object key', 'VALIDATION_ERROR', 400);
  }
  const pattern = new RegExp(
    `^releases/${platform}/[a-z0-9_-]+/${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
  );
  if (!pattern.test(r2Key)) {
    throw createCatalogError(
      `r2Key must match immutable versioned path releases/${platform}/<arch>/${version}/${filename}`,
      'VALIDATION_ERROR',
      400
    );
  }
}

/**
 * Registers a consumer release build in apps, app_releases, and app_release_builds
 * after verifying the target object in Cloudflare R2 via headObject.
 */
export async function registerConsumerAppRelease(payload, deps = {}) {
  const {
    slug,
    name,
    version,
    platform,
    r2Key,
    filename,
    sizeBytes,
    sha256,
    notes = [],
    category = null,
    summary = null,
    iconUrl = null,
    adminId = null,
  } = payload;

  if (!SUPPORTED_CONSUMER_PLATFORMS.includes(platform)) {
    throw createCatalogError(`Unsupported platform: ${platform}`, 'VALIDATION_ERROR', 400);
  }
  validateConsumerR2Key({ r2Key, platform, version, filename });

  const normalizedSha256 = String(sha256).toLowerCase();
  const headFn = deps.headObject || headObject;

  let headRes;
  try {
    headRes = await headFn(r2Key);
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) {
      throw createCatalogError(`R2 object not found: ${r2Key}`, 'ARTIFACT_NOT_FOUND', 404);
    }
    throw createCatalogError(`Failed to verify R2 object: ${err?.message || 'Storage error'}`, 'STORAGE_ERROR', 502);
  }

  const actualSize = Number(headRes?.ContentLength);
  if (!Number.isFinite(actualSize) || actualSize !== Number(sizeBytes)) {
    throw createCatalogError(
      `R2 object size mismatch: expected ${sizeBytes}, found ${Number.isFinite(actualSize) ? actualSize : 'unknown'}`,
      'SIZE_MISMATCH',
      409
    );
  }

  const observedSha256 = extractHeadSha256(headRes);
  if (observedSha256 && observedSha256 !== normalizedSha256) {
    throw createCatalogError(
      'R2 object SHA-256 metadata does not match submitted sha256',
      'CHECKSUM_MISMATCH',
      409
    );
  }

  const checksumVerified = Boolean(observedSha256 && observedSha256 === normalizedSha256);
  const checksumVerification = checksumVerified ? 'r2_metadata_sha256' : 'head_size_only';
  const txFn = deps.withTransaction || withTransaction;
  const auditFn = deps.logEvent || logEvent;

  return txFn('SERIALIZABLE', async (client) => {
    const appRes = await client.query(
      `SELECT id, slug, name, platforms, is_active FROM apps WHERE slug = $1 OR id = $1 FOR UPDATE`,
      [slug]
    );

    let appRow = appRes.rows[0];
    if (!appRow) {
      const insApp = await client.query(
        `INSERT INTO apps (id, slug, name, category, summary, icon_url, platforms, is_active)
         VALUES ($1, $1, $2, $3, $4, $5, ARRAY[$6]::text[], true)
         RETURNING id, slug, name, platforms, is_active`,
        [slug, name, category, summary, iconUrl, platform]
      );
      appRow = insApp.rows[0];
    } else {
      const existingPlatforms = Array.isArray(appRow.platforms) ? appRow.platforms : [];
      if (!existingPlatforms.includes(platform)) {
        const updApp = await client.query(
          `UPDATE apps
           SET platforms = array_append(platforms, $2), updated_at = now()
           WHERE id = $1
           RETURNING id, slug, name, platforms, is_active`,
          [appRow.id, platform]
        );
        appRow = updApp.rows[0];
      }
    }

    const relsRes = await client.query(
      `SELECT id, version, is_latest, released_at, notes
       FROM app_releases
       WHERE app_id = $1
       FOR UPDATE`,
      [appRow.id]
    );

    let releaseRow = relsRes.rows.find((r) => r.version === version) || null;
    let idempotent = false;

    if (!releaseRow) {
      const shouldBeLatest = relsRes.rows.every((r) => compareSemver(version, r.version) > 0);
      if (shouldBeLatest && relsRes.rows.some((r) => r.is_latest)) {
        await client.query(
          `UPDATE app_releases SET is_latest = false WHERE app_id = $1 AND is_latest = true`,
          [appRow.id]
        );
      }

      const insRel = await client.query(
        `INSERT INTO app_releases (app_id, version, notes, is_latest)
         VALUES ($1, $2, $3::jsonb, $4)
         RETURNING id, version, is_latest, released_at, notes`,
        [appRow.id, version, JSON.stringify(notes), shouldBeLatest]
      );
      releaseRow = insRel.rows[0];
    }

    const buildRes = await client.query(
      `SELECT id, r2_key, filename, size_bytes, sha256
       FROM app_release_builds
       WHERE release_id = $1 AND platform = $2
       FOR UPDATE`,
      [releaseRow.id, platform]
    );

    let buildRow = buildRes.rows[0] || null;
    if (buildRow) {
      const matchesExisting =
        buildRow.r2_key === r2Key &&
        buildRow.filename === filename &&
        Number(buildRow.size_bytes) === Number(sizeBytes) &&
        String(buildRow.sha256).toLowerCase() === normalizedSha256;

      if (!matchesExisting) {
        throw createCatalogError(
          `Published build already exists for ${slug}@${version} (${platform}) with different artifact metadata`,
          'RELEASE_BUILD_CONFLICT',
          409
        );
      }
      idempotent = true;
    } else {
      const insBuild = await client.query(
        `INSERT INTO app_release_builds (release_id, platform, r2_key, filename, size_bytes, sha256)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, r2_key, filename, size_bytes, sha256`,
        [releaseRow.id, platform, r2Key, filename, Number(sizeBytes), normalizedSha256]
      );
      buildRow = insBuild.rows[0];
    }

    await auditFn(client, {
      eventType: 'ADMIN_ACTION',
      severity: 'MEDIUM',
      actorType: 'ADMIN',
      actorId: adminId || undefined,
      result: 'SUCCESS',
      reason: 'consumer_release_registered',
      metadata: {
        slug,
        version,
        platform,
        r2Key,
        filename,
        sizeBytes: Number(sizeBytes),
        sha256: normalizedSha256,
        checksumVerified,
        checksumVerification,
        isLatest: Boolean(releaseRow.is_latest),
        idempotent,
      },
    });

    return {
      idempotent,
      checksumVerified,
      checksumVerification,
      app: {
        id: appRow.id,
        slug: appRow.slug,
        name: appRow.name,
        platforms: appRow.platforms,
        isActive: Boolean(appRow.is_active),
      },
      release: {
        id: releaseRow.id,
        version: releaseRow.version,
        isLatest: Boolean(releaseRow.is_latest),
        releasedAt: releaseRow.released_at instanceof Date
          ? releaseRow.released_at.toISOString()
          : String(releaseRow.released_at),
        notes: Array.isArray(releaseRow.notes) ? releaseRow.notes : [],
      },
      build: {
        id: buildRow.id,
        platform,
        r2Key: buildRow.r2_key,
        filename: buildRow.filename,
        sizeBytes: Number(buildRow.size_bytes),
        sha256: buildRow.sha256,
      },
    };
  });
}

function mapAppRow(row, releaseRow, builds) {
  const buildMap = {};
  for (const b of builds) {
    buildMap[b.platform] = {
      sizeBytes: Number(b.size_bytes),
      sha256: b.sha256,
    };
  }

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ...(row.category ? { category: row.category } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.icon_url ? { iconUrl: row.icon_url } : {}),
    ...(row.rating_average != null
      ? {
          rating: {
            average: Number(row.rating_average),
            count: Number(row.rating_count || 0),
          },
        }
      : {}),
    screenshots: Array.isArray(row.screenshots) ? row.screenshots : [],
    platforms: Array.isArray(row.platforms) ? row.platforms : [],
    ...(releaseRow
      ? {
          latestRelease: {
            version: releaseRow.version,
            releasedAt: releaseRow.released_at instanceof Date
              ? releaseRow.released_at.toISOString()
              : String(releaseRow.released_at),
            notes: Array.isArray(releaseRow.notes) ? releaseRow.notes : [],
            builds: buildMap,
          },
        }
      : {}),
  };
}

export async function listConsumerApps() {
  const pool = getPool();
  const appsRes = await pool.query(
    `SELECT * FROM apps WHERE is_active = true ORDER BY sort_order ASC, name ASC`
  );
  if (appsRes.rows.length === 0) return [];

  const appIds = appsRes.rows.map((a) => a.id);
  const relRes = await pool.query(
    `SELECT * FROM app_releases WHERE app_id = ANY($1) AND is_latest = true`,
    [appIds]
  );
  const releaseIds = relRes.rows.map((r) => r.id);
  const buildsRes = releaseIds.length > 0
    ? await pool.query(`SELECT * FROM app_release_builds WHERE release_id = ANY($1)`, [releaseIds])
    : { rows: [] };

  const relByApp = new Map(relRes.rows.map((r) => [r.app_id, r]));
  const buildsByRel = new Map();
  for (const b of buildsRes.rows) {
    const list = buildsByRel.get(b.release_id) || [];
    list.push(b);
    buildsByRel.set(b.release_id, list);
  }

  return appsRes.rows.map((app) => {
    const rel = relByApp.get(app.id);
    const builds = rel ? buildsByRel.get(rel.id) || [] : [];
    return mapAppRow(app, rel, builds);
  });
}

export async function getConsumerAppBySlug(slug) {
  const pool = getPool();
  const appRes = await pool.query(
    `SELECT * FROM apps WHERE slug = $1 AND is_active = true LIMIT 1`,
    [slug]
  );
  if (appRes.rows.length === 0) return null;

  const app = appRes.rows[0];
  const relRes = await pool.query(
    `SELECT * FROM app_releases WHERE app_id = $1 AND is_latest = true LIMIT 1`,
    [app.id]
  );
  const rel = relRes.rows[0] || null;
  const buildsRes = rel
    ? await pool.query(`SELECT * FROM app_release_builds WHERE release_id = $1`, [rel.id])
    : { rows: [] };

  return mapAppRow(app, rel, buildsRes.rows);
}
