// @ts-check
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import http from 'http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { loadConfig } from './config/index.mjs';
import { errorHandler } from './api/middleware/error-handler.mjs';
import { requestTracer } from './api/middleware/request-tracer.mjs';
import { rootLogger } from './utils/Logger.mjs';
import { metrics } from './utils/metrics.mjs';

import paymentRouter from './api/routes/payments.mjs';
import authRouter from './api/routes/auth.mjs';
import machineRouter from './api/routes/machines.mjs';
import sessionRouter from './api/routes/sessions.mjs';
import authorizationRouter from './api/routes/authorization.mjs';
import reconciliationRouter from './api/routes/reconciliation.mjs';
// FTS Quarantined: import transferRouter from './api/routes/transfers.mjs';
import adminRouter from './admin/routes.mjs';
import { initializePaymentAdapter } from './adapters/payment/adapter.mjs';

// Domain V1 Routers for Betting Automation Control Plane & Cloud
import accountsRouter from './api/routes/accounts.mjs';
import automationRouter from './api/routes/automation.mjs';
import billingRouter from './api/routes/billing.mjs';
import settingsRouter from './api/routes/settings.mjs';
import notificationsRouter from './api/routes/notifications.mjs';
import systemRouter from './api/routes/system.mjs';
import supportRouter from './api/routes/support.mjs';
import platformsRouter from './api/routes/platforms.mjs';
import telemetryRouter from './api/routes/telemetry.mjs';
import preludeRouter from './api/routes/prelude.mjs';
import updatesRouter from './api/routes/updates.mjs';
import injectorsRouter from './api/routes/injectors.mjs';
import meRouter from './api/routes/me.mjs';
import appsRouter from './api/routes/apps.mjs';
import downloadsRouter from './api/routes/downloads.mjs';
import proxyRouter from './api/routes/proxy.mjs';
import vaultRouter from './api/routes/vault.mjs';
import { initWebSocketServer, closeWebSocketServer } from './websocket/server.mjs';
import { startWorker, stopWorker } from './outbox/worker.mjs';
import { initializeJobs } from './jobs/index.mjs';
import { stopScheduler } from './jobs/scheduler.mjs';
import { bootstrapDevAccounts } from './persistence/bootstrap.mjs';
import { closePool } from './persistence/connection.mjs';
import { isOriginAllowed } from './utils/cors.mjs';
import { getKmsAdapter } from './crypto/kms-adapter.mjs';


const app = express();
const sysLogger = rootLogger.child({ component: 'Server' });

// Configure trusted proxy hops so rate limiters and audit logs see real client IPs behind Nginx/Caddy.
const trustProxyRaw = process.env.TRUST_PROXY_HOPS;
if (trustProxyRaw !== undefined && trustProxyRaw !== '') {
  const parsedHops = Number(trustProxyRaw);
  app.set(
    'trust proxy',
    Number.isInteger(parsedHops) && parsedHops >= 0
      ? parsedHops
      : trustProxyRaw === 'true'
        ? 1
        : trustProxyRaw
  );
} else if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(requestTracer);
app.use(helmet());

app.use(cors({
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    const err = new Error('CORS_ORIGIN_DENIED');
    // @ts-ignore
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Idempotency-Key',
    'x-session-id',
    'x-machine-id',
    'If-None-Match',
    'x-idempotency-key'
  ]
}));

app.use(express.json({
  verify: (req, res, buf) => {
    // @ts-ignore
    req.rawBody = buf;
  }
}));

// Protocol & Authority Mounts (supporting both /api/v1/... and /...)
app.use('/auth', authRouter);
app.use('/api/v1/auth', authRouter);
app.use('/machines', machineRouter);
app.use('/api/v1/machines', machineRouter);
app.use('/sessions', sessionRouter);
app.use('/api/v1/sessions', sessionRouter);
app.use('/authorization', authorizationRouter);
app.use('/api/v1/authorization', authorizationRouter);
app.use('/reconciliation', reconciliationRouter);
app.use('/api/v1/reconciliation', reconciliationRouter);
// FTS Quarantined: app.use('/transfers', transferRouter);
// FTS Quarantined: app.use('/api/v1/transfers', transferRouter);
app.use('/payments', paymentRouter);
app.use('/api/v1/payments', paymentRouter);
app.use('/api/payments', paymentRouter);
app.use('/admin', adminRouter);
app.use('/api/v1/admin', adminRouter);

