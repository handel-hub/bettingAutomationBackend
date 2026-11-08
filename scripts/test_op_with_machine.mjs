async function testOpWithMachine() {
  const res = await fetch('http://127.0.0.1:3001/api/v1/auth/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'operator@bettingautomation.io',
      password: 'Password123!',
      machineId: 'inst_desktop_hw_1794075945005',
      protocolVersion: 2,
      clientNonce: 'nonce_test_op_mach'
    })
  });

  const json = await res.json();
  console.log('Operator HTTP Status:', res.status);
  console.log('Operator Session:', json.sessionId);
  console.log('Operator Status:', json.status);
  console.log('Operator License Status:', json.license?.status);
  console.log('Operator Capabilities:', json.license?.capabilities?.length);
  console.log('Grace token issued:', !!json.graceToken);
}

testOpWithMachine();
