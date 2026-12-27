/**
 * Mobile Controller (/play/?session=...)
 * - Validates Name + Voucher Code -> locks voucher as active
 * - Immediately opens in Landscape mode (auto-rotates via CSS if phone is upright)
 * - D-Pad ONLY + large DROP button + Exit Game (marks voucher USED)
 * - Queued controller input delivery for reliable cross-network 4G/5G play
 */

import { DEFAULT_CONFIG } from '../config/defaults.js';
import { backendClient } from '../services/backendClient.js';
import { applyTheme, showToast } from '../services/themeEngine.js';
import { AdaptivePoller } from '../services/polling.js';
import { soundFx } from '../services/soundFx.js';
import { enableAutoFullscreen, requestAppFullscreen } from '../services/fullscreen.js';
import { ControllerRealtimeClient } from '../services/realtimeLink.js';
import { FirebaseControllerClient, normalizeRtdbUrl } from '../services/firebaseRealtime.js?v=4';
import { escapeHtml, formatTimer } from '../utils/format.js';

const el = {
  joinView: document.getElementById('joinView'),
  joinLogoSlot: document.getElementById('joinLogoSlot'),
  joinBrandName: document.getElementById('joinBrandName'),
  sessionBanner: document.getElementById('sessionBanner'),
  joinError: document.getElementById('joinError'),
  joinForm: document.getElementById('joinForm'),
  sessionInput: document.getElementById('sessionInput'),
  playerNameInput: document.getElementById('playerNameInput'),
  voucherInput: document.getElementById('voucherInput'),
  joinSubmitBtn: document.getElementById('joinSubmitBtn'),

  controllerView: document.getElementById('controllerView'),
  ctrlLogoImg: document.getElementById('ctrlLogoImg'),
  ctrlPlayerName: document.getElementById('ctrlPlayerName'),
  ctrlVoucherTag: document.getElementById('ctrlVoucherTag'),
  ctrlTimer: document.getElementById('ctrlTimer'),
  exitGameBtn: document.getElementById('exitGameBtn'),
  dpadHousing: document.getElementById('dpadHousing'),
  ctrlDirLabel: document.getElementById('ctrlDirLabel'),
  dropBtn: document.getElementById('dropBtn'),

  ctrlResultOverlay: document.getElementById('ctrlResultOverlay'),
  ctrlResultBadge: document.getElementById('ctrlResultBadge'),
  ctrlResultVisual: document.getElementById('ctrlResultVisual'),
  ctrlResultTitle: document.getElementById('ctrlResultTitle'),
  ctrlResultDesc: document.getElementById('ctrlResultDesc'),
  resultExitBtn: document.getElementById('resultExitBtn'),

  exitedView: document.getElementById('exitedView'),
  usedVoucherLabel: document.getElementById('usedVoucherLabel'),
  backToJoinBtn: document.getElementById('backToJoinBtn'),
};

const STORAGE_ACTIVE_KEY = 'claw_play_active_session_v1';

let state = {
  config: DEFAULT_CONFIG,
  sessionId: '',
  voucherCode: '',
  playerName: '',
  phase: 'JOIN', // JOIN | PLAYING | RESULT | EXITED
  dropSent: false,
  currentDir: 'NONE',
  timerInterval: null,
  startedAt: '',
  durationSec: 45,
};

const DIR_LABELS = { NONE: 'STANDBY', UP: 'MAJU ▲', DOWN: 'MUNDUR ▼', LEFT: 'KIRI ◀', RIGHT: 'KANAN ▶' };

function updateLinkBadge(label, color) {
  if (!state.dropSent && state.currentDir === 'NONE') {
    el.ctrlDirLabel.textContent = label;
    el.ctrlDirLabel.style.color = color;
  }
}

const firebaseCtrl = new FirebaseControllerClient({
  onResult: (data) => {
    showResult({
      result_status: data.won ? 'win' : 'lose',
      result_prize_name: data.prize?.name || '',
      result_prize_image: data.prize?.image_url || '',
      result_prize_tier: data.prize?.value_tier || 0,
    });
  },
  onStatus: (status, rttMs) => {
    if (status === 'connected') {
      updateLinkBadge(rttMs ? `FAST • ${rttMs}ms` : 'FAST LIVE', '#34D399');
    } else if (status === 'error') {
      updateLinkBadge('SYNC MODE', 'var(--primary)');
    }
  },
});

