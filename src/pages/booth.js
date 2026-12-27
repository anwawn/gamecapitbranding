/**
 * Booth Display Page (/)
 * Pure fullscreen portrait kiosk display.
 * - IDLE: live claw animation + sleek always-visible QR dock (Android TV / non-touch ready)
 * - PLAYING: minimal floating player + timer HUD
 * - RESULT: fullscreen prize/near-miss overlay
 */

import { DEFAULT_CONFIG } from '../config/defaults.js';
import { backendClient } from '../services/backendClient.js';
import { applyTheme } from '../services/themeEngine.js';
import { AdaptivePoller } from '../services/polling.js';
import { soundFx } from '../services/soundFx.js';
import { enableAutoFullscreen, requestAppFullscreen } from '../services/fullscreen.js';
import { BoothRealtimeHost } from '../services/realtimeLink.js';
import { FirebaseBoothStream, normalizeRtdbUrl } from '../services/firebaseRealtime.js?v=4';
import { ClawCanvasEngine } from '../components/clawCanvas.js?v=4';
import { renderQRSvg } from '../utils/qrcode.js';
import { escapeHtml, formatTimer, tierColor } from '../utils/format.js';

const el = {
  fsActivateBtn: document.getElementById('fsActivateBtn'),
  brandLogoSlot: document.getElementById('brandLogoSlot'),
  brandName: document.getElementById('brandName'),
  brandTagline: document.getElementById('brandTagline'),
  canvas: document.getElementById('clawCanvas'),
  cabinetFrameImg: document.getElementById('cabinetFrameImg'),

  idleQrDock: document.getElementById('idleQrDock'),
  idleCtaText: document.getElementById('idleCtaText'),
  qrBox: document.getElementById('qrBox'),
  sessionIdChip: document.getElementById('sessionIdChip'),

  playingHud: document.getElementById('playingHud'),
  activePlayerName: document.getElementById('activePlayerName'),
  activeDirLabel: document.getElementById('activeDirLabel'),
  timerDisplay: document.getElementById('timerDisplay'),

  resultOverlay: document.getElementById('resultOverlay'),
  resultCard: document.getElementById('resultCard'),
  resultBadge: document.getElementById('resultBadge'),
  resultPrizeVisual: document.getElementById('resultPrizeVisual'),
  resultPlayerName: document.getElementById('resultPlayerName'),
  resultTitle: document.getElementById('resultTitle'),
  resultMessage: document.getElementById('resultMessage'),
  resultCountdownText: document.getElementById('resultCountdownText'),
};

let appState = {
  config: DEFAULT_CONFIG,
  prizes: [],
  sessionId: '',
  session: null,
  uiState: 'IDLE', // IDLE | PLAYING | SEQUENCE | RESULT
  timerInterval: null,
  resultResetInterval: null,
  lastRenderedQrUrl: '',
  lastConfigSig: '',
  dropTriggeredForSession: '',
  lastP2pInputAt: 0,
  lastGasInputStamp: '',
};

const DIR_LABELS = { NONE: 'STANDBY', UP: 'MAJU ▲', DOWN: 'MUNDUR ▼', LEFT: 'KIRI ◀', RIGHT: 'KANAN ▶' };

function handleLiveControl(msg) {
  if (!msg || appState.uiState !== 'PLAYING') return;
  appState.lastP2pInputAt = Date.now();
  const dir = String(msg.dir ?? msg.dpad_dir ?? 'NONE').toUpperCase();
  const isDrop = msg.drop === true || msg.drop_requested === true || msg.mode === 'drop';
  if (isDrop && appState.dropTriggeredForSession !== appState.sessionId) {
    el.activeDirLabel.textContent = 'DROP!';
    engine.setDpadDirection('NONE');
    triggerDropSequence();
    return;
  }
  if (dir !== 'NONE') {
    el.activeDirLabel.textContent = DIR_LABELS[dir] || 'STEP';
    // Every command is a fine, gentle bounded step (~40% of a capsule width) — zero runaway & zero dropped taps!
    engine.nudgeStep(dir, 0.048, 0.042);
    return;
  }
  el.activeDirLabel.textContent = 'STANDBY';
  engine.setDpadDirection('NONE');
}

const firebaseStream = new FirebaseBoothStream({
  onControl: (data) => handleLiveControl(data),
  onStatus: () => {},
});

const realtimeHost = new BoothRealtimeHost({
  onControl: (msg) => {
    if (!msg || String(msg.session_id || '').toUpperCase() !== appState.sessionId) return;
    if (firebaseStream.isConnected()) return;
    handleLiveControl(msg);
  },
  onStatus: () => {},
});

