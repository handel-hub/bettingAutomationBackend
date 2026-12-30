#!/usr/bin/env node
// @ts-check
// Portable PostgreSQL backup script: pg_dump -Fc -> pg_restore --list verify -> SHA-256 -> R2 upload -> retention prune.
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';

function loadOptionalEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadOptionalEnvFile(process.env.BACKUP_ENV_FILE || '/etc/handel-backup.env');

const DB_NAME = process.env.BACKUP_DB_NAME || 'handel_prod';
const BACKUP_DIR = process.env.BACKUP_DIR || '/var/backups/handel';
const RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS || 14);
const USE_SUDO_POSTGRES = process.env.BACKUP_USE_SUDO_POSTGRES
  ? process.env.BACKUP_USE_SUDO_POSTGRES === 'true'
  : process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;

const R2_ENDPOINT = process.env.R2_BACKUP_ENDPOINT || '';
const R2_BUCKET = process.env.R2_BACKUP_BUCKET || '';
const R2_ACCESS_KEY_ID = process.env.R2_BACKUP_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_BACKUP_SECRET_ACCESS_KEY || '';

function utcTimestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function runPgDump(outPath) {
  if (USE_SUDO_POSTGRES) {
    execFileSync('sudo', ['-u', 'postgres', 'pg_dump', '-Fc', '-d', DB_NAME, '-f', outPath], { stdio: 'inherit' });
  } else if (process.env.DATABASE_URL) {
    execFileSync('pg_dump', ['-Fc', '--dbname', process.env.DATABASE_URL, '-f', outPath], { stdio: 'inherit' });
  } else {
    execFileSync('pg_dump', ['-Fc', '-d', DB_NAME, '-f', outPath], { stdio: 'inherit' });
  }
}

function verifyDump(filePath) {
  const output = USE_SUDO_POSTGRES
    ? execFileSync('sudo', ['-u', 'postgres', 'pg_restore', '--list', filePath], { encoding: 'utf8' })
    : execFileSync('pg_restore', ['--list', filePath], { encoding: 'utf8' });
  const entries = output.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith(';')).length;
  if (entries === 0) {
    throw new Error('pg_restore --list returned 0 entries');
  }
  return entries;
}

async function uploadToR2(filePath, filename, sha256, entries) {
  if (!R2_ENDPOINT || !R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
    console.log('[backup-db] R2_BACKUP_* not fully configured; skipping R2 upload.');
    return null;
  }

  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `postgres/${yyyy}/${mm}/${filename}`;

  const client = new S3Client({
    region: 'auto',
    endpoint: R2_ENDPOINT,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });

  const body = fs.readFileSync(filePath);
  await client.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    Body: body,
    ContentType: 'application/octet-stream',
    Metadata: {
      sha256,
      database: DB_NAME,
      entries: String(entries),
    },
  }));

  const head = await client.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  if (Number(head.ContentLength) !== body.length) {
    throw new Error(`R2 upload size mismatch (${head.ContentLength} !== ${body.length})`);
  }

  return { bucket: R2_BUCKET, key, sizeBytes: body.length };
}

function pruneOldLocalBackups() {
  if (!Number.isFinite(RETENTION_DAYS) || RETENTION_DAYS <= 0) return 0;
  const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(BACKUP_DIR)) {
    if (!name.endsWith('.dump')) continue;
    const full = path.join(BACKUP_DIR, name);
    const stat = fs.statSync(full);
    if (stat.mtimeMs < cutoffMs) {
      fs.unlinkSync(full);
      removed++;
    }
  }
  return removed;
}

async function main() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const ts = utcTimestamp();
  const filename = `${DB_NAME}_${ts}.dump`;
  const outPath = path.join(BACKUP_DIR, filename);

  console.log(`[backup-db] Starting backup: ${outPath}`);
  runPgDump(outPath);

  const stat = fs.statSync(outPath);
  if (stat.size <= 0) {
    throw new Error('Backup file is empty');
  }

  const entries = verifyDump(outPath);
  const sha256 = sha256File(outPath);
  console.log(`[backup-db] Verified dump: ${stat.size} bytes, ${entries} entries, sha256=${sha256}`);

  const uploaded = await uploadToR2(outPath, filename, sha256, entries);
  if (uploaded) {
    console.log(`[backup-db] Uploaded to R2: ${uploaded.bucket}/${uploaded.key} (${uploaded.sizeBytes} bytes)`);
  }

  const pruned = pruneOldLocalBackups();
  console.log(`[backup-db] Retention complete: pruned ${pruned} local dump(s) older than ${RETENTION_DAYS} days.`);
}

main().catch((err) => {
  console.error('[backup-db] FAILED:', err?.message || err);
  process.exit(1);
});
