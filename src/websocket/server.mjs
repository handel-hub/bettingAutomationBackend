// @ts-check
import { WebSocketServer, WebSocket } from 'ws';

import { getPool } from '../persistence/connection.mjs';
import { getSystemEpoch } from '../domain/system/epoch-store.mjs';
import { isOriginAllowed } from '../utils/cors.mjs';
import { metrics } from '../utils/metrics.mjs';
import crypto from 'crypto';

/** @type {WebSocketServer | null} */
let wssInstance = null;

/** @type {NodeJS.Timeout | null} */
let heartbeatInterval = null;

const MAX_WS_PAYLOAD_BYTES = 64 * 1024; // 64 KB
const MAX_WS_BUFFERED_BYTES = 1024 * 1024; // 1 MB slow-consumer guard
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

function getMaxWsPerAccount() {
  const raw = Number(process.env.MAX_WS_PER_ACCOUNT);
  return Number.isInteger(raw) && raw > 0 ? raw : 10;
}

/**
 * Per-account monotonic sequence number map for gap detection.
 * @type {Map<string, number>}
 */
const accountSequences = new Map();

/**
 * Count currently open/connecting authenticated sockets for an account.
 * @param {string} accountId
 * @returns {number}
 */
function countAccountSockets(accountId) {
  if (!wssInstance) return 0;
  let count = 0;
  for (const client of wssInstance.clients) {
    // @ts-ignore
    if (client.accountId === accountId && (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING)) {
      count++;
    }
  }
  return count;
}

/**
 * Get current sequence number for an account.
 * @param {string} accountId 
 * @returns {number}
 */
export function getAccountSequence(accountId) {
  return accountSequences.get(accountId) || 0;
}

/**
 * Initialize the WebSocket Server on the provided HTTP server.
 * Mounts strictly on path /ws/v1/events with CSWSH Origin validation,
 * payload limits, per-account connection caps, and ping/pong dead-socket sweeps.
 * @param {import('http').Server} httpServer 
 * @returns {WebSocketServer}
 */
export function initWebSocketServer(httpServer) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws/v1/events',
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    verifyClient: (info, callback) => {
      const origin = info.origin || info.req.headers.origin;
      if (isOriginAllowed(origin)) {
        return callback(true);
      }
      return callback(false, 403, 'Forbidden: Origin Not Allowed');
    }
  });
  wssInstance = wss;

  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
  }
  heartbeatInterval = setInterval(() => {
    if (!wssInstance) return;
    for (const client of wssInstance.clients) {
      // @ts-ignore
      if (client.isAlive === false) {
        try {
          client.terminate();
        } catch { /* ignore */ }
        continue;
      }
      // @ts-ignore
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        try { client.terminate(); } catch { /* ignore */ }
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatInterval.unref === 'function') {
    heartbeatInterval.unref();
  }

  wss.on('connection', async (ws, req) => {
    let counted = false;
    // @ts-ignore
    ws.isAlive = true;
    ws.on('pong', () => {
      // @ts-ignore
      ws.isAlive = true;
    });

    try {
      // Extract authentication token from query string or protocol/header
      const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      const token = url.searchParams.get('token') || 
                    url.searchParams.get('session') ||
                    url.searchParams.get('sessionId') || 
                    req.headers['x-session-id'] || 
                    (req.headers['sec-websocket-protocol'] ? req.headers['sec-websocket-protocol'].split(',')[0].trim() : null);

      const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!token || !UUID_REGEX.test(String(token))) {
        ws.close(1008, 'UNAUTHORIZED: Authentication token required');
        return;
      }

      const pool = getPool();
      let authenticatedAccountId = null;
      let authenticatedSessionId = null;

      const sessRes = await pool.query(`
        SELECT s.session_id, s.account_id, s.machine_id, s.status, s.expires_at,
               COALESCE(s.session_type, CASE WHEN s.machine_id IS NOT NULL THEN 'DESKTOP' ELSE 'WEB' END) AS session_type,
               a.status as account_status, m.status as machine_status
        FROM sessions s
        JOIN accounts a ON s.account_id = a.account_id
        LEFT JOIN machines m ON s.machine_id = m.machine_id
        WHERE s.session_id = $1 AND s.status = 'AUTHENTICATED' AND s.expires_at > now()
      `, [token]);

      if (
        sessRes.rows.length === 0 ||
        sessRes.rows[0].account_status !== 'ACTIVE' ||
        (sessRes.rows[0].machine_id && sessRes.rows[0].machine_status && sessRes.rows[0].machine_status !== 'REGISTERED')
      ) {
        ws.close(1008, 'UNAUTHORIZED: Invalid, expired, or revoked session');
        return;
      }

      authenticatedAccountId = sessRes.rows[0].account_id;
      authenticatedSessionId = sessRes.rows[0].session_id;
      const sessionType = String(sessRes.rows[0].session_type || 'WEB').toUpperCase();

      if (countAccountSockets(authenticatedAccountId) >= getMaxWsPerAccount()) {
        ws.close(1008, 'TOO_MANY_CONNECTIONS: Account WebSocket limit reached');
        return;
      }

      // @ts-ignore
      ws.accountId = authenticatedAccountId;
      // @ts-ignore
      ws.sessionId = authenticatedSessionId;
      // @ts-ignore
      ws.machineId = sessRes.rows[0].machine_id || null;
      // @ts-ignore
      ws.sessionType = sessionType;

      counted = true;
      metrics.recordWsConnection(1);

      console.log(`✓ [WebSocket] Client connected: session ${authenticatedSessionId} (Type: ${sessionType}, Account: ${authenticatedAccountId})`);

      const currentSeq = getAccountSequence(authenticatedAccountId);

      // Send initial handshake envelope matching Server-to-ACP Event specification
      ws.send(JSON.stringify({
        eventId: `evt_init_${crypto.randomUUID()}`,
        eventType: 'app:state',
        topic: 'app:state',
        sequenceNumber: currentSeq,
        server_epoch: getSystemEpoch(),
        timestamp: new Date().toISOString(),
        payload: {
          state: 'Authorized',
          accountId: authenticatedAccountId,
          sessionType,
          message: 'Connected to Betting Automation Control Plane & Cloud Stream'
        }
      }));

      ws.on('message', (message) => {
        try {
          // @ts-ignore
          ws.isAlive = true;
          const parsed = JSON.parse(message.toString());
          if (parsed.type === 'PING') {
            ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
          }
        } catch {
          // ignore malformed ping/frames
        }
      });

      ws.on('close', () => {
        if (counted) {
          counted = false;
          metrics.recordWsConnection(-1);
        }
        console.log(`ℹ [WebSocket] Client disconnected: session ${authenticatedSessionId}`);
      });

      ws.on('error', (err) => {
        console.error('WebSocket client error:', err);
      });
    } catch (err) {
      if (counted) {
        counted = false;
        metrics.recordWsConnection(-1);
      }
      console.error('Error during WebSocket connection setup:', err);
      ws.close(1011, 'Internal Server Error');
    }
  });

  wssInstance = wss;
  console.log('✓ WebSocket Server mounted on /ws/v1/events');
  return wss;
}

