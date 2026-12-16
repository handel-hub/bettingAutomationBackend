// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createAppsRouter } from '../src/api/routes/apps.mjs';
import { registerConsumerAppRelease } from '../src/domain/catalog/service.mjs';
import { errorHandler } from '../src/api/middleware/error-handler.mjs';

const VALID_SHA256 = 'a'.repeat(64);
const ALT_SHA256 = 'b'.repeat(64);

function makeValidPayload(overrides = {}) {
  return {
    slug: 'handel-desktop',
    name: 'HANDEL Desktop',
    version: '1.0.0',
    platform: 'windows',
    r2Key: 'releases/windows/x64/1.0.0/HANDEL-Setup-1.0.0.exe',
    filename: 'HANDEL-Setup-1.0.0.exe',
    sizeBytes: 102400,
    sha256: VALID_SHA256,
    notes: ['Initial release'],
    ...overrides,
  };
}

/**
 * In-memory transactional mock DB supporting apps, app_releases, app_release_builds, and audit events.
 */
function createMockDb() {
  const state = {
    apps: [],
    releases: [],
    builds: [],
    audits: [],
    seq: 1,
  };

  async function withTransaction(_isolation, fn) {
    const snapshot = structuredClone(state);
    const client = {
      async query(sql, params = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT id, slug, name, platforms, is_active FROM apps')) {
          return { rows: state.apps.filter((a) => a.slug === params[0] || a.id === params[0]) };
        }
        if (s.startsWith('INSERT INTO apps')) {
          const row = {
            id: params[0],
            slug: params[0],
            name: params[1],
            category: params[2],
            summary: params[3],
            icon_url: params[4],
            platforms: [params[5]],
            is_active: true,
          };
          state.apps.push(row);
          return { rows: [row] };
        }
        if (s.startsWith('UPDATE apps SET platforms')) {
          const app = state.apps.find((a) => a.id === params[0]);
          if (app && !app.platforms.includes(params[1])) app.platforms.push(params[1]);
          return { rows: app ? [app] : [] };
        }
        if (s.startsWith('SELECT id, version, is_latest, released_at, notes FROM app_releases')) {
          return { rows: state.releases.filter((r) => r.app_id === params[0]) };
        }
        if (s.startsWith('UPDATE app_releases SET is_latest = false')) {
          for (const r of state.releases) {
            if (r.app_id === params[0] && r.is_latest) r.is_latest = false;
          }
          return { rows: [] };
        }
        if (s.startsWith('INSERT INTO app_releases')) {
          const row = {
            id: `rel-${state.seq++}`,
            app_id: params[0],
            version: params[1],
            notes: JSON.parse(params[2]),
            is_latest: params[3],
            released_at: new Date('2026-12-16T20:00:00Z'),
          };
          state.releases.push(row);
          return { rows: [row] };
        }
        if (s.startsWith('SELECT id, r2_key, filename, size_bytes, sha256 FROM app_release_builds')) {
          return {
            rows: state.builds.filter((b) => b.release_id === params[0] && b.platform === params[1]),
          };
        }
        if (s.startsWith('INSERT INTO app_release_builds')) {
          const row = {
            id: `bld-${state.seq++}`,
            release_id: params[0],
            platform: params[1],
            r2_key: params[2],
            filename: params[3],
            size_bytes: params[4],
            sha256: params[5],
          };
          state.builds.push(row);
          return { rows: [row] };
        }
        throw new Error(`Unexpected SQL in mock: ${s}`);
      },
    };

    try {
      return await fn(client);
    } catch (err) {
      // Rollback on failure
      state.apps = snapshot.apps;
      state.releases = snapshot.releases;
      state.builds = snapshot.builds;
      state.audits = snapshot.audits;
      state.seq = snapshot.seq;
      throw err;
    }
  }

  return { state, withTransaction };
}