// Domain 1-7 & Target Unified /api/v1 and root Mounts
app.use('/api/v1/accounts', accountsRouter);
app.use('/accounts', accountsRouter);
app.use('/api/v1/automation', automationRouter);
app.use('/automation', automationRouter);
app.use('/api/v1/billing', billingRouter);
app.use('/billing', billingRouter);
app.use('/api/v1/settings', settingsRouter);
app.use('/settings', settingsRouter);
app.use('/api/v1/notifications', notificationsRouter);
app.use('/notifications', notificationsRouter);
app.use('/api/v1/system', systemRouter);
app.use('/system', systemRouter);
app.use('/api/v1/support', supportRouter);
app.use('/support', supportRouter);
app.use('/api/v1/platforms', platformsRouter);
app.use('/platforms', platformsRouter);
app.use('/api/v1/telemetry', telemetryRouter);
app.use('/telemetry', telemetryRouter);
app.use('/api/v1/prelude', preludeRouter);
app.use('/prelude', preludeRouter);
app.use('/api/v1/updates', updatesRouter);
app.use('/api/v1/injectors', injectorsRouter);
app.use('/api/v1/me', meRouter);
app.use('/me', meRouter);
app.use('/api/v1/apps', appsRouter);
app.use('/apps', appsRouter);
app.use('/api/v1/downloads', downloadsRouter);
app.use('/downloads', downloadsRouter);
app.use('/api/v1/proxy', proxyRouter);
app.use('/api/v1/vault', vaultRouter);

// Deep Health & Metrics Endpoints
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime())
  });
});

app.get('/ping', (req, res) => res.status(200).send('pong'));

app.get('/api/v1/system/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime())
  });
});

app.get('/health/live', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime())
  });
});

