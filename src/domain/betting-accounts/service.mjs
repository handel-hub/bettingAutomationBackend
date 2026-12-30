// @ts-check
import { withTransaction } from '../../persistence/transaction.mjs';
import { encrypt, decrypt } from '../../crypto/aead.mjs';
import crypto from 'crypto';
import {
  insertAccount,
  findAccountsByAccount,
  countAccountsByAccount,
  findAccountById,
  deleteAccount,
  updateAccountState,
  updateAccountFields,
  getCredentialsForDecryption
} from './repository.mjs';
import { assertActiveLicense } from '../licensing/service.mjs';
import { rootLogger } from '../../utils/Logger.mjs';

const vaultLogger = rootLogger.child({ component: 'BettingAccountsVault' });

/**
 * Master key for AEAD AES-256-GCM encryption of stored betting passwords.
 * Fails closed in production if KMS_LOCAL_SECRET is not set.
 */
function getMasterVaultKey() {
  const secret = process.env.KMS_LOCAL_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error('FATAL: KMS_LOCAL_SECRET environment variable (>= 16 chars) is required for vault credential encryption');
  }
  return crypto.createHash('sha256').update(secret).digest();
}

/**
 * Safely decrypts a stored betting account row's password for authoritative Control Plane hydration.
 * Logs a structured warning (never secrets) if ciphertext exists but decryption fails.
 * Returns empty string if decryption fails or columns are absent.
 * @param {string} accountId
 * @param {any} row
 * @returns {string}
 */
export function tryDecryptAccountPassword(accountId, row) {
  try {
    if (!row || !row.account_password_encrypted || !row.password_iv || !row.password_tag) {
      return '';
    }
    const aad = Buffer.from(`${accountId}:${row.platform_display_name}:${row.account_username}`);
    const decryptedBuf = decrypt(getMasterVaultKey(), row.password_iv, row.account_password_encrypted, row.password_tag, aad);
    return decryptedBuf.toString('utf8');
  } catch (err) {
    vaultLogger.warn({
      event: 'vault_password_decrypt_failed',
      accountId,
      bettingAccountId: row?.id || null,
      platform: row?.platform_display_name || null,
      errMessage: err?.message || 'unknown'
    }, 'Failed to decrypt stored betting account password during snapshot hydration');
    return '';
  }
}

/**
 * @typedef {Object} AccountActionContract
 * @property {string} id
 * @property {string} label
 * @property {string} icon
 * @property {boolean} disabled
 * @property {string | null} disabledReason
 * @property {'default' | 'primary' | 'danger' | 'warning'} variant
 */

/**
 * Format server-driven action buttons according to Contract Section 7 & 8.1
 * @param {string[] | Object[]} [rawActions]
 * @param {string} [backendState]
 * @returns {AccountActionContract[]}
 */
export function formatAccountActions(rawActions, backendState = 'ACTIVE') {
  if (Array.isArray(rawActions) && rawActions.length > 0 && typeof rawActions[0] === 'object' && rawActions[0].id) {
    // @ts-ignore
    return rawActions;
  }

  /** @type {AccountActionContract[]} */
  const actions = [];
  if (backendState === 'ACTIVE') {
    actions.push({
      id: 'DEACTIVATE_ACCOUNT',
      label: 'Deactivate Account',
      icon: 'pause',
      disabled: false,
      disabledReason: null,
      variant: 'warning'
    });
  } else {
    actions.push({
      id: 'ACTIVATE_ACCOUNT',
      label: 'Activate Account',
      icon: 'play',
      disabled: false,
      disabledReason: null,
      variant: 'primary'
    });
  }

  actions.push({
    id: 'EDIT_CREDENTIALS',
    label: 'Edit Credentials',
    icon: 'edit',
    disabled: false,
    disabledReason: null,
    variant: 'default'
  });

  actions.push({
    id: 'DELETE_ACCOUNT',
    label: 'Delete Account',
    icon: 'trash-2',
    disabled: false,
    disabledReason: null,
    variant: 'danger'
  });

  return actions;
}

/**
 * Mask sensitive credentials for API responses
 * @param {string} [pass]
 * @returns {string}
 */
function maskPassword(pass) {
  return '********';
}

/**
 * Register a new betting account with encrypted password storage.
 * @param {string} accountId 
 * @param {Object} data 
 * @param {string} data.name 
 * @param {string} data.platformDisplayName 
 * @param {string} data.accountUsername 
 * @param {string} data.accountPassword 
 * @param {string[]} [data.tags]
 * @returns {Promise<Object>}
 */
