/**
 * Zero-Latency Cross-Network Realtime Control Link (WebRTC DataChannel via PeerJS).
 * Drops D-Pad & DROP latency from ~1,700ms (GAS HTTP) down to ~25-60ms even across
 * completely different Wi-Fi / 4G / 5G networks.
 *
 * Google Apps Script + Sheets remains 100% authoritative for vouchers, prize stock,
 * dynamic win-rate, logs, and CMS configuration.
 */

const PEER_CDNS = [
  'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js',
  'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
];

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

let peerJsLoadPromise = null;

function loadPeerJs() {
  if (typeof window !== 'undefined' && window.Peer) {
    return Promise.resolve(window.Peer);
  }
  if (peerJsLoadPromise) return peerJsLoadPromise;

  peerJsLoadPromise = new Promise((resolve) => {
    let idx = 0;
    const tryNext = () => {
      if (idx >= PEER_CDNS.length) {
        resolve(null);
        return;
      }
      const script = document.createElement('script');
      script.src = PEER_CDNS[idx++];
      script.async = true;
      script.crossOrigin = 'anonymous';
      script.onload = () => resolve(window.Peer || null);
      script.onerror = () => {
        script.remove();
        tryNext();
      };
      document.head.appendChild(script);
    };
    tryNext();
  });

  return peerJsLoadPromise;
}

