// @ts-check
import { Router } from 'express';
import { revoke } from '../domain/revocation/service.mjs';
import { adminLogin, verifyAdminSession } from './service.mjs';
import { ipRateLimiter, authAccountRateLimiter } from '../api/middleware/rate-limiter.mjs';
import { listDeadLetterEvents, replayDeadLetterEvent } from '../domain/payment/outbox-dlq-service.mjs';
import {
  initiateAdminRefund,
  reconcileRefundStatus,
  adminSubmitDisputeEvidence,
  listAdminRefunds,
  listAdminDisputes
} from '../domain/payment/adjustment-service.mjs';
import {
  runPendingCheckoutSweep,
  runProviderTransactionReconciliation,
  listReconciliationRuns,
  listReconciliationDiscrepancies
} from '../domain/payment/reconciliation-service.mjs';

const router = Router();

// Public admin login route
router.post('/login', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const { email, password, totpCode } = req.body;
    if (!email || !password || !totpCode) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'Missing email, password, or totpCode' } });
    }
    const result = await adminLogin(email, password, totpCode);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Admin authentication middleware
export const requireAdmin = (requiredRole = 'SUPPORT') => {
  return async (req, res, next) => {
    try {
      const authHeader = req.headers['authorization'];
      if (!authHeader) {
        return res.status(401).json({ error: { code: 'ADMIN_AUTH_REQUIRED', message: 'Admin authorization required' } });
      }
      const admin = await verifyAdminSession(authHeader, requiredRole);
      // @ts-ignore
      req.admin = admin;
      next();
    } catch (err) {
      next(err);
    }
  };
};

router.get('/overview', requireAdmin('SUPPORT'), (req, res) => {
  res.json({ status: 'OK' });
});

router.post('/accounts/:id/suspend', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    // @ts-ignore
    await revoke('ACCOUNT', req.params.id, 'admin_suspension', { type: 'ADMIN', id: req.admin.adminId });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.post('/machines/:id/revoke', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    // @ts-ignore
    await revoke('MACHINE', req.params.id, 'admin_revocation', { type: 'ADMIN', id: req.admin.adminId });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.post('/sessions/:id/invalidate', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    // @ts-ignore
    await revoke('SESSION', req.params.id, 'admin_invalidation', { type: 'ADMIN', id: req.admin.adminId });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.post('/licenses/:id/revoke', requireAdmin('LICENSE_ADMIN'), async (req, res, next) => {
  try {
    // @ts-ignore
    await revoke('LICENSE', req.params.id, 'admin_license_revocation', { type: 'ADMIN', id: req.admin.adminId });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.get('/payments/dead-letters', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    const events = await listDeadLetterEvents({
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0
    });
    res.json({ events });
  } catch (err) {
    next(err);
  }
});

router.post('/payments/dead-letters/:eventId/replay', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    // @ts-ignore
    const result = await replayDeadLetterEvent(req.params.eventId, req.admin);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/payments/refunds', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    const refunds = await listAdminRefunds({
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0
    });
    res.json({ refunds });
  } catch (err) {
    next(err);
  }
});

router.post('/payments/:paymentId/refund', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const idempotencyKey = req.headers['idempotency-key'] || req.body?.idempotencyKey;
    const { amountMinor, currency, reason } = req.body || {};
    // @ts-ignore
    const result = await initiateAdminRefund({
      paymentId: req.params.paymentId,
      amountMinor: amountMinor !== undefined && amountMinor !== null ? Number(amountMinor) : undefined,
      currency,
      reason,
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
      // @ts-ignore
      adminActor: req.admin
    });
    const statusCode = result.pendingConfirmation || result.ambiguousTimeout ? 202 : 200;
    res.status(statusCode).json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/payments/refunds/:refundId/reconcile', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const result = await reconcileRefundStatus(req.params.refundId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/payments/disputes', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    const disputes = await listAdminDisputes({
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0
    });
    res.json({ disputes });
  } catch (err) {
    next(err);
  }
});

router.post('/payments/disputes/:disputeId/evidence', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    // @ts-ignore
    const result = await adminSubmitDisputeEvidence(req.params.disputeId, req.body || {}, req.admin);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/payments/reconciliation/runs', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    const runs = await listReconciliationRuns({ limit: req.query.limit ? Number(req.query.limit) : 30 });
    res.json({ runs });
  } catch (err) {
    next(err);
  }
});

router.get('/payments/reconciliation/discrepancies', requireAdmin('SUPPORT'), async (req, res, next) => {
  try {
    const discrepancies = await listReconciliationDiscrepancies({
      status: req.query.status ? String(req.query.status) : null,
      limit: req.query.limit ? Number(req.query.limit) : 50
    });
    res.json({ discrepancies });
  } catch (err) {
    next(err);
  }
});

router.post('/payments/reconciliation/run', requireAdmin('SUPER_ADMIN'), async (req, res, next) => {
  try {
    const sweep = await runPendingCheckoutSweep({ limit: 50 });
    const sync = await runProviderTransactionReconciliation({
      providerName: req.body?.provider ? String(req.body.provider) : undefined,
      from: req.body?.from,
      to: req.body?.to,
      maxPages: req.body?.maxPages ? Number(req.body.maxPages) : 3
    });
    res.json({ sweep, sync });
  } catch (err) {
    next(err);
  }
});

export default router;