export async function createBettingAccount(accountId, data) {
  const { id, name, platformDisplayName, accountUsername, accountPassword, tags = [] } = data;

  if (!platformDisplayName || !accountUsername || !accountPassword) {
    throw new Error('Platform, username, and password are required');
  }

  // Encrypt password using AES-256-GCM
  const aad = Buffer.from(`${accountId}:${platformDisplayName}:${accountUsername}`);
  const { nonce, ciphertext, tag } = encrypt(getMasterVaultKey(), Buffer.from(accountPassword, 'utf8'), aad);

  return withTransaction('READ COMMITTED', async (client) => {
    const licRes = await client.query(`
      SELECT limits
      FROM licenses
      WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now())
      ORDER BY issued_at DESC LIMIT 1
      FOR UPDATE
    `, [accountId]);
    if (licRes.rows.length === 0) {
      const err = new Error('Active valid license required to create betting accounts');
      // @ts-ignore
      err.status = 403;
      // @ts-ignore
      err.code = 'BE_PERM_LICENSE_EXPIRED';
      throw err;
    }

    const limits = licRes.rows[0]?.limits || {};
    const allowedPlatforms = limits.allowedPlatformIds || limits.allowed_platform_ids || limits.allowedPlatforms;
    if (
      Array.isArray(allowedPlatforms) &&
      allowedPlatforms.length > 0 &&
      !allowedPlatforms.includes('*') &&
      !allowedPlatforms.includes('ALL')
    ) {
      // Resolve canonical platform ID from platform registry or input
      const inputPlatformId = data.platformId || data.platform || null;
      let canonicalPlatformId = inputPlatformId ? String(inputPlatformId).trim().toLowerCase() : null;

      try {
        const regRes = await client.query('SELECT id, display_name FROM platform_registry');
        const normalizedDisplay = String(platformDisplayName).trim().toLowerCase();
        const matched = regRes.rows.find((r) => {
          const rId = String(r.id).trim().toLowerCase();
          const rName = String(r.display_name).trim().toLowerCase();
          return (
            (canonicalPlatformId && rId === canonicalPlatformId) ||
            rName === normalizedDisplay ||
            normalizedDisplay.startsWith(rName) ||
            normalizedDisplay.startsWith(rId)
          );
        });
        if (matched) {
          canonicalPlatformId = String(matched.id).trim().toLowerCase();
        }
      } catch {
        // Fall back to lexical canonicalization if platform_registry is unreachable
      }

      const normalizedPlatform = String(platformDisplayName).trim().toLowerCase();
      const canonPlatform = normalizedPlatform.replace(/[^a-z0-9]/g, '');

      const isAllowed = allowedPlatforms.some((p) => {
        const normAllowed = String(p).trim().toLowerCase();
        const canonAllowed = normAllowed.replace(/[^a-z0-9]/g, '');
        // 1. Direct canonical platform ID match
        if (canonicalPlatformId && normAllowed === canonicalPlatformId) return true;
        // 2. Exact normalized or alphanumeric match
        if (normAllowed === normalizedPlatform || (canonPlatform.length > 0 && canonPlatform === canonAllowed)) return true;
        // 3. Prefix match on alphanumeric display name (e.g. 'sportybetnigeria' starts with 'sportybet')
        if (canonAllowed.length >= 3 && canonPlatform.startsWith(canonAllowed)) return true;
        return false;
      });

      if (!isAllowed) {
        const err = new Error(`Platform "${platformDisplayName}" is not permitted by your current license tier`);
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'BE_PERM_ENTITLEMENT_EXCEEDED';
        throw err;
      }
    }

    const maxAccounts = limits.maxBettingAccounts ?? limits.maxAccounts ?? limits.max_accounts;
    if (typeof maxAccounts === 'number' && maxAccounts > 0) {
      const currentCount = await countAccountsByAccount(client, accountId);
      if (currentCount >= maxAccounts) {
        const err = new Error(`Plan limit reached: maximum of ${maxAccounts} betting accounts allowed`);
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'ENTITLEMENT_LIMIT_REACHED';
        throw err;
      }
    }

    const acc = await insertAccount(client, {
      id,
      accountId,
      name: name || `${platformDisplayName} - ${accountUsername}`,
      platformDisplayName,
      accountUsername,
      ciphertext,
      nonce,
      tag,
      tags
    });

    return {
      id: acc.id,
      name: acc.name,
      platformDisplayName: acc.platform_display_name,
      accountUsername: acc.account_username,
      accountPassword: maskPassword(),
      backendState: acc.backend_state,
      presentationCategory: acc.presentation_category,
      statusDescription: acc.status_description,
      warningMessage: acc.warning_message,
      isSelectable: acc.is_selectable,
      availableActions: formatAccountActions(acc.available_actions, acc.backend_state),
      pendingOperation: acc.pending_operation,
      tags: acc.tags || [],
      lastUpdated: acc.updated_at.toISOString(),
      lastSynchronization: acc.last_synchronization.toISOString()
    };
  });
}

