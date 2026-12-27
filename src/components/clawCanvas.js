/**
 * 2.5D HTML5 Canvas Claw Machine Engine (60fps render loop).
 * Supports custom asset slots:
 *   - background_layer : backdrop inside the glass cabinet
 *   - claw_head        : motor / carriage head at the end of the cable
 *   - claw_arm         : optional custom arm/prong graphic (falls back to articulated 3-prong vector)
 *   - chute_zone       : drop chute overlay in the front-left corner
 *   - prize.image_url  : prize sprite inside glass capsule / plush standee
 *
 * Animations:
 *   - IDLE sway & ambient lighting
 *   - Active 2.5D D-Pad movement (X left/right, Y depth back/front) with pendulum swing
 *   - DROP sequence: descend -> clamp -> lift -> (WIN: carry to chute & drop | LOSE: slip & near-miss!)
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
      left: 56,
      right: 584,
      top: 74,
      bottom: 690,
      floorTop: 486,
      floorBottom: 668,
    };

    // Chute location in normalized playfield space (front-left)
    this.chute = { nx: 0.16, ny: 0.80 };
    // Real grab radius (normalized floor distance) — dropping outside this ALWAYS misses
    this.grabRadius = 0.115;

    // Theme tokens (updated from config)
    this.theme = {
      primary: '#00F0FF',
      secondary: '#8B5CF6',
      accent: '#FF4FD8',
      bgTint: '#070B1E',
      bgTintSecondary: '#160B36',
    };

    // Image cache
    this.images = new Map();
    this.assets = {};

    // Game state & claw coordinates (normalized nx, ny in 0..1 inside floor)
    this.mode = 'IDLE'; // IDLE | PLAYING | SEQUENCE | RESULT
    this.dpadDir = 'NONE';
    this.claw = {
      nx: 0.5,
      ny: 0.45,
      vx: 0,
      vy: 0,
      cableLen: 0, // 0 = retracted, 1 = full reach down to floor
      open: 0.85,  // 0 = closed tight, 1 = wide open
      sway: 0,
      swayVel: 0,
      shake: 0,
    };

    // Sequence state machine
    this.seq = {
      phase: 'NONE', // DESCEND | WAIT_RESOLVE | GRAB | LIFT | CARRY | SLIP_FALL | DROP_INTO_CHUTE
      timer: 0,
      targetItem: null,
      hitTarget: false,
      grabbedItem: null,
      resolvePromise: null,
      resolvedData: null,
      slipTriggered: false,
      startNx: 0.5,
      startNy: 0.45,
    };

    // Prizes displayed inside the machine
    this.prizeDefs = [];
    this.items = [];
    this.particles = [];
    this.ambientDust = Array.from({ length: 24 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 1.2 + Math.random() * 2.4,
      speed: 0.01 + Math.random() * 0.025,
      alpha: 0.16 + Math.random() * 0.35,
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

    const slots = [
      // Back row (smaller depth scale)
      { nx: 0.22, ny: 0.20 }, { nx: 0.40, ny: 0.17 }, { nx: 0.58, ny: 0.19 }, { nx: 0.77, ny: 0.21 }, { nx: 0.88, ny: 0.31 },
      // Mid row
      { nx: 0.33, ny: 0.43 }, { nx: 0.50, ny: 0.41 }, { nx: 0.68, ny: 0.44 }, { nx: 0.84, ny: 0.52 },
      // Front row (avoiding chute front-left at nx < 0.29, ny > 0.60)
      { nx: 0.40, ny: 0.68 }, { nx: 0.57, ny: 0.67 }, { nx: 0.74, ny: 0.70 }, { nx: 0.86, ny: 0.78 },
      { nx: 0.48, ny: 0.84 }, { nx: 0.66, ny: 0.85 },
    ];

    this.items = slots.map((slot, i) => {
      const def = defs[i % defs.length];
      const jitterX = (Math.sin(i * 12.9898) * 0.5) * 0.035;
      const jitterY = (Math.cos(i * 78.233) * 0.5) * 0.035;
      return {
        id: `ITEM-${i}`,
        prize_id: def.prize_id,
        name: def.name,
        image_url: def.image_url || '',
        value_tier: Number(def.value_tier) || 1,
        color: tierColor(def.value_tier || 1),
        homeNx: slot.nx + jitterX,
        homeNy: slot.ny + jitterY,
        nx: slot.nx + jitterX,
        ny: slot.ny + jitterY,
        liftZ: 0, // 0 = on floor, 1 = lifted to gantry
        tilt: Math.sin(i * 4.1) * 0.16,
        alpha: 1,
        fallingVel: 0,
        visible: true,
        grabbed: false,
      };
    });
  }

  setMode(mode) {
    if (this.seq.phase !== 'NONE' && mode === 'PLAYING') return;
    this.mode = mode;
    if (mode === 'IDLE') {
      this.dpadDir = 'NONE';
      this.seq.phase = 'NONE';
      this.seq.grabbedItem = null;
      this.seq.targetItem = null;
      this.claw.cableLen = 0;
      this.claw.open = 0.85;
      this.items.forEach((it) => {
        it.nx = it.homeNx;
        it.ny = it.homeNy;
        it.liftZ = 0;
        it.alpha = 1;
        it.visible = true;
        it.grabbed = false;
      });
    }
  }

  setDpadDirection(dir) {
    this.dpadDir = String(dir || 'NONE').toUpperCase();
  }

  triggerDrop() {
    if (this.seq.phase !== 'NONE') return false;
    this.mode = 'SEQUENCE';
    this.dpadDir = 'NONE';
    this.seq.phase = 'DESCEND';
    this.seq.timer = 0;
    this.seq.startNx = this.claw.nx;
    this.seq.startNy = this.claw.ny;
    this.seq.resolvedData = null;
    this.seq.slipTriggered = false;
    this.seq.grabbedItem = null;

    const hitInfo = this.evaluateGrabTarget(this.claw.nx, this.claw.ny);
    this.seq.targetItem = hitInfo.hit ? hitInfo.item : null;
    this.seq.hitTarget = hitInfo.hit;
    this.claw.open = 1;
    this.onSound('drop');

    // Tell backend truthfully whether claw actually aligned over a ball & which prize ID
    const dropMeta = {
      hit_target: hitInfo.hit,
      target_prize_id: hitInfo.hit && hitInfo.item ? hitInfo.item.prize_id : '',
      drop_nx: Number(this.claw.nx.toFixed(3)),
      drop_ny: Number(this.claw.ny.toFixed(3)),
    };

    this.seq.resolvePromise = Promise.resolve()
      .then(() => this.onResolveNeeded(dropMeta))
      .then((res) => {
        // Hard client-side safety guard: NEVER allow a win when claw missed every ball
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

  isOverChute(nx, ny) {
    return Math.hypot(nx - this.chute.nx, ny - this.chute.ny) < 0.17;
  }

  evaluateGrabTarget(nx, ny) {
    if (this.isOverChute(nx, ny)) {
      return { hit: false, item: null, dist: Infinity };
    }
    let best = null;
    let bestDist = Infinity;
    for (const item of this.items) {
      if (!item.visible) continue;
      // Weight depth slightly so visual overlap matches hit check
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

  findNearestItem(nx, ny) {
    return this.evaluateGrabTarget(nx, ny).item;
  }

  findItemForPrize(prize) {
    if (!prize) return this.findNearestItem(this.claw.nx, this.claw.ny);
    // Prefer matching prize_id nearest to claw, otherwise adopt the nearest visual capsule
    let best = null;
    let bestDist = Infinity;
    for (const item of this.items) {
      if (!item.visible) continue;
      if (item.prize_id === prize.prize_id) {
        const d = Math.hypot(item.nx - this.claw.nx, item.ny - this.claw.ny);
        if (d < bestDist) {
          bestDist = d;
          best = item;
        }
      }
    }
    if (best) return best;
    const nearest = this.findNearestItem(this.claw.nx, this.claw.ny);
    if (nearest) {
      nearest.prize_id = prize.prize_id;
      nearest.name = prize.name;
      nearest.image_url = prize.image_url || '';
      nearest.value_tier = prize.value_tier || 1;
      nearest.color = tierColor(prize.value_tier || 1);
      if (prize.image_url) this.preloadImage(prize.image_url);
    }
    return nearest;
  }

  spawnConfetti(x, y, count = 46) {
    const colors = [this.theme.primary, this.theme.secondary, this.theme.accent, '#FACC15', '#FFFFFF'];
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 90 + Math.random() * 240;
      this.particles.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 140,
        size: 4 + Math.random() * 6,
        color: colors[i % colors.length],
        life: 0,
        maxLife: 1.1 + Math.random() * 0.9,
        rot: Math.random() * Math.PI,
        vRot: (Math.random() - 0.5) * 10,
      });
    }
  }

  update(dt) {
    this.time += dt;

    // Ambient dust drift
    for (const d of this.ambientDust) {
      d.y -= d.speed * dt;
      if (d.y < -0.02) {
        d.y = 1.02;
        d.x = Math.random();
      }
    }

    // Particles
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += dt;
      p.vy += 380 * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vRot * dt;
      if (p.life >= p.maxLife) this.particles.splice(i, 1);
    }

    // Pendulum sway spring physics
    const accel = -this.claw.sway * 26 - this.claw.swayVel * 4.2;
    this.claw.swayVel += accel * dt;
    this.claw.sway += this.claw.swayVel * dt;

    if (this.mode === 'IDLE') {
      // Gentle figure-8 showcase motion
      const targetNx = 0.5 + Math.sin(this.time * 0.55) * 0.24;
      const targetNy = 0.44 + Math.sin(this.time * 1.1) * 0.14;
      const dx = targetNx - this.claw.nx;
      this.claw.nx += dx * dt * 2.2;
      this.claw.ny += (targetNy - this.claw.ny) * dt * 2.2;
      this.claw.swayVel += dx * 2.4;
      this.claw.open = 0.78 + Math.sin(this.time * 1.8) * 0.08;
      this.claw.cableLen += (0.04 - this.claw.cableLen) * dt * 4;
      return;
    }

    if (this.mode === 'PLAYING') {
      const speedX = 0.52;
      const speedY = 0.46;
      let moveX = 0;
      let moveY = 0;
      if (this.dpadDir === 'LEFT') moveX = -1;
      if (this.dpadDir === 'RIGHT') moveX = 1;
      if (this.dpadDir === 'UP') moveY = -1;
      if (this.dpadDir === 'DOWN') moveY = 1;

      if (moveX !== 0 || moveY !== 0) {
        this.onSound('move');
      }

      this.claw.vx += (moveX * speedX - this.claw.vx) * Math.min(1, dt * 12);
      this.claw.vy += (moveY * speedY - this.claw.vy) * Math.min(1, dt * 12);

      this.claw.nx = Math.max(0.09, Math.min(0.91, this.claw.nx + this.claw.vx * dt));
      this.claw.ny = Math.max(0.10, Math.min(0.88, this.claw.ny + this.claw.vy * dt));
      this.claw.swayVel += -this.claw.vx * 1.35 * dt * 12;
      this.claw.cableLen += (0.05 - this.claw.cableLen) * dt * 6;
      this.claw.open += (0.92 - this.claw.open) * dt * 6;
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
      this.claw.cableLen = Math.min(1, this.claw.cableLen + dt * 1.05);
      this.claw.open = Math.min(1, this.claw.open + dt * 2.5);
      if (this.claw.cableLen >= 1) {
        s.phase = 'GRAB';
        s.timer = 0;
        this.onSound('clamp');
      }
      return;
    }

    if (s.phase === 'GRAB') {
      this.claw.open = Math.max(0.08, this.claw.open - dt * 2.8);
      if (s.timer >= 0.45) {
        s.phase = 'WAIT_RESOLVE';
        s.timer = 0;
      }
      return;
    }

    if (s.phase === 'WAIT_RESOLVE') {
      // Wait briefly for backend response (max 4s safety fallback)
      if (s.resolvedData || s.timer > 4.0) {
        if (!s.resolvedData) s.resolvedData = { won: false, prize: null };
        // ONLY physically grab a ball if the claw actually hit one!
        if (s.hitTarget && s.targetItem) {
          const item = s.targetItem;
          // Sync visual label/sprite only if server selected a different prize for the grabbed capsule
          if (s.resolvedData.won && s.resolvedData.prize && s.resolvedData.prize.prize_id !== item.prize_id) {
            item.prize_id = s.resolvedData.prize.prize_id;
            item.name = s.resolvedData.prize.name;
            item.image_url = s.resolvedData.prize.image_url || '';
            item.value_tier = s.resolvedData.prize.value_tier || 1;
            item.color = tierColor(item.value_tier);
            if (item.image_url) this.preloadImage(item.image_url);
          }
          item.grabbed = true;
          s.grabbedItem = item;
        } else {
          // Missed all balls: lift an empty claw!
          s.grabbedItem = null;
          s.resolvedData = { won: false, prize: null, reason: 'missed_target' };
        }
        s.phase = 'LIFT';
        s.timer = 0;
      }
      return;
    }

    if (s.phase === 'LIFT') {
      this.claw.cableLen = Math.max(0.06, this.claw.cableLen - dt * 0.85);
      const liftProgress = 1 - this.claw.cableLen;
      if (s.grabbedItem) {
        s.grabbedItem.nx += (this.claw.nx - s.grabbedItem.nx) * Math.min(1, dt * 12);
        s.grabbedItem.ny += (this.claw.ny - s.grabbedItem.ny) * Math.min(1, dt * 12);
        s.grabbedItem.liftZ = Math.max(0, Math.min(1, liftProgress));
        s.grabbedItem.tilt = Math.sin(this.time * 9) * 0.08;
      }

      // If missed completely -> open empty claw & finish cleanly once lifted
      if (!s.hitTarget) {
        if (this.claw.cableLen <= 0.065) {
          this.onSound('slip');
          this.claw.open = 0.85;
          this.finishSequence();
        }
        return;
      }

      // Near-miss slip halfway up when hit a ball but dynamic win-rate rolled no-win
      const won = Boolean(s.resolvedData && s.resolvedData.won);
      if (!won && !s.slipTriggered && liftProgress > 0.56) {
        s.slipTriggered = true;
        this.claw.open = 0.72;
        this.claw.swayVel += 2.2;
        this.onSound('slip');
        if (s.grabbedItem) {
          s.grabbedItem.grabbed = false;
          s.grabbedItem.fallingVel = 0;
        }
        s.phase = 'SLIP_FALL';
        s.timer = 0;
        return;
      }

      if (this.claw.cableLen <= 0.065) {
        s.phase = 'CARRY';
        s.timer = 0;
      }
      return;
    }

    if (s.phase === 'SLIP_FALL') {
      this.claw.cableLen = Math.max(0.04, this.claw.cableLen - dt * 0.7);
      if (s.grabbedItem) {
        s.grabbedItem.fallingVel += 2.8 * dt;
        s.grabbedItem.liftZ = Math.max(0, s.grabbedItem.liftZ - s.grabbedItem.fallingVel * dt);
        s.grabbedItem.tilt += dt * 4.5;
        if (s.grabbedItem.liftZ <= 0) {
          s.grabbedItem.liftZ = 0;
          s.grabbedItem.tilt = 0.12;
          s.grabbedItem.nx = s.grabbedItem.homeNx;
          s.grabbedItem.ny = s.grabbedItem.homeNy;
          s.grabbedItem = null;
        }
      }
      if (s.timer >= 1.25 && this.claw.cableLen <= 0.05) {
        this.finishSequence();
      }
      return;
    }

    if (s.phase === 'CARRY') {
      const dx = this.chute.nx - this.claw.nx;
      const dy = this.chute.ny - this.claw.ny;
      const dist = Math.hypot(dx, dy);
      const speed = 0.56;
      if (dist > 0.025) {
        const vx = (dx / dist) * speed;
        const vy = (dy / dist) * speed;
        this.claw.nx += vx * dt;
        this.claw.ny += vy * dt;
        this.claw.swayVel += -vx * 2.1;
      } else {
        this.claw.nx = this.chute.nx;
        this.claw.ny = this.chute.ny;
        this.claw.open = 1;
        this.onSound('win');
        const chutePt = this.floorPoint(this.chute.nx, this.chute.ny);
        this.spawnConfetti(chutePt.x, chutePt.y - 60, 62);
        s.phase = 'DROP_INTO_CHUTE';
        s.timer = 0;
      }
      if (s.grabbedItem) {
        s.grabbedItem.nx = this.claw.nx;
        s.grabbedItem.ny = this.claw.ny;
        s.grabbedItem.liftZ = 0.96;
      }
      return;
    }

    if (s.phase === 'DROP_INTO_CHUTE') {
      if (s.grabbedItem) {
        s.grabbedItem.liftZ -= dt * 2.2;
        s.grabbedItem.alpha = Math.max(0, 1 - s.timer * 1.4);
        if (s.grabbedItem.liftZ <= -0.35) {
          s.grabbedItem.visible = false;
          s.grabbedItem = null;
        }
      }
      if (s.timer >= 0.95) {
        this.finishSequence();
      }
    }
  }

  finishSequence() {
    const res = this.seq.resolvedData || { won: false, prize: null };
    this.seq.phase = 'NONE';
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

    // Compute aspect-fit transform for logical 640x780 cabinet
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
    this.drawGantryRails(ctx);

    // Sort prizes by depth (back-to-front) excluding grabbed item above others
    const grabbed = this.seq.grabbedItem;
    const sorted = this.items
      .filter((it) => it.visible && it !== grabbed)
      .sort((a, b) => a.ny - b.ny);

    // Draw ground target ring shadow beneath claw during PLAYING / DESCEND
    this.drawClawShadow(ctx);

    // Draw floor items behind the claw when claw is further forward, or all then claw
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
    // Outer translucent glass chassis
    const grad = ctx.createLinearGradient(b.left, b.top, b.right, b.bottom);
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
    grad.addColorStop(0.5, 'rgba(255, 255, 255, 0.05)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0.12)');

    // Top light bar housing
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

    // Animated marquee LED dots along header bar
    for (let i = 0; i < 15; i++) {
      const lx = b.left + 12 + i * 36;
      const pulse = 0.45 + 0.55 * Math.sin(this.time * 4 - i * 0.55);
      ctx.beginPath();
      ctx.arc(lx, 43, 5, 0, Math.PI * 2);
      ctx.fillStyle = i % 2 === 0
        ? hexAlpha(this.theme.primary, 0.35 + pulse * 0.65)
        : hexAlpha(this.theme.accent, 0.35 + pulse * 0.65);
      ctx.fill();
    }
    ctx.restore();

    // Main cabinet border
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

    // Dispenser flap graphic on pedestal
    roundRect(ctx, b.left + 28, b.bottom + 20, 152, 38, 10);
    ctx.fillStyle = 'rgba(0,0,0,0.48)';
    ctx.fill();
    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.48);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.65)';
    ctx.font = '700 11px "Space Grotesk", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('PRIZE DISPENSER', b.left + 104, b.bottom + 43);

    // Subtle status light strip on right of pedestal
    const stColor = this.mode === 'PLAYING' ? '#34D399'
      : this.mode === 'SEQUENCE' ? this.theme.accent
      : this.theme.primary;
    roundRect(ctx, b.right - 148, b.bottom + 31, 114, 16, 8);
    ctx.fillStyle = hexAlpha(stColor, 0.25);
    ctx.fill();
    ctx.strokeStyle = hexAlpha(stColor, 0.85);
    ctx.stroke();
    ctx.fillStyle = stColor;
    ctx.font = '700 10px "JetBrains Mono", monospace';
    ctx.fillText(this.mode === 'SEQUENCE' ? 'GRABBING...' : this.mode, b.right - 91, b.bottom + 43);
    ctx.restore();
  }

  drawInteriorBackground(ctx) {
    const b = this.box;
    ctx.save();
    roundRect(ctx, b.left, b.top, b.right - b.left, b.bottom - b.top, 18);
    ctx.clip();

    const bgImg = this.getImage(this.assets.background_layer);
    if (bgImg) {
      // Cover fit
      const bw = b.right - b.left;
      const bh = b.bottom - b.top;
      const ratio = Math.max(bw / bgImg.width, bh / bgImg.height);
      const dw = bgImg.width * ratio;
      const dh = bgImg.height * ratio;
      ctx.drawImage(bgImg, b.left + (bw - dw) / 2, b.top + (bh - dh) / 2, dw, dh);
      ctx.fillStyle = 'rgba(6, 10, 26, 0.24)';
      ctx.fillRect(b.left, b.top, bw, bh);
    } else {
      const bg = ctx.createLinearGradient(0, b.top, 0, b.bottom);
      bg.addColorStop(0, hexAlpha(this.theme.bgTintSecondary, 0.96));
      bg.addColorStop(0.65, hexAlpha(this.theme.bgTint, 0.98));
      bg.addColorStop(1, '#040714');
      ctx.fillStyle = bg;
      ctx.fillRect(b.left, b.top, b.right - b.left, b.bottom - b.top);

      // Vertical neon light strips inside cabinet walls
      const leftGlow = ctx.createLinearGradient(b.left, 0, b.left + 80, 0);
      leftGlow.addColorStop(0, hexAlpha(this.theme.primary, 0.28));
      leftGlow.addColorStop(1, 'transparent');
      ctx.fillStyle = leftGlow;
      ctx.fillRect(b.left, b.top, 80, b.bottom - b.top);

      const rightGlow = ctx.createLinearGradient(b.right - 80, 0, b.right, 0);
      rightGlow.addColorStop(0, 'transparent');
      rightGlow.addColorStop(1, hexAlpha(this.theme.secondary, 0.28));
      ctx.fillStyle = rightGlow;
      ctx.fillRect(b.right - 80, b.top, 80, b.bottom - b.top);

      // Subtle architectural perspective back grid lines
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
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

    // Back wall corner bevels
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
    fg.addColorStop(1, 'rgba(4,8,20,0.65)');
    ctx.fillStyle = fg;
    ctx.fill();

    // Subtle floor grid
    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.15);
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
      // Glowing recessed chute well
      ctx.beginPath();
      ctx.moveTo(-64, -36);
      ctx.lineTo(54, -36);
      ctx.lineTo(66, 26);
      ctx.lineTo(-70, 26);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, -36, 0, 26);
      g.addColorStop(0, '#02040A');
      g.addColorStop(1, 'rgba(6, 12, 30, 0.92)');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = hexAlpha(this.theme.primary, 0.7);
      ctx.stroke();

      // Side glass walls of chute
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

  drawGantryRails(ctx) {
    const b = this.box;
    const gFront = this.gantryPoint(this.claw.nx, this.claw.ny);
    const leftEdge = this.gantryPoint(0, this.claw.ny);
    const rightEdge = this.gantryPoint(1, this.claw.ny);

    ctx.save();
    // Side depth rails
    ctx.strokeStyle = 'rgba(220, 235, 255, 0.32)';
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

    // Moving cross bridge rail (tracks Y depth)
    ctx.strokeStyle = 'rgba(255,255,255,0.52)';
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.moveTo(leftEdge.x - 10, gFront.y);
    ctx.lineTo(rightEdge.x + 10, gFront.y);
    ctx.stroke();

    // Inner glowing rail accent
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
    grad.addColorStop(0, 'rgba(0,0,0,0.56)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, rad, 0, Math.PI * 2);
    ctx.fill();

    if (isPlaying) {
      const target = this.evaluateGrabTarget(this.claw.nx, this.claw.ny);
      if (target.hit) {
        // Locked on a prize ball! Crisp glowing green aim ring
        ctx.strokeStyle = `rgba(52, 211, 153, ${0.8 + Math.sin(this.time * 10) * 0.2})`;
        ctx.lineWidth = 4;
        ctx.setLineDash([]);
      } else {
        // Empty space or drop chute — subtle dashed cyan ring
        ctx.strokeStyle = hexAlpha(this.theme.primary, 0.5);
        ctx.lineWidth = 2.5;
        ctx.setLineDash([6, 6]);
      }
      ctx.beginPath();
      ctx.arc(0, 0, rad * 0.82, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  drawClawAssembly(ctx, grabbedItem) {
    const gp = this.gantryPoint(this.claw.nx, this.claw.ny);
    const fp = this.floorPoint(this.claw.nx, this.claw.ny);
    const maxDrop = fp.y - gp.y - 44 * fp.scale;
    const cableDrop = 24 + Math.max(0, this.claw.cableLen) * Math.max(40, maxDrop);

    const swayAngle = Math.max(-0.22, Math.min(0.22, this.claw.sway * 0.085));
    const headX = gp.x + Math.sin(swayAngle) * cableDrop * 0.45;
    const headY = gp.y + Math.cos(swayAngle) * cableDrop;

    ctx.save();
    // Trolley carriage on rail
    roundRect(ctx, gp.x - 24 * gp.scale, gp.y - 14 * gp.scale, 48 * gp.scale, 26 * gp.scale, 8);
    ctx.fillStyle = 'rgba(20, 28, 52, 0.92)';
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = hexAlpha(this.theme.primary, 0.85);
    ctx.stroke();

    // Steel cable
    ctx.strokeStyle = '#DCE6F7';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(gp.x, gp.y + 8 * gp.scale);
    ctx.lineTo(headX, headY);
    ctx.stroke();

    // Grabbed item hangs right inside the prongs
    if (grabbedItem) {
      this.drawPrizeItem(ctx, grabbedItem, { x: headX, y: headY + 42 * fp.scale, scale: fp.scale });
    }

    // Claw head + arms rotated with sway
    ctx.translate(headX, headY);
    ctx.rotate(swayAngle * 0.65);
    const s = 0.85 + fp.depth * 0.22;
    ctx.scale(s, s);

    const armImg = this.getImage(this.assets.claw_arm);
    if (armImg) {
      const aw = 82;
      const ah = (armImg.height / armImg.width) * aw;
      ctx.drawImage(armImg, -aw / 2, 4, aw, ah);
    } else {
      // Articulated 3-prong mechanical claw (metallic glass vector)
      const spread = 0.24 + this.claw.open * 0.52;
      const drawProng = (side) => {
        ctx.save();
        ctx.translate(side * 10, 12);
        ctx.rotate(side * spread);
        ctx.strokeStyle = '#E2E8F0';
        ctx.lineWidth = 6.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(side * 22, 24);
        ctx.lineTo(side * 10, 52);
        ctx.stroke();

        // Neon grip edge
        ctx.strokeStyle = hexAlpha(this.theme.primary, 0.8);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(side * 19, 25);
        ctx.lineTo(side * 8, 49);
        ctx.stroke();
        ctx.restore();
      };

      // Center rear prong
      ctx.save();
      ctx.strokeStyle = 'rgba(180,196,225,0.55)';
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(0, 12);
      ctx.lineTo(0, 48 + (1 - this.claw.open) * 6);
      ctx.stroke();
      ctx.restore();

      drawProng(-1);
      drawProng(1);
    }

    // Claw motor head housing
    const headImg = this.getImage(this.assets.claw_head);
    if (headImg) {
      const hw = 68;
      const hh = (headImg.height / headImg.width) * hw;
      ctx.drawImage(headImg, -hw / 2, -hh * 0.5, hw, hh);
    } else {
      roundRect(ctx, -22, -12, 44, 28, 10);
      const hg = ctx.createLinearGradient(-22, -12, 22, 16);
      hg.addColorStop(0, '#F1F5F9');
      hg.addColorStop(0.55, '#64748B');
      hg.addColorStop(1, '#334155');
      ctx.fillStyle = hg;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Core LED indicator
      ctx.beginPath();
      ctx.arc(0, 2, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = this.seq.phase === 'GRAB' || this.seq.phase === 'CARRY' ? this.theme.accent : this.theme.primary;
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
    const r = 27 * sc;

    ctx.save();
    ctx.globalAlpha = item.alpha;

    // Ground drop shadow (shrinks when lifted)
    if (!overridePos) {
      const shScale = Math.max(0.35, 1 - item.liftZ * 0.65);
      ctx.save();
      ctx.translate(fp.x, fp.y + 4);
      ctx.scale(1, 0.36);
      ctx.fillStyle = `rgba(0,0,0,${0.46 * shScale})`;
      ctx.beginPath();
      ctx.arc(0, 0, r * shScale, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.translate(x, baseY - r * 0.72);
    ctx.rotate(item.tilt || 0);

    const img = this.getImage(item.image_url);
    if (img) {
      // Custom prize sprite inside soft glowing capsule aura
      ctx.beginPath();
      ctx.arc(0, 0, r * 1.05, 0, Math.PI * 2);
      ctx.fillStyle = hexAlpha(item.color, 0.16);
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = hexAlpha(item.color, 0.55);
      ctx.stroke();

      const size = r * 1.85;
      ctx.drawImage(img, -size / 2, -size / 2, size, size);
    } else {
      // Stylish glassmorphism gacha capsule orb
      const grad = ctx.createRadialGradient(-r * 0.3, -r * 0.35, r * 0.1, 0, 0, r);
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.38, hexAlpha(item.color, 0.92));
      grad.addColorStop(1, hexAlpha(item.color, 0.32));

      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255,255,255,0.62)';
      ctx.stroke();

      // Lower translucent glass dome split
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.24)';
      ctx.fill();

      // Middle capsule rim
      ctx.strokeStyle = 'rgba(255,255,255,0.75)';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(-r + 1, 0);
      ctx.lineTo(r - 1, 0);
      ctx.stroke();

      // Center tier emblem
      ctx.fillStyle = '#06101F';
      ctx.font = `800 ${Math.max(10, Math.round(r * 0.52))}px "Space Grotesk", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(item.value_tier >= 5 ? '★' : item.name.slice(0, 1).toUpperCase(), 0, -r * 0.02);

      // Specular glass highlight arc
      ctx.beginPath();
      ctx.arc(-r * 0.28, -r * 0.32, r * 0.28, Math.PI * 1.05, Math.PI * 1.75);
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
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

    // Diagonal crystal glass sheen
    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.beginPath();
    ctx.moveTo(b.left + 40, b.top);
    ctx.lineTo(b.left + 150, b.top);
    ctx.lineTo(b.left - 10, b.bottom);
    ctx.lineTo(b.left - 120, b.bottom);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.028)';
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