const realtimeClient = new ControllerRealtimeClient({
  onMessage: (msg) => {
    if (msg && msg.type === 'result' && msg.session_id === state.sessionId) {
      showResult({
        result_status: msg.won ? 'win' : 'lose',
        result_prize_name: msg.prize?.name || '',
        result_prize_image: msg.prize?.image_url || '',
        result_prize_tier: msg.prize?.value_tier || 0,
      });
    }
  },
  onStatus: (status, rttMs) => {
    if (firebaseCtrl.isConnected()) return;
    if (status === 'connected') {
      updateLinkBadge(rttMs ? `LIVE • ${rttMs}ms` : 'LIVE P2P', '#34D399');
    } else if (status === 'connecting') {
      updateLinkBadge('CONNECTING...', '#FBBF24');
    } else {
      updateLinkBadge('STEP MODE', 'var(--primary)');
    }
  },
});

function getActiveFastLink() {
  if (firebaseCtrl.isConnected()) return { kind: 'firebase', client: firebaseCtrl };
  if (realtimeClient.isConnected()) return { kind: 'p2p', client: realtimeClient };
  return null;
}

function connectFastLink(sessionId) {
  const rawUrl = state.config?.firebase_rtdb_url || DEFAULT_CONFIG.firebase_rtdb_url || '';
  const rtdbUrl = normalizeRtdbUrl(rawUrl);
  if (rtdbUrl) {
    realtimeClient.close();
    firebaseCtrl.connect(rtdbUrl, sessionId);
  } else {
    firebaseCtrl.close();
    realtimeClient.connect(sessionId);
  }
}

// Serialized input queue for fallback GAS mode when WebRTC is unavailable
let inputBusy = false;
let pendingDir = null;
let pendingDrop = false;

async function flushInputQueue() {
  if (inputBusy || !state.sessionId) return;
  if (!pendingDrop && pendingDir === null) return;

  inputBusy = true;
  const dirToSend = pendingDrop ? 'NONE' : pendingDir;
  const dropToSend = pendingDrop;
  pendingDir = null;
  pendingDrop = false;

  try {
    await backendClient.sendControllerInput(state.sessionId, dirToSend, dropToSend);
    if (dropToSend) {
      poller.triggerNow();
    }
  } catch {
    if (dropToSend) {
      state.dropSent = false;
      setControlsDisabled(false);
      el.dropBtn.classList.remove('pressed');
      showToast('Koneksi terputus, coba tekan DROP lagi.', 'error');
    }
  } finally {
    inputBusy = false;
    if (pendingDrop || pendingDir !== null) {
      flushInputQueue();
    }
  }
}

function applyConfigVisuals(config) {
  state.config = config || DEFAULT_CONFIG;
  applyTheme(state.config);
  const brand = state.config.brand_name || 'NOVA CLAW';
  document.title = `${brand} — Controller`;
  el.joinBrandName.textContent = brand;

  const logo = state.config.assets?.booth_logo || '';
  if (logo) {
    el.joinLogoSlot.innerHTML = `<img src="${escapeHtml(logo)}" alt="${escapeHtml(brand)}" style="max-height:38px;max-width:130px;object-fit:contain;" />`;
    el.ctrlLogoImg.src = logo;
    el.ctrlLogoImg.classList.remove('hidden');
  } else {
    el.joinLogoSlot.innerHTML = `<div class="join-brand-mark">${escapeHtml(brand.slice(0, 1).toUpperCase())}</div>`;
    el.ctrlLogoImg.classList.add('hidden');
  }

  const dpadSkin = state.config.assets?.dpad_skin || '';
  if (dpadSkin) {
    el.dpadHousing.style.backgroundImage = `url("${dpadSkin}")`;
    el.dpadHousing.classList.add('has-skin');
  } else {
    el.dpadHousing.style.backgroundImage = '';
    el.dpadHousing.classList.remove('has-skin');
  }

  const dropSkin = state.config.assets?.drop_btn_skin || '';
  if (dropSkin) {
    el.dropBtn.style.backgroundImage = `url("${dropSkin}")`;
    el.dropBtn.classList.add('has-skin');
  } else {
    el.dropBtn.style.backgroundImage = '';
    el.dropBtn.classList.remove('has-skin');
  }
}

function showError(msg) {
  if (!msg) {
    el.joinError.classList.add('hidden');
    el.joinError.textContent = '';
    return;
  }
  el.joinError.textContent = msg;
  el.joinError.classList.remove('hidden');
}

function saveActiveSession() {
  try {
    sessionStorage.setItem(STORAGE_ACTIVE_KEY, JSON.stringify({
      sessionId: state.sessionId,
      voucherCode: state.voucherCode,
      playerName: state.playerName,
      startedAt: state.startedAt,
      durationSec: state.durationSec,
    }));
  } catch {
    // Ignore storage issues
  }
}

