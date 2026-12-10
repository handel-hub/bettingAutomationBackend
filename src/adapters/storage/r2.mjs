// @ts-check
// Composable Cloudflare R2 / S3-compatible object storage adapter.
// Reusable across updates, exports, and any domain requiring private presigned downloads.

import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const DEFAULT_PRESIGN_EXPIRES_SECONDS = 900; // 15 minutes

/**
 * Creates a configured S3Client targeting Cloudflare R2.
 * @param {object} [config]
 */
export function createR2Client(config = {}) {
  const accountId = config.accountId || process.env.R2_ACCOUNT_ID;
  const accessKeyId = config.accessKeyId || process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = config.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 storage credentials (R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY) are not configured.');
  }

  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
}

function resolveBucket(bucket) {
  const resolved = bucket || process.env.R2_BUCKET;
  if (!resolved) throw new Error('R2_BUCKET is not configured.');
  return resolved;
}

/**
 * Generates a time-limited presigned GET URL for any object in private R2 storage.
 * @param {string} objectKey
 * @param {object} [options]
 * @param {number} [options.expiresIn=900] Expiration in seconds (max 604800)
 * @param {string} [options.bucket]
 * @param {S3Client} [options.s3Client]
 * @param {Function} [options.getSignedUrl]
 */
export async function getPresignedDownloadUrl(objectKey, options = {}) {
  const bucket = resolveBucket(options.bucket);
  const client = options.s3Client || createR2Client();
  const signUrl = options.getSignedUrl || getSignedUrl;
  const expiresIn = options.expiresIn ?? DEFAULT_PRESIGN_EXPIRES_SECONDS;

  const cmd = new GetObjectCommand({ Bucket: bucket, Key: objectKey });
  return signUrl(client, cmd, { expiresIn });
}

/**
 * Checks whether an object exists in R2 and returns its metadata.
 * @param {string} objectKey
 * @param {object} [options]
 */
export async function headObject(objectKey, options = {}) {
  const bucket = resolveBucket(options.bucket);
  const client = options.s3Client || createR2Client();
  return client.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
}

/**
 * Uploads an object to R2.
 * @param {string} objectKey
 * @param {Buffer|Uint8Array|string} body
 * @param {object} [options]
 */
export async function putObject(objectKey, body, options = {}) {
  const bucket = resolveBucket(options.bucket);
  const client = options.s3Client || createR2Client();
  return client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: objectKey,
      Body: body,
      ContentType: options.contentType || 'application/octet-stream',
    })
  );
}