/**
 * Emits a structured Server-to-ACP event envelope with monotonic per-account sequence number.
 * Optionally restricts delivery to specific session types (e.g. ['DESKTOP', 'WEB_APP', 'ANDROID']
 * for operational-only events such as vault:updated).
 * @param {string} accountId
 * @param {string} eventType
 * @param {any} payload
 * @param {{ targetSessionTypes?: readonly string[] | null }} [options]
 * @returns {Object} The transmitted event envelope
 */
export function emitServerEvent(accountId, eventType, payload, options = {}) {
  const nextSeq = (accountSequences.get(accountId) || 0) + 1;
  accountSequences.set(accountId, nextSeq);

  const eventEnvelope = {
    eventId: `evt_${crypto.randomUUID()}`,
    eventType,
    topic: eventType, // Backward-compatibility bridge
    sequenceNumber: nextSeq,
    server_epoch: getSystemEpoch(),
    timestamp: new Date().toISOString(),
    payload
  };

  if (!wssInstance) return eventEnvelope;

  const allowedTypes = Array.isArray(options?.targetSessionTypes)
    ? new Set(options.targetSessionTypes.map((t) => String(t).toUpperCase()))
    : null;

  const rawMessage = JSON.stringify(eventEnvelope);
  for (const client of wssInstance.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    // Strictly check client.accountId to prevent leakage to unauthenticated pending sockets
    // @ts-ignore
    if (!client.accountId || client.accountId !== accountId) continue;
    // @ts-ignore
    if (allowedTypes && !allowedTypes.has(String(client.sessionType || 'WEB').toUpperCase())) continue;

    if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      try {
        client.close(1008, 'BACKPRESSURE: Client send buffer exceeded');
      } catch { /* ignore */ }
      continue;
    }

    try {
      client.send(rawMessage);
    } catch { /* ignore transient send error */ }
  }

  return eventEnvelope;
}

/**
 * Broadcast an event envelope to connected WebSocket clients, strictly isolated by targetAccountId.
 * Fails closed (drops message) if targetAccountId is missing so operator events never leak across tenants.
 * @param {string} topic 
 * @param {any} payload 
 * @param {string | null} [targetAccountId=null]
 * @param {{ targetSessionTypes?: readonly string[] | null }} [options]
 */
export function broadcast(topic, payload, targetAccountId = null, options = {}) {
  const resolvedAccountId = targetAccountId || payload?.accountId || null;
  if (!resolvedAccountId) {
    return;
  }
  return emitServerEvent(resolvedAccountId, topic, payload, options);
}

/**
 * Immediately close active WebSocket connections matching a revoked account, session, or machine.
 * @param {{ accountId?: string | null, sessionId?: string | null, machineId?: string | null, excludeSessionId?: string | null }} target
 * @returns {number} Number of closed sockets
 */
export function closeWebSocketsForTarget({ accountId = null, sessionId = null, machineId = null, excludeSessionId = null } = {}) {
  if (!wssInstance) return 0;
  let closed = 0;
  for (const client of wssInstance.clients) {
    // @ts-ignore
    if (excludeSessionId && client.sessionId === excludeSessionId) {
      continue;
    }
    // @ts-ignore
    const matchAccount = Boolean(accountId && client.accountId === accountId);
    // @ts-ignore
    const matchSession = Boolean(sessionId && client.sessionId === sessionId);
    // @ts-ignore
    const matchMachine = Boolean(machineId && client.machineId === machineId);
    if (matchAccount || matchSession || matchMachine) {
      try {
        client.close(4003, 'Session or authority revoked');
        closed++;
      } catch {
        // ignore close errors
      }
    }
  }
  return closed;
}

/**
 * Get current connected client count
 * @returns {number}
 */
export function getConnectedClientCount() {
  return wssInstance ? wssInstance.clients.size : 0;
}

/**
 * Terminate all connected clients and close the WebSocket server instance.
 */
export function closeWebSocketServer() {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (wssInstance) {
    for (const client of wssInstance.clients) {
      try {
        client.terminate();
      } catch { /* ignore */ }
    }
    try {
      wssInstance.close();
    } catch { /* ignore */ }
    wssInstance = null;
  }
}

