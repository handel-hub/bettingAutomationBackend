// @ts-check
import { Router } from 'express';
import { z } from 'zod';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { verifyAdminSession } from '../../admin/service.mjs';
import { getLatestManifestYaml, registerRelease } from '../../domain/updates/service.mjs';

const router = Router();

const RegisterReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+/, 'Semver version required'),
  channel: z.enum(['stable', 'beta']).default('stable'),
  sha512: z.string().min(16),
  sizeBytes: z.number().int().positive(),
  objectKey: z.string().min(1),
  releaseNotes: z.string().optional(),
  minSupportedVersion: z.string().nullable().optional(),
  stagingPercentage: z.number().int().min(0).max(100).default(100),
});

// GET /api/v1/updates/:channel/latest.yml (Authenticated operator feed returning presigned R2 URL)
router.get('/:channel/latest.yml', operatorAuth, async (req, res, next) => {
  try {
    const channel = req.params.channel === 'beta' ? 'beta' : 'stable';
    const yaml = await getLatestManifestYaml(channel);
    if (!yaml) {
      return res.status(404).type('text/plain').send('No active release found');
    }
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
    await verifyAdminSession(authHeader, 'SUPER_ADMIN');
    const parsed = RegisterReleaseSchema.parse(req.body);
    const created = await registerRelease(parsed);
    return res.status(201).json({ release: created });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid release payload', issues: err.issues } });
    }
    return next(err);
  }
});

export default router;
