// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { app, startServer } from '../src/server.mjs';

test('startServer initializes listener and subsystems once in order, and deduplicates concurrent/repeat calls', async () => {
  const testServer = http.createServer(app);
  const events = [];
  let kmsCalls = 0;
  let workerCalls = 0;
  let jobsCalls = 0;
  let listenCalls = 0;

  const origListen = testServer.listen.bind(testServer);
  testServer.listen = (...args) => {
    listenCalls += 1;
    events.push('listen');
    return origListen(...args);
  };

  const deps = {
    listenPort: 0,
    server: testServer,
    kms: {
      initialize: async () => {
        kmsCalls += 1;
        events.push('kms');
        return 'test-pubkey';
      }
    },
    initWorker: () => {
      workerCalls += 1;
      events.push('worker');
    },
    initJobs: () => {
      jobsCalls += 1;
      events.push('jobs');
    },
    appConfig: /** @type {any} */ ({ NODE_ENV: 'production', AUTO_SEED_TEST_DATA: 'false' })
  };

  try {
    const p1 = startServer(deps);
    const p2 = startServer(deps);
    assert.equal(p1, p2, 'concurrent startServer() calls must return the same promise');

    const [s1, s2] = await Promise.all([p1, p2]);
    const s3 = await startServer(deps);

    assert.equal(s1, testServer);
    assert.equal(s2, testServer);
    assert.equal(s3, testServer);
    assert.equal(listenCalls, 1);
    assert.equal(kmsCalls, 1);
    assert.equal(workerCalls, 1);
    assert.equal(jobsCalls, 1);
    assert.deepEqual(events, ['listen', 'kms', 'worker', 'jobs']);

    // Verify health endpoints respond on the running listener
    const addr = testServer.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    for (const path of ['/health', '/health/live', '/api/v1/system/health']) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200, `${path} should return 200`);
      const body = await res.json();
      assert.equal(body.status, 'ok');
    }

    const pingRes = await fetch(`${baseUrl}/ping`);
    assert.equal(pingRes.status, 200);
    assert.equal(await pingRes.text(), 'pong');
  } finally {
    if (testServer.listening) {
      await new Promise((resolve) => testServer.close(resolve));
    }
    // Reset startPromise via gracefulShutdown-free clean state:
    // Note: startServer() on another test needs startPromise cleared; if testServer was passed,
    // we invoke gracefulShutdown only if needed, or test failure paths below.
  }
});

test('startServer surfaces KMS initialization failure and skips worker/jobs', async () => {
  // Force a fresh startPromise by importing server.mjs in a short-lived child process or after shutdown
  const { gracefulShutdown } = await import('../src/server.mjs');
  await gracefulShutdown('TEST');

  const testServer = http.createServer(app);
  let workerCalls = 0;
  let jobsCalls = 0;

  await assert.rejects(
    () =>
      startServer({
        listenPort: 0,
        server: testServer,
        kms: {
          initialize: async () => {
            throw new Error('KMS_INIT_BOOM');
          }
        },
        initWorker: () => {
          workerCalls += 1;
        },
        initJobs: () => {
          jobsCalls += 1;
        },
        appConfig: /** @type {any} */ ({ NODE_ENV: 'production', AUTO_SEED_TEST_DATA: 'false' })
      }),
    /KMS_INIT_BOOM/
  );

  assert.equal(workerCalls, 0);
  assert.equal(jobsCalls, 0);
  assert.equal(testServer.listening, false);
});

test('startServer surfaces listen errors (e.g. EADDRINUSE)', async () => {
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, resolve));
  const addr = blocker.address();
  assert.ok(addr && typeof addr === 'object');

  const testServer = http.createServer();
  let kmsCalls = 0;

  try {
    await assert.rejects(
      () =>
        startServer({
          listenPort: addr.port,
          server: testServer,
          kms: {
            initialize: async () => {
              kmsCalls += 1;
              return 'k';
            }
          },
          initWorker: () => {},
          initJobs: () => {},
          appConfig: /** @type {any} */ ({ NODE_ENV: 'production', AUTO_SEED_TEST_DATA: 'false' })
        }),
      (err) => err && (err.code === 'EADDRINUSE' || /EADDRINUSE/.test(err.message))
    );
    assert.equal(kmsCalls, 0);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
});

test('src/start.mjs invokes startServer even when process.argv[1] is a PM2-style wrapper', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.argv[1] = '/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js'; import('./src/start.mjs');"
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env, PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ timedOut: true, code: null });
    }, 5000);

    child.stdout.on('data', () => {
      if (stdout.includes('Backend server listening on port')) {
        clearTimeout(timer);
        child.kill('SIGTERM');
        resolve({ timedOut: false, code: 0, started: true });
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ timedOut: false, code, started: stdout.includes('Backend server listening on port') });
    });
  });

  assert.equal(outcome.started, true, `Expected server to start under PM2-style argv[1]. stdout=${stdout} stderr=${stderr}`);
});

test('direct execution of src/server.mjs starts the HTTP server', async () => {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ timedOut: true, started: false });
    }, 5000);

    child.stdout.on('data', () => {
      if (stdout.includes('Backend server listening on port')) {
        clearTimeout(timer);
        child.kill('SIGTERM');
        resolve({ timedOut: false, started: true });
      }
    });

    child.on('exit', () => {
      clearTimeout(timer);
      resolve({ timedOut: false, started: stdout.includes('Backend server listening on port') });
    });
  });

  assert.equal(outcome.started, true, `Expected direct src/server.mjs to start. stdout=${stdout} stderr=${stderr}`);
});