function clearActiveSession() {
  try {
    sessionStorage.removeItem(STORAGE_ACTIVE_KEY);
  } catch {
    // Ignore
  }
}

function stopTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
}

function startTimer(durationSec, startedAtIso) {
  stopTimer();
  const total = Math.max(15, Number(durationSec) || 45);
  const startMs = startedAtIso ? new Date(startedAtIso).getTime() : Date.now();
  const tick = () => {
    const elapsed = Math.max(0, (Date.now() - startMs) / 1000);
    const remain = Math.max(0, total - elapsed);
    el.ctrlTimer.textContent = formatTimer(remain);
    el.ctrlTimer.classList.toggle('urgent', remain <= 10);
  };
  tick();
  state.timerInterval = setInterval(tick, 250);
}

function setPhase(phase) {
  state.phase = phase;
  el.joinView.classList.toggle('hidden', phase !== 'JOIN');
  el.controllerView.classList.toggle('hidden', phase !== 'PLAYING' && phase !== 'RESULT');
  el.ctrlResultOverlay.classList.toggle('hidden', phase !== 'RESULT');
  el.exitedView.classList.toggle('hidden', phase !== 'EXITED');
}

function setControlsDisabled(disabled) {
  el.dropBtn.disabled = disabled;
  document.querySelectorAll('.dpad-btn').forEach((btn) => {
    btn.disabled = disabled;
  });
}

let holdBeatTimer = null;

function stopHoldBeat() {
  if (holdBeatTimer) {
    clearInterval(holdBeatTimer);
    holdBeatTimer = null;
  }
}

function sendDirection(dir) {
  if (state.phase !== 'PLAYING' || state.dropSent) return;
  const clean = String(dir || 'NONE').toUpperCase();

  // Release button: stop hold repeat locally. NEVER send 'NONE' (prevents overwriting quick taps!)
  if (clean === 'NONE') {
    stopHoldBeat();
    state.currentDir = 'NONE';
    const fast = getActiveFastLink();
    if (fast) {
      const rtt = fast.client.rttMs;
      const prefix = fast.kind === 'firebase' ? 'FAST' : 'LIVE';
      el.ctrlDirLabel.textContent = rtt ? `${prefix} • ${rtt}ms` : `${prefix} ON`;
      el.ctrlDirLabel.style.color = '#34D399';
    } else {
      el.ctrlDirLabel.textContent = 'STEP MODE';
      el.ctrlDirLabel.style.color = 'var(--primary)';
    }
    document.querySelectorAll('.dpad-btn').forEach((btn) => btn.classList.remove('active'));
    return;
  }

  if (clean === state.currentDir) return;
  state.currentDir = clean;
  stopHoldBeat();

  el.ctrlDirLabel.textContent = DIR_LABELS[clean] || 'STEP';
  el.ctrlDirLabel.style.color = 'var(--primary)';
  document.querySelectorAll('.dpad-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dir === clean);
  });

  navigator.vibrate?.(12);

  const emitOneStep = () => {
    const fast = getActiveFastLink();
    if (fast) {
      fast.client.sendStep ? fast.client.sendStep(clean, false) : fast.client.sendControl(clean, false);
      return true;
    }
    pendingDir = clean;
    flushInputQueue();
    return false;
  };

  // 1) Fire crisp single step immediately on press
  const usedFast = emitOneStep();

  // 2) If user keeps holding button, repeat gentle step smoothly (faster on Firebase/WebRTC, slower on GAS)
  const repeatMs = usedFast ? 190 : 650;
  holdBeatTimer = setInterval(() => {
    if (state.phase === 'PLAYING' && !state.dropSent && state.currentDir === clean) {
      emitOneStep();
    } else {
      stopHoldBeat();
    }
  }, repeatMs);
}

function triggerDrop() {
  if (state.phase !== 'PLAYING' || state.dropSent) return;
  stopHoldBeat();
  state.dropSent = true;
  state.currentDir = 'NONE';
  el.ctrlDirLabel.textContent = 'DROP!';
  el.ctrlDirLabel.style.color = 'var(--accent)';
  el.dropBtn.classList.add('pressed');
  setControlsDisabled(true);
  navigator.vibrate?.([40, 30, 60]);
  soundFx.unlock();
  soundFx.drop();

  // Send DROP instantly over Firebase RTDB / WebRTC AND record durably in GAS/Sheets as backup
  const fast = getActiveFastLink();
  if (fast) fast.client.sendControl('NONE', true);
  pendingDir = 'NONE';
  pendingDrop = true;
  showToast('Capit diturunkan! Lihat layar booth...', 'success');
  flushInputQueue();
}

