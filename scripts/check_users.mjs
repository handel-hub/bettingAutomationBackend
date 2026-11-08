import { getPool } from '../src/persistence/connection.mjs';

async function main() {
  const pool = getPool();
  try {
    const accs = await pool.query('SELECT account_id, email, status FROM accounts');
    console.log('ACCOUNTS:');
    console.table(accs.rows);
    const admins = await pool.query('SELECT admin_id, email, role, mfa_secret, status FROM admin_users');
    console.log('ADMINS:');
    console.table(admins.rows);
  } catch (e) {
    console.error('DB Error:', e.message);
  } finally {
    await pool.end();
  }
}

main();
