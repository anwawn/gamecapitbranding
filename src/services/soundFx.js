/**
 * Subtle Web Audio arcade SFX synthesizer (zero external audio files needed).
 */

class SoundFx {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.lastMoveTick = 0;
  }

  unlock() {
    if (!this.enabled) return;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  tone(freq, duration = 0.08, type = 'sine', gainVal = 0.06, slideTo = null) {
    if (!this.enabled || !this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(40, slideTo), now + duration);
    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  click() {
    this.tone(520, 0.05, 'triangle', 0.05, 680);
  }

  moveTick() {
    const now = performance.now();
    if (now - this.lastMoveTick < 110) return;
    this.lastMoveTick = now;
    this.tone(175, 0.035, 'square', 0.018, 210);
  }

  pair() {
    this.tone(523.25, 0.1, 'sine', 0.07);
    setTimeout(() => this.tone(659.25, 0.12, 'sine', 0.07), 85);
    setTimeout(() => this.tone(783.99, 0.18, 'triangle', 0.08), 170);
  }

  drop() {
    this.tone(620, 0.28, 'sawtooth', 0.045, 190);
  }

  clamp() {
    this.tone(260, 0.07, 'square', 0.06, 120);
    setTimeout(() => this.tone(190, 0.09, 'triangle', 0.06, 90), 55);
  }

  win() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, i) => {
      setTimeout(() => this.tone(n, 0.26, 'triangle', 0.08), i * 105);
    });
  }

  slip() {
    this.tone(360, 0.18, 'sawtooth', 0.05, 220);
    setTimeout(() => this.tone(220, 0.28, 'sawtooth', 0.05, 110), 150);
  }
}

export const soundFx = new SoundFx();
