// @ts-check
import crypto from 'node:crypto';
import { withTransaction } from '../../persistence/transaction.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { encrypt, decrypt } from '../../crypto/aead.mjs';
import { assertActiveLicense } from '../licensing/service.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { OPERATIONAL_SESSION_TYPES } from '../../api/middleware/operator-auth.mjs';
import { broadcast } from '../../websocket/server.mjs';

const vaultLogger = rootLogger.child({ component: 'CloudVault' });

const CURRENT_KEY_VERSION = 1;

/**
 * Derive master AEAD key for the given vault encryption key version.
 * Supports versioned rotation without breaking existing rows.
 * @param {number} [keyVersion=1]
 * @returns {Buffer}
 */
function getVaultMasterKey(keyVersion = CURRENT_KEY_VERSION) {
  const versioned = process.env[`VAULT_KEY_V${keyVersion}`];
  const rawSecret = (versioned && versioned.trim().length >= 16)
    ? versioned.trim()
    : process.env.KMS_LOCAL_SECRET;

  if (!rawSecret || rawSecret.trim().length < 16) {
    throw new Error('FATAL: KMS_LOCAL_SECRET (>= 16 chars) is required for cloud vault encryption');
  }
  return crypto.createHash('sha256').update(rawSecret).digest();
}

/**
 * Normalizes Nigerian sportsbook phone/username identifiers consistently across
 * Desktop, Web App, and future Android clients so duplicate accounts are prevented.
 * Non-phone usernames are trimmed and lowercased.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeVaultUsername(raw) {
  const trimmed = String(raw || '').trim();
  const digits = trimmed.replace(/[\s\-()]+/g, '');
  if (/^\+?234[0-9]{10}$/.test(digits)) {
    return digits.replace(/^\+?234/, '');
  }
  if (/^0[0-9]{10}$/.test(digits)) {
    return digits.slice(1);
  }
  return trimmed.toLowerCase();
}

/**
 * Encrypts a single secret field (password or PIN) bound to tenant/platform/username AAD.
 * @param {string} accountId
 * @param {string} platformDisplayName
 * @param {string} accountUsername
 * @param {string} fieldLabel
 * @param {string} plaintext
 */
function encryptVaultSecret(accountId, platformDisplayName, accountUsername, fieldLabel, plaintext) {
  const key = getVaultMasterKey(CURRENT_KEY_VERSION);
  const aad = fieldLabel === 'password'
    ? Buffer.from(`${accountId}:${platformDisplayName}:${accountUsername}`)
    : Buffer.from(`${accountId}:${platformDisplayName}:${accountUsername}:${fieldLabel}`);
  return encrypt(key, Buffer.from(plaintext, 'utf8'), aad);
}

/**
 * Safely decrypts a vault secret field. Logs a warning (no secret!) on failure.
 * @param {string} accountId
 * @param {any} row
 * @param {'password' | 'pin'} fieldLabel
 * @returns {{ value: string, decryptFailed: boolean }}
 */
function decryptVaultSecret(accountId, row, fieldLabel) {
  const isPass = fieldLabel === 'password';
  const ciphertext = isPass ? row?.account_password_encrypted : row?.account_pin_encrypted;
  const iv = isPass ? row?.password_iv : row?.pin_iv;
  const tag = isPass ? row?.password_tag : row?.pin_tag;
  if (!ciphertext || !iv || !tag) {
    return { value: '', decryptFailed: false };
  }
  try {
    const keyVersion = Number(row?.encryption_key_version || 1);
    const key = getVaultMasterKey(keyVersion);
    const aad = isPass
      ? Buffer.from(`${accountId}:${row.platform_display_name}:${row.account_username}`)
      : Buffer.from(`${accountId}:${row.platform_display_name}:${row.account_username}:${fieldLabel}`);
    const out = decrypt(key, iv, ciphertext, tag, aad);
    return { value: out.toString('utf8'), decryptFailed: false };
  } catch (err) {
    vaultLogger.warn({
      event: 'cloud_vault_decrypt_failed',
      accountId,
      bettingAccountId: row?.id || null,
      field: fieldLabel,
      keyVersion: row?.encryption_key_version || 1,
      errMessage: err?.message || 'unknown'
    }, `Failed to decrypt cloud vault ${fieldLabel}`);
    return { value: '', decryptFailed: true };
  }
}

/**
 * Locks and retrieves (or creates) the account_vault_state row.
 * @param {import('pg').PoolClient} client
 * @param {string} accountId
 * @returns {Promise<number>}
 */
