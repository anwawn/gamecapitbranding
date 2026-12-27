/**
 * Cross-browser auto-fullscreen helper (Chrome, Edge, Firefox, Safari, Android TV Browser).
 * Attempts fullscreen immediately on load (works on kiosk/PWA/WebView) and on the
 * very first user interaction / TV remote keypress (required by standard browser policies).
 */

function isFullscreenActive() {
  return Boolean(
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement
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

export function enableAutoFullscreen() {
  // 1) Try immediately on load (works in kiosk browsers, PWAs, Android TV WebViews)
  requestAppFullscreen();

  // 2) Fallback: trigger automatically on first tap, click, touch, or TV remote key
  const onInteract = () => {
    if (!isFullscreenActive()) {
      requestAppFullscreen();
    }
  };

  window.addEventListener('pointerdown', onInteract, { passive: true });
  window.addEventListener('touchstart', onInteract, { passive: true });
  window.addEventListener('keydown', onInteract, { passive: true });
  window.addEventListener('click', onInteract, { passive: true });

  // 3) Re-attempt after visibility returns (e.g., switching tabs/apps on Android TV)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !isFullscreenActive()) {
      requestAppFullscreen();
    }
  });
}