function isAnyFastLinkActive() {
  return firebaseStream.isConnected() || realtimeHost.isConnected();
}

function openLiveStreams(sessionId) {
  const rawUrl = appState.config?.firebase_rtdb_url || DEFAULT_CONFIG.firebase_rtdb_url || '';
  const rtdbUrl = normalizeRtdbUrl(rawUrl);
  if (rtdbUrl) {
    firebaseStream.open(rtdbUrl, sessionId);
    realtimeHost.close();
  } else {
    firebaseStream.close();
    realtimeHost.openForSession(sessionId);
  }
}

const engine = new ClawCanvasEngine(el.canvas, {
  onResolveNeeded: async (dropMeta = {}) => {
    if (!appState.sessionId) return { won: false, prize: null };
    try {
      const res = await backendClient.resolvePrize(appState.sessionId, dropMeta);
      return {
        won: Boolean(res && res.won),
        prize: res && res.prize ? res.prize : null,
        reason: res && res.reason ? res.reason : '',
      };
    } catch {
      return { won: false, prize: null };
    }
  },
  onSequenceDone: (res) => {
    showResultScreen(res);
  },
  onSound: (kind) => {
    if (kind === 'move') soundFx.moveTick();
    if (kind === 'drop') soundFx.drop();
    if (kind === 'clamp') soundFx.clamp();
    if (kind === 'win') soundFx.win();
    if (kind === 'slip') soundFx.slip();
  },
});

function updateBrandUI(config, prizes) {
  const sig = JSON.stringify({ config, prizes });
  if (sig === appState.lastConfigSig) return;
  appState.lastConfigSig = sig;

  appState.config = config || DEFAULT_CONFIG;
  appState.prizes = Array.isArray(prizes) ? prizes : [];
  applyTheme(appState.config);

  const brandName = appState.config.brand_name || 'NOVA CLAW';
  document.title = `${brandName} — Claw Machine`;
  el.brandName.textContent = brandName;
  el.brandTagline.textContent = appState.config.tagline || '';
  el.idleCtaText.textContent = appState.config.idle_cta || 'Arahkan kamera HP kamu ke QR di bawah ini.';

  const logoUrl = appState.config.assets?.booth_logo || '';
  if (logoUrl) {
    el.brandLogoSlot.innerHTML = `<img class="brand-logo-img" src="${escapeHtml(logoUrl)}" alt="${escapeHtml(brandName)}" />`;
  } else {
    el.brandLogoSlot.innerHTML = '';
  }

  const frameUrl = appState.config.assets?.cabinet_frame || '';
  if (frameUrl) {
    el.cabinetFrameImg.src = frameUrl;
    el.cabinetFrameImg.classList.remove('hidden');
  } else {
    el.cabinetFrameImg.removeAttribute('src');
    el.cabinetFrameImg.classList.add('hidden');
  }

  soundFx.setEnabled(appState.config.gameplay?.sound_enabled !== false);
  engine.updateConfig(appState.config, appState.prizes);
  if (appState.sessionId) {
    openLiveStreams(appState.sessionId);
  }
}

function buildPlayUrl(sessionId) {
  const base = backendClient.getRecommendedBaseUrl();
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return new URL(`play/?session=${encodeURIComponent(sessionId)}`, normalizedBase).href;
}

function renderQrCode(sessionId) {
  const playUrl = buildPlayUrl(sessionId);
  el.sessionIdChip.textContent = `SESI: ${sessionId}`;

  if (playUrl !== appState.lastRenderedQrUrl) {
    appState.lastRenderedQrUrl = playUrl;
    try {
      el.qrBox.innerHTML = renderQRSvg(playUrl, {
        margin: 4,
        darkColor: '#000000',
        lightColor: '#FFFFFF',
        rounded: false,
      });
    } catch {
      el.qrBox.innerHTML = `<div style="color:#000;font-size:0.78rem;text-align:center;padding:8px;">QR Error<br/>${escapeHtml(sessionId)}</div>`;
    }
  }
}

function stopSessionTimers() {
  if (appState.timerInterval) {
    clearInterval(appState.timerInterval);
    appState.timerInterval = null;
  }
  if (appState.resultResetInterval) {
    clearInterval(appState.resultResetInterval);
    appState.resultResetInterval = null;
  }
}

