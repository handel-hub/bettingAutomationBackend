// PM2 ecosystem template for HANDEL unified backend + isolated Wisp edge relay.
// Copy to server and supply secrets via secure environment files (NEVER commit real secrets).
// Keep handel-api at instances: 1 until in-memory rate-limit/WS-sequence stores are externalized.

module.exports = {
  apps: [
    {
      name: 'handel-api',
      script: 'src/start.mjs',
      cwd: '/srv/handel/bettingAutomationBackend',
      instances: 1,
      exec_mode: 'fork',
      kill_timeout: 15000,
      max_memory_restart: '768M',
      env_production: {
        NODE_ENV: 'production',
        PORT: 3001,
        TRUST_PROXY_HOPS: 1,
        LOG_REDACT: 'true',
      },
    },
    {
      name: 'handel-wisp-edge',
      script: 'services/wisp-edge/main.mjs',
      cwd: '/srv/handel/handel_web_application',
      instances: 1,
      exec_mode: 'fork',
      kill_timeout: 8000,
      max_memory_restart: '512M',
      // Security isolation: DO NOT pass DATABASE_URL, PAYSTACK_*, FLW_*, KMS_*, or R2_* secrets here!
      env_production: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: 4301,
        CORS_ALLOWED_ORIGINS: 'https://app.handel.bid',
        // Supply WISP_TICKET_SECRET from runtime secret manager / restricted env file
      },
    },
  ],
};