app.get('/health/ready', async (req, res) => {
  try {
    const { getPool } = await import('./persistence/connection.mjs');
    const pool = getPool();
    const start = performance.now();
    await pool.query('SELECT 1');
    const dbPingMs = performance.now() - start;

    res.json({
      status: 'ready',
      timestamp: new Date().toISOString(),
      db: {
        status: 'connected',
        pingMs: Math.round(dbPingMs * 100) / 100,
        totalConnections: pool.totalCount,
        idleConnections: pool.idleCount,
        waitingClients: pool.waitingCount
      }
    });
  } catch (err) {
    sysLogger.error({ event: 'readiness_check_failed', err }, 'Readiness check failed');
    res.status(503).json({
      status: 'unhealthy',
      error: 'Database connection failed',
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/metrics', async (req, res, next) => {
  try {
    const { requireAdmin } = await import('./admin/routes.mjs');
    return requireAdmin('SUPPORT')(req, res, () => {
      if (req.headers['accept']?.includes('text/plain')) {
        res.setHeader('Content-Type', 'text/plain; version=0.0.4');
        return res.send(metrics.getPrometheusFormat());
      }
      res.json(metrics.getSnapshot());
    });
  } catch (err) {
    next(err);
  }
});

app.use(errorHandler);

const config = loadConfig();
const port = config.PORT ?? 3001;

const kmsAdapter = getKmsAdapter();
initializePaymentAdapter(config.PAYMENT_PROVIDER, config);

// Create HTTP server to attach both Express and WebSocket
export const httpServer = http.createServer(app);
initWebSocketServer(httpServer);

// Graceful shutdown logic
let isShuttingDown = false;
export async function gracefulShutdown(signal = 'SIGTERM') {
  if (isShuttingDown) return;
  isShuttingDown = true;
  sysLogger.info({ event: 'shutdown_initiated', signal }, `Received ${signal}, initiating graceful shutdown`);

  // 1. Stop background workers and wait (bounded) for in-flight work before closing DB pool
  try {
    await Promise.allSettled([stopWorker(10000), stopScheduler(10000)]);
  } catch (err) {
    sysLogger.error({ event: 'shutdown_worker_error', err }, 'Error stopping workers during shutdown');
  }

  // 2. Close WebSockets
  try {
    closeWebSocketServer();
  } catch (err) {
    sysLogger.error({ event: 'shutdown_ws_error', err }, 'Error closing WebSocket server');
  }

  // 3. Close HTTP server
  if (httpServer.listening) {
    await new Promise((resolve) => httpServer.close(resolve));
    sysLogger.info({ event: 'http_server_closed' }, 'HTTP server stopped accepting connections');
  }

  // 4. Close database pool
  try {
    await closePool();
    sysLogger.info({ event: 'db_pool_closed' }, 'PostgreSQL connection pool closed');
  } catch (err) {
    sysLogger.error({ event: 'shutdown_db_error', err }, 'Error closing database pool');
  }

  startPromise = null;
  sysLogger.info({ event: 'shutdown_completed' }, 'Graceful shutdown completed successfully');
}

/** @type {Promise<http.Server> | null} */
let startPromise = null;
let signalHandlersRegistered = false;

function registerSignalHandlers() {
  if (signalHandlersRegistered) return;
  signalHandlersRegistered = true;
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

/**
 * Starts the HTTP server and initializes KMS, outbox worker, and background jobs.
 * Idempotent: concurrent or repeated calls return the active startup promise.
 * @param {Object} [deps]
 * @param {number} [deps.listenPort]
 * @param {http.Server} [deps.server]
 * @param {{ initialize: () => Promise<string> }} [deps.kms]
 * @param {() => void} [deps.initWorker]
 * @param {() => void} [deps.initJobs]
 * @param {() => Promise<unknown>} [deps.bootstrap]
 * @param {import('./config/schema.mjs').Config} [deps.appConfig]
 * @returns {Promise<http.Server>}
 */
export function startServer(deps = {}) {
  if (startPromise) {
    return startPromise;
  }

  const listenPort = deps.listenPort ?? port;
  const server = deps.server ?? httpServer;
  const kms = deps.kms ?? kmsAdapter;
  const initWorker = deps.initWorker ?? startWorker;
  const initJobs = deps.initJobs ?? initializeJobs;
  const bootstrap = deps.bootstrap ?? bootstrapDevAccounts;
  const appConfig = deps.appConfig ?? config;

  registerSignalHandlers();

  startPromise = new Promise((resolve, reject) => {
    const onListenError = (err) => {
      startPromise = null;
      reject(err);
    };

    server.once('error', onListenError);

    const onListening = async () => {
      server.removeListener('error', onListenError);
      try {
        const publicKeyHex = await kms.initialize();
        sysLogger.info(
          { event: 'server_started', port: listenPort, env: appConfig.NODE_ENV, publicKeyHex },
          `Backend server listening on port ${listenPort}`
        );

        // Only auto-bootstrap test accounts if explicitly requested via AUTO_SEED_TEST_DATA=true
        if (appConfig.NODE_ENV !== 'production' && appConfig.AUTO_SEED_TEST_DATA === 'true') {
          await bootstrap();
        }

        // Start background processes
        initWorker();
        initJobs();
        resolve(server);
      } catch (err) {
        startPromise = null;
        if (server.listening && typeof server.close === 'function') {
          await new Promise((res) => server.close(() => res(null)));
        }
        reject(err);
      }
    };

    if (server.listening) {
      onListening();
    } else {
      server.listen(listenPort, onListening);
    }
  });

  return startPromise;
}

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === currentFilePath
);

if (isDirectExecution) {
  startServer().catch((err) => {
    sysLogger.error({ event: 'server_startup_failed', err }, `Fatal server startup error: ${err?.message || err}`);
    process.exit(1);
  });
}

export { app };

