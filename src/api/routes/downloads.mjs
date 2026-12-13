import express from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { ipRateLimiter } from '../middleware/rate-limiter.mjs';
import { emailConsumerDownloadLink, issueConsumerDownloadGrant } from '../../domain/downloads/service.mjs';

const router = express.Router();

router.post('/', operatorAuth, ipRateLimiter, async (req, res, next) => {
  try {
    const appSlug = req.body?.app;
    const platform = req.body?.platform;
    const version = req.body?.version;
    if (!appSlug || !platform) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'app and platform are required' },
      });
    }

    const grant = await issueConsumerDownloadGrant({
      accountId: req.auth.accountId,
      appSlug: String(appSlug),
      platform: String(platform),
      ...(version ? { version: String(version) } : {}),
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(grant);
  } catch (err) {
    return next(err);
  }
});

router.post('/email-link', operatorAuth, ipRateLimiter, async (req, res, next) => {
  try {
    const { app, platform, email } = req.body || {};
    if (!app || !platform || !email) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'app, platform, and email are required' },
      });
    }
    const result = await emailConsumerDownloadLink({
      appSlug: String(app),
      platform: String(platform),
      email: String(email).trim().toLowerCase(),
      siteUrl: process.env.SITE_URL,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

export default router;
