/**
 * Admin-only backend client (loaded exclusively by the PIN-protected CMS page).
 */

import {
  backendClient,
  DEFAULT_GAS_WEBAPP_URL,
  GAS_URL_KEY,
  LOCAL_FORCE_SENTINEL,
  getGasUrl,
} from './backendClient.js';
import { localSetPin } from './localStore.js';

export const SPREADSHEET_URL = '';

export function setGasUrl(url) {
  const clean = String(url || '').trim();
  if (!clean) {
    localStorage.setItem(GAS_URL_KEY, LOCAL_FORCE_SENTINEL);
  } else {
    localStorage.setItem(GAS_URL_KEY, clean);
  }
  backendClient.readyPromise = null;
}

export function resetGasToDefault() {
  localStorage.removeItem(GAS_URL_KEY);
  backendClient.readyPromise = null;
}

export { DEFAULT_GAS_WEBAPP_URL, getGasUrl, localSetPin };

export const adminClient = {
  async init() {
    return backendClient.init();
  },
  getMode() {
    return backendClient.mode;
  },
  verifyPin(pin) {
    return backendClient.requestPost('admin_verify_pin', { pin });
  },
  saveConfig(pin, config) {
    return backendClient.requestPost('admin_save_config', { pin, config });
  },
  upsertPrizes(pin, prizes) {
    return backendClient.requestPost('admin_upsert_prizes', { pin, prizes });
  },
  resetDailyStock(pin) {
    return backendClient.requestPost('admin_reset_daily_stock', { pin });
  },
  manageVouchers(pin, operation, payload) {
    return backendClient.requestPost('admin_manage_vouchers', { pin, operation, payload });
  },
  resetSession(pin) {
    return backendClient.requestPost('admin_reset_session', { pin });
  },
  clearLogs(pin) {
    return backendClient.requestPost('admin_clear_logs', { pin });
  },
  importAll(pin, bundle) {
    return backendClient.requestPost('admin_import_all', { pin, bundle });
  },
};
