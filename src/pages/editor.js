/**
 * Admin CMS Editor (/editor) — PIN Protected
 * Tabs:
 *  1. Brand & Preset
 *  2. Asset Slots
 *  3. Prizes & Win Rate
 *  4. Vouchers (single-use after exit)
 *  5. Sessions & Logs
 *  6. Export/Import JSON
 */

import { ASSET_SLOTS, DEFAULT_CONFIG, FONT_OPTIONS, THEME_PRESETS } from '../config/defaults.js';
import {
  adminClient,
  DEFAULT_GAS_WEBAPP_URL,
  getGasUrl,
  localSetPin,
  resetGasToDefault,
  setGasUrl,
  SPREADSHEET_URL,
} from '../services/adminClient.js';
import { applyTheme, showToast } from '../services/themeEngine.js';
import { computePrizeWeights } from '../utils/winRate.js';
import {
  csvEscape,
  deepClone,
  downloadTextFile,
  escapeHtml,
  formatTime,
  generateVoucherCode,
  getTodayWIB,
  parseCsvLine,
  resizeImageFileToDataUrl,
  tierColor,
  tierLabel,
} from '../utils/format.js';

const el = {
  pinScreen: document.getElementById('pinScreen'),
  pinForm: document.getElementById('pinForm'),
  pinInput: document.getElementById('pinInput'),
  pinError: document.getElementById('pinError'),
  pinSubmitBtn: document.getElementById('pinSubmitBtn'),
  backendBadge: document.getElementById('backendBadge'),

  editorShell: document.getElementById('editorShell'),
  editorSubStatus: document.getElementById('editorSubStatus'),
  saveAllBtn: document.getElementById('saveAllBtn'),
  logoutBtn: document.getElementById('logoutBtn'),
  tabContent: document.getElementById('tabContent'),
};

let state = {
  pin: '',
  activeTab: 'brand',
  config: deepClone(DEFAULT_CONFIG),
  prizes: [],
  vouchers: [],
  sessions: {},
  currentSessionId: '',
  logs: [],
  dailyMeta: { date: '', wins_today: 0, last_win_ts: 0 },
  voucherFilter: 'all',
  voucherSearch: '',
};

function modeLabel(mode) {
  if (mode === 'gas') return 'Google Apps Script + Sheets (LIVE)';
  if (mode === 'relay') return 'Local LAN Wi-Fi Relay (serve.py)';
  return 'Browser Local Demo (localStorage)';
}

function showPinError(msg) {
  if (!msg) {
    el.pinError.classList.add('hidden');
    el.pinError.textContent = '';
    return;
  }
  el.pinError.textContent = msg;
  el.pinError.classList.remove('hidden');
}

async function authenticate(pin) {
  const res = await adminClient.verifyPin(pin);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || 'PIN salah.');
  }
  state.pin = pin;
  state.config = { ...deepClone(DEFAULT_CONFIG), ...(res.data.config || {}) };
  state.config.tokens = { ...DEFAULT_CONFIG.tokens, ...(state.config.tokens || {}) };
  state.config.gameplay = { ...DEFAULT_CONFIG.gameplay, ...(state.config.gameplay || {}) };
  state.config.assets = { ...DEFAULT_CONFIG.assets, ...(state.config.assets || {}) };
  state.prizes = Array.isArray(res.data.prizes) ? res.data.prizes : [];
  state.vouchers = Array.isArray(res.data.vouchers) ? res.data.vouchers : [];
  state.sessions = res.data.sessions || {};
  state.currentSessionId = res.data.current_session_id || '';
  state.logs = Array.isArray(res.data.logs) ? res.data.logs : [];
  state.dailyMeta = res.data.daily_meta || { date: getTodayWIB(), wins_today: 0, last_win_ts: 0 };

  applyTheme(state.config);
  el.pinScreen.classList.add('hidden');
  el.editorShell.classList.remove('hidden');
  el.editorSubStatus.textContent = `Backend: ${modeLabel(adminClient.getMode())} • Sesi aktif: ${state.currentSessionId || '—'}`;
  renderActiveTab();
}

function switchTab(tabId) {
  state.activeTab = tabId;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabId);
  });
  renderActiveTab();
}

async function saveConfigAndPrizes() {
  el.saveAllBtn.disabled = true;
  el.saveAllBtn.textContent = 'Menyimpan...';
  try {
    const r1 = await adminClient.saveConfig(state.pin, state.config);
    if (!r1 || !r1.ok) throw new Error(r1?.error || 'Gagal menyimpan konfigurasi');
    const r2 = await adminClient.upsertPrizes(state.pin, state.prizes);
    if (!r2 || !r2.ok) throw new Error(r2?.error || 'Gagal menyimpan hadiah');
    state.prizes = r2.prizes || state.prizes;
    applyTheme(state.config);
    showToast('Konfigurasi & hadiah berhasil disimpan!', 'success');
    if (state.activeTab === 'prizes') renderPrizesTab();
  } catch (err) {
    showToast(err.message || 'Gagal menyimpan perubahan', 'error');
  } finally {
    el.saveAllBtn.disabled = false;
    el.saveAllBtn.textContent = 'Simpan Konfigurasi';
  }
}

function renderActiveTab() {
  switch (state.activeTab) {
    case 'brand': renderBrandTab(); break;
    case 'assets': renderAssetsTab(); break;
    case 'prizes': renderPrizesTab(); break;
    case 'vouchers': renderVouchersTab(); break;
    case 'sessions': renderSessionsTab(); break;
    case 'export': renderExportTab(); break;
  }
}

/* =====================================================================
 * TAB 1: BRAND & PRESET
 * ===================================================================== */