export function makeBoothPeerId(sessionId) {
  const clean = String(sessionId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return `nclaw-booth-${clean}-p2p`;
}

/**
 * Booth-side host: listens for incoming controller DataChannel for the current session.
 */
export class BoothRealtimeHost {
  constructor(callbacks = {}) {
    this.onControl = callbacks.onControl || (() => {});
    this.onStatus = callbacks.onStatus || (() => {});
    this.peer = null;
    this.conn = null;
    this.sessionId = '';
    this.destroyed = false;
  }

  async openForSession(sessionId) {
    const cleanSid = String(sessionId || '').trim().toUpperCase();
    if (!cleanSid || cleanSid === this.sessionId && this.peer && !this.peer.destroyed) {
      return;
    }
    this.close();
    this.sessionId = cleanSid;

    const PeerCtor = await loadPeerJs();
    if (!PeerCtor || this.destroyed || this.sessionId !== cleanSid) {
      this.onStatus('fallback');
      return;
    }

    const peerId = makeBoothPeerId(cleanSid);
    try {
      const peer = new PeerCtor(peerId, {
        debug: 0,
        config: { iceServers: ICE_SERVERS },
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.peer !== peer) return;
        this.onStatus('ready');
      });

      peer.on('connection', (conn) => {
        if (this.peer !== peer) return;
        // Replace stale connection with the newest controller connection
        if (this.conn && this.conn !== conn) {
          try { this.conn.close(); } catch {}
        }
        this.conn = conn;

        conn.on('open', () => {
          this.onStatus('connected');
          try { conn.send({ type: 'hello', session_id: cleanSid }); } catch {}
        });

        conn.on('data', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'ping') {
            try { conn.send({ type: 'pong', ts: msg.ts }); } catch {}
            return;
          }
          if (msg.type === 'control') {
            this.onControl(msg);
          }
        });

        conn.on('close', () => {
          if (this.conn === conn) {
            this.conn = null;
            this.onStatus('ready');
          }
        });

        conn.on('error', () => {
          if (this.conn === conn) {
            this.conn = null;
            this.onStatus('ready');
          }
        });
      });

      peer.on('error', (err) => {
        // ID temporarily taken after quick refresh -> fallback gracefully to GAS
        if (err && (err.type === 'unavailable-id' || err.type === 'network' || err.type === 'server-error')) {
          this.onStatus('fallback');
        }
      });

      peer.on('disconnected', () => {
        if (this.peer === peer && !peer.destroyed) {
          try { peer.reconnect(); } catch {}
        }
      });
    } catch {
      this.onStatus('fallback');
    }
  }

  sendToController(msg) {
    if (this.conn && this.conn.open) {
      try {
        this.conn.send(msg);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  isConnected() {
    return Boolean(this.conn && this.conn.open);
  }

  close() {
    if (this.conn) {
      try { this.conn.close(); } catch {}
      this.conn = null;
    }
    if (this.peer) {
      try { this.peer.destroy(); } catch {}
      this.peer = null;
    }
  }

  destroy() {
    this.destroyed = true;
    this.close();
  }
}

/**
 * Controller-side client: connects directly to the booth's WebRTC DataChannel.
 */
export class ControllerRealtimeClient {
  constructor(callbacks = {}) {
    this.onMessage = callbacks.onMessage || (() => {});
    this.onStatus = callbacks.onStatus || (() => {});
    this.peer = null;
    this.conn = null;
    this.sessionId = '';
    this.retryTimer = null;
    this.pingTimer = null;
    this.rttMs = null;
    this.closed = false;
  }

  async connect(sessionId) {
    const cleanSid = String(sessionId || '').trim().toUpperCase();
    if (!cleanSid) return;
    this.close();
    this.closed = false;
    this.sessionId = cleanSid;
    this.onStatus('connecting', null);

    const PeerCtor = await loadPeerJs();
    if (!PeerCtor || this.closed) {
      this.onStatus('fallback', null);
      return;
    }

    try {
      const peer = new PeerCtor({
        debug: 0,
        config: { iceServers: ICE_SERVERS },
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.closed || this.peer !== peer) return;
        this._dialBooth(peer, cleanSid);
      });

      peer.on('error', () => {
        if (!this.isConnected()) {
          this.onStatus('fallback', null);
          this._scheduleRetry();
        }
      });
    } catch {
      this.onStatus('fallback', null);
    }
  }

  _dialBooth(peer, cleanSid) {
    const targetId = makeBoothPeerId(cleanSid);
    const conn = peer.connect(targetId, { reliable: true, serialization: 'json' });
    this.conn = conn;

    conn.on('open', () => {
      if (this.closed || this.conn !== conn) return;
      this.onStatus('connected', this.rttMs);
      this._startPing();
    });

    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pong' && typeof msg.ts === 'number') {
        this.rttMs = Math.max(1, Math.round(performance.now() - msg.ts));
        this.onStatus('connected', this.rttMs);
        return;
      }
      this.onMessage(msg);
    });

    conn.on('close', () => {
      this._stopPing();
      if (!this.closed && this.conn === conn) {
        this.conn = null;
        this.onStatus('fallback', null);
        this._scheduleRetry();
      }
    });

    conn.on('error', () => {
      this._stopPing();
      if (!this.closed && this.conn === conn) {
        this.conn = null;
        this.onStatus('fallback', null);
        this._scheduleRetry();
      }
    });
  }

  _startPing() {
    this._stopPing();
    const sendPing = () => {
      if (this.conn && this.conn.open) {
        try { this.conn.send({ type: 'ping', ts: performance.now() }); } catch {}
      }
    };
    sendPing();
    this.pingTimer = setInterval(sendPing, 3500);
  }

  _stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  _scheduleRetry() {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && this.sessionId && !this.isConnected() && this.peer && !this.peer.destroyed) {
        this._dialBooth(this.peer, this.sessionId);
      }
    }, 2800);
  }

  isConnected() {
    return Boolean(this.conn && this.conn.open);
  }

  sendControl(dpadDir, dropRequested = false) {
    if (!this.isConnected()) return false;
    try {
      this.conn.send({
        type: 'control',
        session_id: this.sessionId,
        dpad_dir: String(dpadDir || 'NONE').toUpperCase(),
        drop_requested: Boolean(dropRequested),
        ts: Date.now(),
      });
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closed = true;
    this._stopPing();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.conn) {
      try { this.conn.close(); } catch {}
      this.conn = null;
    }
    if (this.peer) {
      try { this.peer.destroy(); } catch {}
      this.peer = null;
    }
  }
}
