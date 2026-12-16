import { getPool } from '../../persistence/connection.mjs';
import { getPresignedDownloadUrl } from '../../adapters/storage/r2.mjs';
import { dispatchEmail as sendEmail } from '../email/service.mjs';

const DOWNLOAD_URL_TTL_SECONDS = 900;

export async function issueConsumerDownloadGrant({ accountId, appSlug, platform, version }) {
  const pool = getPool();

  // Verify active VALID or EXPIRING license for this account
  const licRes = await pool.query(
    `SELECT license_id, status, expires_at
     FROM licenses
     WHERE account_id = $1
     ORDER BY effective_at DESC
     LIMIT 1`,
    [accountId]
  );

  const license = licRes.rows[0];
  const isValid =
    license &&
    (license.status === 'VALID' || license.status === 'EXPIRING') &&
    (!license.expires_at || new Date(license.expires_at) > new Date());

  if (!isValid) {
    const err = new Error('Active subscription required to download');
    err.statusCode = 403;
    err.code = 'SUBSCRIPTION_ENDED';
    throw err;
  }

  const buildQuery = version
    ? `SELECT b.r2_key, b.filename, b.size_bytes, b.sha256
       FROM app_release_builds b
       JOIN app_releases r ON r.id = b.release_id
       JOIN apps a ON a.id = r.app_id
       WHERE a.slug = $1 AND a.is_active = true AND r.version = $2 AND b.platform = $3
       LIMIT 1`
    : `SELECT b.r2_key, b.filename, b.size_bytes, b.sha256
       FROM app_release_builds b
       JOIN app_releases r ON r.id = b.release_id
       JOIN apps a ON a.id = r.app_id
       WHERE a.slug = $1 AND a.is_active = true AND r.is_latest = true AND b.platform = $2
       LIMIT 1`;

  const params = version ? [appSlug, version, platform] : [appSlug, platform];
  const buildRes = await pool.query(buildQuery, params);
  if (buildRes.rows.length === 0) {
    const err = new Error(`No ${platform} build found for ${appSlug}`);
    err.statusCode = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }

  const build = buildRes.rows[0];
  const url = await getPresignedDownloadUrl(build.r2_key, DOWNLOAD_URL_TTL_SECONDS);
  const expiresAt = new Date(Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000).toISOString();

  return {
    url,
    expiresAt,
    filename: build.filename,
    sizeBytes: Number(build.size_bytes),
    sha256: build.sha256,
  };
}

export async function emailConsumerDownloadLink({ appSlug, platform, email, siteUrl }) {
  const configuredSiteUrl = (siteUrl || process.env.SITE_URL || '').trim();
  let effectiveSiteUrl = configuredSiteUrl;
  if (!effectiveSiteUrl) {
    if (process.env.NODE_ENV === 'production') {
      const err = /** @type {any} */ (new Error('SITE_URL must be configured in production to generate download links'));
      err.status = 500;
      err.code = 'CONFIGURATION_ERROR';
      throw err;
    }
    effectiveSiteUrl = 'http://localhost:3000';
  }
  const parsed = new URL(effectiveSiteUrl);
  const downloadPageUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/download/${encodeURIComponent(appSlug)}?platform=${encodeURIComponent(platform)}`;
  await sendEmail({
    to: email,
    subject: `Your ${appSlug} download link (${platform})`,
    html: `<p>Open this link on your ${platform} device to download <strong>${appSlug}</strong>:</p><p><a href="${downloadPageUrl}">${downloadPageUrl}</a></p>`,
    text: `Open this link on your ${platform} device to download ${appSlug}: ${downloadPageUrl}`,
  });
  return { sent: true };
}