function showResult(session) {
  if (state.phase === 'RESULT' || state.phase === 'EXITED') return;
  stopTimer();
  setPhase('RESULT');
  const won = session.result_status === 'win';
  el.ctrlResultBadge.textContent = won ? 'SELAMAT • MENANG!' : 'BELUM BERUNTUNG';
  el.ctrlResultBadge.className = `badge ${won ? 'unused' : 'active'}`;

  if (won) {
    el.ctrlResultTitle.textContent = session.result_prize_name || 'Hadiah';
    el.ctrlResultDesc.textContent = state.config.win_message || 'Tunjukkan layar ini ke kru booth untuk klaim hadiah.';
    el.ctrlResultVisual.innerHTML = session.result_prize_image
      ? `<img src="${escapeHtml(session.result_prize_image)}" alt="" />`
      : '<span style="font-size:2.6rem;">🏆</span>';
  } else {
    el.ctrlResultTitle.textContent = 'Hampir Dapat!';
    el.ctrlResultDesc.textContent = state.config.lose_message || 'Terima kasih sudah bermain!';
    el.ctrlResultVisual.innerHTML = '<span style="font-size:2.5rem;">✨</span>';
  }
}

async function handleExitGame() {
  stopHoldBeat();
  stopTimer();
  const code = state.voucherCode;
  const sid = state.sessionId;
  el.exitGameBtn.disabled = true;
  el.resultExitBtn.disabled = true;
  try {
    await backendClient.exitSession(sid, code);
  } catch {
    // Still lock local view
  }
  firebaseCtrl.close();
  realtimeClient.close();
  clearActiveSession();
  el.usedVoucherLabel.textContent = code || '—';
  setPhase('EXITED');
  el.exitGameBtn.disabled = false;
  el.resultExitBtn.disabled = false;
  poller.stop();
}

async function pollSession() {
  if (state.phase !== 'PLAYING' && state.phase !== 'RESULT') return;
  try {
    const res = await backendClient.pollState(state.sessionId);
    if (!res || !res.ok) return;
    const s = res.session;
    if (!s) return;
    if (s.state === 'RESULT') {
      showResult(s);
    } else if (s.state === 'EXITED' || (res.current_session_id && res.current_session_id !== state.sessionId && s.state === 'IDLE')) {
      clearActiveSession();
      stopTimer();
      el.usedVoucherLabel.textContent = state.voucherCode || '—';
      setPhase('EXITED');
      poller.stop();
    }
  } catch {
    // Ignore transient network hiccups
  }
}

const poller = new AdaptivePoller(
  pollSession,
  () => (state.dropSent ? 400 : 1200)
);

function bindDpadControls() {
  const buttons = document.querySelectorAll('.dpad-btn');
  buttons.forEach((btn) => {
    const dir = btn.dataset.dir;
    const onDown = (e) => {
      e.preventDefault();
      soundFx.unlock();
      sendDirection(dir);
    };
    const onUp = (e) => {
      e.preventDefault();
      if (state.currentDir === dir) sendDirection('NONE');
    };
    // Use touch events directly on mobile + mouse events on desktop (zero pointer-capture drops!)
    btn.addEventListener('touchstart', onDown, { passive: false });
    btn.addEventListener('touchend', onUp, { passive: false });
    btn.addEventListener('touchcancel', onUp, { passive: false });
    btn.addEventListener('mousedown', (e) => {
      if (e.button === 0) onDown(e);
    });
    btn.addEventListener('mouseup', onUp);
    btn.addEventListener('mouseleave', () => {
      if (state.currentDir === dir) sendDirection('NONE');
    });
  });

  window.addEventListener('keydown', (e) => {
    if (state.phase !== 'PLAYING' || state.dropSent) return;
    const map = { ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', w: 'UP', s: 'DOWN', a: 'LEFT', d: 'RIGHT' };
    if (map[e.key]) {
      e.preventDefault();
      sendDirection(map[e.key]);
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      triggerDrop();
    }
  });
  window.addEventListener('keyup', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(e.key)) {
      sendDirection('NONE');
    }
  });

  const onDrop = (e) => {
    e.preventDefault();
    triggerDrop();
  };
  el.dropBtn.addEventListener('touchstart', onDrop, { passive: false });
  el.dropBtn.addEventListener('mousedown', (e) => {
    if (e.button === 0) onDrop(e);
  });
}

el.joinSubmitBtn.addEventListener('click', () => {
  // Trusted click gesture on Chrome Android immediately locks true fullscreen
  requestAppFullscreen();
});