async function getOrInitVaultRevisionForUpdate(client, accountId) {
  await client.query(
    `INSERT INTO account_vault_state (account_id, vault_revision)
     VALUES ($1, 1)
     ON CONFLICT (account_id) DO NOTHING`,
    [accountId]
  );
  const res = await client.query(
    `SELECT vault_revision FROM account_vault_state WHERE account_id = $1 FOR UPDATE`,
    [accountId]
  );
  return Number(res.rows[0]?.vault_revision || 1);
}

/**
 * Asserts optimistic concurrency revision if supplied by caller.
 * @param {number} currentRevision
 * @param {unknown} expectedRevision
 */
function assertExpectedRevision(currentRevision, expectedRevision) {
  if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') return;
  const expected = Number(expectedRevision);
  if (!Number.isInteger(expected) || expected !== currentRevision) {
    const err = /** @type {any} */ (new Error(
      `Vault revision conflict: expected ${expectedRevision}, current is ${currentRevision}. Refresh snapshot and retry.`
    ));
    err.status = 409;
    err.code = 'VAULT_REVISION_CONFLICT';
    err.currentRevision = currentRevision;
    throw err;
  }
}

/**
 * Emits metadata-only vault:updated event strictly to OPERATIONAL WS clients.
 * NEVER sends plaintext passwords or PINs over WebSocket.
 * @param {string} accountId
 * @param {number} vaultRevision
 * @param {'ACCOUNT_CREATED' | 'ACCOUNT_UPDATED' | 'ACCOUNT_DELETED'} action
 * @param {string} bettingAccountId
 */
function emitVaultUpdated(accountId, vaultRevision, action, bettingAccountId) {
  broadcast(
    'vault:updated',
    {
      vaultRevision,
      action,
      accountId: bettingAccountId,
    },
    accountId,
    { targetSessionTypes: OPERATIONAL_SESSION_TYPES }
  );
}

/**
 * Reads full encrypted cloud vault snapshot hydrated for an entitled Operational session
 * (DESKTOP, WEB_APP, or ANDROID). Always return with Cache-Control: no-store.
 * @param {string} accountId
 */