function startPlayingTimer(durationSec, startedAtIso) {
  stopSessionTimers();
  const total = Math.max(15, Number(durationSec) || 45);
  const startMs = startedAtIso ? new Date(startedAtIso).getTime() : Date.now();

  const updateTick = () => {
    const elapsed = Math.max(0, (Date.now() - startMs) / 1000);
    const remain = Math.max(0, total - elapsed);
    el.timerDisplay.textContent = formatTimer(remain);
    el.timerDisplay.classList.toggle('urgent', remain <= 10);

    if (remain <= 0 && appState.uiState === 'PLAYING') {
      stopSessionTimers();
      triggerDropSequence();
    }
  };
  updateTick();
  appState.timerInterval = setInterval(updateTick, 250);
}

function enterIdleState(sessionId) {
  stopSessionTimers();
  appState.sessionId = sessionId;
  appState.uiState = 'IDLE';
  appState.dropTriggeredForSession = '';
  appState.lastP2pInputAt = 0;
  engine.setMode('IDLE');

  el.idleQrDock.classList.remove('hidden');
  el.playingHud.classList.add('hidden');
  el.resultOverlay.classList.add('hidden');
  renderQrCode(sessionId);
  openLiveStreams(sessionId);
}

function enterPlayingState(session) {
  const isNewSession = appState.uiState !== 'PLAYING' || appState.sessionId !== session.session_id;
  appState.sessionId = session.session_id;
  appState.session = session;

  if (isNewSession) {
    appState.uiState = 'PLAYING';
    appState.dropTriggeredForSession = '';
    appState.lastP2pInputAt = 0;
    appState.lastGasInputStamp = String(session.updated_at || '');
    soundFx.unlock();
    soundFx.pair();
    engine.setMode('PLAYING');
    openLiveStreams(session.session_id);
    const dur = session.duration_sec || appState.config.gameplay?.session_duration_sec || 45;
    startPlayingTimer(dur, session.started_at || session.updated_at);
  }

  el.idleQrDock.classList.add('hidden');
  el.resultOverlay.classList.add('hidden');
  el.playingHud.classList.remove('hidden');
  el.activePlayerName.textContent = session.player_name || 'Pemain';

  // When Firebase RTDB or WebRTC P2P is connected, ignore stale GAS direction polls completely.
  // In GAS fallback mode, apply each new update as EXACTLY ONE crisp bounded step (zero edge-to-edge runaway!)
  if (!isAnyFastLinkActive()) {
    const stamp = `${session.updated_at || ''}:${session.dpad_dir || 'NONE'}`;
    if (stamp !== appState.lastGasInputStamp) {
      appState.lastGasInputStamp = stamp;
      const dir = String(session.dpad_dir || 'NONE').toUpperCase();
      if (dir !== 'NONE') {
        el.activeDirLabel.textContent = DIR_LABELS[dir] || 'STEP';
        engine.nudgeStep(dir, 0.055, 0.048);
      } else {
        el.activeDirLabel.textContent = 'STANDBY';
        engine.setDpadDirection('NONE');
      }
    }
  }

  if ((session.drop_requested === true || session.drop_requested === 'true') && appState.dropTriggeredForSession !== session.session_id) {
    triggerDropSequence();
  }
}

function triggerDropSequence() {
  if (appState.uiState === 'SEQUENCE' || appState.uiState === 'RESULT') return;
  appState.dropTriggeredForSession = appState.sessionId;
  appState.uiState = 'SEQUENCE';
  stopSessionTimers();
  el.activeDirLabel.textContent = 'DROP!';
  engine.triggerDrop();
}

function showResultScreen(res) {
  appState.uiState = 'RESULT';
  const won = Boolean(res && res.won && res.prize);
  const playerName = appState.session?.player_name || 'Pemain';

  el.idleQrDock.classList.add('hidden');
  el.playingHud.classList.add('hidden');
  el.resultCard.classList.toggle('win', won);
  el.resultBadge.textContent = won ? 'SELAMAT! ANDA MENANG' : 'BELUM BERUNTUNG';
  el.resultPlayerName.textContent = playerName;

  if (won) {
    const p = res.prize;
    el.resultTitle.textContent = p.name;
    el.resultMessage.textContent = appState.config.win_message || 'Tunjukkan layar ini ke kru booth untuk klaim hadiah.';
    if (p.image_url) {
      el.resultPrizeVisual.innerHTML = `<img src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.name)}" />`;
    } else {
      el.resultPrizeVisual.innerHTML = `<span style="font-size:3rem;color:${tierColor(p.value_tier)};">🏆</span>`;
    }
  } else {
    el.resultTitle.textContent = 'Hampir Dapat!';
    el.resultMessage.textContent = appState.config.lose_message || 'Terima kasih sudah bermain!';
    el.resultPrizeVisual.innerHTML = `<span style="font-size:2.8rem;">✨</span>`;
  }

  el.resultOverlay.classList.remove('hidden');
  // Instant result push to player phone via Firebase RTDB or WebRTC (zero GAS wait!)
  firebaseStream.publishResult(won, won ? res.prize : null);
  realtimeHost.sendToController({
    type: 'result',
    session_id: appState.sessionId,
    won,
    prize: won ? res.prize : null,
  });

  stopSessionTimers();
  const autoSec = Math.max(10, Number(appState.config.gameplay?.result_auto_reset_sec || 25));
  let left = autoSec;
  el.resultCountdownText.textContent = `Menunggu Exit Game (auto reset ${left}d)...`;
  appState.resultResetInterval = setInterval(async () => {
    left--;
    el.resultCountdownText.textContent = left > 0
      ? `Menunggu Exit Game (auto reset ${left}d)...`
      : 'Menyiapkan sesi berikutnya...';
    if (left <= 0) {
      stopSessionTimers();
      try {
        await backendClient.exitSession(appState.sessionId, appState.session?.voucher_code || '');
      } catch {
        // Next poll recovers
      }
      poller.triggerNow();
    }
  }, 1000);
}