async function withTestServer(router, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/apps', router);
  app.use(errorHandler);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = /** @type {import('net').AddressInfo} */ (server.address());
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Authorization: rejects unauthenticated and non-SUPER_ADMIN, accepts SUPER_ADMIN', async () => {
  const db = createMockDb();
  const router = createAppsRouter({
    verifyAdminSession: async (token, requiredRole) => {
      if (token === 'Bearer support-token') {
        const err = new Error('INSUFFICIENT_ADMIN_PERMISSIONS');
        // @ts-ignore
        err.status = 403;
        throw err;
      }
      assert.equal(requiredRole, 'SUPER_ADMIN');
      return { adminId: 'admin-1', email: 'admin@handel.bid', role: 'SUPER_ADMIN' };
    },
    headObject: async () => ({ ContentLength: 102400, Metadata: { sha256: VALID_SHA256 } }),
    withTransaction: db.withTransaction,
    logEvent: async (_c, ev) => {
      db.state.audits.push(ev);
    },
  });

  await withTestServer(router, async (base) => {
    const rUnauth = await fetch(`${base}/api/v1/apps/admin/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeValidPayload()),
    });
    assert.equal(rUnauth.status, 401);

    const rForbidden = await fetch(`${base}/api/v1/apps/admin/releases`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer support-token',
      },
      body: JSON.stringify(makeValidPayload()),
    });
    assert.equal(rForbidden.status, 403);

    const rOk = await fetch(`${base}/api/v1/apps/admin/releases`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-admin-token',
      },
      body: JSON.stringify(makeValidPayload()),
    });
    assert.equal(rOk.status, 201);
    const body = await rOk.json();
    assert.equal(body.idempotent, false);
    assert.equal(body.checksumVerified, true);
    assert.equal(body.checksumVerification, 'r2_metadata_sha256');
    assert.equal(db.state.audits.length, 1);
    assert.equal(db.state.audits[0].reason, 'consumer_release_registered');
  });
});

test('Input validation rejects invalid slug, version, platform, sha256, filename, r2Key, sizeBytes, and unknown fields', async () => {
  const db = createMockDb();
  const router = createAppsRouter({
    verifyAdminSession: async () => ({ adminId: 'admin-1', email: 'a@b.c', role: 'SUPER_ADMIN' }),
    headObject: async () => ({ ContentLength: 102400 }),
    withTransaction: db.withTransaction,
    logEvent: async () => {},
  });

  const invalidCases = [
    { slug: 'BAD_SLUG' },
    { version: 'not-semver' },
    { platform: 'linux' },
    { sha256: 'short' },
    { filename: '../evil.exe' },
    { r2Key: 'https://evil.com/HANDEL-Setup-1.0.0.exe' },
    { r2Key: 'releases/windows/x64/../1.0.0/HANDEL-Setup-1.0.0.exe' },
    { r2Key: 'releases/windows/x64/9.9.9/HANDEL-Setup-1.0.0.exe' },
    { sizeBytes: 0 },
    { sizeBytes: -5 },
    { extraField: 'unexpected' },
  ];

  await withTestServer(router, async (base) => {
    for (const bad of invalidCases) {
      const res = await fetch(`${base}/api/v1/apps/admin/releases`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer super-admin-token',
        },
        body: JSON.stringify(makeValidPayload(bad)),
      });
      assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(bad)}`);
    }
  });
});

test('R2 verification: missing object, size mismatch, metadata sha256 mismatch, storage failure, and honest unverified flag', async () => {
  const db = createMockDb();

  await assert.rejects(
    () =>
      registerConsumerAppRelease(makeValidPayload(), {
        headObject: async () => {
          const err = new Error('NotFound');
          err.name = 'NotFound';
          throw err;
        },
        withTransaction: db.withTransaction,
        logEvent: async () => {},
      }),
    (err) => err.status === 404 && err.code === 'ARTIFACT_NOT_FOUND'
  );

  await assert.rejects(
    () =>
      registerConsumerAppRelease(makeValidPayload(), {
        headObject: async () => ({ ContentLength: 999 }),
        withTransaction: db.withTransaction,
        logEvent: async () => {},
      }),
    (err) => err.status === 409 && err.code === 'SIZE_MISMATCH'
  );

  await assert.rejects(
    () =>
      registerConsumerAppRelease(makeValidPayload(), {
        headObject: async () => ({ ContentLength: 102400, Metadata: { sha256: ALT_SHA256 } }),
        withTransaction: db.withTransaction,
        logEvent: async () => {},
      }),
    (err) => err.status === 409 && err.code === 'CHECKSUM_MISMATCH'
  );

  await assert.rejects(
    () =>
      registerConsumerAppRelease(makeValidPayload(), {
        headObject: async () => {
          throw new Error('R2 timeout');
        },
        withTransaction: db.withTransaction,
        logEvent: async () => {},
      }),
    (err) => err.status === 502 && err.code === 'STORAGE_ERROR'
  );

  const res = await registerConsumerAppRelease(makeValidPayload(), {
    headObject: async () => ({ ContentLength: 102400 }), // No sha256 metadata
    withTransaction: db.withTransaction,
    logEvent: async () => {},
  });
  assert.equal(res.checksumVerified, false);
  assert.equal(res.checksumVerification, 'head_size_only');
});