/**
 * List paginated and filtered betting accounts for an operator.
 * @param {string} accountId 
 * @param {Object} [options]
 * @param {number} [options.offset]
 * @param {number} [options.limit]
 * @param {string} [options.sortBy]
 * @param {string} [options.filterQuery]
 * @returns {Promise<Object>}
 */
export async function listBettingAccounts(accountId, options = {}) {
  const rows = await findAccountsByAccount(undefined, accountId, options);
  const totalCount = await countAccountsByAccount(undefined, accountId);

  const viewportAccounts = rows.map((acc) => ({
    id: acc.id,
    name: acc.name,
    platformDisplayName: acc.platform_display_name,
    accountUsername: acc.account_username,
    accountPassword: maskPassword(),
    backendState: acc.backend_state,
    presentationCategory: acc.presentation_category,
    statusDescription: acc.status_description,
    warningMessage: acc.warning_message,
    isSelectable: acc.is_selectable,
    availableActions: formatAccountActions(acc.available_actions, acc.backend_state),
    pendingOperation: acc.pending_operation,
    tags: acc.tags || [],
    lastUpdated: acc.updated_at.toISOString(),
    lastSynchronization: acc.last_synchronization.toISOString()
  }));

  return {
    viewportAccounts,
    bulkCapabilities: {
      supportedOperations: ['BULK_DELETE', 'BULK_ACTIVATE', 'BULK_DEACTIVATE'],
      maximumSelection: 20,
      requiresConfirmation: true,
      canRunWhileAutomationActive: false
    },
    searchMetadata: {
      totalCount,
      currentFilters: [],
      appliedTags: [],
      savedSearches: [],
      recentSearches: []
    }
  };
}

/**
 * Get detailed account by ID.
 * @param {string} accountId 
 * @param {string} id 
 * @returns {Promise<Object>}
 */
