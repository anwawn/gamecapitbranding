/**
 * Adaptive short-polling controller with in-flight guard & exponential backoff.
 * Matches brief spec: 350-500ms while PLAYING, 1500-2000ms while IDLE.
 */

export class AdaptivePoller {
  constructor(task, getIntervalMs, options = {}) {
    this.task = task;
    this.getIntervalMs = getIntervalMs;
    this.maxBackoffMs = options.maxBackoffMs || 8000;
    this.timer = null;
    this.inFlight = false;
    this.running = false;
    this.errorCount = 0;
  }

  start(immediate = true) {
    if (this.running) return;
    this.running = true;
    this.errorCount = 0;
    if (immediate) {
      this.tick();
    } else {
      this.schedule();
    }
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  triggerNow() {
    if (!this.running || this.inFlight) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.tick();
  }

  schedule() {
    if (!this.running) return;
    const base = Math.max(180, Number(this.getIntervalMs()) || 1500);
    const delay = this.errorCount > 0
      ? Math.min(this.maxBackoffMs, base * Math.pow(1.75, this.errorCount))
      : base;
    this.timer = setTimeout(() => this.tick(), delay);
  }

  async tick() {
    if (!this.running) return;
    if (this.inFlight) {
      this.schedule();
      return;
    }
    this.inFlight = true;
    try {
      await this.task();
      this.errorCount = 0;
    } catch {
      this.errorCount = Math.min(6, this.errorCount + 1);
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
