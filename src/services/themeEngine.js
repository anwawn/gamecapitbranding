/**
 * Injects Glassmorphism CSS custom properties from brand config onto :root.
 */

import { THEME_PRESETS } from '../config/defaults.js';
import { hexToRgb } from '../utils/format.js';

export function applyTheme(config = {}) {
  const preset = THEME_PRESETS[config.preset_id] || THEME_PRESETS.cyber_glass;
  const tokens = { ...preset.tokens, ...(config.tokens || {}) };
  const root = document.documentElement.style;

  const opacity = Math.max(0.04, Math.min(0.45, Number(tokens.glassOpacity ?? 0.14)));
  const blurPx = Math.max(0, Math.min(40, Number(tokens.glassBlur ?? 18)));
  const borderGlow = Math.max(0.06, Math.min(0.7, Number(tokens.borderGlow ?? 0.28)));
  const bgRgb = hexToRgb(tokens.bgTint || '#070B1E');

  root.setProperty('--bg-tint', tokens.bgTint || '#070B1E');
  root.setProperty('--bg-tint-secondary', tokens.bgTintSecondary || tokens.bgTint || '#160B36');
  root.setProperty('--primary', tokens.primary || '#00F0FF');
  root.setProperty('--secondary', tokens.secondary || '#8B5CF6');
  root.setProperty('--accent', tokens.accent || '#FF4FD8');
  root.setProperty('--text-primary', tokens.textPrimary || '#F4F8FF');
  root.setProperty('--text-muted', tokens.textMuted || '#A6B4D6');
  root.setProperty('--glass-bg', `rgba(255, 255, 255, ${opacity})`);
  root.setProperty('--glass-bg-strong', `rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, ${Math.min(0.88, opacity + 0.5)})`);
  root.setProperty('--glass-blur', `blur(${blurPx}px)`);
  root.setProperty('--glass-border', `rgba(255, 255, 255, ${borderGlow})`);
  root.setProperty('--glass-border-subtle', `rgba(255, 255, 255, ${(borderGlow * 0.52).toFixed(3)})`);
  root.setProperty('--font-display', tokens.fontDisplay || "'Space Grotesk', 'Segoe UI', sans-serif");
  root.setProperty('--font-body', tokens.fontBody || "'Plus Jakarta Sans', 'Segoe UI', sans-serif");

  return tokens;
}

export function showToast(message, type = 'info', duration = 2600) {
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(8px)';
    el.style.transition = 'all 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, duration);
}
