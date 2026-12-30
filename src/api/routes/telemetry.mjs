// @ts-check
import { Router } from 'express';
import { z } from 'zod';
import { operatorAuth, requireOperationalSession } from '../middleware/operator-auth.mjs';
import { getPool } from '../../persistence/connection.mjs';
import {
  recordArbitrageAudit,
  listArbitrageAudits,
  recordHeartbeat
} from '../../domain/telemetry/service.mjs';

const router = Router();
router.use(operatorAuth);

function maskSensitiveLogText(text) {
  if (typeof text !== 'string') return null;
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\b/g, '[JWT]')
    .replace(/([?&](?:token|auth|key|password|pin|sig|signature|ticket)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b\d{7,15}\b/g, '#')
    .slice(0, 500);
}

const BetLogSchema = z.object({
  clientEventId: z.string().min(1).max(128).optional(),
  bettingAccountId: z.string().uuid().optional(),
  accountUsername: z.string().min(1).max(128).optional(),
  platformDisplayName: z.string().min(1).max(64).optional(),
  slot: z.string().min(1).max(16),
  src: z.string().min(1).max(32),
  res: z.string().min(1).max(40),
  msg: z.string().max(200).optional(),
  mode: z.enum(['mirror', 'direct', 'two_pane_manual', 'aba', 'rebet', 'cashout']),
  ms: z.number().int().min(0).max(600000).optional(),
  stake: z.number().min(0).optional(),
  stakeMinor: z.number().int().min(0).optional(),
  currency: z.string().max(8).optional(),
  sels: z.number().int().min(0).max(100).optional(),
  odds: z.number().min(0).max(100000).optional(),
  grp: z.string().max(64).optional(),
  correlationId: z.string().max(128).optional(),
});

const DiagEntrySchema = z.object({
  level: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']),
  component: z.string().min(1).max(64),
  operation: z.string().min(1).max(64),
  event: z.string().min(1).max(64),
  correlationId: z.string().max(128).optional(),
  slotId: z.string().max(16).optional(),
  reasonCode: z.string().max(64).optional(),
  durationMs: z.number().int().min(0).optional(),
  message: z.string().max(500).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

// POST /api/v1/telemetry/bet-logs - Unified per-bet execution log (OPERATIONAL sessions only)
router.post('/bet-logs', requireOperationalSession, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    // @ts-ignore
    const sessionId = req.sessionId || null;
    // @ts-ignore
    const clientType = req.sessionType;
    const raw = req.body?.bet && typeof req.body.bet === 'object' ? req.body.bet : (req.body || {});
    const parsed = BetLogSchema.parse(raw);

    const stakeMinor = parsed.stakeMinor !== undefined
      ? parsed.stakeMinor
      : (parsed.stake !== undefined ? Math.round(parsed.stake * 100) : null);
    const message = parsed.msg ? maskSensitiveLogText(parsed.msg)?.slice(0, 200) : null;

    const pool = getPool();
    const ins = await pool.query(
      `INSERT INTO bet_execution_logs (
         account_id, session_id, client_type, client_event_id,
         slot_id, execution_mode, source, result_code, message,
         duration_ms, stake_minor, currency, selections_count, odds,
         group_id, correlation_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (account_id, client_event_id) WHERE client_event_id IS NOT NULL DO NOTHING
       RETURNING log_id, created_at`,
      [
        accountId, sessionId, clientType, parsed.clientEventId || null,
        parsed.slot, parsed.mode, parsed.src, parsed.res, message,
        parsed.ms ?? null, stakeMinor, parsed.currency || 'NGN',
        parsed.sels ?? null, parsed.odds ?? null,
        parsed.grp || null, parsed.correlationId || null
      ]
    );

    if (ins.rows.length > 0 && (parsed.bettingAccountId || parsed.accountUsername)) {
      if (parsed.bettingAccountId) {
        await pool.query(
          `UPDATE betting_accounts
           SET last_bet_at = now(),
               last_bet_source = $1,
               last_bet_latency_ms = $2,
               updated_at = now()
           WHERE id = $3 AND account_id = $4`,
          [parsed.src.slice(0, 32), parsed.ms ?? null, parsed.bettingAccountId, accountId]
        );
      } else if (parsed.accountUsername) {
        await pool.query(
          `UPDATE betting_accounts
           SET last_bet_at = now(),
               last_bet_source = $1,
               last_bet_latency_ms = $2,
               updated_at = now()
           WHERE account_id = $3
             AND lower(account_username) = lower($4)
             AND ($5::text IS NULL OR lower(platform_display_name) = lower($5))`,
          [
            parsed.src.slice(0, 32),
            parsed.ms ?? null,
            accountId,
            parsed.accountUsername,
            parsed.platformDisplayName || null
          ]
        );
      }
    }

    return res.status(ins.rows.length > 0 ? 201 : 200).json({
      ok: true,
      idempotent: ins.rows.length === 0,
      logId: ins.rows[0]?.log_id || null,
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid bet log entry', issues: err.issues } });
    }
    return next(err);
  }
});

// GET /api/v1/telemetry/bet-logs - Query recent per-bet execution logs
router.get('/bet-logs', requireOperationalSession, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT log_id, client_type, slot_id, execution_mode, source, result_code,
              message, duration_ms, stake_minor, currency, selections_count,
              odds, group_id, correlation_id, created_at
       FROM bet_execution_logs
       WHERE account_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [accountId, limit]
    );
    return res.status(200).json({ ok: true, entries: rows });
  } catch (err) {
    return next(err);
  }
});

