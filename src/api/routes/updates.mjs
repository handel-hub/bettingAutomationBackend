// @ts-check
import { Router } from 'express';
import { z } from 'zod';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { verifyAdminSession } from '../../admin/service.mjs';
import { signWithActiveKey } from '../../crypto/keys.mjs';
import {
  getLatestManifestYaml,
  getLatestUpdateFeed,
  registerRelease,
} from '../../domain/updates/service.mjs';

const router = Router();

const RegisterReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'Valid semver version required'),
  channel: z.enum(['stable', 'beta']).default('stable'),
  platform: z.enum(['win32', 'darwin', 'linux']).default('win32'),
  arch: z.enum(['x64', 'arm64', 'ia32']).default('x64'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i, '64-character hex sha256 digest required'),
  sha512: z.string().min(16),
  sizeBytes: z.number().int().positive(),
  objectKey: z.string().min(1).optional(),
  artifactUrl: z.string().url().refine((u) => u.startsWith('https://'), 'artifactUrl must use https://').optional(),
  signature: z.string().min(16).optional(),
  signatureKeyVersion: z.number().int().positive().optional(),
  releaseDate: z.string().datetime().optional(),
  releaseNotes: z.string().max(4000).optional(),
  minSupportedVersion: z.string().regex(/^\d+\.\d+\.\d+/).nullable().optional(),
  stagingPercentage: z.number().int().min(0).max(100).default(100),
}).refine((data) => Boolean(data.objectKey || data.artifactUrl), {
  message: 'Either objectKey or https:// artifactUrl must be supplied',
});

// GET /api/v1/updates/latest (Authenticated JSON feed consumed by desktop BackendClient.getUpdateFeed)
router.get('/latest', operatorAuth, async (req, res, next) => {
  try {
    const channel = typeof req.query.channel === 'string' ? req.query.channel : 'stable';
    const platform = typeof req.query.platform === 'string' ? req.query.platform : 'win32';
    const arch = typeof req.query.arch === 'string' ? req.query.arch : 'x64';
    const feed = await getLatestUpdateFeed({ channel, platform, arch });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(feed);
  } catch (err) {
    return next(err);
  }
});

// GET /api/v1/updates/:channel/latest.yml (Authenticated operator feed returning presigned R2 URL)
router.get('/:channel/latest.yml', operatorAuth, async (req, res, next) => {
  try {
    const channel = req.params.channel;
    const platform = typeof req.query.platform === 'string' ? req.query.platform : 'win32';
    const arch = typeof req.query.arch === 'string' ? req.query.arch : 'x64';
    const yaml = await getLatestManifestYaml(channel, { platform, arch });
    if (!yaml) {
      return res.status(404).type('text/plain').send('No active release found');
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).type('text/yaml').send(yaml);
  } catch (err) {
    return next(err);
  }
});

// POST /api/v1/updates/admin/releases (SUPER_ADMIN release registration)
router.post('/admin/releases', async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Admin authorization required' } });
    }
    const admin = await verifyAdminSession(authHeader, 'SUPER_ADMIN');
    const parsed = RegisterReleaseSchema.parse(req.body);
    const created = await registerRelease(
      { ...parsed, adminId: admin.adminId },
      { signManifest: signWithActiveKey }
    );
    return res.status(201).json({ release: created });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid release payload', issues: err.issues } });
    }
    return next(err);
  }
});

export default router;
