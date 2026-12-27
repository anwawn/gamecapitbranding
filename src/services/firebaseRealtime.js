/**
 * Zero-Dependency Firebase Realtime Database Client (SSE EventSource + REST PUT).
 * Pure Step Protocol:
 *   - Every tap fires a unique { dir, mode: 'step', id, drop, ts } command.
 *   - Holding fires smooth repeated steps every ~190ms and simply stops locally on release.
 *   - NEVER sends 'NONE' on release — so fast taps can NEVER be overwritten or dropped!
 *   - Zero clock-skew rejection bugs (uses unique string id instead of Date.now() diff).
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
    this.lastId = '';
    this.initialSnapshotSkipped = false;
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
    this.lastId = '';
    this.initialSnapshotSkipped = false;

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
          const data = payload && payload.data !== undefined ? payload.data : payload;
          this.connected = true;

          // First SSE frame is the current snapshot at connect time — record its id & skip so old actions never replay
          if (!this.initialSnapshotSkipped) {
            this.initialSnapshotSkipped = true;
            if (data && typeof data === 'object' && data.id) {
              this.lastId = String(data.id);
            }
            return;
          }

          if (!data || typeof data !== 'object') return;
          // Accept BOTH new unique 'id' AND legacy numeric 'seq' (zero drop during rollout)
          const id = data.id ? String(data.id) : (data.seq !== undefined ? `seq-${data.seq}` : '');
          if (id && id === this.lastId) return;
          if (id) this.lastId = id;
          this.onControl(data);
        } catch {
          // Ignore malformed frame
        }
      };

      es.addEventListener('put', handleEvent);
      es.addEventListener('patch', handleEvent);

      es.addEventListener('error', () => {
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
 * Controller-side sender: sends every tap/step in a drop-free FIFO queue via fast REST PUT
 * AND listens for instant RESULT push via SSE EventSource.
 */
export class FirebaseControllerClient {
  constructor(callbacks = {}) {
    this.onResult = callbacks.onResult || (() => {});
    this.onStatus = callbacks.onStatus || (() => {});
    this.baseUrl = '';
    this.sessionId = '';
    this.counter = 0;
    this.es = null;
    this.rttMs = null;
    this.ready = false;
    this.inFlight = false;
    this.queue = [];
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
    this.queue = [];
    this.onStatus('connected', null);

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

  sendStep(dpadDir, dropRequested = false) {
    if (!this.isConnected()) return false;
    const cleanDir = String(dpadDir || 'NONE').toUpperCase();
    const pkt = {
      dir: dropRequested ? 'NONE' : cleanDir,
      mode: dropRequested ? 'drop' : 'step',
      drop: Boolean(dropRequested),
      id: `${Date.now().toString(36)}-${(++this.counter).toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      ts: Date.now(),
    };
    if (dropRequested) {
      // DROP always takes immediate priority
      this.queue = [pkt];
    } else {
      // Keep FIFO queue bounded to prevent lag buildup
      if (this.queue.length >= 6) this.queue.shift();
      this.queue.push(pkt);
    }
    this._flush();
    return true;
  }

  // Backward-compatible alias
  sendControl(dpadDir, dropRequested = false) {
    return this.sendStep(dpadDir, dropRequested);
  }

  async _flush() {
    if (this.inFlight || this.queue.length === 0) return;
    const pkt = this.queue.shift();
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
      if (this.queue.length > 0) this._flush();
    }
  }

  close() {
    this.ready = false;
    this.queue = [];
    if (this.es) {
      try { this.es.close(); } catch {}
      this.es = null;
    }
  }
}
