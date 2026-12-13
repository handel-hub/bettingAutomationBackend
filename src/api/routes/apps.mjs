import express from 'express';
import { getConsumerAppBySlug, listConsumerApps } from '../../domain/catalog/service.mjs';

const router = express.Router();

router.get('/', async (_req, res, next) => {
  try {
    const apps = await listConsumerApps();
    return res.status(200).json(apps);
  } catch (err) {
    return next(err);
  }
});

router.get('/:slug', async (req, res, next) => {
  try {
    const app = await getConsumerAppBySlug(req.params.slug);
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

export default router;
