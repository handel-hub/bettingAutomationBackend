import { getPool } from '../src/persistence/connection.mjs';
import { authenticate } from '../src/app/authenticate.mjs';
import { register } from '../src/domain/machine/service.mjs';
import { sign, verify } from '../src/crypto/ed25519.mjs';
import crypto from 'crypto';

async function test() {
  const pool = getPool();
  try {
    // 1. Generate an Ed25519 keypair
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    // Raw 32-byte public key
    const rawPubKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
    const pubKeyHex = rawPubKey.toString('hex');
    const hardwareId = 'desktop_hw_' + Date.now();
    const installationId = 'inst_' + hardwareId;

    // Self-signature: domain prefix CONTROL_PLANE_V1 + Buffer.from('REGISTRATION:' + hardwareId)
    const sigHex = sign(privateKey, Buffer.from(`REGISTRATION:${hardwareId}`, 'utf8'));

    console.log('1. Registering machine...');
    const machine = await register(
      installationId,
      pubKeyHex,
      { hardwareId, platform: 'win32', arch: 'x64' },
      sigHex,
      null // cold boot (no account yet)
    );
    console.log('✓ Machine registered:', machine.machine_id, machine.installation_id);

    // 2. Now login with operator@bettingautomation.io
    console.log('\n2. Logging in with operator@bettingautomation.io presenting this installationId...');
    const authResult = await authenticate(
      'operator@bettingautomation.io',
      'Password123!',
      installationId,
      2,
      'test_nonce'
    );

    console.log('Auth status:', authResult.status);
    console.log('License status:', authResult.license?.status);
    console.log('License planId:', authResult.license?.planId);
    console.log('Capabilities:', authResult.license?.capabilities?.length);
    console.log('Grace token issued:', !!authResult.graceToken);
  } catch (err) {
    console.error('Error:', err);
  } finally {
    await pool.end();
  }
}

test();
