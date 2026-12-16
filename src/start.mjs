// @ts-check
import { startServer } from './server.mjs';
import { rootLogger } from './utils/Logger.mjs';

const startupLogger = rootLogger.child({ component: 'PM2Entry' });

startServer().catch((err) => {
  startupLogger.error(
    { event: 'server_startup_failed', err },
    `Fatal server startup error: ${err?.message || err}`
  );
  process.exit(1);
});
