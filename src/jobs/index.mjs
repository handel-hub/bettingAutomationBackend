// @ts-check
import { registerJob, startScheduler } from './scheduler.mjs';
import { purgeNonces } from './nonce-purge.mjs';
import { cleanupSessions } from './session-cleanup.mjs';
import { scheduleSubscriptions } from './subscription-scheduler.mjs';
import { cleanupStaleTransfers } from './transfer-cleanup.mjs';
import { verifyAuditChain } from './audit-verification.mjs';
import { syncLicenses } from './license-sync.mjs';
import { purgeExpiredAccountDeletions } from './account-deletion-purge.mjs';
import { purgeExpiredClientDiagLogs } from './client-diag-purge.mjs';
import {
  runPendingCheckoutSweep,
  runPendingRefundSweep,
  runProviderTransactionReconciliation
} from '../domain/payment/reconciliation-service.mjs';

export function initializeJobs() {
  // Scheduled jobs coordinated across instances via PostgreSQL advisory locks + scheduled_jobs
  registerJob('nonce-purge', 60 * 1000, purgeNonces); // every 1 min
  registerJob('session-cleanup', 5 * 60 * 1000, cleanupSessions); // every 5 mins
  registerJob('subscription-scheduler', 60 * 60 * 1000, scheduleSubscriptions); // every 1 hour
  registerJob('payment-checkout-sweep', 5 * 60 * 1000, () => runPendingCheckoutSweep({ limit: 50 })); // every 5 mins
  registerJob('payment-refund-sweep', 10 * 60 * 1000, () => runPendingRefundSweep({ limit: 50 })); // every 10 mins
  registerJob('payment-tx-reconciliation', 60 * 60 * 1000, () => runProviderTransactionReconciliation({ maxPages: 3 })); // every 1 hour
  registerJob('audit-verification', 15 * 60 * 1000, verifyAuditChain); // every 15 mins
  registerJob('license-sync', 60 * 60 * 1000, syncLicenses); // every 1 hour
  registerJob('account-deletion-purge', 60 * 60 * 1000, () => purgeExpiredAccountDeletions()); // every 1 hour
  registerJob('client-diag-purge', 24 * 60 * 60 * 1000, (client) => purgeExpiredClientDiagLogs(client, 14)); // daily (14d retention)
  
  startScheduler();
}