let lastBootstrapAt = 0;

function applySessionSnapshot(serverSessionId, session) {
  if (serverSessionId && serverSessionId !== appState.sessionId && session.state === 'IDLE') {
    enterIdleState(serverSessionId);
    return;
  }

  if (session.state === 'IDLE' || session.state === 'EXITED') {
    if (appState.uiState !== 'IDLE' || appState.sessionId !== serverSessionId) {
      enterIdleState(serverSessionId);
    }
    return;
  }

  if (session.state === 'PLAYING') {
    if (appState.uiState === 'SEQUENCE') return;
    enterPlayingState(session);
    return;
  }

  if (session.state === 'RESULT') {
    if (appState.uiState === 'PLAYING' && appState.dropTriggeredForSession !== session.session_id) {
      triggerDropSequence();
      return;
    }
    if (appState.uiState === 'IDLE') {
      appState.sessionId = session.session_id;
      appState.session = session;
      showResultScreen({
        won: session.result_status === 'win',
        prize: session.result_status === 'win'
          ? {
              prize_id: session.result_prize_id,
              name: session.result_prize_name,
              image_url: session.result_prize_image,
              value_tier: session.result_prize_tier,
            }
          : null,
      });
    }
  }
}

async function pollState() {
  try {
    const needFullBootstrap =
      lastBootstrapAt === 0 ||
      (appState.uiState === 'IDLE' && Date.now() - lastBootstrapAt > 8000);

    if (needFullBootstrap) {
      const res = await backendClient.bootstrap('');
      if (!res || !res.ok) return;
      lastBootstrapAt = Date.now();
      updateBrandUI(res.config || DEFAULT_CONFIG, res.prizes || []);
      const serverSessionId = res.current_session_id || '';
      const session = res.session || { session_id: serverSessionId, state: 'IDLE' };
      applySessionSnapshot(serverSessionId, session);
      return;
    }

    // Ultra-fast CacheService poll during live gameplay (tiny JSON, ~10x faster on GAS!)
    const targetSid = appState.uiState === 'PLAYING' || appState.uiState === 'SEQUENCE' ? appState.sessionId : '';
    const res = await backendClient.pollState(targetSid);
    if (!res || !res.ok) return;
    const serverSessionId = res.current_session_id || '';
    const session = res.session || { session_id: serverSessionId, state: 'IDLE' };
    applySessionSnapshot(serverSessionId, session);
  } catch {
    // Keep last frame smoothly while reconnecting across mobile/booth networks
  }
}

const poller = new AdaptivePoller(
  pollState,
  () => {
    if (appState.uiState === 'PLAYING' || appState.uiState === 'SEQUENCE') {
      // If Firebase RTDB or P2P WebRTC is live, GAS only needs a relaxed safety check
      return isAnyFastLinkActive() ? 2200 : 750;
    }
    return 1400;
  }
);

// Auto-fullscreen across browsers & Android TV; tiny icon hides immediately once fullscreen is active
enableAutoFullscreen((isFs) => {
  if (el.fsActivateBtn) el.fsActivateBtn.classList.toggle('hidden', isFs);
});
el.fsActivateBtn?.addEventListener('click', () => {
  requestAppFullscreen();
  soundFx.unlock();
});
window.addEventListener('pointerdown', () => soundFx.unlock(), { once: true });

// Boot
(async function init() {
  await backendClient.init();
  engine.start();
  await pollState();
  poller.start(false);
  backendClient.subscribeSync(() => poller.triggerNow());
})();
