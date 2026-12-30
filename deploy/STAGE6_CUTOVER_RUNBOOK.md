# Stage 6 — Production Cutover Runbook (Unified HANDEL Platform)

> No live production changes were executed automatically. Run this checklist during an approved maintenance window.

## 1. Pre-Cutover Backup & Secrets Check
- Take a verified PostgreSQL backup (`pg_dump -Fc -f handel_pre_024.dump "$DATABASE_URL"`).
- Confirm `bettingAutomationBackend/.env` defines:
  - `WISP_TICKET_SECRET` (>= 32 random bytes, shared with `handel-wisp-edge` ONLY).
  - `CORS_ALLOWED_ORIGINS` includes `https://handel.bid,https://app.handel.bid`.
  - `TRUST_PROXY_HOPS=1`, `LOG_REDACT=true`.
  - `PG_POOL_MAX`, `PG_CONNECTION_TIMEOUT_MS`, `PG_IDLE_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS`.
  - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.
- Confirm `handel-wisp-edge` receives **only** `NODE_ENV`, `HOST`, `PORT`, `CORS_ALLOWED_ORIGINS`, and `WISP_TICKET_SECRET` (zero DB/payment/KMS/R2 secrets).

## 2. Additive Migrations (`024`–`027`)
```bash
cd /srv/handel/bettingAutomationBackend
npm run migrate
```
Verify:
- `CAP_WEB_ACCESS` is present on `pro` and `elite` ONLY (not `starter`).
- Existing active `VALID` `pro`/`elite` licenses were backfilled with `CAP_WEB_ACCESS`.
- `subscriptions.billing_interval` defaults to `'monthly'`.
- `bet_execution_logs`, `client_diagnostic_logs`, `account_vault_state`, and `betting_accounts.account_pin_encrypted` exist.

## 3. Deploy Processes & Web Build
- Build Web App (`VITE_BACKEND_MODE=central`, `VITE_API_BASE_URL=https://api.handel.bid/api/v1`, `VITE_CONTROL_EVENTS_URL=wss://api.handel.bid/ws/v1/events`, `VITE_PROXY_WISP_URL=wss://wisp.handel.bid/wisp/`).
- Install Nginx config from `deploy/nginx.handel.conf.example`, run `nginx -t && systemctl reload nginx`.
- Reload PM2 using `deploy/ecosystem.config.cjs` (`handel-api` at `instances: 1`, `handel-wisp-edge` on `127.0.0.1:4301`).

## 4. Post-Cutover Smoke Checks (Wait 48–72h Before Retiring Legacy SQLite)
- `GET https://api.handel.bid/health/ready` returns `200 { status: "ready" }`.
- `GET http://127.0.0.1:4301/health` returns `200 { status: "ok", service: "handel-wisp-edge" }`.
- Portal `WEB` login succeeds, accesses `/me` & `/billing`, and gets `403 OPERATIONAL_SESSION_REQUIRED` on `/api/v1/vault/snapshot`.
- `pro` / `elite` `WEB_APP` login receives `webAppAllowed: true`, renews via `/api/v1/sessions/web-app/renew`, mints `/api/v1/proxy/ticket`, hydrates vault, and tunnels SportyBet via `wisp.handel.bid`.
- `starter` `WEB_APP` login receives `webAppAllowed: false` and `403` on `/proxy/ticket` & `/sessions/web-app/renew`.
- `DESKTOP` v1.10.1 login, seat recovery, updates, injectors, and cloud vault sync work unchanged.
- Confirm Nginx logs show `?[REDACTED]` on WS upgrades and Pino logs contain zero plaintext passwords/PINs.

## 5. Rollback
- All migrations `024`–`027` are strictly additive & backward-compatible with Desktop v1.10.1 — roll back application code only (do NOT drop tables/columns).
- Revert `handel_web_application` build env to `VITE_BACKEND_MODE=legacy` if needed.
