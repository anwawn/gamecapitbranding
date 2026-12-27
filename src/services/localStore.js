/**
 * Pure client-side GAS-compatible database fallback (localStorage + BroadcastChannel).
 * Used automatically when no GAS Web App URL and no local Python relay server are active.
 */

import { DEFAULT_CONFIG, DEFAULT_PRIZES, DEFAULT_DEMO_VOUCHERS } from '../config/defaults.js';
import { deepClone, generateSessionId, getTodayWIB } from '../utils/format.js';
import { rollWeightedPrize } from '../utils/winRate.js';

const DB_KEY = 'claw_booth_local_db_v1';
const PIN_KEY = 'claw_booth_local_admin_pin_v1';
const CHANNEL_NAME = 'claw_booth_sync_channel_v1';

let channel = null;
function getChannel() {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME);
  }
  return channel;
}

export function subscribeLocalSync(callback) {
  const ch = getChannel();
  if (ch) {
    const handler = (evt) => callback(evt.data);
    ch.addEventListener('message', handler);
    return () => ch.removeEventListener('message', handler);
  }
  const onStorage = (evt) => {
    if (evt.key === DB_KEY) callback({ type: 'db_updated' });
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

function broadcast(type = 'db_updated', payload = {}) {
  try {
    getChannel()?.postMessage({ type, payload, ts: Date.now() });
  } catch {
    // Ignore channel errors
  }
}

function createInitialDb() {
  const today = getTodayWIB();
  const prizes = deepClone(DEFAULT_PRIZES).map((p) => ({
    ...p,
    last_reset_date: today,
  }));
  const sessionId = generateSessionId();
  return {
    config: deepClone(DEFAULT_CONFIG),
    prizes,
    vouchers: deepClone(DEFAULT_DEMO_VOUCHERS),
    current_session_id: sessionId,
    sessions: {
      [sessionId]: createEmptySession(sessionId),
    },
    logs: [],
    daily_meta: {
      date: today,
      wins_today: 0,
      last_win_ts: 0,
    },
  };
}

function createEmptySession(sessionId) {
  return {
    session_id: sessionId,
    state: 'IDLE',
    dpad_dir: 'NONE',
    drop_requested: false,
    voucher_code: '',
    player_name: '',
    started_at: '',
    duration_sec: 45,
    result_status: '',
    result_prize_id: '',
    result_prize_name: '',
    result_prize_image: '',
    result_prize_tier: 0,
    result_reason: '',
    updated_at: new Date().toISOString(),
  };
}

function loadDb() {
  try {
    const raw = localStorage.getItem(DB_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      resetDailyIfNeeded(parsed);
      return parsed;
    }
  } catch {
    // Corrupt data fallback
  }
  const db = createInitialDb();
  saveDb(db, false);
  return db;
}

function saveDb(db, emit = true) {
  try {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
  } catch (err) {
    console.warn('localStorage quota warning:', err);
  }
  if (emit) broadcast('db_updated');
}

function appendLog(db, sessionId, event, voucherCode = '', playerName = '', detail = {}) {
  db.logs.unshift({
    timestamp: new Date().toISOString(),
    session_id: sessionId || '',
    event,
    voucher_code: voucherCode || '',
    player_name: playerName || '',
    detail_json: typeof detail === 'string' ? detail : JSON.stringify(detail),
  });
  if (db.logs.length > 300) db.logs.length = 300;
}

function resetDailyIfNeeded(db) {
  const today = getTodayWIB();
  let changed = false;
  if (!db.daily_meta || db.daily_meta.date !== today) {
    db.daily_meta = { date: today, wins_today: 0, last_win_ts: 0 };
    changed = true;
  }
  for (const p of db.prizes || []) {
    if (p.last_reset_date !== today) {
      p.remaining_today = Number(p.daily_stock) || 0;
      p.last_reset_date = today;
      changed = true;
    }
  }
  if (changed) saveDb(db, false);
}

function getOrCreateSession(db, sessionId) {
  const id = String(sessionId || db.current_session_id || generateSessionId()).trim().toUpperCase();
  if (!db.sessions[id]) {
    db.sessions[id] = createEmptySession(id);
  }
  return db.sessions[id];
}

function publicPrizes(prizes) {
  return (prizes || [])
    .filter((p) => p.active === true || p.active === 'true')
    .map((p) => ({
      prize_id: p.prize_id,
      name: p.name,
      image_url: p.image_url || '',
      value_tier: Number(p.value_tier) || 1,
      daily_stock: Number(p.daily_stock) || 0,
      remaining_today: Number(p.remaining_today) || 0,
      active: true,
    }));
}

export function localGetPin() {
  return localStorage.getItem(PIN_KEY) || '2026';
}

export function localSetPin(pin) {
  localStorage.setItem(PIN_KEY, String(pin || '2026').trim());
}

export function localHandleRequest(action, payload = {}) {
  const db = loadDb();

  switch (action) {
    case 'bootstrap': {
      const requestedId = payload.session_id ? String(payload.session_id).trim().toUpperCase() : '';
      const activeId = requestedId || db.current_session_id;
      const session = getOrCreateSession(db, activeId);
      return {
        ok: true,
        mode: 'local',
        current_session_id: db.current_session_id,
        config: db.config,
        prizes: publicPrizes(db.prizes),
        session,
        server_time: new Date().toISOString(),
      };
    }

    case 'poll_state': {
      const requestedId = payload.session_id ? String(payload.session_id).trim().toUpperCase() : '';
      const activeId = requestedId || db.current_session_id;
      const session = getOrCreateSession(db, activeId);
      return {
        ok: true,
        mode: 'local',
        current_session_id: db.current_session_id,
        session,
        server_time: new Date().toISOString(),
      };
    }

    case 'create_new_session': {
      const newId = generateSessionId();
      db.current_session_id = newId;
      db.sessions[newId] = createEmptySession(newId);
      saveDb(db);
      return { ok: true, session_id: newId, session: db.sessions[newId] };
    }

    case 'claim_voucher': {
      const sessionId = String(payload.session_id || '').trim().toUpperCase();
      const voucherCode = String(payload.voucher_code || '').trim().toUpperCase();
      const playerName = String(payload.player_name || '').trim().slice(0, 40);

      if (!sessionId) return { ok: false, error: 'Session ID tidak ditemukan. Scan ulang QR di booth.' };
      if (!playerName) return { ok: false, error: 'Nama pemain wajib diisi.' };
      if (!voucherCode) return { ok: false, error: 'Kode voucher/tiket wajib diisi.' };

      const voucher = db.vouchers.find((v) => String(v.code).toUpperCase() === voucherCode);
      if (!voucher) {
        appendLog(db, sessionId, 'voucher_rejected', voucherCode, playerName, { reason: 'not_found' });
        saveDb(db, false);
        return { ok: false, error: 'Kode voucher tidak ditemukan. Periksa kembali kode Anda.' };
      }
      if (voucher.status === 'used') {
        appendLog(db, sessionId, 'voucher_rejected', voucherCode, playerName, { reason: 'already_used' });
        saveDb(db, false);
        return { ok: false, error: 'Voucher ini sudah pernah digunakan.' };
      }
      if (voucher.status === 'disabled') {
        return { ok: false, error: 'Voucher ini sedang dinonaktifkan oleh admin.' };
      }
      if (voucher.status === 'active' && voucher.session_id !== sessionId) {
        return { ok: false, error: `Voucher sedang aktif di sesi lain (${voucher.session_id}).` };
      }

      const session = getOrCreateSession(db, sessionId);
      if (session.state === 'PLAYING' && session.voucher_code && session.voucher_code !== voucherCode) {
        return { ok: false, error: 'Mesin sedang dimainkan peserta lain. Mohon tunggu sebentar.' };
      }

      const nowIso = new Date().toISOString();
      voucher.status = 'active';
      voucher.session_id = sessionId;
      voucher.player_name = playerName;
      voucher.claimed_at = voucher.claimed_at || nowIso;

      session.state = 'PLAYING';
      session.dpad_dir = 'NONE';
      session.drop_requested = false;
      session.voucher_code = voucherCode;
      session.player_name = playerName;
      session.started_at = nowIso;
      session.duration_sec = Math.max(15, Number(db.config?.gameplay?.session_duration_sec || 45));
      session.result_status = '';
      session.result_prize_id = '';
      session.result_prize_name = '';
      session.result_prize_image = '';
      session.result_prize_tier = 0;
      session.result_reason = '';
      session.updated_at = nowIso;

      db.current_session_id = sessionId;
      appendLog(db, sessionId, 'claim_voucher', voucherCode, playerName, { state: 'PLAYING' });
      saveDb(db);
      return { ok: true, session, config: db.config };
    }

    case 'controller_input': {
      const sessionId = String(payload.session_id || '').trim().toUpperCase();
      const session = db.sessions[sessionId];
      if (!session || session.state !== 'PLAYING') {
        return { ok: false, error: 'Sesi tidak sedang aktif.' };
      }
      const allowed = ['NONE', 'UP', 'DOWN', 'LEFT', 'RIGHT'];
      const dir = String(payload.dpad_dir || 'NONE').toUpperCase();
      session.dpad_dir = allowed.includes(dir) ? dir : 'NONE';
      if (payload.drop_requested === true) {
        session.drop_requested = true;
        session.dpad_dir = 'NONE';
      }
      session.updated_at = new Date().toISOString();
      saveDb(db);
      return { ok: true, session };
    }

    case 'resolve_prize': {
      const sessionId = String(payload.session_id || '').trim().toUpperCase();
      const session = db.sessions[sessionId];
      if (!session) return { ok: false, error: 'Sesi tidak ditemukan.' };
      if (session.state === 'RESULT') {
        return {
          ok: true,
          already_resolved: true,
          session,
          won: session.result_status === 'win',
          prize: session.result_status === 'win'
            ? {
                prize_id: session.result_prize_id,
                name: session.result_prize_name,
                image_url: session.result_prize_image,
                value_tier: session.result_prize_tier,
              }
            : null,
        };
      }

      const hitTarget = payload.hit_target === undefined ? true : Boolean(payload.hit_target && payload.hit_target !== 'false');
      const rollResult = hitTarget
        ? rollWeightedPrize(db.prizes, db.config.gameplay || {}, {
            winsToday: db.daily_meta?.wins_today || 0,
            lastWinTimestamp: db.daily_meta?.last_win_ts || 0,
          })
        : {
            won: false,
            prize: null,
            reason: 'missed_target',
            roll: null,
          };

      const nowIso = new Date().toISOString();
      session.state = 'RESULT';
      session.dpad_dir = 'NONE';
      session.drop_requested = false;
      session.result_status = rollResult.won ? 'win' : 'lose';
      session.result_reason = rollResult.reason;
      session.updated_at = nowIso;

      if (rollResult.won && rollResult.prize) {
        const target = db.prizes.find((p) => p.prize_id === rollResult.prize.prize_id);
        if (target && target.remaining_today > 0) {
          target.remaining_today = Math.max(0, Number(target.remaining_today) - 1);
        }
        db.daily_meta.wins_today = (db.daily_meta.wins_today || 0) + 1;
        db.daily_meta.last_win_ts = Date.now();
        session.result_prize_id = rollResult.prize.prize_id;
        session.result_prize_name = rollResult.prize.name;
        session.result_prize_image = rollResult.prize.image_url || '';
        session.result_prize_tier = rollResult.prize.value_tier || 1;
      } else {
        session.result_prize_id = '';
        session.result_prize_name = '';
        session.result_prize_image = '';
        session.result_prize_tier = 0;
      }

      appendLog(db, sessionId, 'resolve_prize', session.voucher_code, session.player_name, rollResult);
      saveDb(db);
      return {
        ok: true,
        won: rollResult.won,
        prize: rollResult.prize,
        reason: rollResult.reason,
        session,
      };
    }

    case 'exit_session': {
      const sessionId = String(payload.session_id || db.current_session_id || '').trim().toUpperCase();
      const voucherCode = String(payload.voucher_code || '').trim().toUpperCase();
      const session = db.sessions[sessionId];
      const codeToClose = voucherCode || (session ? session.voucher_code : '');
      const playerName = session ? session.player_name : '';

      if (codeToClose) {
        const voucher = db.vouchers.find((v) => String(v.code).toUpperCase() === codeToClose);
        if (voucher && voucher.status !== 'disabled') {
          voucher.status = 'used';
          voucher.used_at = new Date().toISOString();
        }
      }

      if (session) {
        session.state = 'EXITED';
        session.dpad_dir = 'NONE';
        session.drop_requested = false;
        session.updated_at = new Date().toISOString();
      }

      const nextId = generateSessionId();
      db.current_session_id = nextId;
      db.sessions[nextId] = createEmptySession(nextId);

      appendLog(db, sessionId, 'exit_session', codeToClose, playerName, { next_session_id: nextId });
      saveDb(db);
      return { ok: true, voucher_status: codeToClose ? 'used' : '', next_session_id: nextId };
    }

    /* ---------------- Admin Actions ---------------- */
    case 'admin_verify_pin': {
      const ok = String(payload.pin || '').trim() === localGetPin();
      if (!ok) return { ok: false, error: 'PIN akses salah.' };
      return {
        ok: true,
        data: {
          config: db.config,
          prizes: db.prizes,
          vouchers: db.vouchers,
          sessions: db.sessions,
          current_session_id: db.current_session_id,
          logs: db.logs,
          daily_meta: db.daily_meta,
        },
      };
    }

    case 'admin_save_config': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      db.config = { ...db.config, ...payload.config };
      appendLog(db, '', 'admin_save_config', '', 'ADMIN', { preset_id: db.config.preset_id });
      saveDb(db);
      return { ok: true, config: db.config };
    }

    case 'admin_upsert_prizes': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      const today = getTodayWIB();
      db.prizes = (Array.isArray(payload.prizes) ? payload.prizes : []).map((p) => ({
        prize_id: String(p.prize_id || `PRZ-${Math.floor(Math.random() * 9000 + 1000)}`).trim(),
        name: String(p.name || 'Hadiah').trim(),
        image_url: String(p.image_url || ''),
        value_tier: Math.max(1, Math.min(5, Number(p.value_tier) || 1)),
        daily_stock: Math.max(0, Number(p.daily_stock) || 0),
        remaining_today: Math.max(0, Number(p.remaining_today) || 0),
        base_weight: Math.max(0, Number(p.base_weight) || 0),
        active: Boolean(p.active),
        last_reset_date: p.last_reset_date || today,
      }));
      appendLog(db, '', 'admin_upsert_prizes', '', 'ADMIN', { count: db.prizes.length });
      saveDb(db);
      return { ok: true, prizes: db.prizes };
    }

    case 'admin_reset_daily_stock': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      const today = getTodayWIB();
      for (const p of db.prizes) {
        p.remaining_today = Number(p.daily_stock) || 0;
        p.last_reset_date = today;
      }
      db.daily_meta = { date: today, wins_today: 0, last_win_ts: 0 };
      appendLog(db, '', 'admin_reset_daily_stock', '', 'ADMIN', { date: today });
      saveDb(db);
      return { ok: true, prizes: db.prizes, daily_meta: db.daily_meta };
    }

    case 'admin_manage_vouchers': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      const op = payload.operation;
      const body = payload.payload || {};

      if (op === 'add_many') {
        const list = Array.isArray(body.vouchers) ? body.vouchers : [];
        let added = 0;
        let skipped = 0;
        for (const item of list) {
          const code = String(item.code || '').trim().toUpperCase();
          if (!code) continue;
          if (db.vouchers.some((v) => String(v.code).toUpperCase() === code)) {
            skipped++;
            continue;
          }
          db.vouchers.unshift({
            code,
            status: ['unused', 'active', 'used', 'disabled'].includes(item.status) ? item.status : 'unused',
            session_id: item.session_id || '',
            player_name: item.player_name || '',
            claimed_at: item.claimed_at || '',
            used_at: item.used_at || '',
            notes: item.notes || '',
          });
          added++;
        }
        appendLog(db, '', 'voucher_add_many', '', 'ADMIN', { added, skipped });
        saveDb(db);
        return { ok: true, added, skipped, vouchers: db.vouchers };
      }

      if (op === 'set_status') {
        const code = String(body.code || '').trim().toUpperCase();
        const status = body.status;
        const v = db.vouchers.find((item) => String(item.code).toUpperCase() === code);
        if (!v) return { ok: false, error: 'Voucher tidak ditemukan.' };
        v.status = status;
        if (status === 'unused') {
          v.session_id = '';
          v.player_name = '';
          v.claimed_at = '';
          v.used_at = '';
        }
        if (status === 'used' && !v.used_at) v.used_at = new Date().toISOString();
        appendLog(db, '', 'voucher_set_status', code, 'ADMIN', { status });
        saveDb(db);
        return { ok: true, vouchers: db.vouchers };
      }

      if (op === 'delete') {
        const code = String(body.code || '').trim().toUpperCase();
        db.vouchers = db.vouchers.filter((item) => String(item.code).toUpperCase() !== code);
        appendLog(db, '', 'voucher_delete', code, 'ADMIN', {});
        saveDb(db);
        return { ok: true, vouchers: db.vouchers };
      }

      return { ok: false, error: 'Operasi voucher tidak dikenal.' };
    }

    case 'admin_reset_session': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      const oldId = db.current_session_id;
      const old = db.sessions[oldId];
      if (old && old.voucher_code) {
        const v = db.vouchers.find((item) => item.code === old.voucher_code);
        if (v && v.status === 'active') {
          v.status = 'used';
          v.used_at = new Date().toISOString();
        }
      }
      const nextId = generateSessionId();
      db.current_session_id = nextId;
      db.sessions[nextId] = createEmptySession(nextId);
      appendLog(db, oldId, 'admin_reset_session', '', 'ADMIN', { next_session_id: nextId });
      saveDb(db);
      return { ok: true, current_session_id: nextId, sessions: db.sessions, vouchers: db.vouchers };
    }

    case 'admin_clear_logs': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      db.logs = [];
      saveDb(db);
      return { ok: true, logs: [] };
    }

    case 'admin_import_all': {
      if (String(payload.pin || '').trim() !== localGetPin()) {
        return { ok: false, error: 'PIN tidak valid.' };
      }
      const bundle = payload.bundle || {};
      if (bundle.config) db.config = { ...DEFAULT_CONFIG, ...bundle.config };
      if (Array.isArray(bundle.prizes)) db.prizes = bundle.prizes;
      if (Array.isArray(bundle.vouchers)) db.vouchers = bundle.vouchers;
      appendLog(db, '', 'admin_import_all', '', 'ADMIN', {});
      saveDb(db);
      return { ok: true, config: db.config, prizes: db.prizes, vouchers: db.vouchers };
    }

    default:
      return { ok: false, error: `Unknown action: ${action}` };
  }
}
