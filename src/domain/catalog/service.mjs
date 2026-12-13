import { getPool } from '../../persistence/connection.mjs';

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
