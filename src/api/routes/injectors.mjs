// @ts-check
import { Router } from 'express';
import { z } from 'zod';
import { requireDesktopSession } from '../middleware/operator-auth.mjs';
import { verifyAdminSession } from '../../admin/service.mjs';
import {
  hasActiveLicense,
  getAuthorizedInjectorRelease,
  registerInjectorRelease,
  revokeInjectorRelease,
} from '../../domain/injectors/service.mjs';

const router = Router();

const RegisterInjectorSchema = z.object({
  releaseId: z.string().min(1),
  injectorVersion: z.string().regex(/^\d+\.\d+\.\d+/),
  minAppVersion: z.string().regex(/^\d+\.\d+\.\d+/),
  maxAppVersion: z.string().regex(/^\d+\.\d+\.\d+/).nullable().optional(),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().positive(),
  objectKey: z.string().min(1),
  releaseDate: z.string().min(1),
  signature: z.string().min(16),
});

// GET /api/v1/injectors/latest?appVersion=1.0.0
router.get('/latest', requireDesktopSession, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const licensed = await hasActiveLicense(accountId);
    if (!licensed) {
      return res.status(403).json({
        error: { code: 'LICENSE_REQUIRED', message: 'Active license required to download injector artifacts.' },
      });
    }

    const appVersion = String(req.query.appVersion || '1.0.0');
    const result = await getAuthorizedInjectorRelease(appVersion);
    if (!result) {
      return res.status(404).json({
        error: { code: 'NO_COMPATIBLE_INJECTOR', message: `No compatible injector release for appVersion ${appVersion}` },
      });
    }

    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

// POST /api/v1/injectors/admin/releases (SUPER_ADMIN)
router.post('/admin/releases', async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Admin authorization required' } });
    }
    await verifyAdminSession(authHeader, 'SUPER_ADMIN');
    const parsed = RegisterInjectorSchema.parse(req.body);
    const created = await registerInjectorRelease(parsed);
    return res.status(201).json({ release: created });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid injector payload', issues: err.issues } });
    }
    return next(err);
  }
});

// POST /api/v1/injectors/admin/revoke (SUPER_ADMIN)
router.post('/admin/revoke', async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Admin authorization required' } });
    }
    await verifyAdminSession(authHeader, 'SUPER_ADMIN');
    const releaseId = String(req.body?.releaseId || '').trim();
    if (!releaseId) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'releaseId required' } });
    }
    const revoked = await revokeInjectorRelease(releaseId);
    if (!revoked) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Injector release not found' } });
    }
    return res.status(200).json({ revoked });
  } catch (err) {
    return next(err);
  }
});

export default router;
