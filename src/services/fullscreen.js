/**
 * Cross-browser auto-fullscreen helper (Chrome Android, Safari, Firefox, Edge, Android TV).
 * Note: Chrome Android only permits requestFullscreen() during trusted activation events
 * (click / touchend / keydown) — NOT on page load or pointerdown.
 */

export function isFullscreenActive() {
  return Boolean(
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement ||
    (window.matchMedia && window.matchMedia('(display-mode: fullscreen)').matches)
  );
}

export function requestAppFullscreen() {
  if (isFullscreenActive()) return Promise.resolve(true);
  const el = document.documentElement;
  const req =
    el.requestFullscreen ||
    el.webkitRequestFullscreen ||
    el.mozRequestFullScreen ||
    el.msRequestFullscreen;

  if (!req) return Promise.resolve(false);

  try {
    const result = req.call(el, { navigationUI: 'hide' });
    if (result && typeof result.then === 'function') {
      return result.then(() => true).catch(() => {
        try {
          const r2 = req.call(el);
          return r2 && typeof r2.then === 'function'
            ? r2.then(() => true).catch(() => false)
            : true;
        } catch {
          return false;
        }
      });
    }
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

export function enableAutoFullscreen(onChange = null) {
  const notify = () => {
    if (typeof onChange === 'function') onChange(isFullscreenActive());
  };

  // 1) Try immediately on load (succeeds in kiosk/PWA/WebView environments)
  requestAppFullscreen().then(notify);

  // 2) Trusted user-activation events supported by Chrome Android (click, touchend, keydown)
  const onActivate = () => {
    if (!isFullscreenActive()) {
      requestAppFullscreen().then(notify);
    }
  };
  window.addEventListener('click', onActivate, { passive: true });
  window.addEventListener('touchend', onActivate, { passive: true });
  window.addEventListener('keydown', onActivate, { passive: true });

  // 3) Sync UI whenever fullscreen state changes
  ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach((evt) => {
    document.addEventListener(evt, notify);
  });

  // 4) Re-check on tab return
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) notify();
  });

  notify();
}