export async function getBettingAccount(accountId, id) {
  const acc = await findAccountById(undefined, accountId, id);

  if (!acc) {
    const err = new Error('Betting account not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }
  return {
    id: acc.id,
    name: acc.name,
    platformDisplayName: acc.platform_display_name,
    accountUsername: acc.account_username,
    accountPassword: maskPassword(),
    backendState: acc.backend_state,
    presentationCategory: acc.presentation_category,
    statusDescription: acc.status_description,
    warningMessage: acc.warning_message,
    isSelectable: acc.is_selectable,
    availableActions: formatAccountActions(acc.available_actions, acc.backend_state),
    pendingOperation: acc.pending_operation,
    tags: acc.tags || [],
    lastUpdated: acc.updated_at.toISOString(),
    lastSynchronization: acc.last_synchronization.toISOString(),
    automation: {
      betCycleEnabled: acc.bet_cycle_enabled ?? true,
      browserStatus: acc.browser_status || 'STOPPED',
      accountStatus: acc.account_status || 'IDLE',
      pricingSource: acc.pricing_source || 'GLOBAL',
      riskSource: acc.risk_source || 'GLOBAL',
      rebetSource: acc.rebet_source || 'GLOBAL',
      customPricing: acc.custom_pricing,
      customRisk: acc.custom_risk,
      customRebet: acc.custom_rebet
    },
    history: [],
    diagnostics: {
      lastPingMs: 42,
      driverState: 'STANDBY'
    }
  };
}

/**
 * Execute a single action on a betting account.
 * @param {string} accountId 
 * @param {string} id 
 * @param {'ACTIVATE_ACCOUNT' | 'DEACTIVATE_ACCOUNT' | 'ARCHIVE_ACCOUNT' | 'DELETE_ACCOUNT'} actionType 
 * @returns {Promise<Object>}
 */
export async function executeAccountAction(accountId, id, actionType) {
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!UUID_REGEX.test(id)) {
    const err = new Error(`Invalid account ID format: expected UUID, received "${id}"`);
    // @ts-ignore
    err.code = 'BE_VAL_INVALID_UUID';
    // @ts-ignore
    err.status = 400;
    throw err;
  }

  if (actionType === 'DELETE_ACCOUNT' || actionType === 'DELETE') {
    const res = await deleteAccount(undefined, accountId, id);
    if (!res) {
      const err = new Error('Account not found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'NOT_FOUND';
      throw err;
    }
    return { success: true, accountId: id, action: 'DELETED', backendState: 'DELETED', presentationCategory: 'Neutral', statusDescription: 'Account deleted' };
  }

  let newState;
  let category;
  let description;

  if (actionType === 'DEACTIVATE_ACCOUNT' || actionType === 'DEACTIVATE') {
    newState = 'SUSPENDED';
    category = 'Neutral';
    description = 'Account deactivated by operator';
  } else if (actionType === 'ARCHIVE_ACCOUNT' || actionType === 'ARCHIVE') {
    newState = 'ARCHIVED';
    category = 'Neutral';
    description = 'Account archived';
  } else if (actionType === 'ACTIVATE_ACCOUNT' || actionType === 'ACTIVATE') {
    await assertActiveLicense(undefined, accountId);
    newState = 'ACTIVE';
    category = 'Healthy';
    description = 'Operating normally';
  } else {
    const err = new Error(`Unsupported account action type: ${String(actionType)}`);
    // @ts-ignore
    err.code = 'INVALID_ACTION_TYPE';
    // @ts-ignore
    err.status = 400;
    throw err;
  }

  const res = await updateAccountState(undefined, accountId, id, { newState, category, description });
  if (!res) {
    const err = new Error('Account not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }

  return {
    success: true,
    accountId: id,
    backendState: newState,
    presentationCategory: category,
    statusDescription: description
  };
}

/**
 * Execute bulk action on an array of betting accounts.
 * @param {string} accountId 
 * @param {'BULK_ACTIVATE' | 'BULK_DEACTIVATE' | 'BULK_DELETE'} actionType 
 * @param {string[]} accountIds 
 * @returns {Promise<Object>}
 */
export async function executeBulkAction(accountId, accountActionType, accountIds) {
  const actionType = accountActionType;
  if (!Array.isArray(accountIds) || accountIds.length === 0) {
    throw new Error('accountIds must be a non-empty array');
  }
  if (!['BULK_DELETE', 'BULK_ACTIVATE', 'BULK_DEACTIVATE'].includes(actionType)) {
    const err = new Error(`Unsupported bulk action type: ${String(actionType)}`);
    // @ts-ignore
    err.code = 'INVALID_ACTION_TYPE';
    // @ts-ignore
    err.status = 400;
    throw err;
  }

  let successful = 0;
  let failed = 0;
  const errors = [];

  for (const id of accountIds) {
    try {
      if (actionType === 'BULK_DELETE') {
        await executeAccountAction(accountId, id, 'DELETE_ACCOUNT');
      } else if (actionType === 'BULK_ACTIVATE') {
        await executeAccountAction(accountId, id, 'ACTIVATE_ACCOUNT');
      } else if (actionType === 'BULK_DEACTIVATE') {
        await executeAccountAction(accountId, id, 'DEACTIVATE_ACCOUNT');
      }
      successful++;
    } catch (e) {
      failed++;
      errors.push({ id, reason: e.message });
    }
  }

  return {
    result: {
      operation: actionType,
      successful,
      failed,
      errors
    }
  };
}

/**
 * Decrypt the stored password for automation runner execution.
 * @param {string} accountId 
 * @param {string} id 
 * @returns {Promise<string>}
 */
export async function getDecryptedPassword(accountId, id) {
  const creds = await getCredentialsForDecryption(undefined, accountId, id);
  if (!creds) {
    const err = new Error('Account not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }
  const { platform_display_name, account_username, account_password_encrypted, password_iv, password_tag } = creds;

  const aad = Buffer.from(`${accountId}:${platform_display_name}:${account_username}`);
  const decryptedBuf = decrypt(getMasterVaultKey(), password_iv, account_password_encrypted, password_tag, aad);
  return decryptedBuf.toString('utf8');
}

export async function updateBettingAccount(accountId, id, updates) {
  await assertActiveLicense(undefined, accountId);

  let ciphertext, nonce, tag;
  if (updates.accountPassword) {
    const existing = await findAccountById(undefined, accountId, id);
    if (!existing) {
      const err = new Error('Betting account not found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'NOT_FOUND';
      throw err;
    }
    const aad = Buffer.from(`${accountId}:${existing.platform_display_name}:${existing.account_username}`);
    const encrypted = encrypt(getMasterVaultKey(), Buffer.from(updates.accountPassword, 'utf8'), aad);
    ciphertext = encrypted.ciphertext;
    nonce = encrypted.nonce;
    tag = encrypted.tag;
  }

  const updated = await updateAccountFields(undefined, accountId, id, {
    name: updates.name,
    ciphertext,
    nonce,
    tag,
    tags: updates.tags
  });

  if (!updated) {
    const err = new Error('Betting account not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }

  return {
    id: updated.id,
    name: updated.name,
    platformDisplayName: updated.platform_display_name,
    accountUsername: updated.account_username,
    accountPassword: maskPassword(),
    backendState: updated.backend_state,
    presentationCategory: updated.presentation_category,
    statusDescription: updated.status_description,
    warningMessage: updated.warning_message,
    isSelectable: updated.is_selectable,
    availableActions: formatAccountActions(updated.available_actions, updated.backend_state),
    pendingOperation: updated.pending_operation,
    tags: updated.tags || [],
    lastUpdated: updated.updated_at.toISOString(),
    lastSynchronization: updated.last_synchronization ? updated.last_synchronization.toISOString() : new Date().toISOString()
  };
}

export const getBettingAccountById = getBettingAccount;
