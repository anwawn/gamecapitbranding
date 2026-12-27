/**
 * Zero-Dependency Firebase Realtime Database Client (SSE EventSource + REST PUT).
 * Delivers ~50-120ms real-time D-Pad & DROP control across ANY Wi-Fi / 4G / 5G carrier
 * (bypasses CGNAT / WebRTC firewalls completely via standard HTTPS port 443).
 *
 * Uses Firebase's native REST Streaming API (text/event-stream) — zero external SDK!
 * Works out of the box once the user pastes their RTDB URL in /editor:
 *   e.g. https://my-claw-default-rtdb.asia-southeast1.firebasedatabase.app
 */

export function normalizeRtdbUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!/^https:\/\/[a-z0-9.-]+\.(firebaseio\.com|firebasedatabase\.app)$/i.test(clean)) {
    return '';
  }
  return clean;
}

/**
 * Booth-side listener: subscribes to sessions/{sessionId}/ctrl via SSE EventSource.
 */
export class FirebaseBoothStream {
  constructor(callbacks = {}) {
    this.onControl = callbacks.onControl || (() => {});
    this.onStatus = callbacks.onStatus || (() => {});
    this.baseUrl = '';
    this.sessionId = '';
    this.es = null;
    this.lastSeq = -1;
    this.connected = false;
  }

  open(rtdbUrl, sessionId) {
    const cleanUrl = normalizeRtdbUrl(rtdbUrl);
    const cleanSid = String(sessionId || '').trim().toUpperCase();
    if (!cleanUrl || !cleanSid) {
      this.close();
      return;
    }
    if (cleanUrl === this.baseUrl && cleanSid === this.sessionId && this.es) {
      return;
    }
    this.close();
    this.baseUrl = cleanUrl;
    this.sessionId = cleanSid;
    this.lastSeq = -1;

    if (typeof EventSource === 'undefined') {
      this.onStatus('unsupported');
      return;
    }

    const streamUrl = `${cleanUrl}/sessions/${encodeURIComponent(cleanSid)}/ctrl.json`;
    try {
      const es = new EventSource(streamUrl);
      this.es = es;

      es.addEventListener('open', () => {
        this.connected = true;
        this.onStatus('connected');
      });

      const handleEvent = (evt) => {
        if (!evt || !evt.data) return;
        try {
          const payload = JSON.parse(evt.data);
          // Firebase SSE format: { path: "/", data: { ... } }
          const data = payload && payload.data !== undefined ? payload.data : payload;
          if (!data || typeof data !== 'object') return;
          const seq = Number(data.seq ?? -1);
          // Ignore stale initial snapshot on reconnect older than 10 seconds
          if (data.ts && Date.now() - Number(data.ts) > 10000 && this.lastSeq === -1) {
            this.lastSeq = seq;
            return;
          }
          if (seq >= 0 && seq === this.lastSeq) return;
          this.lastSeq = seq;
          this.connected = true;
          this.onControl(data);
        } catch {
          // Ignore malformed event
        }
      };

      es.addEventListener('put', handleEvent);
      es.addEventListener('patch', handleEvent);

      es.addEventListener('error', () => {
        // EventSource auto-reconnects automatically
        this.connected = false;
        this.onStatus('reconnecting');
      });
    } catch {
      this.connected = false;
      this.onStatus('error');
    }
  }

  async publishResult(won, prize = null) {
    if (!this.baseUrl || !this.sessionId) return false;
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(this.sessionId)}/result.json`;
    try {
      await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          won: Boolean(won),
          prize: won && prize ? prize : null,
          ts: Date.now(),
        }),
      });
      return true;
    } catch {
      return false;
    }
  }

  async clearSession(sessionId = '') {
    const sid = String(sessionId || this.sessionId || '').trim().toUpperCase();
    if (!this.baseUrl || !sid) return;
    try {
      await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(sid)}.json`, {
        method: 'DELETE',
      });
    } catch {}
  }

  isConnected() {
    return this.connected && Boolean(this.es);
  }

  close() {
    this.connected = false;
    if (this.es) {
      try { this.es.close(); } catch {}
      this.es = null;
    }
  }
}