el.joinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  requestAppFullscreen();
  const sessionId = el.sessionInput.value.trim().toUpperCase();
  const playerName = el.playerNameInput.value.trim();
  const voucherCode = el.voucherInput.value.trim().toUpperCase();

  if (!sessionId || !playerName || !voucherCode) {
    showError('Lengkapi ID sesi, nama, dan kode voucher.');
    return;
  }

  el.joinSubmitBtn.disabled = true;
  el.joinSubmitBtn.textContent = 'Memvalidasi...';

  try {
    const res = await backendClient.claimVoucher(sessionId, voucherCode, playerName);
    if (!res || !res.ok) {
      showError((res && res.error) || 'Gagal memvalidasi voucher.');
      return;
    }

    if (res.config) applyConfigVisuals(res.config);
    state.sessionId = sessionId;
    state.voucherCode = voucherCode;
    state.playerName = playerName;
    state.startedAt = res.session?.started_at || new Date().toISOString();
    state.durationSec = res.session?.duration_sec || state.config.gameplay?.session_duration_sec || 45;
    state.dropSent = false;
    state.currentDir = 'NONE';
    saveActiveSession();

    el.ctrlPlayerName.textContent = playerName;
    el.ctrlVoucherTag.textContent = voucherCode;
    el.dropBtn.classList.remove('pressed');
    setControlsDisabled(false);
    setPhase('PLAYING');
    startTimer(state.durationSec, state.startedAt);
    soundFx.unlock();
    soundFx.pair();
    connectFastLink(sessionId);
    poller.start(false);

    // Opportunistic fullscreen & landscape lock (never blocks user if unsupported)
    requestAppFullscreen();
    try {
      screen.orientation?.lock?.('landscape').catch(() => {});
    } catch {}
  } catch {
    showError('Gagal menghubungi server. Periksa koneksi internet Anda.');
  } finally {
    el.joinSubmitBtn.disabled = false;
    el.joinSubmitBtn.textContent = 'Mulai Bermain';
  }
});

el.exitGameBtn.addEventListener('click', handleExitGame);
el.resultExitBtn.addEventListener('click', handleExitGame);
el.backToJoinBtn.addEventListener('click', async () => {
  state.dropSent = false;
  state.voucherCode = '';
  el.voucherInput.value = '';
  showError('');
  setPhase('JOIN');
  try {
    const boot = await backendClient.bootstrap('');
    if (boot?.current_session_id) {
      el.sessionInput.value = boot.current_session_id;
    }
  } catch {}
});

document.addEventListener('touchmove', (e) => {
  if (state.phase === 'PLAYING') e.preventDefault();
}, { passive: false });

(async function init() {
  enableAutoFullscreen();
  bindDpadControls();
  await backendClient.init();

  const params = new URLSearchParams(window.location.search);
  const urlSession = (params.get('session') || '').trim().toUpperCase();

  try {
    const boot = await backendClient.bootstrap(urlSession);
    if (boot?.ok) {
      applyConfigVisuals(boot.config || DEFAULT_CONFIG);
      if (urlSession) {
        el.sessionInput.value = urlSession;
        el.sessionBanner.innerHTML = `Terhubung ke sesi booth <strong class="mono">${escapeHtml(urlSession)}</strong>. Isi nama &amp; kode voucher untuk mulai.`;
      } else if (boot.current_session_id) {
        el.sessionInput.value = boot.current_session_id;
        el.sessionBanner.textContent = 'ID sesi aktif booth terdeteksi otomatis. Anda juga bisa mengubahnya manual jika perlu.';
      }
    }
  } catch {
    if (urlSession) el.sessionInput.value = urlSession;
  }

  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_ACTIVE_KEY) || 'null');
    if (saved && saved.sessionId && saved.voucherCode && (!urlSession || urlSession === saved.sessionId)) {
      const check = await backendClient.bootstrap(saved.sessionId);
      if (check?.session && (check.session.state === 'PLAYING' || check.session.state === 'RESULT') && check.session.voucher_code === saved.voucherCode) {
        state.sessionId = saved.sessionId;
        state.voucherCode = saved.voucherCode;
        state.playerName = saved.playerName;
        state.startedAt = check.session.started_at || saved.startedAt;
        state.durationSec = check.session.duration_sec || saved.durationSec;
        el.ctrlPlayerName.textContent = saved.playerName;
        el.ctrlVoucherTag.textContent = saved.voucherCode;
        if (check.session.state === 'RESULT') {
          showResult(check.session);
        } else {
          setPhase('PLAYING');
          startTimer(state.durationSec, state.startedAt);
          connectFastLink(saved.sessionId);
        }
        poller.start(false);
      } else {
        clearActiveSession();
      }
    }
  } catch {}
})();
