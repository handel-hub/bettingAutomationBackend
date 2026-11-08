import { getPool } from '../src/persistence/connection.mjs';
import { authenticate } from '../src/app/authenticate.mjs';
import { verifyPassword, hashPassword } from '../src/crypto/hashing.mjs';
import { createAdminUser, generateTotp, verifyTotp } from '../src/admin/service.mjs';
import { bootstrapDevAccounts } from '../src/persistence/bootstrap.mjs';

async function main() {
  const pool = getPool();
  try {
    console.log('--- 1. RUNNING BOOTSTRAP TO ENSURE TEST ACCOUNTS EXIST ---');
    await bootstrapDevAccounts();
    console.log('✓ Bootstrap completed');

    console.log('\n--- 2. VERIFYING OPERATOR LOGINS ---');
    const testOperators = [
      { email: 'operator@bettingautomation.io', pass: 'Password123!' },
      { email: 'operator@betting.local', pass: 'OperatorPass123!' },
      { email: 'unpaid@betting.local', pass: 'OperatorPass123!' },
      { email: 'tester@bettingautomation.com', pass: 'Password123!' }
    ];

    for (const op of testOperators) {
      try {
        const res = await authenticate(op.email, op.pass, 'mach_desktop_test', 2, 'nonce_123');
        console.log(`✓ Operator Login Succeeded: ${op.email}`);
        console.log(`   Status: ${res.status}, LicenseStatus: ${res.licenseStatus || 'NONE'}, Capabilities: ${res.capabilities?.length || 0}`);
      } catch (err) {
        console.error(`✗ Operator Login Failed for ${op.email}: ${err.message}`);
      }
    }

    console.log('\n--- 3. PROVISIONING / ENSURING ADMIN USER ---');
    const adminEmail = 'admin@bettingautomation.io';
    const adminPass = 'AdminPass123!';
    const mfaSecret = 'JBSWY3DPEHPK3PXP'; // Standard Base32 secret

    const adminId = await createAdminUser(adminEmail, adminPass, 'SUPER_ADMIN', mfaSecret);
    console.log(`✓ Admin user ensured: ${adminEmail} (ID: ${adminId})`);

    const totpCode = generateTotp(mfaSecret);
    const isValid = verifyTotp(mfaSecret, totpCode);
    console.log(`✓ TOTP Code generated: ${totpCode} (Verified: ${isValid})`);

  } catch (err) {
    console.error('Fatal error:', err);
  } finally {
    await pool.end();
  }
}

main();
