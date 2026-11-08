import { generateTotp } from '../src/admin/service.mjs';

async function testAdminLogin() {
  const mfaSecret = 'JBSWY3DPEHPK3PXP';
  const totpCode = generateTotp(mfaSecret);
  console.log('Using TOTP code:', totpCode);

  const res = await fetch('http://127.0.0.1:3001/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@bettingautomation.io',
      password: 'AdminPass123!',
      totpCode: totpCode
    })
  });

  const json = await res.json();
  console.log('HTTP Status:', res.status);
  console.log('Response:', json);
}

testAdminLogin();