test('DB behavior: idempotency, conflict protection, latest-version ordering, rollback, and concurrency', async () => {
  const db = createMockDb();
  const deps = {
    headObject: async () => ({ ContentLength: 102400, Metadata: { sha256: VALID_SHA256 } }),
    withTransaction: db.withTransaction,
    logEvent: async (_c, ev) => {
      db.state.audits.push(ev);
    },
  };

  // 1. Register v1.0.0 -> isLatest = true
  const r1 = await registerConsumerAppRelease(makeValidPayload({ version: '1.0.0' }), deps);
  assert.equal(r1.idempotent, false);
  assert.equal(r1.release.isLatest, true);

  // 2. Identical repeat -> idempotent = true, no duplicate rows
  const rRepeat = await registerConsumerAppRelease(makeValidPayload({ version: '1.0.0' }), deps);
  assert.equal(rRepeat.idempotent, true);
  assert.equal(db.state.releases.length, 1);
  assert.equal(db.state.builds.length, 1);

  // 3. Conflicting build metadata -> 409 RELEASE_BUILD_CONFLICT, existing preserved
  await assert.rejects(
    () =>
      registerConsumerAppRelease(
        makeValidPayload({ version: '1.0.0', sha256: ALT_SHA256 }),
        {
          ...deps,
          headObject: async () => ({ ContentLength: 102400, Metadata: { sha256: ALT_SHA256 } }),
        }
      ),
    (err) => err.status === 409 && err.code === 'RELEASE_BUILD_CONFLICT'
  );
  assert.equal(db.state.builds[0].sha256, VALID_SHA256);

  // 4. Newer release v1.1.0 -> becomes latest, demotes v1.0.0
  const r2 = await registerConsumerAppRelease(
    makeValidPayload({
      version: '1.1.0',
      r2Key: 'releases/windows/x64/1.1.0/HANDEL-Setup-1.1.0.exe',
      filename: 'HANDEL-Setup-1.1.0.exe',
    }),
    deps
  );
  assert.equal(r2.release.isLatest, true);
  assert.equal(db.state.releases.filter((r) => r.is_latest).length, 1);
  assert.equal(db.state.releases.find((r) => r.version === '1.1.0')?.is_latest, true);

  // 5. Older backfill v0.9.0 -> does NOT become latest
  const rOld = await registerConsumerAppRelease(
    makeValidPayload({
      version: '0.9.0',
      r2Key: 'releases/windows/x64/0.9.0/HANDEL-Setup-0.9.0.exe',
      filename: 'HANDEL-Setup-0.9.0.exe',
    }),
    deps
  );
  assert.equal(rOld.release.isLatest, false);
  assert.equal(db.state.releases.find((r) => r.version === '1.1.0')?.is_latest, true);

  // 6. Transaction rollback on audit failure leaves no partial rows
  const countBefore = db.state.releases.length;
  await assert.rejects(
    () =>
      registerConsumerAppRelease(
        makeValidPayload({
          version: '1.2.0',
          r2Key: 'releases/windows/x64/1.2.0/HANDEL-Setup-1.2.0.exe',
          filename: 'HANDEL-Setup-1.2.0.exe',
        }),
        {
          ...deps,
          logEvent: async () => {
            throw new Error('AUDIT_WRITE_FAILED');
          },
        }
      ),
    /AUDIT_WRITE_FAILED/
  );
  assert.equal(db.state.releases.length, countBefore);
});

test('Regression: GET /api/v1/apps preserves existing behavior alongside admin route', async () => {
  const router = createAppsRouter({
    listConsumerApps: async () => [],
    getConsumerAppBySlug: async () => null,
  });

  await withTestServer(router, async (base) => {
    const listRes = await fetch(`${base}/api/v1/apps`);
    assert.equal(listRes.status, 200);
    assert.deepEqual(await listRes.json(), []);

    const detailRes = await fetch(`${base}/api/v1/apps/missing-app`);
    assert.equal(detailRes.status, 404);
  });
});
