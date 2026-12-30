// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { updateContext } from '../../utils/context.mjs';

const authLogger = rootLogger.child({ component: 'OperatorAuth' });

/**
 * Operational client session types that share the unified trading tier,
 * seat pool, execution telemetry, and cloud sportsbook vault hydration.
 * Portal Frontend ('WEB') is explicitly excluded.
 */
export const OPERATIONAL_SESSION_TYPES = Object.freeze(['DESKTOP', 'WEB_APP', 'ANDROID']);

/**
 * @param {string | null | undefined} sessionType
 * @returns {boolean}
 */
export function isOperationalSessionType(sessionType) {
  return typeof sessionType === 'string' && OPERATIONAL_SESSION_TYPES.includes(sessionType.toUpperCase());
}

/**
 * Authentication middleware for /api/v1/... endpoints.
 * Resolves accountId, sessionId, machineId, sessionType, and clientClass from:
 * 1. Already-validated request context (e.g. envelopeValidator)
 * 2. Signed ProtocolEnvelopeV2 body (requires authenticated machine-bound session)
 * 3. UUID session token in Authorization Bearer header or x-session-id header
 *
 * Fails closed with 401 when no valid active session is present.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export async function operatorAuth(req, res, next) {
  try {
    // 1. If already validated by envelopeValidator or earlier auth guard
    if (req.accountId) {
      // @ts-ignore
      if (!req.sessionType && req.machineId) {
        // @ts-ignore
        req.sessionType = 'DESKTOP';
        // @ts-ignore
        req.clientClass = 'OPERATIONAL';
      }
      updateContext({ accountId: req.accountId, machineId: req.machineId, sessionId: req.sessionId });
      return next();
    }

    // 2. If body is a ProtocolEnvelopeV2, validate it and require an authenticated session
    if (req.body && req.body.version === 2 && req.body.signature && req.body.machineId) {
      const { envelopeValidator } = await import('./envelope-validator.mjs');
      return envelopeValidator(req, res, (err) => {
        if (err) return next(err);
        if (!req.accountId || !req.sessionId) {
          authLogger.warn({
            event: 'operator_auth_rejected',
            reason: 'envelope_missing_session',
            machineId: req.machineId
          }, 'Operator authentication rejected: signed envelope lacks authenticated session');
          return res.status(401).json({
            error: {
              code: 'UNAUTHORIZED',
              message: 'Operator authentication required. Authenticated session required in signed envelope.'
            }
          });
        }
        // @ts-ignore
        req.sessionType = 'DESKTOP';
        // @ts-ignore
        req.clientClass = 'OPERATIONAL';
        updateContext({ accountId: req.accountId, machineId: req.machineId, sessionId: req.sessionId });
        return next();
      });
    }

    const authHeader = req.headers['authorization'];
    const sessionHeader = req.headers['x-session-id'];
    const pool = getPool();

    let accountId = null;
    let sessionId = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      sessionId = authHeader.slice(7).trim();
    } else if (typeof sessionHeader === 'string') {
      sessionId = sessionHeader.trim();
    }

    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sessionId && UUID_REGEX.test(sessionId)) {
      const sessRes = await pool.query(`
        SELECT s.account_id, s.machine_id, s.status, s.expires_at,
               COALESCE(s.session_type, CASE WHEN s.machine_id IS NOT NULL THEN 'DESKTOP' ELSE 'WEB' END) AS session_type,
               a.status as account_status, m.status as machine_status
        FROM sessions s
        JOIN accounts a ON s.account_id = a.account_id
        LEFT JOIN machines m ON s.machine_id = m.machine_id
        WHERE s.session_id = $1 AND s.status = 'AUTHENTICATED' AND s.expires_at > now()
      `, [sessionId]);

      if (sessRes.rows.length > 0) {
        const row = sessRes.rows[0];
        if (row.account_status !== 'ACTIVE') {
          authLogger.warn({
            event: 'operator_auth_rejected',
            reason: 'account_not_active',
            accountStatus: row.account_status,
            accountId: row.account_id,
            sessionId
          }, 'Operator authentication rejected: account is not active');
          const status = row.account_status === 'LOCKED' ? 423 : 403;
          const code = row.account_status === 'LOCKED' ? 'ACCOUNT_LOCKED' : 'ACCOUNT_INACTIVE';
          return res.status(status).json({
            error: { code, message: `Account is ${row.account_status.toLowerCase()}` }
          });
        }
        if (row.machine_id && row.machine_status && row.machine_status !== 'REGISTERED') {
          authLogger.warn({
            event: 'operator_auth_rejected',
            reason: 'machine_not_registered',
            machineStatus: row.machine_status,
            accountId: row.account_id,
            machineId: row.machine_id,
            sessionId
          }, 'Operator authentication rejected: machine is not registered');
          return res.status(403).json({
            error: { code: 'MACHINE_REVOKED', message: 'Machine is revoked or inactive' }
          });
        }
        accountId = row.account_id;
        const resolvedSessionType = String(row.session_type || 'WEB').toUpperCase();
        // @ts-ignore
        req.sessionId = sessionId;
        // @ts-ignore
        req.machineId = row.machine_id || undefined;
        // @ts-ignore
        req.sessionType = resolvedSessionType;
        // @ts-ignore
        req.clientClass = isOperationalSessionType(resolvedSessionType) ? 'OPERATIONAL' : 'PORTAL';
      }
    }

    if (!accountId) {
      authLogger.warn({
        event: 'operator_auth_rejected',
        reason: sessionId ? 'session_expired_or_invalid' : 'missing_credentials',
        hasAuthHeader: Boolean(authHeader),
        hasSessionHeader: Boolean(sessionHeader)
      }, 'Operator authentication required: invalid or missing session');
      return res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Operator authentication required. Valid session Bearer token or signed envelope required.'
        }
      });
    }

    // @ts-ignore
    req.accountId = accountId;
    updateContext({ accountId, machineId: req.machineId, sessionId: sessionId || undefined });
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Guard restricting an endpoint to Operational App sessions (DESKTOP, WEB_APP, ANDROID).
 * Explicitly rejects Portal Frontend ('WEB') sessions with 403 OPERATIONAL_SESSION_REQUIRED.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function requireOperationalSession(req, res, next) {
  return operatorAuth(req, res, (err) => {
    if (err) return next(err);
    // @ts-ignore
    const sessionType = req.sessionType;
    if (!isOperationalSessionType(sessionType)) {
      authLogger.warn({
        event: 'operational_session_denied',
        sessionType: sessionType || 'UNKNOWN',
        // @ts-ignore
        accountId: req.accountId,
        // @ts-ignore
        sessionId: req.sessionId,
        route: req.originalUrl
      }, 'Rejected non-operational session from operational endpoint');
      return res.status(403).json({
        error: {
          code: 'OPERATIONAL_SESSION_REQUIRED',
          message: 'This endpoint requires an operational app session (DESKTOP, WEB_APP, or ANDROID).'
        }
      });
    }
    return next();
  });
}

/**
 * Guard restricting an endpoint strictly to HANDEL Web App ('WEB_APP') sessions.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function requireWebAppSession(req, res, next) {
  return operatorAuth(req, res, (err) => {
    if (err) return next(err);
    // @ts-ignore
    const sessionType = String(req.sessionType || '').toUpperCase();
    if (sessionType !== 'WEB_APP') {
      authLogger.warn({
        event: 'web_app_session_denied',
        sessionType: sessionType || 'UNKNOWN',
        // @ts-ignore
        accountId: req.accountId,
        // @ts-ignore
        sessionId: req.sessionId,
        route: req.originalUrl
      }, 'Rejected non-WEB_APP session from WEB_APP endpoint');
      return res.status(403).json({
        error: {
          code: 'WEB_APP_SESSION_REQUIRED',
          message: 'This endpoint requires a HANDEL Web App (WEB_APP) session.'
        }
      });
    }
    return next();
  });
}

/**
 * Guard restricting an endpoint strictly to HANDEL Desktop ('DESKTOP') sessions.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function requireDesktopSession(req, res, next) {
  return operatorAuth(req, res, (err) => {
    if (err) return next(err);
    // @ts-ignore
    const sessionType = String(req.sessionType || '').toUpperCase();
    if (sessionType !== 'DESKTOP') {
      authLogger.warn({
        event: 'desktop_session_denied',
        sessionType: sessionType || 'UNKNOWN',
        // @ts-ignore
        accountId: req.accountId,
        // @ts-ignore
        sessionId: req.sessionId,
        route: req.originalUrl
      }, 'Rejected non-DESKTOP session from DESKTOP endpoint');
      return res.status(403).json({
        error: {
          code: 'DESKTOP_SESSION_REQUIRED',
          message: 'This endpoint requires a HANDEL Desktop (DESKTOP) session.'
        }
      });
    }
    return next();
  });
}
