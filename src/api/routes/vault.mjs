// @ts-check
import { Router } from 'express';
import { requireOperationalSession } from '../middleware/operator-auth.mjs';
import {
  getVaultSnapshot,
  upsertVaultAccount,
  updateVaultAccount,
  deleteVaultAccount
} from '../../domain/vault/service.mjs';

const router = Router();
router.use(requireOperationalSession);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// GET /api/v1/vault/snapshot - Full hydrated cloud vault snapshot (OPERATIONAL sessions only)
router.get('/snapshot', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const snapshot = await getVaultSnapshot(accountId);
    return res.status(200).json(snapshot);
  } catch (err) {
    return next(err);
  }
});

// POST /api/v1/vault/accounts - Upsert betting account (+ optional PIN) into cloud vault
router.post('/accounts', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await upsertVaultAccount(accountId, req.body || {});
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
});

// PATCH /api/v1/vault/accounts/:id - Update vault account with optimistic expectedRevision
router.patch('/accounts/:id', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await updateVaultAccount(accountId, req.params.id, req.body || {});
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/v1/vault/accounts/:id - Remove account from cloud vault
router.delete('/accounts/:id', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const expectedRevision = req.query.expectedRevision ?? req.body?.expectedRevision;
    const result = await deleteVaultAccount(accountId, req.params.id, expectedRevision);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

export default router;
