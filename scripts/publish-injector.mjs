// scripts/publish-injector.mjs
// Uploads a locally built & signed injector-bundle.json to Cloudflare R2
// and registers injector-manifest.json in PostgreSQL.
// Usage: node scripts/publish-injector.mjs [path/to/out/injectors/<version>]

import 'dotenv/config';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import process from 'node:process';
import { putObject } from '../src/adapters/storage/r2.mjs';
import { registerInjectorRelease } from '../src/domain/injectors/service.mjs';
import { getPool } from '../src/persistence/connection.mjs';

async function main() {
  const targetDir = resolve(process.argv[2] || '../multiview/out/injectors/1.0.0');
  const bundlePath = join(targetDir, 'injector-bundle.json');
  const manifestPath = join(targetDir, 'injector-manifest.json');

  if (!existsSync(bundlePath) || !existsSync(manifestPath)) {
    console.error(`[publish-injector] Missing injector-bundle.json or injector-manifest.json in ${targetDir}`);
    process.exit(1);
  }

  const bundleBytes = readFileSync(bundlePath);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  console.log(`[publish-injector] Uploading ${manifest.objectKey} (${bundleBytes.length} bytes) to R2...`);
  await putObject(manifest.objectKey, bundleBytes, { contentType: 'application/json' });
  console.log('[publish-injector] Upload complete. Verifying and registering release in PostgreSQL...');

  const registered = await registerInjectorRelease(manifest);
  console.log('[publish-injector] Release active:', registered);

  const pool = getPool();
  await pool.end();
}

main().catch((err) => {
  console.error('[publish-injector] Failed:', err.message);
  process.exit(1);
});
