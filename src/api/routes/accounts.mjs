// @ts-check
import { Router } from 'express';
import { requireOperationalSession } from '../middleware/operator-auth.mjs';
import {
  listBettingAccounts,
  createBettingAccount,
  updateBettingAccount,
  getBettingAccountById,
  executeAccountAction,
  executeBulkAction
} from '../../domain/betting-accounts/service.mjs';
import { broadcast } from '../../websocket/server.mjs';

const router = Router();
router.use(requireOperationalSession);
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// GET /api/v1/accounts - Paginated & filtered account list
router.get('/', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { offset = 0, limit = 50, sortBy = 'name', sortOrder = 'asc', filterQuery } = req.query;

    const data = await listBettingAccounts(accountId, {
      offset: Number(offset),
      limit: Number(limit),
      sortBy: String(sortBy),
      sortOrder: String(sortOrder),
      filterQuery: filterQuery ? String(filterQuery) : undefined
    });

    res.json(data);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/accounts - Register new betting account
router.post('/', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { id, name, platformDisplayName, accountUsername, accountPassword, tags } = req.body;

    const created = await createBettingAccount(accountId, {
      id,
      name,
      platformDisplayName,
      accountUsername,
      accountPassword,
      tags
    });

    // Broadcast account delta with target accountId for monotonic sequence numbers
    broadcast('accounts:delta', {
      type: 'ACCOUNT_CREATED',
      partialSnapshot: created
    }, accountId);

    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/accounts/:id - Detailed account profile
router.get('/:id', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const details = await getBettingAccountById(accountId, req.params.id);
    res.json(details);
  } catch (err) {
    next(err);
  }
});

// PATCH /api/v1/accounts/:id - Update account details / password
router.patch('/:id', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const updated = await updateBettingAccount(accountId, req.params.id, req.body || {});

    broadcast('accounts:delta', {
      type: 'ACCOUNT_UPDATED',
      accountId: req.params.id,
      partialSnapshot: updated
    }, accountId);

    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/accounts/:id/action - Single account action
router.post('/:id/action', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { type } = req.body;

    const result = await executeAccountAction(accountId, req.params.id, type);

    // Broadcast update with target accountId and full delta metadata
    broadcast('accounts:delta', {
      type: 'ACCOUNT_STATUS_CHANGED',
      accountId: req.params.id,
      backendState: result.backendState,
      presentationCategory: result.presentationCategory,
      statusDescription: result.statusDescription
    }, accountId);

    res.json(result);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/accounts/bulk-action - Bulk operational action
router.post('/bulk-action', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { type, accountIds } = req.body;

    const result = await executeBulkAction(accountId, type, accountIds || []);

    broadcast('accounts:delta', {
      type: 'BULK_OPERATION_RESULT',
      result
    }, accountId);

    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
