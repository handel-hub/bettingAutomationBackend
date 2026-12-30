// @ts-check
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPool, closePool } from '../src/persistence/connection.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function runMigrations() {
  const pool = getPool();
  const lockClient = await pool.connect();
  let lockHeld = false;

  try {
    // Prevent concurrent migration runners from racing across processes/deployments.
    await lockClient.query(`SELECT pg_advisory_lock(hashtext('handel_schema_migrations'))`);
    lockHeld = true;

    // Basic migration tracking table
    await lockClient.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const files = fs.readdirSync(__dirname)
      .filter(f => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const { rows } = await lockClient.query('SELECT version FROM schema_migrations WHERE version = $1', [file]);
      if (rows.length === 0) {
        console.log(`Running migration: ${file}`);
        const sql = fs.readFileSync(path.join(__dirname, file), 'utf8');

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
          await client.query('COMMIT');
          console.log(`Migration ${file} applied successfully.`);
        } catch (err) {
          await client.query('ROLLBACK');
          console.error(`Migration ${file} failed:`, err);
          process.exitCode = 1;
          return;
        } finally {
          client.release();
        }
      } else {
        console.log(`Migration ${file} already applied.`);
      }
    }
  } finally {
    if (lockHeld) {
      try {
        await lockClient.query(`SELECT pg_advisory_unlock(hashtext('handel_schema_migrations'))`);
      } catch (unlockErr) {
        console.error('Failed to release migration advisory lock:', unlockErr);
      }
    }
    lockClient.release();
    await closePool();
  }
}

runMigrations().catch(err => {
  console.error(err);
  process.exit(1);
});