function renderBrandTab() {
  const t = state.config.tokens;
  const g = state.config.gameplay;
  const currentGasUrl = getGasUrl();

  const presetCards = Object.values(THEME_PRESETS).map((p) => {
    const selected = state.config.preset_id === p.id;
    return `
      <button type="button" class="preset-card ${selected ? 'selected' : ''}" data-preset="${p.id}">
        <div class="swatch-row">
          <span class="swatch" style="background:${p.tokens.bgTint};"></span>
          <span class="swatch" style="background:${p.tokens.primary};"></span>
          <span class="swatch" style="background:${p.tokens.secondary};"></span>
          <span class="swatch" style="background:${p.tokens.accent};"></span>
        </div>
        <h4>${escapeHtml(p.label)}</h4>
        <p>${escapeHtml(p.description)}</p>
      </button>
    `;
  }).join('');

  el.tabContent.innerHTML = `
    <div>
      <h2 class="section-heading">Preset Warna Glassmorphism</h2>
      <p class="section-sub">Pilih preset 1 klik, lalu sesuaikan token warna, blur, opacity, dan font secara manual di bawah.</p>
    </div>

    <div class="preset-grid">${presetCards}</div>

    <div class="theme-preview-box">
      <div>
        <div style="font-size:0.72rem;letter-spacing:0.1em;text-transform:uppercase;color:var(--text-muted);">Live Glass Preview</div>
        <div style="font-family:var(--font-display);font-size:1.35rem;font-weight:800;margin-top:2px;">${escapeHtml(state.config.brand_name)}</div>
        <div style="font-size:0.84rem;color:var(--text-muted);">${escapeHtml(state.config.tagline)}</div>
      </div>
      <div class="glass-panel" style="padding:12px 18px;display:flex;align-items:center;gap:10px;">
        <span class="status-dot playing"></span>
        <span style="font-weight:700;font-size:0.86rem;">Glass Surface</span>
      </div>
    </div>

    <div class="grid-3">
      ${colorField('bgTint', 'Background Tint', t.bgTint)}
      ${colorField('bgTintSecondary', 'Background Secondary', t.bgTintSecondary)}
      ${colorField('primary', 'Primary Color', t.primary)}
      ${colorField('secondary', 'Secondary Color', t.secondary)}
      ${colorField('accent', 'Accent Color', t.accent)}
      ${colorField('textPrimary', 'Text Primary', t.textPrimary)}
    </div>

    <div class="grid-3">
      <div class="field">
        <label>Glass Opacity</label>
        <div class="range-wrap">
          <input type="range" min="0.05" max="0.40" step="0.01" id="tokGlassOpacity" value="${t.glassOpacity}" />
          <span class="range-val" id="valGlassOpacity">${Number(t.glassOpacity).toFixed(2)}</span>
        </div>
      </div>
      <div class="field">
        <label>Glass Blur (px)</label>
        <div class="range-wrap">
          <input type="range" min="0" max="36" step="1" id="tokGlassBlur" value="${t.glassBlur}" />
          <span class="range-val" id="valGlassBlur">${t.glassBlur}px</span>
        </div>
      </div>
      <div class="field">
        <label>Border Glow Opacity</label>
        <div class="range-wrap">
          <input type="range" min="0.08" max="0.65" step="0.01" id="tokBorderGlow" value="${t.borderGlow}" />
          <span class="range-val" id="valBorderGlow">${Number(t.borderGlow).toFixed(2)}</span>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>Font Display</label>
        <select class="select" id="tokFontDisplay">
          ${FONT_OPTIONS.display.map((f) => `<option value="${escapeHtml(f.value)}" ${t.fontDisplay === f.value ? 'selected' : ''}>${escapeHtml(f.label)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>Font Body</label>
        <select class="select" id="tokFontBody">
          ${FONT_OPTIONS.body.map((f) => `<option value="${escapeHtml(f.value)}" ${t.fontBody === f.value ? 'selected' : ''}>${escapeHtml(f.label)}</option>`).join('')}
        </select>
      </div>
    </div>

    <hr style="border:none;border-top:1px solid rgba(255,255,255,0.1);" />

    <div>
      <h2 class="section-heading">Identitas Brand &amp; Teks Layar Booth</h2>
      <p class="section-sub">Semua teks di bawah akan langsung tampil di halaman booth dan kontroler HP.</p>
    </div>

    <div class="grid-2">
      <div class="field">
        <label>Nama Brand</label>
        <input class="input" id="cfgBrandName" value="${escapeHtml(state.config.brand_name)}" />
      </div>
      <div class="field">
        <label>Tagline Header</label>
        <input class="input" id="cfgTagline" value="${escapeHtml(state.config.tagline)}" />
      </div>
      <div class="field">
        <label>Ajakan Idle Screen (QR)</label>
        <input class="input" id="cfgIdleCta" value="${escapeHtml(state.config.idle_cta)}" />
      </div>
      <div class="field">
        <label>Durasi Bermain (detik)</label>
        <input class="input" id="cfgDuration" type="number" min="15" max="180" value="${g.session_duration_sec}" />
      </div>
      <div class="field">
        <label>Pesan Menang</label>
        <textarea class="textarea" id="cfgWinMsg" rows="2">${escapeHtml(state.config.win_message)}</textarea>
      </div>
      <div class="field">
        <label>Pesan Belum Beruntung</label>
        <textarea class="textarea" id="cfgLoseMsg" rows="2">${escapeHtml(state.config.lose_message)}</textarea>
      </div>
      <div class="field">
        <label>Auto-Reset Layar Result (detik)</label>
        <input class="input" id="cfgAutoReset" type="number" min="10" max="120" value="${g.result_auto_reset_sec}" />
      </div>
      <div class="field" style="justify-content:center;">
        <label style="display:flex;align-items:center;gap:10px;text-transform:none;font-size:0.9rem;color:var(--text-primary);cursor:pointer;">
          <input type="checkbox" id="cfgShowStock" ${g.show_prize_stock_on_booth ? 'checked' : ''} />
          Tampilkan sisa stok hadiah pada layar booth
        </label>
        <label style="display:flex;align-items:center;gap:10px;text-transform:none;font-size:0.9rem;color:var(--text-primary);cursor:pointer;margin-top:8px;">
          <input type="checkbox" id="cfgSound" ${g.sound_enabled !== false ? 'checked' : ''} />
          Aktifkan efek suara arcade
        </label>
      </div>
    </div>

    <hr style="border:none;border-top:1px solid rgba(255,255,255,0.1);" />

    <div>
      <h2 class="section-heading">Koneksi Realtime Anti-Delay (Firebase RTDB) — Rekomendasi!</h2>
      <p class="section-sub">Menghilangkan delay kontroler hingga <strong>~50–120 ms</strong> di semua operator 4G/5G &amp; Wi-Fi berbeda. Google Sheets tetap jadi database resmi untuk voucher, stok hadiah, &amp; win rate.</p>
    </div>

    <div class="field">
      <label>Firebase Realtime Database URL</label>
      <input class="input mono" id="cfgFirebaseUrl" placeholder="https://nama-project-default-rtdb.asia-southeast1.firebasedatabase.app" value="${escapeHtml(state.config.firebase_rtdb_url || DEFAULT_CONFIG.firebase_rtdb_url || '')}" />
      <span style="font-size:0.75rem;color:var(--text-muted);">Kosongkan bila tidak dipakai. Setelah diisi, klik <strong>Simpan Konfigurasi</strong> di kanan atas — TV &amp; HP otomatis aktif tanpa upload ulang GitHub.</span>
    </div>

    <hr style="border:none;border-top:1px solid rgba(255,255,255,0.1);" />

    <div>
      <h2 class="section-heading">Koneksi Google Apps Script (GAS) Web App</h2>
      <p class="section-sub">Opsional. Kosongkan untuk memakai Local LAN Relay / demo browser. Isi URL <code class="mono">https://script.google.com/macros/s/.../exec</code> untuk produksi Google Sheets.</p>
    </div>

    <div class="toolbar">
      <div class="field" style="flex:1;min-width:260px;">
        <label>GAS Web App URL</label>
        <input class="input mono" id="gasUrlInput" placeholder="https://script.google.com/macros/s/.../exec" value="${escapeHtml(currentGasUrl)}" />
      </div>
      <button class="btn" type="button" id="applyGasBtn">Hubungkan GAS</button>
      <button class="btn btn-ghost" type="button" id="defaultGasBtn">Pakai Default</button>
      <button class="btn btn-ghost" type="button" id="clearGasBtn">Mode Lokal</button>
      ${SPREADSHEET_URL ? `<a class="btn btn-sm" href="${escapeHtml(SPREADSHEET_URL)}" target="_blank" rel="noopener">Buka Spreadsheet ↗</a>` : ''}
      ${adminClient.getMode() === 'local' ? `
        <div class="field" style="width:150px;">
          <label>Ubah PIN Lokal</label>
          <input class="input mono" id="localNewPin" placeholder="2026" maxlength="16" />
        </div>
        <button class="btn btn-sm" type="button" id="saveLocalPinBtn">Simpan PIN</button>
      ` : ''}
    </div>
  `;

  // Bind preset click
  el.tabContent.querySelectorAll('.preset-card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.dataset.preset;
      const preset = THEME_PRESETS[id];
      if (!preset) return;
      state.config.preset_id = id;
      state.config.tokens = { ...preset.tokens };
      applyTheme(state.config);
      renderBrandTab();
    });
  });

  // Bind color pickers + text hex inputs
  ['bgTint', 'bgTintSecondary', 'primary', 'secondary', 'accent', 'textPrimary'].forEach((key) => {
    const picker = document.getElementById(`col_${key}`);
    const text = document.getElementById(`hex_${key}`);
    picker?.addEventListener('input', () => {
      state.config.tokens[key] = picker.value;
      state.config.preset_id = 'custom_brand';
      text.value = picker.value;
      applyTheme(state.config);
    });
    text?.addEventListener('change', () => {
      if (/^#[0-9a-f]{3,6}$/i.test(text.value.trim())) {
        state.config.tokens[key] = text.value.trim();
        state.config.preset_id = 'custom_brand';
        picker.value = text.value.trim();
        applyTheme(state.config);
      }
    });
  });

  const bindRange = (id, valId, key, suffix = '') => {
    const inp = document.getElementById(id);
    const out = document.getElementById(valId);
    inp?.addEventListener('input', () => {
      const v = Number(inp.value);
      state.config.tokens[key] = v;
      out.textContent = suffix === 'px' ? `${v}px` : v.toFixed(2);
      applyTheme(state.config);
    });
  };
  bindRange('tokGlassOpacity', 'valGlassOpacity', 'glassOpacity');
  bindRange('tokGlassBlur', 'valGlassBlur', 'glassBlur', 'px');
  bindRange('tokBorderGlow', 'valBorderGlow', 'borderGlow');

  document.getElementById('tokFontDisplay')?.addEventListener('change', (e) => {
    state.config.tokens.fontDisplay = e.target.value;
    applyTheme(state.config);
  });
  document.getElementById('tokFontBody')?.addEventListener('change', (e) => {
    state.config.tokens.fontBody = e.target.value;
    applyTheme(state.config);
  });

  document.getElementById('cfgBrandName')?.addEventListener('input', (e) => { state.config.brand_name = e.target.value; });
  document.getElementById('cfgTagline')?.addEventListener('input', (e) => { state.config.tagline = e.target.value; });
  document.getElementById('cfgIdleCta')?.addEventListener('input', (e) => { state.config.idle_cta = e.target.value; });
  document.getElementById('cfgWinMsg')?.addEventListener('input', (e) => { state.config.win_message = e.target.value; });
  document.getElementById('cfgLoseMsg')?.addEventListener('input', (e) => { state.config.lose_message = e.target.value; });
  document.getElementById('cfgDuration')?.addEventListener('change', (e) => { state.config.gameplay.session_duration_sec = Math.max(15, Number(e.target.value) || 45); });
  document.getElementById('cfgAutoReset')?.addEventListener('change', (e) => { state.config.gameplay.result_auto_reset_sec = Math.max(10, Number(e.target.value) || 25); });
  document.getElementById('cfgShowStock')?.addEventListener('change', (e) => { state.config.gameplay.show_prize_stock_on_booth = e.target.checked; });
  document.getElementById('cfgSound')?.addEventListener('change', (e) => { state.config.gameplay.sound_enabled = e.target.checked; });
  document.getElementById('cfgFirebaseUrl')?.addEventListener('input', (e) => { state.config.firebase_rtdb_url = e.target.value.trim().replace(/\/+$/, ''); });

  document.getElementById('applyGasBtn')?.addEventListener('click', () => {
    const url = document.getElementById('gasUrlInput').value.trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      showToast('Masukkan URL GAS Web App yang valid (https://...)', 'error');
      return;
    }
    setGasUrl(url);
    showToast('URL GAS disimpan. Muat ulang halaman untuk masuk ulang.', 'success');
    setTimeout(() => window.location.reload(), 900);
  });

  document.getElementById('defaultGasBtn')?.addEventListener('click', () => {
    resetGasToDefault();
    document.getElementById('gasUrlInput').value = DEFAULT_GAS_WEBAPP_URL;
    showToast('Menggunakan URL GAS default. Memuat ulang...', 'success');
    setTimeout(() => window.location.reload(), 700);
  });

  document.getElementById('clearGasBtn')?.addEventListener('click', () => {
    setGasUrl('');
    showToast('Beralih ke mode lokal. Memuat ulang...', 'success');
    setTimeout(() => window.location.reload(), 700);
  });

  document.getElementById('saveLocalPinBtn')?.addEventListener('click', () => {
    const nextPin = document.getElementById('localNewPin').value.trim();
    if (nextPin.length < 4) {
      showToast('PIN minimal 4 karakter.', 'error');
      return;
    }
    localSetPin(nextPin);
    state.pin = nextPin;
    showToast('PIN lokal diperbarui!', 'success');
  });
}

function colorField(key, label, value) {
  return `
    <div class="field">
      <label>${escapeHtml(label)}</label>
      <div class="color-field">
        <input type="color" id="col_${key}" value="${escapeHtml(value)}" />
        <input class="input mono" id="hex_${key}" value="${escapeHtml(value)}" />
      </div>
    </div>
  `;
}

/* =====================================================================
 * TAB 2: ASSET SLOTS
 * ===================================================================== */
function renderAssetsTab() {
  const isGas = adminClient.getMode() === 'gas';
  const cards = ASSET_SLOTS.map((slot) => {
    const val = state.config.assets?.[slot.key] || '';
    const isUrl = /^https?:\/\//i.test(val);
    return `
      <div class="asset-card">
        <div class="asset-head">
          <div>
            <div style="font-family:var(--font-display);font-weight:700;">${escapeHtml(slot.label)}</div>
            <span class="asset-key">${escapeHtml(slot.key)}</span>
          </div>
          ${val ? `<button class="btn btn-danger btn-sm" type="button" data-clear-slot="${slot.key}">Clear</button>` : ''}
        </div>
        <div class="asset-preview">
          ${val ? `<img src="${escapeHtml(val)}" alt="${escapeHtml(slot.label)}" />` : `<span>Default Vector / Kosong</span>`}
        </div>
        <div class="asset-meta">
          <div>${escapeHtml(slot.description)}</div>
          <div style="margin-top:4px;"><strong>Ukuran:</strong> ${escapeHtml(slot.recommended_size)}</div>
          <div><strong>Format:</strong> <code class="mono">${escapeHtml(slot.accept)}</code></div>
        </div>
        <div class="field">
          <input class="input mono" style="font-size:0.78rem;padding:8px 10px;" placeholder="Tempel URL gambar HTTPS..." data-url-slot="${slot.key}" value="${isUrl ? escapeHtml(val) : ''}" />
        </div>
        <div class="asset-actions">
          <label class="btn btn-sm file-btn">
            Upload File
            <input type="file" accept="${escapeHtml(slot.accept)}" data-file-slot="${slot.key}" />
          </label>
          ${val && !isUrl ? `<span class="badge unused">Inline Image</span>` : ''}
        </div>
      </div>
    `;
  }).join('');

  el.tabContent.innerHTML = `
    <div>
      <h2 class="section-heading">Slot Aset Visual Mesin Capit &amp; Kontroler</h2>
      <p class="section-sub">Setiap slot langsung dipetakan sesuai peruntukannya di layar Booth dan HP. Klik <strong>Simpan Konfigurasi</strong> setelah selesai mengubah.</p>
      ${isGas ? `<div class="info-banner" style="margin-top:10px;">Mode Google Sheets aktif: gunakan <strong>URL gambar HTTPS publik</strong> agar tidak melebihi batas ukuran sel Google Sheets (50K karakter).</div>` : ''}
    </div>
    <div class="asset-grid">${cards}</div>
  `;

  el.tabContent.querySelectorAll('[data-clear-slot]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.config.assets[btn.dataset.clearSlot] = '';
      renderAssetsTab();
    });
  });

  el.tabContent.querySelectorAll('[data-url-slot]').forEach((inp) => {
    inp.addEventListener('change', () => {
      state.config.assets[inp.dataset.urlSlot] = inp.value.trim();
      renderAssetsTab();
    });
  });

  el.tabContent.querySelectorAll('[data-file-slot]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const file = inp.files?.[0];
      if (!file) return;
      try {
        const dataUrl = await resizeImageFileToDataUrl(file, 960, 0.85);
        state.config.assets[inp.dataset.fileSlot] = dataUrl;
        showToast(`Aset ${inp.dataset.fileSlot} dimuat. Jangan lupa Simpan!`, 'success');
        renderAssetsTab();
      } catch (err) {
        showToast(err.message || 'Gagal membaca gambar', 'error');
      }
    });
  });
}

/* =====================================================================
 * TAB 3: PRIZES & WIN RATE
 * ===================================================================== */
function renderPrizesTab() {
  const g = state.config.gameplay;
  const calc = computePrizeWeights(state.prizes, g);

  const rowsHtml = calc.rows.map((p, idx) => {
    const color = tierColor(p.value_tier);
    const pct = (p.probability * 100).toFixed(1);
    return `
      <tr>
        <td>
          <div style="display:flex;align-items:center;gap:8px;">
            <div class="prize-thumb">
              ${p.image_url ? `<img src="${escapeHtml(p.image_url)}" alt="" />` : `<span style="color:${color};font-weight:800;">${p.value_tier >= 5 ? '★' : '◆'}</span>`}
            </div>
            <div style="display:flex;flex-direction:column;gap:4px;">
              <input class="input" data-prize-field="name" data-idx="${idx}" value="${escapeHtml(p.name)}" style="min-width:155px;" />
              <div style="display:flex;gap:4px;align-items:center;">
                <input class="input mono" data-prize-field="image_url" data-idx="${idx}" placeholder="URL gambar..." value="${escapeHtml(/^https?:\/\//i.test(p.image_url || '') ? p.image_url : '')}" style="font-size:0.72rem;padding:4px 6px;" />
                <label class="btn btn-sm file-btn" style="padding:4px 8px;font-size:0.7rem;">
                  Img
                  <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" data-prize-file="${idx}" />
                </label>
              </div>
            </div>
          </div>
        </td>
        <td>
          <select class="select" data-prize-field="value_tier" data-idx="${idx}" style="min-width:110px;">
            ${[1, 2, 3, 4, 5].map((t) => `<option value="${t}" ${Number(p.value_tier) === t ? 'selected' : ''}>T${t} • ${tierLabel(t)}</option>`).join('')}
          </select>
        </td>
        <td><input class="input mono" type="number" min="0" data-prize-field="daily_stock" data-idx="${idx}" value="${p.daily_stock}" style="width:74px;" /></td>
        <td><input class="input mono" type="number" min="0" data-prize-field="remaining_today" data-idx="${idx}" value="${p.remaining_today}" style="width:74px;" /></td>
        <td><input class="input mono" type="number" min="0" data-prize-field="base_weight" data-idx="${idx}" value="${p.base_weight}" style="width:74px;" /></td>
        <td>
          <div class="mono" style="font-size:0.8rem;">${p.effectiveWeight.toFixed(2)}</div>
          <div style="display:flex;align-items:center;margin-top:3px;">
            <span class="prob-bar-track"><span class="prob-bar-fill" style="width:${Math.min(100, Number(pct) * 1.6)}%;"></span></span>
            <span class="mono" style="font-size:0.76rem;color:${color};">${pct}%</span>
          </div>
        </td>
        <td style="text-align:center;">
          <input type="checkbox" data-prize-field="active" data-idx="${idx}" ${p.active ? 'checked' : ''} />
        </td>
        <td>
          <button class="btn btn-danger btn-sm" type="button" data-delete-prize="${idx}">Hapus</button>
        </td>
      </tr>
    `;
  }).join('');

  el.tabContent.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:12px;">
      <div>
        <h2 class="section-heading">Hadiah, Stok Harian &amp; Win Rate Dinamis</h2>
        <p class="section-sub">Rumus server-side: <code class="mono">effectiveWeight = base_weight × (remaining / daily_stock) × (1 / value_tier)</code>. Stok 0 otomatis tidak keluar.</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm" type="button" id="addPrizeBtn">+ Tambah Hadiah</button>
        <button class="btn btn-danger btn-sm" type="button" id="resetDailyStockBtn">Reset Stok Harian</button>
      </div>
    </div>

    <div class="stats-row">
      <div class="stat-card">
        <div class="stat-label">Peluang Menang / Main</div>
        <div class="stat-value">${(calc.winChance * 100).toFixed(1)}%</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Peluang Slip / Zonk</div>
        <div class="stat-value" style="color:var(--accent);">${(calc.loseChance * 100).toFixed(1)}%</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Total Menang Hari Ini</div>
        <div class="stat-value" style="color:var(--success);">${state.dailyMeta.wins_today || 0} / ${g.global_win_cap || '∞'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Total Effective Weight</div>
        <div class="stat-value">${calc.totalPrizeWeight.toFixed(1)}</div>
      </div>
    </div>

    <div class="grid-3">
      <div class="field">
        <label>No-Win Weight (Zonk/Slip)</label>
        <input class="input mono" id="gpNoWinWeight" type="number" min="0" value="${g.no_win_weight}" />
      </div>
      <div class="field">
        <label>Global Win Cap Harian (0 = tanpa batas)</label>
        <input class="input mono" id="gpGlobalCap" type="number" min="0" value="${g.global_win_cap}" />
      </div>
      <div class="field">
        <label>Cooldown Setelah Menang (detik)</label>
        <input class="input mono" id="gpCooldown" type="number" min="0" value="${g.cooldown_sec}" />
      </div>
    </div>

    <div class="table-wrap">
      <table class="cms-table">
        <thead>
          <tr>
            <th>Hadiah &amp; Gambar</th>
            <th>Value Tier</th>
            <th>Stok Harian</th>
            <th>Sisa Hari Ini</th>
            <th>Base Weight</th>
            <th>Bobot Efektif &amp; Peluang</th>
            <th>Aktif</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml || '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">Belum ada hadiah.</td></tr>'}</tbody>
      </table>
    </div>
  `;

  document.getElementById('gpNoWinWeight')?.addEventListener('change', (e) => {
    state.config.gameplay.no_win_weight = Math.max(0, Number(e.target.value) || 0);
    renderPrizesTab();
  });
  document.getElementById('gpGlobalCap')?.addEventListener('change', (e) => {
    state.config.gameplay.global_win_cap = Math.max(0, Number(e.target.value) || 0);
    renderPrizesTab();
  });
  document.getElementById('gpCooldown')?.addEventListener('change', (e) => {
    state.config.gameplay.cooldown_sec = Math.max(0, Number(e.target.value) || 0);
  });

  el.tabContent.querySelectorAll('[data-prize-field]').forEach((inp) => {
    inp.addEventListener('change', () => {
      const idx = Number(inp.dataset.idx);
      const field = inp.dataset.prizeField;
      if (field === 'active') state.prizes[idx].active = inp.checked;
      else if (['value_tier', 'daily_stock', 'remaining_today', 'base_weight'].includes(field)) {
        state.prizes[idx][field] = Math.max(0, Number(inp.value) || 0);
      } else {
        state.prizes[idx][field] = inp.value;
      }
      renderPrizesTab();
    });
  });

  el.tabContent.querySelectorAll('[data-prize-file]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const idx = Number(inp.dataset.prizeFile);
      const file = inp.files?.[0];
      if (!file) return;
      try {
        state.prizes[idx].image_url = await resizeImageFileToDataUrl(file, 360, 0.85);
        showToast('Gambar hadiah dimuat. Klik Simpan Konfigurasi!', 'success');
        renderPrizesTab();
      } catch (err) {
        showToast(err.message || 'Gagal memuat gambar', 'error');
      }
    });
  });

  el.tabContent.querySelectorAll('[data-delete-prize]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.prizes.splice(Number(btn.dataset.deletePrize), 1);
      renderPrizesTab();
    });
  });

  document.getElementById('addPrizeBtn')?.addEventListener('click', () => {
    state.prizes.push({
      prize_id: `PRZ-${String(Math.floor(Math.random() * 900 + 100))}`,
      name: 'Hadiah Baru',
      image_url: '',
      value_tier: 1,
      daily_stock: 10,
      remaining_today: 10,
      base_weight: 25,
      active: true,
      last_reset_date: getTodayWIB(),
    });
    renderPrizesTab();
  });

  document.getElementById('resetDailyStockBtn')?.addEventListener('click', async () => {
    if (!confirm('Reset semua sisa stok hadiah hari ini ke nilai stok harian?')) return;
    try {
      const res = await adminClient.resetDailyStock(state.pin);
      if (!res?.ok) throw new Error(res?.error || 'Gagal reset stok');
      state.prizes = res.prizes;
      state.dailyMeta = res.daily_meta;
      showToast('Stok harian berhasil direset!', 'success');
      renderPrizesTab();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

/* =====================================================================
 * TAB 4: VOUCHERS (SINGLE-USE AFTER EXIT)
 * ===================================================================== */
function renderVouchersTab() {
  const counts = { unused: 0, active: 0, used: 0, disabled: 0 };
  state.vouchers.forEach((v) => {
    if (counts[v.status] !== undefined) counts[v.status]++;
  });

  const q = state.voucherSearch.trim().toLowerCase();
  const filtered = state.vouchers.filter((v) => {
    if (state.voucherFilter !== 'all' && v.status !== state.voucherFilter) return false;
    if (q && !(`${v.code} ${v.player_name} ${v.session_id} ${v.notes}`.toLowerCase().includes(q))) return false;
    return true;
  });

  const rowsHtml = filtered.slice(0, 200).map((v) => `
    <tr>
      <td class="mono" style="font-weight:700;">${escapeHtml(v.code)}</td>
      <td><span class="badge ${escapeHtml(v.status)}">${escapeHtml(v.status)}</span></td>
      <td class="mono" style="font-size:0.78rem;">${escapeHtml(v.session_id || '—')}</td>
      <td>${escapeHtml(v.player_name || '—')}</td>
      <td style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(formatTime(v.used_at || v.claimed_at))}</td>
      <td style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(v.notes || '')}</td>
      <td>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          ${v.status !== 'unused' ? `<button class="btn btn-sm" type="button" data-v-action="reset" data-code="${escapeHtml(v.code)}">Reset</button>` : ''}
          ${v.status !== 'disabled'
            ? `<button class="btn btn-ghost btn-sm" type="button" data-v-action="disable" data-code="${escapeHtml(v.code)}">Disable</button>`
            : `<button class="btn btn-sm" type="button" data-v-action="reset" data-code="${escapeHtml(v.code)}">Enable</button>`}
          <button class="btn btn-danger btn-sm" type="button" data-v-action="delete" data-code="${escapeHtml(v.code)}">Hapus</button>
        </div>
      </td>
    </tr>
  `).join('');

  el.tabContent.innerHTML = `
    <div>
      <h2 class="section-heading">Manajemen Voucher (Single-Use After Exit)</h2>
      <p class="section-sub">Voucher otomatis terkunci <code class="mono">active</code> saat dipakai bermain, lalu berubah permanen menjadi <code class="mono">used</code> setelah pemain menekan Exit Game.</p>
    </div>

    <div class="stats-row">
      <div class="stat-card"><div class="stat-label">Unused (Siap)</div><div class="stat-value" style="color:var(--success);">${counts.unused}</div></div>
      <div class="stat-card"><div class="stat-label">Active (Dipakai)</div><div class="stat-value" style="color:var(--warning);">${counts.active}</div></div>
      <div class="stat-card"><div class="stat-label">Used (Selesai)</div><div class="stat-value" style="color:var(--text-muted);">${counts.used}</div></div>
      <div class="stat-card"><div class="stat-label">Disabled</div><div class="stat-value" style="color:var(--danger);">${counts.disabled}</div></div>
    </div>

    <div class="grid-2">
      <div class="asset-card">
        <div style="font-weight:700;">Generate Bulk Voucher</div>
        <div class="toolbar">
          <div class="field" style="flex:1;min-width:100px;">
            <label>Prefix</label>
            <input class="input mono" id="bulkPrefix" value="CLAW" maxlength="10" />
          </div>
          <div class="field" style="width:90px;">
            <label>Jumlah</label>
            <input class="input mono" id="bulkCount" type="number" min="1" max="200" value="10" />
          </div>
          <div class="field" style="flex:1;min-width:120px;">
            <label>Catatan</label>
            <input class="input" id="bulkNotes" placeholder="Batch Day 1" />
          </div>
          <button class="btn btn-primary btn-sm" type="button" id="bulkGenBtn">Generate</button>
        </div>
      </div>

      <div class="asset-card">
        <div style="font-weight:700;">Tambah Manual / Import / Export CSV</div>
        <div class="toolbar">
          <div class="field" style="flex:1;min-width:140px;">
            <label>Kode Manual</label>
            <input class="input mono" id="manualCode" placeholder="VIP-2026" style="text-transform:uppercase;" />
          </div>
          <button class="btn btn-sm" type="button" id="addManualBtn">+ Tambah</button>
          <label class="btn btn-sm file-btn">
            Import CSV
            <input type="file" accept=".csv,text/csv" id="importCsvInput" />
          </label>
          <button class="btn btn-ghost btn-sm" type="button" id="exportCsvBtn">Export CSV</button>
        </div>
      </div>
    </div>

    <div class="toolbar">
      <div class="field" style="flex:1;min-width:200px;">
        <label>Cari Kode / Pemain / Sesi</label>
        <input class="input" id="voucherSearchInput" placeholder="Ketik untuk memfilter..." value="${escapeHtml(state.voucherSearch)}" />
      </div>
      <div class="field" style="width:170px;">
        <label>Filter Status</label>
        <select class="select" id="voucherFilterSelect">
          <option value="all" ${state.voucherFilter === 'all' ? 'selected' : ''}>Semua Status</option>
          <option value="unused" ${state.voucherFilter === 'unused' ? 'selected' : ''}>unused</option>
          <option value="active" ${state.voucherFilter === 'active' ? 'selected' : ''}>active</option>
          <option value="used" ${state.voucherFilter === 'used' ? 'selected' : ''}>used</option>
          <option value="disabled" ${state.voucherFilter === 'disabled' ? 'selected' : ''}>disabled</option>
        </select>
      </div>
    </div>

    <div class="table-wrap">
      <table class="cms-table">
        <thead>
          <tr>
            <th>Kode</th>
            <th>Status</th>
            <th>Session</th>
            <th>Pemain</th>
            <th>Waktu</th>
            <th>Catatan</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml || '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);">Tidak ada voucher yang cocok.</td></tr>'}</tbody>
      </table>
    </div>
  `;

  document.getElementById('bulkGenBtn')?.addEventListener('click', async () => {
    const prefix = document.getElementById('bulkPrefix').value.trim() || 'CLAW';
    const count = Math.max(1, Math.min(200, Number(document.getElementById('bulkCount').value) || 10));
    const notes = document.getElementById('bulkNotes').value.trim();
    const list = Array.from({ length: count }, () => ({
      code: generateVoucherCode(prefix, 6),
      status: 'unused',
      notes,
    }));
    const res = await adminClient.manageVouchers(state.pin, 'add_many', { vouchers: list });
    if (res?.ok) {
      state.vouchers = res.vouchers;
      showToast(`${res.added} voucher berhasil dibuat!`, 'success');
      renderVouchersTab();
    } else {
      showToast(res?.error || 'Gagal membuat voucher', 'error');
    }
  });

  document.getElementById('addManualBtn')?.addEventListener('click', async () => {
    const code = document.getElementById('manualCode').value.trim().toUpperCase();
    if (!code) return showToast('Masukkan kode voucher.', 'error');
    const res = await adminClient.manageVouchers(state.pin, 'add_many', { vouchers: [{ code, status: 'unused', notes: 'Manual' }] });
    if (res?.ok) {
      state.vouchers = res.vouchers;
      showToast(res.added ? `Voucher ${code} ditambahkan.` : `Voucher ${code} sudah ada.`, res.added ? 'success' : 'error');
      renderVouchersTab();
    }
  });

  document.getElementById('importCsvInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const list = [];
    lines.forEach((line, i) => {
      const cols = parseCsvLine(line);
      if (i === 0 && cols[0]?.toLowerCase() === 'code') return;
      if (!cols[0]) return;
      list.push({
        code: cols[0].toUpperCase(),
        status: ['unused', 'active', 'used', 'disabled'].includes(cols[1]) ? cols[1] : 'unused',
        notes: cols[6] || cols[2] || 'Imported CSV',
      });
    });
    if (list.length === 0) return showToast('File CSV kosong / format tidak valid.', 'error');
    const res = await adminClient.manageVouchers(state.pin, 'add_many', { vouchers: list });
    if (res?.ok) {
      state.vouchers = res.vouchers;
      showToast(`Import selesai: ${res.added} masuk, ${res.skipped} duplikat.`, 'success');
      renderVouchersTab();
    }
  });

  document.getElementById('exportCsvBtn')?.addEventListener('click', () => {
    const header = 'code,status,session_id,player_name,claimed_at,used_at,notes';
    const body = state.vouchers.map((v) =>
      [v.code, v.status, v.session_id, v.player_name, v.claimed_at, v.used_at, v.notes].map(csvEscape).join(',')
    );
    downloadTextFile(`vouchers-${getTodayWIB()}.csv`, [header, ...body].join('\n'), 'text/csv;charset=utf-8');
    showToast('File CSV diunduh!', 'success');
  });

  document.getElementById('voucherSearchInput')?.addEventListener('input', (e) => {
    state.voucherSearch = e.target.value;
    renderVouchersTab();
  });
  document.getElementById('voucherFilterSelect')?.addEventListener('change', (e) => {
    state.voucherFilter = e.target.value;
    renderVouchersTab();
  });

  el.tabContent.querySelectorAll('[data-v-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.vAction;
      const code = btn.dataset.code;
      let res;
      if (action === 'reset') {
        res = await adminClient.manageVouchers(state.pin, 'set_status', { code, status: 'unused' });
      } else if (action === 'disable') {
        res = await adminClient.manageVouchers(state.pin, 'set_status', { code, status: 'disabled' });
      } else if (action === 'delete') {
        if (!confirm(`Hapus voucher ${code}?`)) return;
        res = await adminClient.manageVouchers(state.pin, 'delete', { code });
      }
      if (res?.ok) {
        state.vouchers = res.vouchers;
        showToast(`Voucher ${code} diperbarui.`, 'success');
        renderVouchersTab();
      } else {
        showToast(res?.error || 'Gagal memperbarui voucher.', 'error');
      }
    });
  });
}