// POST /api/v1/telemetry/client-logs - Batched client diagnostic log ingest (max 50 entries)
router.post('/client-logs', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    // @ts-ignore
    const sessionId = req.sessionId || null;
    // @ts-ignore
    const clientType = req.sessionType || 'WEB';
    const rawEntries = Array.isArray(req.body?.entries) ? req.body.entries : (req.body ? [req.body] : []);
    if (rawEntries.length === 0 || rawEntries.length > 50) {
      return res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'entries array must contain between 1 and 50 items' }
      });
    }

    const parsedEntries = rawEntries.map((e) => DiagEntrySchema.parse(e));
    const pool = getPool();
    const values = [];
    const placeholders = parsedEntries.map((e, i) => {
      const b = i * 13;
      values.push(
        accountId, sessionId, clientType, e.level, e.component, e.operation,
        e.event, e.correlationId || null, e.slotId || null, e.reasonCode || null,
        e.durationMs ?? null, e.message ? maskSensitiveLogText(e.message) : null,
        e.meta ? JSON.stringify(e.meta).slice(0, 4000) : null
      );
      return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10},$${b+11},$${b+12},$${b+13}::jsonb)`;
    });

    await pool.query(
      `INSERT INTO client_diagnostic_logs (
         account_id, session_id, client_type, level, component, operation,
         event, correlation_id, slot_id, reason_code, duration_ms, message, meta_json
       ) VALUES ${placeholders.join(', ')}`,
      values
    );

    return res.status(200).json({ ok: true, accepted: parsedEntries.length });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid diagnostic log batch', issues: err.issues } });
    }
    return next(err);
  }
});

// GET /api/v1/telemetry/client-logs - Query recent account-scoped diagnostic logs
router.get('/client-logs', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const params = [accountId];
    let where = 'account_id = $1';
    if (req.query.slotId) {
      params.push(String(req.query.slotId));
      where += ` AND slot_id = $${params.length}`;
    }
    if (req.query.correlationId) {
      params.push(String(req.query.correlationId));
      where += ` AND correlation_id = $${params.length}`;
    }
    if (req.query.since) {
      params.push(String(req.query.since));
      where += ` AND created_at >= $${params.length}::timestamptz`;
    }
    params.push(limit);

    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, client_type, level, component, operation, event,
              correlation_id, slot_id, reason_code, duration_ms, message, meta_json, created_at
       FROM client_diagnostic_logs
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return res.status(200).json({ ok: true, entries: rows });
  } catch (err) {
    return next(err);
  }
});

// POST /api/v1/telemetry/audit - UP-ACP-AUDIT-LOG Ingestion
router.post('/audit', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await recordArbitrageAudit(accountId, req.body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/telemetry/audit - Query audit telemetry
router.get('/audit', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const audits = await listArbitrageAudits(accountId, req.query);
    res.json(audits);
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/telemetry/heartbeat - UP-ACP-HEARTBEAT Ingestion
router.post('/heartbeat', async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await recordHeartbeat(accountId, req.body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
