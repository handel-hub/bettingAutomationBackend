import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatLatestYml,
  getLatestManifestYaml,
  registerRelease,
} from '../src/domain/updates/service.mjs';

test('formatLatestYml: produces electron-updater compatible YAML with presigned URL', () => {
  const yaml = formatLatestYml({
    version: '1.0.1',
    presignedUrl: 'https://r2.example.com/handel/HANDEL-Setup-1.0.1.exe?X-Amz-Signature=abc',
    sha512: 'deadbeef==',
    sizeBytes: 204547042,
    releaseDate: '2026-12-10T18:00:00.000Z',
    stagingPercentage: 25,
  });

  assert.match(yaml, /^version: 1\.0\.1/m);
  assert.match(yaml, /url: https:\/\/r2\.example\.com\/handel\/HANDEL-Setup-1\.0\.1\.exe\?X-Amz-Signature=abc/);
  assert.match(yaml, /sha512: deadbeef==/);
  assert.match(yaml, /size: 204547042/);
  assert.match(yaml, /stagingPercentage: 25/);
});

test('getLatestManifestYaml: queries DB and returns YAML with presigned URL', async () => {
  const mockPool = {
    async query() {
      return {
        rows: [
          {
            version_id: '1.0.2',
            sha512: 'abc123==',
            size_bytes: 200000000,
            object_key: 'releases/win-x64/1.0.2/HANDEL-Setup-1.0.2.exe',
            staging_percentage: 100,
            created_at: new Date('2026-12-10T19:00:00.000Z'),
          },
        ],
      };
    },
  };

  const yaml = await getLatestManifestYaml('stable', {
    pool: mockPool,
    bucket: 'handel-releases',
    s3Client: {},
    getSignedUrl: async () => 'https://r2.example.com/signed-url',
  });

  assert.ok(yaml);
  assert.match(yaml, /version: 1\.0\.2/);
  assert.match(yaml, /url: https:\/\/r2\.example\.com\/signed-url/);
});

test('registerRelease: verifies artifact via HeadObjectCommand before inserting into DB', async () => {
  let headCalled = false;
  let dbInserted = false;
  const mockS3 = {
    async send() {
      headCalled = true;
      return {};
    },
  };
  const mockPool = {
    async query() {
      dbInserted = true;
      return { rows: [{ version_id: '1.0.3', channel: 'stable' }] };
    },
  };

  const res = await registerRelease(
    {
      version: '1.0.3',
      channel: 'stable',
      sha512: 'sha512value1234567890',
      sizeBytes: 204547042,
      objectKey: 'releases/win-x64/1.0.3/HANDEL-Setup-1.0.3.exe',
    },
    { pool: mockPool, bucket: 'handel-releases', s3Client: mockS3 }
  );

  assert.equal(headCalled, true);
  assert.equal(dbInserted, true);
  assert.equal(res.version_id, '1.0.3');
});