export async function getVaultSnapshot(accountId) {
  const pool = getPool();

  const revRes = await pool.query(
    `SELECT vault_revision, updated_at FROM account_vault_state WHERE account_id = $1`,
    [accountId]
  );
  const vaultRevision = Number(revRes.rows[0]?.vault_revision || 1);

  const globalRes = await pool.query(
    `SELECT pricing, risk, rebet FROM global_automation_configs
     WHERE id IN ($1, 'primary')
     ORDER BY (id = $1) DESC
     LIMIT 1`,
    [String(accountId)]
  );
  const globalRow = globalRes.rows[0] || {};

  const licenseRes = await pool.query(
    `SELECT capabilities, limits FROM licenses
     WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now())
     ORDER BY issued_at DESC LIMIT 1`,
    [accountId]
  );
  const license = licenseRes.rows[0] || null;

  const accRes = await pool.query(
    `SELECT ba.id, ba.name, ba.platform_display_name, ba.account_username,
            ba.account_password_encrypted, ba.password_iv, ba.password_tag,
            ba.account_pin_encrypted, ba.pin_iv, ba.pin_tag,
            ba.currency, ba.proxy_url, ba.is_active, ba.encryption_key_version,
            ba.backend_state, ba.tags, ba.last_bet_at, ba.last_bet_source, ba.last_bet_latency_ms,
            ba.created_at, ba.updated_at,
            aac.bet_cycle_enabled, aac.pricing_source, aac.risk_source, aac.rebet_source,
            aac.custom_pricing, aac.custom_risk, aac.custom_rebet
     FROM betting_accounts ba
     LEFT JOIN automation_account_configs aac ON ba.id = aac.account_id
     WHERE ba.account_id = $1
     ORDER BY ba.created_at ASC`,
    [accountId]
  );

  const accounts = accRes.rows.map((r) => {
    const pass = decryptVaultSecret(accountId, r, 'password');
    const pin = decryptVaultSecret(accountId, r, 'pin');
    return {
      id: r.id,
      name: r.name,
      platformDisplayName: r.platform_display_name,
      accountUsername: r.account_username,
      hasPassword: Boolean(r.account_password_encrypted),
      hasPin: Boolean(r.account_pin_encrypted),
      ...(pass.value ? { accountPassword: pass.value } : {}),
      ...(pin.value ? { accountPin: pin.value } : {}),
      ...(pass.decryptFailed || pin.decryptFailed ? { decryptError: true } : {}),
      currency: r.currency || 'NGN',
      proxyUrl: r.proxy_url || null,
      isActive: r.is_active !== false,
      backendState: r.backend_state,
      tags: Array.isArray(r.tags) ? r.tags : [],
      betCycleEnabled: r.bet_cycle_enabled ?? true,
      pricingSource: r.pricing_source || 'GLOBAL',
      riskSource: r.risk_source || 'GLOBAL',
      rebetSource: r.rebet_source || 'GLOBAL',
      customPricing: r.custom_pricing || null,
      customRisk: r.custom_risk || null,
      customRebet: r.custom_rebet || null,
      lastBetAt: r.last_bet_at ? new Date(r.last_bet_at).toISOString() : null,
      lastBetSource: r.last_bet_source || null,
      lastBetLatencyMs: r.last_bet_latency_ms ?? null,
      encryptionKeyVersion: Number(r.encryption_key_version || 1),
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    };
  });

  return {
    vaultRevision,
    accounts,
    globalPolicy: {
      pricing: globalRow.pricing || {},
      risk: globalRow.risk || {},
      rebet: globalRow.rebet || {},
    },
    serverLimits: {
      maxBettingAccounts: license?.limits?.maxBettingAccounts ?? license?.limits?.max_accounts ?? 7,
      allowedPlatforms: license?.limits?.allowedPlatforms || [],
    },
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Creates or upserts an account in the cloud sportsbook vault with password + optional PIN.
 * @param {string} accountId
 * @param {any} input
 */
export async function upsertVaultAccount(accountId, input) {
  const name = String(input?.name || input?.label || '').trim();
  const platformDisplayName = String(input?.platformDisplayName || 'SportyBet').trim();
  const accountUsername = String(input?.accountUsername || input?.phone || '').trim();
  const accountPassword = typeof input?.accountPassword === 'string'
    ? input.accountPassword
    : (typeof input?.password === 'string' ? input.password : '');
  const accountPin = typeof input?.accountPin === 'string'
    ? input.accountPin
    : (typeof input?.pin === 'string' ? input.pin : '');
  const currency = String(input?.currency || 'NGN').trim().toUpperCase().slice(0, 8);
  const proxyUrl = input?.proxyUrl ? String(input.proxyUrl).trim() : null;
  const isActive = input?.isActive !== false;
  const tags = Array.isArray(input?.tags) ? input.tags : [];

  if (!accountUsername) {
    const err = /** @type {any} */ (new Error('accountUsername (or phone) is required'));
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (!accountPassword) {
    const err = /** @type {any} */ (new Error('accountPassword is required'));
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const label = name || `${platformDisplayName} ${accountUsername}`;
  const passEnc = encryptVaultSecret(accountId, platformDisplayName, accountUsername, 'password', accountPassword);
  const pinEnc = accountPin
    ? encryptVaultSecret(accountId, platformDisplayName, accountUsername, 'pin', accountPin)
    : null;

  const result = await withTransaction('READ COMMITTED', async (client) => {
    await assertActiveLicense(client, accountId);

    const currentRev = await getOrInitVaultRevisionForUpdate(client, accountId);
    assertExpectedRevision(currentRev, input?.expectedRevision);

    const ins = await client.query(
      `INSERT INTO betting_accounts (
         account_id, name, platform_display_name, account_username,
         account_password_encrypted, password_iv, password_tag,
         account_pin_encrypted, pin_iv, pin_tag,
         currency, proxy_url, is_active, encryption_key_version, tags
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (account_id, lower(platform_display_name), lower(account_username))
       DO UPDATE SET
         name = EXCLUDED.name,
         account_password_encrypted = EXCLUDED.account_password_encrypted,
         password_iv = EXCLUDED.password_iv,
         password_tag = EXCLUDED.password_tag,
         account_pin_encrypted = COALESCE(EXCLUDED.account_pin_encrypted, betting_accounts.account_pin_encrypted),
         pin_iv = COALESCE(EXCLUDED.pin_iv, betting_accounts.pin_iv),
         pin_tag = COALESCE(EXCLUDED.pin_tag, betting_accounts.pin_tag),
         currency = EXCLUDED.currency,
         proxy_url = EXCLUDED.proxy_url,
         is_active = EXCLUDED.is_active,
         encryption_key_version = EXCLUDED.encryption_key_version,
         tags = EXCLUDED.tags,
         updated_at = now()
       RETURNING id, name, platform_display_name, account_username, currency, proxy_url, is_active,
                 (account_pin_encrypted IS NOT NULL) AS has_pin, updated_at`,
      [
        accountId, label, platformDisplayName, accountUsername,
        passEnc.ciphertext, passEnc.nonce, passEnc.tag,
        pinEnc ? pinEnc.ciphertext : null, pinEnc ? pinEnc.nonce : null, pinEnc ? pinEnc.tag : null,
        currency, proxyUrl, isActive, CURRENT_KEY_VERSION, JSON.stringify(tags)
      ]
    );
    const row = ins.rows[0];

    await client.query(
      `INSERT INTO automation_account_configs (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING`,
      [row.id]
    );

    const revUpdate = await client.query(
      `UPDATE account_vault_state SET vault_revision = vault_revision + 1, updated_at = now()
       WHERE account_id = $1 RETURNING vault_revision`,
      [accountId]
    );
    const nextRevision = Number(revUpdate.rows[0].vault_revision);

    return { row, nextRevision };
  });

  emitVaultUpdated(accountId, result.nextRevision, 'ACCOUNT_CREATED', result.row.id);

  return {
    vaultRevision: result.nextRevision,
    account: {
      id: result.row.id,
      name: result.row.name,
      platformDisplayName: result.row.platform_display_name,
      accountUsername: result.row.account_username,
      hasPassword: true,
      hasPin: Boolean(result.row.has_pin),
      currency: result.row.currency,
      proxyUrl: result.row.proxy_url || null,
      isActive: result.row.is_active !== false,
      updatedAt: result.row.updated_at ? new Date(result.row.updated_at).toISOString() : null,
    },
  };
}

/**
 * Updates an existing vault account's metadata, password, or PIN with optimistic revision check.
 * @param {string} accountId
 * @param {string} bettingAccountId
 * @param {any} input
 */
export async function updateVaultAccount(accountId, bettingAccountId, input) {
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_REGEX.test(String(bettingAccountId || ''))) {
    const err = /** @type {any} */ (new Error('Invalid betting account ID'));
    err.status = 400;
    err.code = 'BE_VAL_INVALID_UUID';
    throw err;
  }

  const result = await withTransaction('READ COMMITTED', async (client) => {
    await assertActiveLicense(client, accountId);

    const currentRev = await getOrInitVaultRevisionForUpdate(client, accountId);
    assertExpectedRevision(currentRev, input?.expectedRevision);

    const existingRes = await client.query(
      `SELECT * FROM betting_accounts WHERE id = $1 AND account_id = $2 FOR UPDATE`,
      [bettingAccountId, accountId]
    );
    if (existingRes.rows.length === 0) {
      const err = /** @type {any} */ (new Error('Vault account not found'));
      err.status = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    const existing = existingRes.rows[0];

    const sets = ['updated_at = now()'];
    const params = [];

    if (input?.name !== undefined || input?.label !== undefined) {
      params.push(String(input.name ?? input.label).trim());
      sets.push(`name = $${params.length}`);
    }
    if (input?.currency !== undefined) {
      params.push(String(input.currency).trim().toUpperCase().slice(0, 8));
      sets.push(`currency = $${params.length}`);
    }
    if (input?.proxyUrl !== undefined) {
      params.push(input.proxyUrl ? String(input.proxyUrl).trim() : null);
      sets.push(`proxy_url = $${params.length}`);
    }
    if (input?.isActive !== undefined) {
      params.push(Boolean(input.isActive));
      sets.push(`is_active = $${params.length}`);
    }
    if (input?.lastBetAt !== undefined) {
      params.push(input.lastBetAt ? new Date(input.lastBetAt).toISOString() : null);
      sets.push(`last_bet_at = $${params.length}`);
    }
    if (input?.lastBetSource !== undefined) {
      params.push(input.lastBetSource ? String(input.lastBetSource).trim().slice(0, 32) : null);
      sets.push(`last_bet_source = $${params.length}`);
    }
    if (input?.lastBetLatencyMs !== undefined) {
      const ms = input.lastBetLatencyMs === null || input.lastBetLatencyMs === ''
        ? null
        : Math.max(0, Math.round(Number(input.lastBetLatencyMs)));
      params.push(Number.isFinite(ms) ? ms : null);
      sets.push(`last_bet_latency_ms = $${params.length}`);
    }
    if (input?.tags !== undefined && Array.isArray(input.tags)) {
      params.push(JSON.stringify(input.tags));
      sets.push(`tags = $${params.length}`);
    }
    if (typeof input?.accountPassword === 'string' && input.accountPassword.length > 0) {
      const enc = encryptVaultSecret(
        accountId,
        existing.platform_display_name,
        existing.account_username,
        'password',
        input.accountPassword
      );
      params.push(enc.ciphertext, enc.nonce, enc.tag, CURRENT_KEY_VERSION);
      sets.push(
        `account_password_encrypted = $${params.length - 3}`,
        `password_iv = $${params.length - 2}`,
        `password_tag = $${params.length - 1}`,
        `encryption_key_version = $${params.length}`
      );
    }
    if (input?.accountPin === null || input?.accountPin === '') {
      sets.push('account_pin_encrypted = NULL', 'pin_iv = NULL', 'pin_tag = NULL');
    } else if (typeof input?.accountPin === 'string' && input.accountPin.length > 0) {
      const enc = encryptVaultSecret(
        accountId,
        existing.platform_display_name,
        existing.account_username,
        'pin',
        input.accountPin
      );
      params.push(enc.ciphertext, enc.nonce, enc.tag, CURRENT_KEY_VERSION);
      sets.push(
        `account_pin_encrypted = $${params.length - 3}`,
        `pin_iv = $${params.length - 2}`,
        `pin_tag = $${params.length - 1}`,
        `encryption_key_version = $${params.length}`
      );
    }

    params.push(bettingAccountId, accountId);
    const upd = await client.query(
      `UPDATE betting_accounts SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND account_id = $${params.length}
       RETURNING id, name, platform_display_name, account_username, currency, proxy_url, is_active,
                 (account_password_encrypted IS NOT NULL) AS has_password,
                 (account_pin_encrypted IS NOT NULL) AS has_pin, updated_at`,
      params
    );

    const revUpdate = await client.query(
      `UPDATE account_vault_state SET vault_revision = vault_revision + 1, updated_at = now()
       WHERE account_id = $1 RETURNING vault_revision`,
      [accountId]
    );
    const nextRevision = Number(revUpdate.rows[0].vault_revision);

    return { row: upd.rows[0], nextRevision };
  });

  emitVaultUpdated(accountId, result.nextRevision, 'ACCOUNT_UPDATED', result.row.id);

  return {
    vaultRevision: result.nextRevision,
    account: {
      id: result.row.id,
      name: result.row.name,
      platformDisplayName: result.row.platform_display_name,
      accountUsername: result.row.account_username,
      hasPassword: Boolean(result.row.has_password),
      hasPin: Boolean(result.row.has_pin),
      currency: result.row.currency,
      proxyUrl: result.row.proxy_url || null,
      isActive: result.row.is_active !== false,
      updatedAt: result.row.updated_at ? new Date(result.row.updated_at).toISOString() : null,
    },
  };
}

/**
 * Deletes an account from the cloud sportsbook vault and notifies operational peers.
 * @param {string} accountId
 * @param {string} bettingAccountId
 * @param {unknown} [expectedRevision]
 */
export async function deleteVaultAccount(accountId, bettingAccountId, expectedRevision = undefined) {
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID_REGEX.test(String(bettingAccountId || ''))) {
    const err = /** @type {any} */ (new Error('Invalid betting account ID'));
    err.status = 400;
    err.code = 'BE_VAL_INVALID_UUID';
    throw err;
  }

  const result = await withTransaction('READ COMMITTED', async (client) => {
    await assertActiveLicense(client, accountId);

    const currentRev = await getOrInitVaultRevisionForUpdate(client, accountId);
    assertExpectedRevision(currentRev, expectedRevision);

    const del = await client.query(
      `DELETE FROM betting_accounts WHERE id = $1 AND account_id = $2 RETURNING id`,
      [bettingAccountId, accountId]
    );
    if (del.rows.length === 0) {
      const err = /** @type {any} */ (new Error('Vault account not found'));
      err.status = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const revUpdate = await client.query(
      `UPDATE account_vault_state SET vault_revision = vault_revision + 1, updated_at = now()
       WHERE account_id = $1 RETURNING vault_revision`,
      [accountId]
    );
    return { nextRevision: Number(revUpdate.rows[0].vault_revision) };
  });

  emitVaultUpdated(accountId, result.nextRevision, 'ACCOUNT_DELETED', bettingAccountId);

  return {
    deleted: true,
    id: bettingAccountId,
    vaultRevision: result.nextRevision,
  };
}