/* =====================================================================
 * TAB 5: SESSIONS & LOGS
 * ===================================================================== */
function renderSessionsTab() {
  const sessionList = Object.values(state.sessions || {})
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
    .slice(0, 25);

  const sessionRows = sessionList.map((s) => `
    <tr>
      <td class="mono" style="font-weight:700;">${escapeHtml(s.session_id)}</td>
      <td><span class="badge ${s.state === 'PLAYING' ? 'active' : s.state === 'RESULT' ? 'unused' : 'used'}">${escapeHtml(s.state)}</span></td>
      <td>${escapeHtml(s.player_name || '—')}</td>
      <td class="mono">${escapeHtml(s.voucher_code || '—')}</td>
      <td>${escapeHtml(s.result_status === 'win' ? `WIN: ${s.result_prize_name}` : s.result_status || '—')}</td>
      <td style="font-size:0.76rem;color:var(--text-muted);">${escapeHtml(formatTime(s.updated_at))}</td>
    </tr>
  `).join('');

  const logRows = state.logs.slice(0, 80).map((l) => `
    <tr>
      <td style="font-size:0.74rem;color:var(--text-muted);white-space:nowrap;">${escapeHtml(formatTime(l.timestamp))}</td>
      <td class="mono" style="font-size:0.78rem;font-weight:700;">${escapeHtml(l.event)}</td>
      <td class="mono" style="font-size:0.76rem;">${escapeHtml(l.session_id || '—')}</td>
      <td class="mono" style="font-size:0.76rem;">${escapeHtml(l.voucher_code || '—')}</td>
      <td>${escapeHtml(l.player_name || '—')}</td>
      <td class="log-detail">${escapeHtml(l.detail_json || '')}</td>
    </tr>
  `).join('');

  el.tabContent.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;">
      <div>
        <h2 class="section-heading">Monitoring Sesi &amp; Audit Logs</h2>
        <p class="section-sub">Sesi aktif booth saat ini: <strong class="mono" style="color:var(--primary);">${escapeHtml(state.currentSessionId || '—')}</strong></p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-sm" type="button" id="refreshDataBtn">Refresh Data</button>
        <button class="btn btn-danger btn-sm" type="button" id="forceResetSessionBtn">Reset Sesi Booth</button>
        <button class="btn btn-ghost btn-sm" type="button" id="clearLogsBtn">Hapus Log</button>
      </div>
    </div>

    <div class="table-wrap">
      <table class="cms-table">
        <thead>
          <tr>
            <th>Session ID</th>
            <th>State</th>
            <th>Pemain</th>
            <th>Voucher</th>
            <th>Hasil</th>
            <th>Update Terakhir</th>
          </tr>
        </thead>
        <tbody>${sessionRows || '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);">Belum ada data sesi.</td></tr>'}</tbody>
      </table>
    </div>

    <div>
      <h3 class="section-heading">Audit Logs Terbaru</h3>
    </div>
    <div class="table-wrap">
      <table class="cms-table">
        <thead>
          <tr>
            <th>Waktu</th>
            <th>Event</th>
            <th>Session</th>
            <th>Voucher</th>
            <th>Pemain</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>${logRows || '<tr><td colspan="6" style="text-align:center;color:var(--text-muted);">Belum ada log aktivitas.</td></tr>'}</tbody>
      </table>
    </div>
  `;

  document.getElementById('refreshDataBtn')?.addEventListener('click', () => authenticate(state.pin));

  document.getElementById('forceResetSessionBtn')?.addEventListener('click', async () => {
    if (!confirm('Paksa reset sesi aktif booth ke IDLE & buat QR baru? Voucher aktif akan ditandai used.')) return;
    const res = await adminClient.resetSession(state.pin);
    if (res?.ok) {
      state.currentSessionId = res.current_session_id;
      state.sessions = res.sessions;
      state.vouchers = res.vouchers;
      el.editorSubStatus.textContent = `Backend: ${modeLabel(adminClient.getMode())} • Sesi aktif: ${state.currentSessionId}`;
      showToast(`Sesi booth direset ke ${state.currentSessionId}`, 'success');
      renderSessionsTab();
    }
  });

  document.getElementById('clearLogsBtn')?.addEventListener('click', async () => {
    if (!confirm('Hapus semua log aktivitas?')) return;
    const res = await adminClient.clearLogs(state.pin);
    if (res?.ok) {
      state.logs = [];
      showToast('Log dibersihkan.', 'success');
      renderSessionsTab();
    }
  });
}

/* =====================================================================
 * TAB 6: EXPORT / IMPORT JSON
 * ===================================================================== */
function renderExportTab() {
  const bundle = {
    exported_at: new Date().toISOString(),
    config: state.config,
    prizes: state.prizes,
    vouchers: state.vouchers,
  };
  const jsonText = JSON.stringify(bundle, null, 2);

  el.tabContent.innerHTML = `
    <div>
      <h2 class="section-heading">Export &amp; Import Konfigurasi JSON</h2>
      <p class="section-sub">Simpan cadangan tema brand, slot aset, hadiah, dan voucher dalam 1 file JSON untuk dipindahkan antar event atau booth.</p>
    </div>

    <div style="display:flex;flex-wrap:wrap;gap:10px;">
      <button class="btn btn-primary" type="button" id="downloadJsonBtn">Download Backup JSON</button>
      <label class="btn file-btn">
        Import dari File JSON
        <input type="file" accept=".json,application/json" id="importJsonFile" />
      </label>
      <button class="btn" type="button" id="applyJsonTextBtn">Terapkan JSON di Bawah</button>
    </div>

    <div class="field">
      <label>Payload JSON</label>
      <textarea class="textarea mono" id="jsonPayloadArea" rows="16" style="font-size:0.78rem;line-height:1.45;">${escapeHtml(jsonText)}</textarea>
    </div>
  `;

  document.getElementById('downloadJsonBtn')?.addEventListener('click', () => {
    downloadTextFile(`claw-booth-backup-${getTodayWIB()}.json`, jsonText, 'application/json');
    showToast('Backup JSON diunduh!', 'success');
  });

  document.getElementById('importJsonFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    document.getElementById('jsonPayloadArea').value = await file.text();
    showToast('File JSON dimuat. Klik "Terapkan JSON di Bawah" untuk menyimpan.', 'success');
  });

  document.getElementById('applyJsonTextBtn')?.addEventListener('click', async () => {
    try {
      const parsed = JSON.parse(document.getElementById('jsonPayloadArea').value);
      const res = await adminClient.importAll(state.pin, parsed);
      if (!res?.ok) throw new Error(res?.error || 'Import gagal');
      state.config = res.config || state.config;
      state.prizes = res.prizes || state.prizes;
      state.vouchers = res.vouchers || state.vouchers;
      applyTheme(state.config);
      showToast('Import JSON berhasil diterapkan!', 'success');
    } catch (err) {
      showToast(`JSON tidak valid: ${err.message}`, 'error');
    }
  });
}

/* =====================================================================
 * EVENTS & BOOT
 * ===================================================================== */
el.pinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showPinError('');
  const pin = el.pinInput.value.trim();
  if (!pin) return;
  el.pinSubmitBtn.disabled = true;
  el.pinSubmitBtn.textContent = 'Memeriksa PIN...';
  try {
    await authenticate(pin);
  } catch (err) {
    showPinError(err.message || 'PIN salah.');
  } finally {
    el.pinSubmitBtn.disabled = false;
    el.pinSubmitBtn.textContent = 'Buka Editor';
  }
});

el.saveAllBtn.addEventListener('click', saveConfigAndPrizes);
el.logoutBtn.addEventListener('click', () => {
  state.pin = '';
  el.pinInput.value = '';
  el.editorShell.classList.add('hidden');
  el.pinScreen.classList.remove('hidden');
});

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

(async function init() {
  await adminClient.init();
  const mode = adminClient.getMode();
  el.backendBadge.textContent = `Backend: ${modeLabel(mode)}${mode !== 'gas' ? ' (PIN default: 2026)' : ''}`;
})();
