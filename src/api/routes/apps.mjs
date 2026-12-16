import express from 'express';
import { z } from 'zod';
import { verifyAdminSession } from '../../admin/service.mjs';
import {
  getConsumerAppBySlug,
  listConsumerApps,
  registerConsumerAppRelease,
} from '../../domain/catalog/service.mjs';

const RegisterConsumerReleaseSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/, 'Valid lowercase slug (3-64 chars) required'),
  name: z.string().trim().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'Valid semver version required'),
  platform: z.enum(['windows', 'macos', 'android', 'ios']),
  r2Key: z.string().min(1).max(512),
  filename: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/, 'Valid filename required'),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i, '64-character hex sha256 digest required'),
  notes: z.array(z.string().min(1).max(500)).max(50).optional().default([]),
  category: z.string().trim().min(1).max(64).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
  iconUrl: z.string().url().refine((u) => u.startsWith('https://'), 'iconUrl must use https://').optional(),
}).strict();

export function createAppsRouter(deps = {}) {
  const router = express.Router();
  const listAppsFn = deps.listConsumerApps || listConsumerApps;
  const getAppFn = deps.getConsumerAppBySlug || getConsumerAppBySlug;
  const registerFn = deps.registerConsumerAppRelease || registerConsumerAppRelease;
  const verifyAdminFn = deps.verifyAdminSession || verifyAdminSession;

  router.get('/', async (_req, res, next) => {
    try {
      const apps = await listAppsFn();
      return res.status(200).json(apps);
    } catch (err) {
      return next(err);
    }
  });

  router.get('/:slug', async (req, res, next) => {
    try {
      const app = await getAppFn(req.params.slug);
      if (!app) {
        return res.status(404).json({
          error: { code: 'NOT_FOUND', message: 'Application not found' },
        });
      }
      return res.status(200).json(app);
    } catch (err) {
      return next(err);
    }
  });

  router.post('/admin/releases', async (req, res, next) => {
    try {
      const authHeader = req.headers['authorization'];
      if (!authHeader) {
        return res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Admin authorization required' },
        });
      }
      const admin = await verifyAdminFn(authHeader, 'SUPER_ADMIN');
      const parsed = RegisterConsumerReleaseSchema.parse(req.body);
      const result = await registerFn({ ...parsed, adminId: admin.adminId }, deps);
      return res.status(result.idempotent ? 200 : 201).json(result);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid consumer release payload',
            issues: err.issues,
          },
        });
      }
      return next(err);
    }
  });

  return router;
}

export default createAppsRouter();
