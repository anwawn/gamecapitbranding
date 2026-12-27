/**
 * 2.5D HTML5 Canvas Claw Machine Engine — Physics-Feel Edition (60fps).
 * Features:
 *   - Real ball-to-ball collision & jostle physics when the claw drops and lands
 *   - Organic claw gantry inertia, cable spring bounce, pendulum swing, & hinged 3-prong grip
 *   - Natural slip/near-miss physics: balls wobble, slip out, tumble, bounce twice, roll & stay
 *     where they landed (never teleporting back to a grid home!)
 *   - Strict hit-detection: dropping on empty space or chute ALWAYS lifts an empty claw
 *   - Full custom asset slot support: background_layer, claw_head, claw_arm, chute_zone, prize sprites
 */

import { tierColor } from '../utils/format.js';

export class ClawCanvasEngine {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onResolveNeeded = callbacks.onResolveNeeded || (async () => ({ won: false, prize: null }));
    this.onSequenceDone = callbacks.onSequenceDone || (() => {});
    this.onSound = callbacks.onSound || (() => {});

    this.rafId = null;
    this.lastTime = performance.now();
    this.time = 0;

    // Logical canvas dimensions (portrait 4:5 internal aspect, scales crisp with DPR)
    this.logicalW = 640;
    this.logicalH = 780;

    // Cabinet playfield inner bounds (logical coordinates)
    this.box = {
      left: 52,
      right: 588,
      top: 72,
      bottom: 690,
      floorTop: 484,
      floorBottom: 668,
    };

    // Chute location in normalized playfield space (front-left)
    this.chute = { nx: 0.16, ny: 0.80 };
    this.grabRadius = 0.115;

    this.theme = {
      primary: '#00F0FF',
      secondary: '#8B5CF6',
      accent: '#FF4FD8',
      bgTint: '#070B1E',
      bgTintSecondary: '#160B36',
    };

    this.images = new Map();
    this.assets = {};

    this.mode = 'IDLE'; // IDLE | PLAYING | SEQUENCE | RESULT
    this.dpadDir = 'NONE';
    this.lastDirAt = 0; // deadman watchdog for held movement
    this.nudgeTarget = null; // { nx, ny } for crisp discrete step movement (eliminates HTTP runaway!)

    this.claw = {
      nx: 0.52,
      ny: 0.44,
      vx: 0,
      vy: 0,
      cableLen: 0,
      cableVel: 0,
      open: 0.85,
      openTarget: 0.85,
      sway: 0,
      swayVel: 0,
      jolt: 0,
      motorVib: 0,
      recoil: 0,
    };

    this.seq = {
      phase: 'NONE', // DESCEND | CLAMP | WAIT_RESOLVE | LIFT | CARRY | SLIP_FALL | DROP_INTO_CHUTE | SETTLE_DELAY
      timer: 0,
      targetItem: null,
      hitTarget: false,
      grabbedItem: null,
      resolvePromise: null,
      resolvedData: null,
      slipTriggered: false,
      slipAtCarry: false,
      slipProgress: 0.58,
      grabOffsetNx: 0,
      grabOffsetNy: 0,
      wobbleFreq: 9,
      wobbleDir: 1,
    };