/**
 * Controller-side sender: sends D-Pad & DROP straight to Firebase RTDB via fast HTTP PUT
 * AND listens for instant RESULT push via SSE EventSource.
 */
export class FirebaseControllerClient {
  constructor(callbacks = {}) {
    this.onResult = callbacks.onResult || (() => {});
    this.onStatus = callbacks.onStatus || (() => {});
    this.baseUrl = '';
    this.sessionId = '';
    this.seq = 0;
    this.es = null;
    this.rttMs = null;
    this.ready = false;
    this.inFlight = false;
    this.pending = null;
  }

  connect(rtdbUrl, sessionId) {
    const cleanUrl = normalizeRtdbUrl(rtdbUrl);
    const cleanSid = String(sessionId || '').trim().toUpperCase();
    if (!cleanUrl || !cleanSid) {
      this.close();
      return false;
    }
    if (cleanUrl === this.baseUrl && cleanSid === this.sessionId && this.ready) {
      return true;
    }
    this.close();
    this.baseUrl = cleanUrl;
    this.sessionId = cleanSid;
    this.ready = true;
    this.seq = 1;
    this.onStatus('connected', null);

    // Subscribe to instant result push from booth
    if (typeof EventSource !== 'undefined') {
      try {
        const resUrl = `${cleanUrl}/sessions/${encodeURIComponent(cleanSid)}/result.json`;
        const es = new EventSource(resUrl);
        this.es = es;
        const onData = (evt) => {
          try {
            const payload = JSON.parse(evt.data);
            const data = payload && payload.data !== undefined ? payload.data : payload;
            if (data && typeof data === 'object' && typeof data.won === 'boolean') {
              this.onResult(data);
            }
          } catch {}
        };
        es.addEventListener('put', onData);
        es.addEventListener('patch', onData);
      } catch {}
    }

    // Warm up HTTPS TLS connection to Firebase edge immediately (~50ms later inputs!)
    this.ping();
    return true;
  }

  async ping() {
    if (!this.baseUrl || !this.sessionId) return;
    const t0 = performance.now();
    try {
      await fetch(`${this.baseUrl}/sessions/${encodeURIComponent(this.sessionId)}/ctrl.json`, {
        method: 'GET',
        cache: 'no-store',
      });
      this.rttMs = Math.max(1, Math.round(performance.now() - t0));
      this.onStatus('connected', this.rttMs);
    } catch {
      this.onStatus('error', null);
    }
  }

  isConnected() {
    return this.ready && Boolean(this.baseUrl && this.sessionId);
  }

  sendControl(dpadDir, dropRequested = false) {
    if (!this.isConnected()) return false;
    this.pending = {
      dir: String(dpadDir || 'NONE').toUpperCase(),
      drop: Boolean(dropRequested),
      seq: ++this.seq,
      ts: Date.now(),
    };
    this._flush();
    return true;
  }

  async _flush() {
    if (this.inFlight || !this.pending) return;
    const pkt = this.pending;
    this.pending = null;
    this.inFlight = true;
    const t0 = performance.now();
    try {
      const url = `${this.baseUrl}/sessions/${encodeURIComponent(this.sessionId)}/ctrl.json`;
      await fetch(url, {
        method: 'PUT',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pkt),
      });
      this.rttMs = Math.max(1, Math.round(performance.now() - t0));
      this.onStatus('connected', this.rttMs);
    } catch {
      this.onStatus('error', null);
    } finally {
      this.inFlight = false;
      if (this.pending) this._flush();
    }
  }

  close() {
    this.ready = false;
    this.pending = null;
    if (this.es) {
      try { this.es.close(); } catch {}
      this.es = null;
    }
  }
}
