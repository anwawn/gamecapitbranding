/**
 * Public Backend Client for Booth (/) and Mobile Controller (/play).
 * Strictly contains NO admin routes or PIN logic.
 *
 * Transport priority:
 *  1. Google Apps Script Web App URL (if configured in localStorage or query param ?gas=...)
 *  2. Local LAN Relay API (/api/relay from serve.py — enables multi-device Wi-Fi play)
 *  3. Browser localStorage + BroadcastChannel fallback (instant two-tab demo)
 */

import { localHandleRequest, subscribeLocalSync } from './localStore.js';

export const GAS_URL_KEY = 'claw_booth_gas_webapp_url_v1';
export const DEFAULT_GAS_WEBAPP_URL =
  'https://script.google.com/macros/s/AKfycbyDqyLI9xhKkEVNllAFwvA3Cx1rqUAuLUfa9X-LjKuptvmB8zFt2A9vRINYqGlGiTXg0A/exec';
export const LOCAL_FORCE_SENTINEL = '__LOCAL__';

export function getGasUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('gas');
    if (fromQuery && /^https?:\/\//i.test(fromQuery)) {
      localStorage.setItem(GAS_URL_KEY, fromQuery.trim());
      return fromQuery.trim();
    }
    if (fromQuery === 'local') {
      localStorage.setItem(GAS_URL_KEY, LOCAL_FORCE_SENTINEL);
      return '';
    }
    const stored = (localStorage.getItem(GAS_URL_KEY) || '').trim();
    if (stored === LOCAL_FORCE_SENTINEL) return '';
    if (stored && /^https?:\/\//i.test(stored)) return stored;
    return DEFAULT_GAS_WEBAPP_URL;
  } catch {
    return DEFAULT_GAS_WEBAPP_URL;
  }
}

class BackendClient {
  constructor() {
    this.mode = 'detecting'; // 'gas' | 'relay' | 'local'
    this.lanOrigin = '';
    this.readyPromise = null;
  }

  async init() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const isLocalHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
      // Only probe local serve.py relay when running on localhost (avoids 404 & delay on GitHub Pages)
      let relayAvailable = false;
      if (isLocalHost && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 750);
          const res = await fetch('/api/health', { signal: ctrl.signal, cache: 'no-store' });
          clearTimeout(timer);
          if (res.ok) {
            const info = await res.json();
            if (info && info.relay === true) {
              relayAvailable = true;
              this.lanOrigin = info.lan_origin || window.location.origin;
            }
          }
        } catch {
          // Local static server without relay API
        }
      }

      const gasUrl = getGasUrl();
      if (gasUrl) {
        this.mode = 'gas';
        return { mode: 'gas', gasUrl, lanOrigin: this.lanOrigin };
      }

      if (relayAvailable) {
        this.mode = 'relay';
        return { mode: 'relay', lanOrigin: this.lanOrigin };
      }

      this.mode = 'local';
      return { mode: 'local' };
    })();
    return this.readyPromise;
  }

  getRecommendedBaseUrl() {
    // Handles both root domains AND GitHub Pages subpaths like https://user.github.io/repo/
    const isLocalHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
    const currentUrl = new URL(window.location.href);
    currentUrl.search = '';
    currentUrl.hash = '';
    let basePath = currentUrl.pathname;
    if (/\/index\.html$/i.test(basePath)) {
      basePath = basePath.slice(0, -'index.html'.length);
    }
    if (!basePath.endsWith('/')) basePath += '/';

    const origin = isLocalHost && this.lanOrigin ? this.lanOrigin : currentUrl.origin;
    return `${origin}${basePath}`;
  }

  getRecommendedOrigin() {
    const isLocalHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
    if (isLocalHost && this.lanOrigin) {
      return this.lanOrigin;
    }
    return window.location.origin;
  }

  subscribeSync(callback) {
    return subscribeLocalSync(callback);
  }

  async requestGet(action, params = {}) {
    await this.init();
    if (this.mode === 'gas') {
      const gasUrl = getGasUrl();
      const url = new URL(gasUrl);
      url.searchParams.set('action', action);
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      });
      const res = await fetch(url.toString(), { method: 'GET', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    if (this.mode === 'relay') {
      const url = new URL('/api/relay', window.location.origin);
      url.searchParams.set('action', action);
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      });
      const res = await fetch(url.toString(), { method: 'GET', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    return localHandleRequest(action, params);
  }

  async requestPost(action, payload = {}) {
    await this.init();
    if (this.mode === 'gas') {
      const gasUrl = getGasUrl();
      // text/plain avoids CORS preflight OPTIONS failure on Google Apps Script Web Apps
      const res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action, ...payload }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    if (this.mode === 'relay') {
      const res = await fetch('/api/relay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }

    return localHandleRequest(action, payload);
  }

  bootstrap(sessionId = '') {
    return this.requestGet('bootstrap', { session_id: sessionId });
  }

  pollState(sessionId = '') {
    return this.requestGet('poll_state', { session_id: sessionId });
  }

  claimVoucher(sessionId, voucherCode, playerName) {
    return this.requestPost('claim_voucher', {
      session_id: sessionId,
      voucher_code: voucherCode,
      player_name: playerName,
    });
  }

  sendControllerInput(sessionId, dpadDir, dropRequested = false) {
    return this.requestPost('controller_input', {
      session_id: sessionId,
      dpad_dir: dpadDir,
      drop_requested: dropRequested,
    });
  }

  resolvePrize(sessionId, dropMeta = {}) {
    return this.requestPost('resolve_prize', {
      session_id: sessionId,
      hit_target: dropMeta.hit_target !== undefined ? Boolean(dropMeta.hit_target) : true,
      target_prize_id: dropMeta.target_prize_id || '',
      drop_nx: dropMeta.drop_nx,
      drop_ny: dropMeta.drop_ny,
    });
  }

  exitSession(sessionId, voucherCode = '') {
    return this.requestPost('exit_session', {
      session_id: sessionId,
      voucher_code: voucherCode,
    });
  }
}

export const backendClient = new BackendClient();