    this.prizeDefs = [];
    this.items = [];
    this.particles = [];
    this.ripples = [];
    this.ambientDust = Array.from({ length: 28 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 1.1 + Math.random() * 2.6,
      speed: 0.008 + Math.random() * 0.022,
      drift: (Math.random() - 0.5) * 0.008,
      alpha: 0.14 + Math.random() * 0.34,
    }));

    this.resize();
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
  }

  start() {
    if (this.rafId) return;
    this.lastTime = performance.now();
    const loop = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
      this.lastTime = now;
      this.update(dt);
      this.render();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    window.removeEventListener('resize', this._onResize);
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(200, Math.floor(rect.width));
    const h = Math.max(240, Math.floor(rect.height));
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
  }

  updateConfig(config = {}, prizes = []) {
    if (config.tokens) {
      this.theme = {
        primary: config.tokens.primary || '#00F0FF',
        secondary: config.tokens.secondary || '#8B5CF6',
        accent: config.tokens.accent || '#FF4FD8',
        bgTint: config.tokens.bgTint || '#070B1E',
        bgTintSecondary: config.tokens.bgTintSecondary || '#160B36',
      };
    }

    const nextAssets = config.assets || {};
    this.assets = nextAssets;
    for (const key of ['background_layer', 'claw_head', 'claw_arm', 'chute_zone']) {
      if (nextAssets[key]) this.preloadImage(nextAssets[key]);
    }

    const sig = JSON.stringify((prizes || []).map((p) => `${p.prize_id}:${p.name}:${p.value_tier}:${p.image_url || ''}`));
    if (sig !== this._prizeSig) {
      this._prizeSig = sig;
      this.prizeDefs = Array.isArray(prizes) ? prizes : [];
      for (const p of this.prizeDefs) {
        if (p.image_url) this.preloadImage(p.image_url);
      }
      if (this.seq.phase === 'NONE') {
        this.populateItems();
      }
    }
  }

  preloadImage(url) {
    if (!url || this.images.has(url)) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const entry = { img, loaded: false, error: false };
    img.onload = () => { entry.loaded = true; };
    img.onerror = () => { entry.error = true; };
    img.src = url;
    this.images.set(url, entry);
  }

  getImage(url) {
    if (!url) return null;
    const entry = this.images.get(url);
    return entry && entry.loaded ? entry.img : null;
  }

  populateItems() {
    const defs = this.prizeDefs.length > 0
      ? this.prizeDefs
      : [
          { prize_id: 'D1', name: 'Sticker Pack', value_tier: 1, image_url: '' },
          { prize_id: 'D2', name: 'Keychain', value_tier: 2, image_url: '' },
          { prize_id: 'D3', name: 'Tumbler', value_tier: 3, image_url: '' },
          { prize_id: 'D4', name: 'Plushie', value_tier: 4, image_url: '' },
          { prize_id: 'D5', name: 'Mystery Box', value_tier: 5, image_url: '' },
        ];

    // Natural staggered cluster avoiding the front-left drop chute well
    const seeds = [
      { nx: 0.19, ny: 0.18 }, { nx: 0.34, ny: 0.15 }, { nx: 0.49, ny: 0.21 }, { nx: 0.65, ny: 0.16 }, { nx: 0.82, ny: 0.20 },
      { nx: 0.27, ny: 0.36 }, { nx: 0.42, ny: 0.38 }, { nx: 0.58, ny: 0.35 }, { nx: 0.74, ny: 0.39 }, { nx: 0.88, ny: 0.36 },
      { nx: 0.37, ny: 0.56 }, { nx: 0.53, ny: 0.54 }, { nx: 0.69, ny: 0.57 }, { nx: 0.84, ny: 0.58 },
      { nx: 0.43, ny: 0.74 }, { nx: 0.59, ny: 0.76 }, { nx: 0.75, ny: 0.75 }, { nx: 0.86, ny: 0.84 },
      { nx: 0.51, ny: 0.87 },
    ];

    this.items = seeds.map((slot, i) => {
      const def = defs[i % defs.length];
      const jitterX = (Math.sin(i * 19.37) * 0.5) * 0.032;
      const jitterY = (Math.cos(i * 41.13) * 0.5) * 0.028;
      return {
        id: `ITEM-${i}`,
        prize_id: def.prize_id,
        name: def.name,
        image_url: def.image_url || '',
        value_tier: Number(def.value_tier) || 1,
        color: tierColor(def.value_tier || 1),
        nx: Math.max(0.11, Math.min(0.90, slot.nx + jitterX)),
        ny: Math.max(0.12, Math.min(0.88, slot.ny + jitterY)),
        vx: 0,
        vy: 0,
        liftZ: 0,
        vz: 0,
        tilt: Math.sin(i * 5.7) * 0.45,
        vTilt: 0,
        squash: 0, // 0 = round, >0 = slightly squashed on landing bounce
        radN: 0.068 + (i % 3) * 0.005, // slightly varied capsule sizes
        glintPhase: i * 1.17,
        alpha: 1,
        visible: true,
        grabbed: false,
        falling: false,
      };
    });

    // Run a few quiet relaxation ticks so the starting pile looks organically nestled
    for (let k = 0; k < 20; k++) {
      this.resolveBallCollisions();
    }
  }

  setMode(mode) {
    if (this.seq.phase !== 'NONE' && mode === 'PLAYING') return;
    this.mode = mode;
    if (mode === 'IDLE') {
      this.dpadDir = 'NONE';
      this.seq.phase = 'NONE';
      this.seq.grabbedItem = null;
      this.seq.targetItem = null;
      this.claw.cableVel = 0;
      this.claw.openTarget = 0.84;
      // Only replenish missing won items smoothly; keep existing pile natural!
      const visibleCount = this.items.filter((i) => i.visible).length;
      if (visibleCount < 14) {
        this.populateItems();
      } else {
        this.items.forEach((it) => {
          it.grabbed = false;
          it.falling = false;
          it.liftZ = 0;
          it.vz = 0;
          it.alpha = 1;
        });
      }
    }
  }

  setDpadDirection(dir) {
    const clean = String(dir || 'NONE').toUpperCase();
    this.dpadDir = clean;
    if (clean !== 'NONE') {
      this.nudgeTarget = null;
      this.lastDirAt = performance.now();
    }
  }

  /**
   * Perform a crisp, bounded single-step move (used on quick taps & slow fallback sync).
   * Guarantees the claw NEVER flies from edge to edge due to network latency.
   */
  nudgeStep(dir, stepX = 0.085, stepY = 0.075) {
    const clean = String(dir || 'NONE').toUpperCase();
    if (clean === 'NONE' || this.mode !== 'PLAYING') return;
    const baseNx = this.nudgeTarget ? this.nudgeTarget.nx : this.claw.nx;
    const baseNy = this.nudgeTarget ? this.nudgeTarget.ny : this.claw.ny;
    let tx = baseNx;
    let ty = baseNy;
    if (clean === 'LEFT') tx -= stepX;
    if (clean === 'RIGHT') tx += stepX;
    if (clean === 'UP') ty -= stepY;
    if (clean === 'DOWN') ty += stepY;
    this.dpadDir = 'NONE';
    this.nudgeTarget = {
      nx: Math.max(0.09, Math.min(0.91, tx)),
      ny: Math.max(0.10, Math.min(0.88, ty)),
    };
    this.onSound('move');
  }

  isOverChute(nx, ny) {
    return Math.hypot(nx - this.chute.nx, ny - this.chute.ny) < 0.165;
  }

  evaluateGrabTarget(nx, ny) {
    if (this.isOverChute(nx, ny)) {
      return { hit: false, item: null, dist: Infinity };
    }
    let best = null;
    let bestDist = Infinity;
    for (const item of this.items) {
      if (!item.visible) continue;
      const dx = item.nx - nx;
      const dy = (item.ny - ny) * 1.1;
      const d = Math.hypot(dx, dy);
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    return {
      hit: Boolean(best && bestDist <= this.grabRadius),
      item: best,
      dist: bestDist,
    };
  }

  triggerDrop() {
    if (this.seq.phase !== 'NONE') return false;
    this.mode = 'SEQUENCE';
    this.dpadDir = 'NONE';
    this.seq.phase = 'DESCEND';
    this.seq.timer = 0;
    this.seq.resolvedData = null;
    this.seq.slipTriggered = false;
    this.seq.grabbedItem = null;

    // Randomize slip feel so every near-miss looks genuinely physical & unpredictable!
    this.seq.slipAtCarry = Math.random() < 0.42;
    this.seq.slipProgress = 0.48 + Math.random() * 0.34;
    this.seq.wobbleFreq = 8 + Math.random() * 5;
    this.seq.wobbleDir = Math.random() < 0.5 ? -1 : 1;

    const hitInfo = this.evaluateGrabTarget(this.claw.nx, this.claw.ny);
    this.seq.targetItem = hitInfo.hit ? hitInfo.item : null;
    this.seq.hitTarget = hitInfo.hit;

    if (hitInfo.hit && hitInfo.item) {
      // Preserve actual slight off-center offset so off-center grabs look authentic!
      this.seq.grabOffsetNx = (hitInfo.item.nx - this.claw.nx) * 0.55;
      this.seq.grabOffsetNy = (hitInfo.item.ny - this.claw.ny) * 0.55;
    } else {
      this.seq.grabOffsetNx = 0;
      this.seq.grabOffsetNy = 0;
    }

    this.claw.openTarget = 1.05;
    this.claw.cableVel = 0;
    this.onSound('drop');

    const dropMeta = {
      hit_target: hitInfo.hit,
      target_prize_id: hitInfo.hit && hitInfo.item ? hitInfo.item.prize_id : '',
      drop_nx: Number(this.claw.nx.toFixed(3)),
      drop_ny: Number(this.claw.ny.toFixed(3)),
    };

    this.seq.resolvePromise = Promise.resolve()
      .then(() => this.onResolveNeeded(dropMeta))
      .then((res) => {
        if (!hitInfo.hit) {
          this.seq.resolvedData = { won: false, prize: null, reason: 'missed_target' };
        } else {
          this.seq.resolvedData = res || { won: false, prize: null };
        }
        return this.seq.resolvedData;
      })
      .catch(() => {
        this.seq.resolvedData = { won: false, prize: null, reason: 'error' };
      });
    return true;
  }

  /** Push neighboring balls outward when the claw slams down or a ball lands */
  impulseNearbyBalls(nx, ny, radius = 0.21, strength = 0.28, exclude = null) {
    for (const item of this.items) {
      if (!item.visible || item === exclude || item.grabbed) continue;
      const dx = item.nx - nx;
      const dy = item.ny - ny;
      const d = Math.hypot(dx, dy);
      if (d > 0.001 && d < radius) {
        const push = (1 - d / radius) * strength;
        item.vx += (dx / d) * push;
        item.vy += (dy / d) * push;
        item.vTilt += (dx >= 0 ? 1 : -1) * push * 8;
        item.squash = Math.min(0.22, item.squash + push * 0.45);
      }
    }
  }

  /** Simple natural ball-to-ball collision & wall containment */
  resolveBallCollisions() {
    const active = this.items.filter((i) => i.visible && !i.grabbed && i.liftZ < 0.08);
    for (let i = 0; i < active.length; i++) {
      const a = active[i];
      for (let j = i + 1; j < active.length; j++) {
        const b = active[j];
        const dx = b.nx - a.nx;
        const dy = b.ny - a.ny;
        const minD = (a.radN + b.radN) * 0.92;
        const d = Math.hypot(dx, dy);
        if (d > 0.0001 && d < minD) {
          const overlap = (minD - d) * 0.5;
          const ux = dx / d;
          const uy = dy / d;
          a.nx -= ux * overlap;
          a.ny -= uy * overlap;
          b.nx += ux * overlap;
          b.ny += uy * overlap;

          // Exchange slight velocity for rolling domino effect
          const rvx = b.vx - a.vx;
          const rvy = b.vy - a.vy;
          const velAlong = rvx * ux + rvy * uy;
          if (velAlong < 0) {
            const imp = -0.58 * velAlong;
            a.vx -= imp * ux;
            a.vy -= imp * uy;
            b.vx += imp * ux;
            b.vy += imp * uy;
            a.vTilt -= imp * 6;
            b.vTilt += imp * 6;
          }
        }
      }

      // Soft cabinet boundary walls
      if (a.nx < 0.11) { a.nx = 0.11; a.vx = Math.abs(a.vx) * 0.45; }
      if (a.nx > 0.91) { a.nx = 0.91; a.vx = -Math.abs(a.vx) * 0.45; }
      if (a.ny < 0.12) { a.ny = 0.12; a.vy = Math.abs(a.vy) * 0.45; }
      if (a.ny > 0.89) { a.ny = 0.89; a.vy = -Math.abs(a.vy) * 0.45; }

      // Keep balls outside the recessed drop chute glass rim
      const cdx = a.nx - this.chute.nx;
      const cdy = a.ny - this.chute.ny;
      const cd = Math.hypot(cdx, cdy);
      const chuteFence = 0.21;
      if (cd < chuteFence && cd > 0.001) {
        const pushOut = chuteFence - cd;
        a.nx += (cdx / cd) * pushOut;
        a.ny += (cdy / cd) * pushOut;
        a.vx += (cdx / cd) * 0.08;
        a.vy += (cdy / cd) * 0.08;
      }
    }
  }

  spawnRipple(nx, ny, color = null) {
    const pt = this.floorPoint(nx, ny);
    this.ripples.push({
      x: pt.x,
      y: pt.y,
      r: 8 * pt.scale,
      maxR: 62 * pt.scale,
      life: 0,
      maxLife: 0.48,
      color: color || this.theme.primary,
    });
  }

  spawnConfetti(x, y, count = 58) {
    const colors = [this.theme.primary, this.theme.secondary, this.theme.accent, '#FACC15', '#FFFFFF'];
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 85 + Math.random() * 260;
      this.particles.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 165,
        size: 4 + Math.random() * 6,
        color: colors[i % colors.length],
        life: 0,
        maxLife: 1.15 + Math.random() * 0.95,
        rot: Math.random() * Math.PI,
        vRot: (Math.random() - 0.5) * 11,
      });
    }
  }

  update(dt) {
    this.time += dt;

    // Ambient floating dust
    for (const d of this.ambientDust) {
      d.y -= d.speed * dt;
      d.x += Math.sin(this.time * 0.7 + d.r * 3) * d.drift * dt;
      if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
      if (d.x < -0.02) d.x = 1.02;
      if (d.x > 1.02) d.x = -0.02;
    }

    // Ripples & confetti particles
    for (let i = this.ripples.length - 1; i >= 0; i--) {
      const rp = this.ripples[i];
      rp.life += dt;
      if (rp.life >= rp.maxLife) this.ripples.splice(i, 1);
    }
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += dt;
      p.vy += 380 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vRot * dt;
      if (p.life >= p.maxLife) this.particles.splice(i, 1);
    }

    // Update free-rolling / falling ball physics
    for (const item of this.items) {
      if (!item.visible || item.grabbed) continue;
      item.nx += item.vx * dt;
      item.ny += item.vy * dt;
      item.tilt += item.vTilt * dt;

      // Ground rolling friction
      const friction = item.liftZ > 0.02 ? 0.992 : 0.86;
      item.vx *= Math.pow(friction, dt * 60);
      item.vy *= Math.pow(friction, dt * 60);
      item.vTilt *= Math.pow(item.liftZ > 0.02 ? 0.985 : 0.82, dt * 60);
      item.squash *= Math.pow(0.75, dt * 60);

      // Gravity & natural floor bounces when falling from a slip!
      if (item.falling) {
        item.vz -= 3.6 * dt;
        item.liftZ += item.vz * dt;
        if (item.liftZ <= 0) {
          item.liftZ = 0;
          if (Math.abs(item.vz) > 0.38) {
            // Bounce off pile with outward roll + jostle neighbors
            item.vz = -item.vz * 0.44;
            item.squash = 0.24;
            item.vx += (Math.random() - 0.5) * 0.26;
            item.vy += (Math.random() - 0.5) * 0.22;
            item.vTilt += (Math.random() - 0.5) * 9;
            this.spawnRipple(item.nx, item.ny, item.color);
            this.impulseNearbyBalls(item.nx, item.ny, 0.20, 0.22, item);
          } else {
            item.vz = 0;
            item.falling = false;
          }
        }
      }
    }
    this.resolveBallCollisions();

    // Smooth spring interpolation for claw open angle, sway & recoil
    this.claw.open += (this.claw.openTarget - this.claw.open) * Math.min(1, dt * 11);
    const swayAccel = -this.claw.sway * 22 - this.claw.swayVel * 3.4;
    this.claw.swayVel += swayAccel * dt;
    this.claw.sway += this.claw.swayVel * dt;
    this.claw.jolt *= Math.pow(0.76, dt * 60);
    this.claw.recoil *= Math.pow(0.78, dt * 60);

    if (this.mode === 'IDLE') {
      const targetNx = 0.50 + Math.sin(this.time * 0.48) * 0.25;
      const targetNy = 0.44 + Math.sin(this.time * 0.96) * 0.14;
      const dx = targetNx - this.claw.nx;
      const dy = targetNy - this.claw.ny;
      this.claw.nx += dx * dt * 2.1;
      this.claw.ny += dy * dt * 2.1;
      this.claw.swayVel += dx * 2.8 * dt * 10;
      this.claw.openTarget = 0.78 + Math.sin(this.time * 1.9) * 0.09;
      this.claw.cableLen += (0.045 - this.claw.cableLen) * dt * 4;
      return;
    }

    if (this.mode === 'PLAYING') {
      // Smooth discrete step nudge (used by slow HTTP fallback & quick taps — zero runaway!)
      if (this.nudgeTarget) {
        const dx = this.nudgeTarget.nx - this.claw.nx;
        const dy = this.nudgeTarget.ny - this.claw.ny;
        const dist = Math.hypot(dx, dy);
        if (dist < 0.004) {
          this.claw.nx = this.nudgeTarget.nx;
          this.claw.ny = this.nudgeTarget.ny;
          this.nudgeTarget = null;
          this.claw.vx *= 0.4;
          this.claw.vy *= 0.4;
        } else {
          const maxStepSpeed = 0.42;
          const vx = Math.max(-maxStepSpeed, Math.min(maxStepSpeed, dx * 9));
          const vy = Math.max(-maxStepSpeed, Math.min(maxStepSpeed, dy * 9));
          this.claw.vx += (vx - this.claw.vx) * Math.min(1, dt * 16);
          this.claw.vy += (vy - this.claw.vy) * Math.min(1, dt * 16);
          this.claw.nx = Math.max(0.09, Math.min(0.91, this.claw.nx + this.claw.vx * dt));
          this.claw.ny = Math.max(0.10, Math.min(0.88, this.claw.ny + this.claw.vy * dt));
          this.claw.swayVel += -this.claw.vx * 1.45 * dt * 8;
        }
        this.claw.cableLen += (0.05 - this.claw.cableLen) * dt * 6;
        this.claw.openTarget = 0.92;
        return;
      }

      // Deadman safety watchdog: if a held direction hasn't been refreshed for 480ms, stop automatically!
      if (this.dpadDir !== 'NONE' && performance.now() - this.lastDirAt > 480) {
        this.dpadDir = 'NONE';
      }

      // Controlled arcade speed so players can aim accurately over capsules
      const speedX = 0.34;
      const speedY = 0.30;
      let moveX = 0;
      let moveY = 0;
      if (this.dpadDir === 'LEFT') moveX = -1;
      if (this.dpadDir === 'RIGHT') moveX = 1;
      if (this.dpadDir === 'UP') moveY = -1;
      if (this.dpadDir === 'DOWN') moveY = 1;

      if (moveX !== 0 || moveY !== 0) {
        this.onSound('move');
      }

      const accel = (moveX !== 0 || moveY !== 0) ? 14 : 11;
      this.claw.vx += (moveX * speedX - this.claw.vx) * Math.min(1, dt * accel);
      this.claw.vy += (moveY * speedY - this.claw.vy) * Math.min(1, dt * accel);

      const nextNx = Math.max(0.09, Math.min(0.91, this.claw.nx + this.claw.vx * dt));
      const nextNy = Math.max(0.10, Math.min(0.88, this.claw.ny + this.claw.vy * dt));
      const dVx = (nextNx - this.claw.nx) / dt - this.claw.vx;
      this.claw.nx = nextNx;
      this.claw.ny = nextNy;

      this.claw.swayVel += (-this.claw.vx * 1.5 + dVx * 0.14) * dt * 8;
      this.claw.cableLen += (0.05 - this.claw.cableLen) * dt * 6;
      this.claw.openTarget = 0.92;
      return;
    }

    if (this.mode === 'SEQUENCE') {
      this.updateSequence(dt);
    }
  }

  updateSequence(dt) {
    const s = this.seq;
    s.timer += dt;

    if (s.phase === 'DESCEND') {
      // Gravity-accelerated cable drop feel
      this.claw.cableVel = Math.min(1.45, this.claw.cableVel + dt * 2.1);
      this.claw.cableLen = Math.min(1, this.claw.cableLen + this.claw.cableVel * dt);
      if (this.claw.cableLen >= 1) {
        this.claw.cableLen = 1;
        this.claw.cableVel = 0;
        this.claw.recoil = 0.045;
        this.claw.swayVel += (Math.random() - 0.5) * 1.4;
        this.spawnRipple(this.claw.nx, this.claw.ny);
        // Physically jostle surrounding balls as the heavy metal claw lands!
        this.impulseNearbyBalls(this.claw.nx, this.claw.ny, 0.23, 0.24, s.targetItem);
        s.phase = 'CLAMP';
        s.timer = 0;
        this.onSound('clamp');
      }
      return;
    }

    if (s.phase === 'CLAMP') {
      this.claw.openTarget = s.hitTarget ? 0.14 : 0.04;
      if (s.targetItem) {
        // Subtle squeeze wobble as prongs close around capsule
        s.targetItem.tilt += Math.sin(this.time * 28) * 0.025;
        s.targetItem.squash = 0.10;
      }
      if (s.timer >= 0.42) {
        s.phase = 'WAIT_RESOLVE';
        s.timer = 0;
      }
      return;
    }

    if (s.phase === 'WAIT_RESOLVE') {
      if (s.resolvedData || s.timer > 3.6) {
        if (!s.resolvedData) s.resolvedData = { won: false, prize: null };
        if (s.hitTarget && s.targetItem) {
          const item = s.targetItem;
          if (s.resolvedData.won && s.resolvedData.prize && s.resolvedData.prize.prize_id !== item.prize_id) {
            item.prize_id = s.resolvedData.prize.prize_id;
            item.name = s.resolvedData.prize.name;
            item.image_url = s.resolvedData.prize.image_url || '';
            item.value_tier = s.resolvedData.prize.value_tier || 1;
            item.color = tierColor(item.value_tier);
            if (item.image_url) this.preloadImage(item.image_url);
          }
          item.grabbed = true;
          item.falling = false;
          s.grabbedItem = item;
        } else {
          s.grabbedItem = null;
          s.resolvedData = { won: false, prize: null, reason: 'missed_target' };
        }
        s.phase = 'LIFT';
        s.timer = 0;
        this.claw.motorVib = 1;
      }
      return;
    }

    if (s.phase === 'LIFT') {
      // Slightly slower heave when carrying a capsule (adds real weight!)
      const liftSpeed = s.grabbedItem ? 0.62 : 0.92;
      this.claw.cableLen = Math.max(0.055, this.claw.cableLen - dt * liftSpeed);
      const liftProgress = 1 - this.claw.cableLen;

      if (s.grabbedItem) {
        const won = Boolean(s.resolvedData && s.resolvedData.won);
        // Subtle nervous wobble as ball rises if losing (telegraphs natural slip!)
        const wobbleAmp = won ? 0.004 : 0.012 + liftProgress * 0.018;
        const wobX = Math.sin(this.time * s.wobbleFreq) * wobbleAmp;
        const wobY = Math.cos(this.time * s.wobbleFreq * 0.7) * wobbleAmp * 0.5;
        s.grabbedItem.nx = this.claw.nx + s.grabOffsetNx + wobX;
        s.grabbedItem.ny = this.claw.ny + s.grabOffsetNy + wobY;
        s.grabbedItem.liftZ = Math.max(0, Math.min(1, liftProgress));
        s.grabbedItem.tilt = Math.sin(this.time * 7.5) * (won ? 0.09 : 0.24);
      }

      if (!s.hitTarget) {
        if (this.claw.cableLen <= 0.06) {
          this.onSound('slip');
          this.claw.openTarget = 0.85;
          s.phase = 'SETTLE_DELAY';
          s.timer = 0;
        }
        return;
      }

      // Natural mid-lift slip (if chosen not to slip during carry)
      const won = Boolean(s.resolvedData && s.resolvedData.won);
      if (!won && !s.slipAtCarry && !s.slipTriggered && liftProgress >= s.slipProgress) {
        this._triggerNaturalSlip();
        return;
      }

      if (this.claw.cableLen <= 0.06) {
        s.phase = 'CARRY';
        s.timer = 0;
        this.claw.jolt = 0.05;
      }
      return;
    }

    if (s.phase === 'CARRY') {
      const dx = this.chute.nx - this.claw.nx;
      const dy = this.chute.ny - this.claw.ny;
      const dist = Math.hypot(dx, dy);
      const speed = 0.52;
      if (dist > 0.03) {
        const vx = (dx / dist) * speed;
        const vy = (dy / dist) * speed;
        this.claw.nx += vx * dt;
        this.claw.ny += vy * dt;
        this.claw.swayVel += -vx * 2.4 * dt * 7;
      }

      const won = Boolean(s.resolvedData && s.resolvedData.won);
      if (s.grabbedItem) {
        const carryWob = won ? 0.005 : 0.018;
        s.grabbedItem.nx = this.claw.nx + s.grabOffsetNx + Math.sin(this.time * s.wobbleFreq) * carryWob;
        s.grabbedItem.ny = this.claw.ny + s.grabOffsetNy;
        s.grabbedItem.liftZ = 0.94;
        s.grabbedItem.tilt = this.claw.sway * 0.45 + Math.sin(this.time * 9) * (won ? 0.06 : 0.22);
      }

      // Super convincing slip while swinging toward chute!
      if (!won && s.slipAtCarry && !s.slipTriggered && s.timer > 0.35 && dist > 0.14) {
        this._triggerNaturalSlip();
        return;
      }

      if (dist <= 0.03) {
        this.claw.nx = this.chute.nx;
        this.claw.ny = this.chute.ny;
        this.claw.openTarget = 1.05;
        this.onSound('win');
        const chutePt = this.floorPoint(this.chute.nx, this.chute.ny);
        this.spawnConfetti(chutePt.x, chutePt.y - 60, 68);
        s.phase = 'DROP_INTO_CHUTE';
        s.timer = 0;
      }
      return;
    }

    if (s.phase === 'SLIP_FALL') {
      this.claw.cableLen = Math.max(0.05, this.claw.cableLen - dt * 0.65);
      const stillFalling = s.grabbedItem && (s.grabbedItem.falling || Math.abs(s.grabbedItem.vz) > 0.05);
      if (s.timer >= 1.15 && !stillFalling) {
        s.grabbedItem = null;
        this.finishSequence();
      }
      return;
    }

    if (s.phase === 'DROP_INTO_CHUTE') {
      if (s.grabbedItem) {
        s.grabbedItem.liftZ -= dt * 2.4;
        s.grabbedItem.tilt += dt * 4;
        s.grabbedItem.alpha = Math.max(0, 1 - s.timer * 1.45);
        if (s.grabbedItem.liftZ <= -0.35) {
          s.grabbedItem.visible = false;
          s.grabbedItem = null;
        }
      }
      if (s.timer >= 0.98) {
        this.finishSequence();
      }
      return;
    }

    if (s.phase === 'SETTLE_DELAY') {
      if (s.timer >= 0.45) {
        this.finishSequence();
      }
    }
  }

  _triggerNaturalSlip() {
    const s = this.seq;
    s.slipTriggered = true;
    this.claw.openTarget = 0.78;
    this.claw.swayVel += this.seq.wobbleDir * 2.6;
    this.onSound('slip');

    if (s.grabbedItem) {
      const it = s.grabbedItem;
      it.grabbed = false;
      it.falling = true;
      it.vz = -0.15;
      // Lateral slip push so it tumbles away realistically & bounces where it hits!
      it.vx = this.seq.wobbleDir * (0.14 + Math.random() * 0.14);
      it.vy = (Math.random() - 0.5) * 0.16;
      it.vTilt = this.seq.wobbleDir * (5 + Math.random() * 5);
    }
    s.phase = 'SLIP_FALL';
    s.timer = 0;
  }

  finishSequence() {
    const res = this.seq.resolvedData || { won: false, prize: null };
    this.seq.phase = 'NONE';
    this.seq.grabbedItem = null;
    this.mode = 'RESULT';
    this.onSequenceDone(res);
  }

  /* -------------------------------------------------------------
   * 2.5D Projection Helpers
   * ----------------------------------------------------------- */
  floorPoint(nx, ny) {
    const b = this.box;
    const depth = Math.max(0, Math.min(1, ny));
    const perspectiveMargin = (1 - depth) * 44;
    const rowLeft = b.left + 20 + perspectiveMargin;
    const rowRight = b.right - 20 - perspectiveMargin;
    const x = rowLeft + nx * (rowRight - rowLeft);
    const y = b.floorTop + depth * (b.floorBottom - b.floorTop);
    const scale = 0.72 + depth * 0.36;
    return { x, y, scale, depth };
  }

  gantryPoint(nx, ny) {
    const b = this.box;
    const depth = Math.max(0, Math.min(1, ny));
    const perspectiveMargin = (1 - depth) * 32;
    const rowLeft = b.left + 32 + perspectiveMargin;
    const rowRight = b.right - 32 - perspectiveMargin;
    const x = rowLeft + nx * (rowRight - rowLeft);
    const y = b.top + 48 + depth * 64;
    const scale = 0.78 + depth * 0.28;
    return { x, y, scale };
  }

  /* -------------------------------------------------------------
   * Rendering
   * ----------------------------------------------------------- */
  render() {
    const ctx = this.ctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    const scale = Math.min(cw / this.logicalW, ch / this.logicalH);
    const ox = (cw - this.logicalW * scale) / 2;
    const oy = (ch - this.logicalH * scale) / 2;

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);

    this.drawCabinetShell(ctx);
    this.drawInteriorBackground(ctx);
    this.drawFloorPerspective(ctx);
    this.drawChuteZone(ctx);
    this.drawRipples(ctx);
    this.drawGantryRails(ctx);

    const grabbed = this.seq.grabbedItem;
    const sorted = this.items
      .filter((it) => it.visible && it !== grabbed)
      .sort((a, b) => a.ny - b.ny);

    this.drawClawShadow(ctx);

    for (const item of sorted) {
      if (item.ny <= this.claw.ny) this.drawPrizeItem(ctx, item);
    }

    this.drawClawAssembly(ctx, grabbed);

    for (const item of sorted) {
      if (item.ny > this.claw.ny) this.drawPrizeItem(ctx, item);
    }

    this.drawAmbientDust(ctx);
    this.drawGlassReflections(ctx);
    this.drawParticles(ctx);

    ctx.restore();
  }

  drawCabinetShell(ctx) {
    const b = this.box;
    const grad = ctx.createLinearGradient(b.left, b.top, b.right, b.bottom);
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.18)');
    grad.addColorStop(0.5, 'rgba(255, 255, 255, 0.05)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0.14)');

    // Top marquee bar
    ctx.save();
    roundRect(ctx, b.left - 18, 16, (b.right - b.left) + 36, 54, 18);
    const barGrad = ctx.createLinearGradient(b.left, 16, b.right, 70);
    barGrad.addColorStop(0, hexAlpha(this.theme.primary, 0.34));
    barGrad.addColorStop(0.5, 'rgba(15, 23, 46, 0.72)');
    barGrad.addColorStop(1, hexAlpha(this.theme.secondary, 0.34));
    ctx.fillStyle = barGrad;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.28)';
    ctx.stroke();

    for (let i = 0; i < 15; i++) {
      const lx = b.left + 12 + i * 36;
      const pulse = 0.45 + 0.55 * Math.sin(this.time * 4.2 - i * 0.55);
      ctx.beginPath();
      ctx.arc(lx, 43, 4.8, 0, Math.PI * 2);
      ctx.fillStyle = i % 2 === 0
        ? hexAlpha(this.theme.primary, 0.35 + pulse * 0.65)
        : hexAlpha(this.theme.accent, 0.35 + pulse * 0.65);
      ctx.fill();
    }
    ctx.restore();

    // Main cabinet frame
    ctx.save();
    roundRect(ctx, b.left - 10, b.top - 4, (b.right - b.left) + 20, (b.bottom - b.top) + 18, 22);
    ctx.fillStyle = 'rgba(6, 10, 26, 0.62)';
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = grad;
    ctx.stroke();

    // Bottom pedestal
    roundRect(ctx, b.left - 18, b.bottom + 8, (b.right - b.left) + 36, 62, 18);
    const baseGrad = ctx.createLinearGradient(0, b.bottom + 8, 0, b.bottom + 70);
    baseGrad.addColorStop(0, 'rgba(255, 255, 255, 0.14)');
    baseGrad.addColorStop(1, 'rgba(8, 12, 26, 0.88)');
    ctx.fillStyle = baseGrad;
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.24)';
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.restore();
  }

  drawInteriorBackground(ctx) {
    const b = this.box;
    ctx.save();
    roundRect(ctx, b.left, b.top, b.right - b.left, b.bottom - b.top, 18);
    ctx.clip();

    const bgImg = this.getImage(this.assets.background_layer);
    if (bgImg) {
      const bw = b.right - b.left;
      const bh = b.bottom - b.top;
      const ratio = Math.max(bw / bgImg.width, bh / bgImg.height);
      const dw = bgImg.width * ratio;
      const dh = bgImg.height * ratio;
      ctx.drawImage(bgImg, b.left + (bw - dw) / 2, b.top + (bh - dh) / 2, dw, dh);
      ctx.fillStyle = 'rgba(6, 10, 26, 0.22)';
      ctx.fillRect(b.left, b.top, bw, bh);
    } else {
      const bg = ctx.createLinearGradient(0, b.top, 0, b.bottom);
      bg.addColorStop(0, hexAlpha(this.theme.bgTintSecondary, 0.96));
      bg.addColorStop(0.65, hexAlpha(this.theme.bgTint, 0.98));
      bg.addColorStop(1, '#040714');
      ctx.fillStyle = bg;
      ctx.fillRect(b.left, b.top, b.right - b.left, b.bottom - b.top);

      const leftGlow = ctx.createLinearGradient(b.left, 0, b.left + 90, 0);
      leftGlow.addColorStop(0, hexAlpha(this.theme.primary, 0.28));
      leftGlow.addColorStop(1, 'transparent');
      ctx.fillStyle = leftGlow;
      ctx.fillRect(b.left, b.top, 90, b.bottom - b.top);

      const rightGlow = ctx.createLinearGradient(b.right - 90, 0, b.right, 0);
      rightGlow.addColorStop(0, 'transparent');
      rightGlow.addColorStop(1, hexAlpha(this.theme.secondary, 0.28));
      ctx.fillStyle = rightGlow;
      ctx.fillRect(b.right - 90, b.top, 90, b.bottom - b.top);

      ctx.strokeStyle = 'rgba(255,255,255,0.045)';
      ctx.lineWidth = 1;
      for (let i = 0; i <= 6; i++) {
        const x = b.left + 48 + i * ((b.right - b.left - 96) / 6);
        ctx.beginPath();
        ctx.moveTo(x, b.top);
        ctx.lineTo(x, b.floorTop);
        ctx.stroke();
      }
      for (let y = b.top + 60; y < b.floorTop; y += 58) {
        ctx.beginPath();
        ctx.moveTo(b.left + 48, y);
        ctx.lineTo(b.right - 48, y);
        ctx.stroke();
      }
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(b.left, b.top);
    ctx.lineTo(b.left + 58, b.floorTop);
    ctx.moveTo(b.right, b.top);
    ctx.lineTo(b.right - 58, b.floorTop);
    ctx.stroke();
    ctx.restore();
  }

  drawFloorPerspective(ctx) {
    const b = this.box;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(b.left + 58, b.floorTop);
    ctx.lineTo(b.right - 58, b.floorTop);
    ctx.lineTo(b.right, b.bottom);
    ctx.lineTo(b.left, b.bottom);
    ctx.closePath();

    const fg = ctx.createLinearGradient(0, b.floorTop, 0, b.bottom);
    fg.addColorStop(0, 'rgba(255,255,255,0.09)');
    fg.addColorStop(0.55, hexAlpha(this.theme.secondary, 0.14));
    fg.addColorStop(1, 'rgba(4,8,20,0.68)');
    ctx.fillStyle = fg;
    ctx.fill();

    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.13);
    ctx.lineWidth = 1;
    for (let i = 0; i <= 5; i++) {
      const ny = i / 5;
      const p1 = this.floorPoint(0, ny);
      const p2 = this.floorPoint(1, ny);
      ctx.beginPath();
      ctx.moveTo(p1.x - 16, p1.y);
      ctx.lineTo(p2.x + 16, p2.y);
      ctx.stroke();
    }
    for (let j = 0; j <= 6; j++) {
      const nx = j / 6;
      const p1 = this.floorPoint(nx, 0);
      const p2 = this.floorPoint(nx, 1);
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawChuteZone(ctx) {
    const pt = this.floorPoint(this.chute.nx, this.chute.ny);
    const chuteImg = this.getImage(this.assets.chute_zone);

    ctx.save();
    ctx.translate(pt.x, pt.y);

    if (chuteImg) {
      const w = 132 * pt.scale;
      const h = (chuteImg.height / chuteImg.width) * w;
      ctx.drawImage(chuteImg, -w / 2, -h * 0.65, w, h);
    } else {
      ctx.beginPath();
      ctx.moveTo(-64, -36);
      ctx.lineTo(54, -36);
      ctx.lineTo(66, 26);
      ctx.lineTo(-70, 26);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, -36, 0, 26);
      g.addColorStop(0, '#02040A');
      g.addColorStop(1, 'rgba(6, 12, 30, 0.94)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = hexAlpha(this.theme.primary, 0.72);
      ctx.stroke();

      ctx.fillStyle = hexAlpha(this.theme.primary, 0.14);
      ctx.beginPath();
      ctx.moveTo(54, -36);
      ctx.lineTo(54, -82);
      ctx.lineTo(66, -24);
      ctx.lineTo(66, 26);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = hexAlpha(this.theme.primary, 0.85);
      ctx.font = '800 11px "Space Grotesk", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('DROP CHUTE', -2, -3);
      ctx.fillText('▼', -2, 13);
    }
    ctx.restore();
  }

  drawRipples(ctx) {
    ctx.save();
    for (const rp of this.ripples) {
      const t = rp.life / rp.maxLife;
      const rad = rp.r + (rp.maxR - rp.r) * (1 - Math.pow(1 - t, 3));
      ctx.save();
      ctx.translate(rp.x, rp.y);
      ctx.scale(1, 0.42);
      ctx.strokeStyle = hexAlpha(rp.color, (1 - t) * 0.65);
      ctx.lineWidth = 3 * (1 - t);
      ctx.beginPath();
      ctx.arc(0, 0, rad, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  drawGantryRails(ctx) {
    const gFront = this.gantryPoint(this.claw.nx, this.claw.ny);
    const leftEdge = this.gantryPoint(0, this.claw.ny);
    const rightEdge = this.gantryPoint(1, this.claw.ny);

    ctx.save();
    ctx.strokeStyle = 'rgba(220, 235, 255, 0.34)';
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    const bl = this.gantryPoint(0, 0);
    const fl = this.gantryPoint(0, 1);
    const br = this.gantryPoint(1, 0);
    const fr = this.gantryPoint(1, 1);
    ctx.beginPath();
    ctx.moveTo(bl.x, bl.y);
    ctx.lineTo(fl.x, fl.y);
    ctx.moveTo(br.x, br.y);
    ctx.lineTo(fr.x, fr.y);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.52)';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(leftEdge.x - 10, gFront.y);
    ctx.lineTo(rightEdge.x + 10, gFront.y);
    ctx.stroke();

    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.72);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(leftEdge.x - 10, gFront.y);
    ctx.lineTo(rightEdge.x + 10, gFront.y);
    ctx.stroke();
    ctx.restore();
  }

  drawClawShadow(ctx) {
    const fp = this.floorPoint(this.claw.nx, this.claw.ny);
    const isPlaying = this.mode === 'PLAYING' || this.seq.phase === 'DESCEND';
    const rad = (24 + (1 - this.claw.cableLen) * 14) * fp.scale;

    ctx.save();
    ctx.translate(fp.x, fp.y);
    ctx.scale(1, 0.42);
    const grad = ctx.createRadialGradient(0, 0, 2, 0, 0, rad);
    grad.addColorStop(0, 'rgba(0,0,0,0.58)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, rad, 0, Math.PI * 2);
    ctx.fill();

    if (isPlaying) {
      const target = this.evaluateGrabTarget(this.claw.nx, this.claw.ny);
      if (target.hit) {
        ctx.strokeStyle = `rgba(52, 211, 153, ${0.82 + Math.sin(this.time * 10) * 0.18})`;
        ctx.lineWidth = 4.2;
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = hexAlpha(this.theme.primary, 0.52);
        ctx.lineWidth = 2.5;
        ctx.setLineDash([6, 6]);
      }
      ctx.beginPath();
      ctx.arc(0, 0, rad * 0.84, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  drawClawAssembly(ctx, grabbedItem) {
    const gp = this.gantryPoint(this.claw.nx, this.claw.ny);
    const fp = this.floorPoint(this.claw.nx, this.claw.ny);
    const maxDrop = fp.y - gp.y - 44 * fp.scale;
    const bounce = this.claw.recoil * 120 - this.claw.jolt * 90;
    const cableDrop = 24 + Math.max(0, this.claw.cableLen) * Math.max(40, maxDrop) + bounce;

    const swayAngle = Math.max(-0.26, Math.min(0.26, this.claw.sway * 0.095));
    const headX = gp.x + Math.sin(swayAngle) * cableDrop * 0.45;
    const headY = gp.y + Math.cos(swayAngle) * cableDrop;

    ctx.save();
    // Trolley carriage
    roundRect(ctx, gp.x - 25 * gp.scale, gp.y - 14 * gp.scale, 50 * gp.scale, 26 * gp.scale, 8);
    ctx.fillStyle = 'rgba(20, 28, 52, 0.94)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.86);
    ctx.stroke();

    // Steel cable with slight dynamic curve when swinging
    const ctrlX = (gp.x + headX) / 2 - Math.sin(swayAngle) * 16;
    const ctrlY = (gp.y + headY) / 2;
    ctx.strokeStyle = '#DCE6F7';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(gp.x, gp.y + 8 * gp.scale);
    ctx.quadraticCurveTo(ctrlX, ctrlY, headX, headY);
    ctx.stroke();

    // Grabbed item hangs inside the prongs with authentic offset wobble
    if (grabbedItem) {
      const ox = (grabbedItem.nx - this.claw.nx) * 260 * fp.scale;
      this.drawPrizeItem(ctx, grabbedItem, { x: headX + ox * 0.45, y: headY + 42 * fp.scale, scale: fp.scale });
    }

    ctx.translate(headX, headY);
    ctx.rotate(swayAngle * 0.72);
    const s = 0.86 + fp.depth * 0.22;
    ctx.scale(s, s);

    const armImg = this.getImage(this.assets.claw_arm);
    if (armImg) {
      const aw = 84;
      const ah = (armImg.height / armImg.width) * aw;
      ctx.drawImage(armImg, -aw / 2, 4, aw, ah);
    } else {
      const spread = 0.22 + this.claw.open * 0.52;
      const drawProng = (side) => {
        ctx.save();
        ctx.translate(side * 11, 11);
        ctx.rotate(side * spread);

        // Hinged pivot joint rivet
        ctx.fillStyle = '#94A3B8';
        ctx.beginPath();
        ctx.arc(0, 0, 4.2, 0, Math.PI * 2);
        ctx.fill();

        // Outer metallic arm
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 6.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(side * 24, 24);
        ctx.lineTo(side * 10, 52);
        ctx.stroke();

        // Rubber grip tip
        ctx.strokeStyle = hexAlpha(this.theme.primary, 0.88);
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.moveTo(side * 18, 28);
        ctx.lineTo(side * 8, 50);
        ctx.stroke();
        ctx.restore();
      };

      // Rear center prong
      ctx.save();
      ctx.strokeStyle = 'rgba(180,196,225,0.55)';
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(0, 12);
      ctx.lineTo(0, 48 + (1 - this.claw.open) * 6);
      ctx.stroke();
      ctx.restore();

      drawProng(-1);
      drawProng(1);
    }

    // Claw head housing
    const headImg = this.getImage(this.assets.claw_head);
    if (headImg) {
      const hw = 70;
      const hh = (headImg.height / headImg.width) * hw;
      ctx.drawImage(headImg, -hw / 2, -hh * 0.5, hw, hh);
    } else {
      roundRect(ctx, -23, -12, 46, 28, 10);
      const hg = ctx.createLinearGradient(-23, -12, 23, 16);
      hg.addColorStop(0, '#F1F5F9');
      hg.addColorStop(0.55, '#64748B');
      hg.addColorStop(1, '#334155');
      ctx.fillStyle = hg;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.65)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, 2, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = this.seq.phase === 'CLAMP' || this.seq.phase === 'CARRY' ? this.theme.accent : this.theme.primary;
      ctx.shadowColor = ctx.fillStyle;
      ctx.shadowBlur = 12;
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    ctx.restore();
  }

  drawPrizeItem(ctx, item, overridePos = null) {
    const fp = this.floorPoint(item.nx, item.ny);
    const x = overridePos ? overridePos.x : fp.x;
    const baseY = overridePos ? overridePos.y : fp.y - item.liftZ * 260;
    const sc = overridePos ? overridePos.scale : fp.scale;
    const r = (25 + (item.radN - 0.068) * 140) * sc;

    ctx.save();
    ctx.globalAlpha = item.alpha;

    // Ground contact shadow (shrinks when lifted high!)
    if (!overridePos) {
      const shScale = Math.max(0.32, 1 - item.liftZ * 0.68);
      ctx.save();
      ctx.translate(fp.x, fp.y + 4);
      ctx.scale(1, 0.36);
      ctx.fillStyle = `rgba(0,0,0,${0.48 * shScale})`;
      ctx.beginPath();
      ctx.arc(0, 0, r * shScale, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.translate(x, baseY - r * 0.72);
    // Natural squash-and-stretch on landing bounce
    const sq = Math.max(0, Math.min(0.26, item.squash || 0));
    ctx.scale(1 + sq * 0.7, 1 - sq * 0.7);
    ctx.rotate(item.tilt || 0);

    const img = this.getImage(item.image_url);
    if (img) {
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.04, 0, Math.PI * 2);
      ctx.fillStyle = hexAlpha(item.color, 0.16);
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = hexAlpha(item.color, 0.58);
      ctx.stroke();

      const size = r * 1.86;
      ctx.drawImage(img, -size / 2, -size / 2, size, size);
    } else {
      // Glossy 3D-feel glass gacha capsule orb
      const grad = ctx.createRadialGradient(-r * 0.32, -r * 0.38, r * 0.08, 0, 0, r);
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.34, hexAlpha(item.color, 0.94));
      grad.addColorStop(1, hexAlpha(item.color, 0.36));

      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255,255,255,0.68)';
      ctx.stroke();

      // Lower translucent shell half
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.fill();

      // Center capsule seam
      ctx.strokeStyle = 'rgba(255,255,255,0.78)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(-r + 1, 0);
      ctx.lineTo(r - 1, 0);
      ctx.stroke();

      // Emblem letter / grand star
      ctx.fillStyle = '#06101F';
      ctx.font = `800 ${Math.max(10, Math.round(r * 0.52))}px "Space Grotesk", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(item.value_tier >= 5 ? '★' : item.name.slice(0, 1).toUpperCase(), 0, -r * 0.02);

      // Moving specular highlight glint
      const glint = 0.72 + Math.sin(this.time * 2.2 + (item.glintPhase || 0)) * 0.22;
      ctx.beginPath();
      ctx.arc(-r * 0.28, -r * 0.32, r * 0.28, Math.PI * 1.05, Math.PI * 1.75);
      ctx.strokeStyle = `rgba(255,255,255,${glint})`;
      ctx.lineWidth = 2.8;
      ctx.stroke();
    }

    ctx.restore();
  }

  drawAmbientDust(ctx) {
    const b = this.box;
    ctx.save();
    for (const d of this.ambientDust) {
      const x = b.left + d.x * (b.right - b.left);
      const y = b.top + d.y * (b.bottom - b.top);
      ctx.beginPath();
      ctx.arc(x, y, d.r, 0, Math.PI * 2);
      ctx.fillStyle = hexAlpha(this.theme.primary, d.alpha);
      ctx.fill();
    }
    ctx.restore();
  }

  drawGlassReflections(ctx) {
    const b = this.box;
    ctx.save();
    roundRect(ctx, b.left, b.top, b.right - b.left, b.bottom - b.top, 18);
    ctx.clip();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.beginPath();
    ctx.moveTo(b.left + 40, b.top);
    ctx.lineTo(b.left + 150, b.top);
    ctx.lineTo(b.left - 10, b.bottom);
    ctx.lineTo(b.left - 120, b.bottom);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
    ctx.beginPath();
    ctx.moveTo(b.left + 185, b.top);
    ctx.lineTo(b.left + 225, b.top);
    ctx.lineTo(b.left + 65, b.bottom);
    ctx.lineTo(b.left + 25, b.bottom);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  drawParticles(ctx) {
    ctx.save();
    for (const p of this.particles) {
      const alpha = Math.max(0, 1 - p.life / p.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
      ctx.restore();
    }
    ctx.restore();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function hexAlpha(hex, alpha) {
  const clean = String(hex || '#00F0FF').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
