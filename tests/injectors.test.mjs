import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAppCompatible,
  getAuthorizedInjectorRelease,
  registerInjectorRelease,
  revokeInjectorRelease,
} from '../src/domain/injectors/service.mjs';

test('isAppCompatible: enforces minAppVersion and optional maxAppVersion', () => {
  assert.equal(isAppCompatible('1.0.0', '1.0.0'), true);
  assert.equal(isAppCompatible('2.0.0', '2.1.0'), false);
  assert.equal(isAppCompatible('2.2.0', '2.0.0', '2.1.0'), false);
  assert.equal(isAppCompatible('2.0.5', '2.0.0', '2.1.0'), true);
});

test('getAuthorizedInjectorRelease: selects compatible version and issues 60s R2 presigned URL', async () => {
  const mockPool = {
    async query() {
      return {
        rows: [
          {
            release_id: 'inj_2.0.0',
            injector_version: '2.0.0',
            min_app_version: '2.1.0',
            max_app_version: null,
            sha256: 'a'.repeat(64),
            size_bytes: 70000,
            object_key: 'injectors/2.0.0/injector-bundle.json',
            signature: 'sig2',
            release_date: new Date('2026-12-10T23:00:00Z'),
          },
          {
            release_id: 'inj_1.0.0',
            injector_version: '1.0.0',
            min_app_version: '1.0.0',
            max_app_version: null,
            sha256: 'b'.repeat(64),
            size_bytes: 69000,
            object_key: 'injectors/1.0.0/injector-bundle.json',
            signature: 'sig1',
            release_date: new Date('2026-12-10T22:00:00Z'),
          },
        ],
      };
    },
  };

  let capturedExpires = null;
  const res = await getAuthorizedInjectorRelease('2.0.0', {
    pool: mockPool,
    bucket: 'handel-releases',
    s3Client: {},
    getSignedUrl: async (_client, _cmd, opts) => {
      capturedExpires = opts.expiresIn;
      return 'https://r2.example.com/injectors/1.0.0/injector-bundle.json?X-Amz-Expires=60';
    },
  });

  assert.ok(res);
  assert.equal(res.manifest.releaseId, 'inj_1.0.0');
  assert.equal(capturedExpires, 60);
  assert.equal(res.expiresInSeconds, 60);
});

test('registerInjectorRelease & revokeInjectorRelease: checks HeadObject and revokes cleanly', async () => {
  let headChecked = false;
  const mockPool = {
    async query(sql) {
      if (sql.includes('INSERT INTO injector_releases')) {
        return { rows: [{ release_id: 'inj_1.0.1', injector_version: '1.0.1' }] };
      }
      return { rows: [{ release_id: 'inj_1.0.1', revoked_at: new Date().toISOString() }] };
    },
  };

  const reg = await registerInjectorRelease(
    {
      releaseId: 'inj_1.0.1',
      injectorVersion: '1.0.1',
      minAppVersion: '1.0.0',
      sha256: 'c'.repeat(64),
      sizeBytes: 68000,
      objectKey: 'injectors/1.0.1/injector-bundle.json',
      signature: 'sig1234567890123456',
      releaseDate: '2026-12-10T23:00:00Z',
    },
    {
      pool: mockPool,
      headObject: async () => {
        headChecked = true;
      },
    }
  );

  assert.equal(headChecked, true);
  assert.equal(reg.release_id, 'inj_1.0.1');

  const rev = await revokeInjectorRelease('inj_1.0.1', { pool: mockPool });
  assert.equal(rev.release_id, 'inj_1.0.1');
});
