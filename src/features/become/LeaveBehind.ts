import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { SKY_LABEL, SKY_SPEED, type SkyPlane } from '../../missiles/AirTraffic';
import type { ISkyTraffic } from '../../missiles/skyTraffic';
import type { PlaneTypeId } from '../../plane/types';
import { BECOME } from './config';

const GRAV = 9.81;
const ZERO = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _lw = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth01 = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

/** A plane you left in the air: a sky plane (ctx.skyTraffic) flown by the ghost controller below. */
export interface Ghost {
  id: number;
  type: PlaneTypeId;
  /** Length / span (m) of the airframe. */
  size: number;
  span: number;
  /** Game seconds since you left it (advances while the ghost controller flies it). */
  t: number;
  /** Flight-path angle (rad, + up), its value when you left, heading (rad, yaw convention), speed m/s. */
  gamma: number;
  gamma0: number;
  heading: number;
  speed: number;
  /** Bank (rad, + = left wing down: a left turn) and the spiral's side. */
  bank: number;
  spiral: 1 | -1;
  cruise: number;
  /** Predicted impact (LOCAL) and game seconds to it when predicted at `predAt` (< 0 = not descending yet). */
  readonly impact: THREE.Vector3;
  eta: number;
  predAt: number;
  offeredImpact: boolean;
  down: boolean;
  downT: number;
  ctrl: (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => void;
}

/**
 * G03 LEAVE-BEHIND (T2): the plane you leave in the air does not go back to its stand any more. Become anything else
 * (hero, car, jet…) or board another sky plane while flying, and your old plane stays in the sky with nobody at the
 * controls (P04 `ctx.skyTraffic.adopt`, pilotless): its nose drops, a wing goes down, it winds into a steepening
 * spiral dive and ploughs into whatever is below, a real breakup. Burning engines keep burning. The director offers
 * WATCH IT (follow it down to the impact). A plane → plane swap moves the old one aside so the two never touch.
 *
 * The pose is captured every frame while you fly (no hook in the plane system: when `controlChanged` /
 * `skytraffic.boarded` arrive, the flight is already torn down) and extrapolated by the physics steps since.
 * TODO(G03): hand over the real airframe (its damage: torn wings, broken joints) once the plane system can release it
 * (asked T7: `planes.release()` → `skyTraffic.adopt({ visual, tracked })`); a fresh airframe of the same type for now.
 */
export class LeaveBehind {
  readonly ghosts: Ghost[] = [];
  /** Session switch (`ghost on|off`); CONFIG.features.become.leaveBehind is the master switch. */
  enabled = true;
  /** Ghost planes made this session. */
  made = 0;
  private clock = 0;
  private sinceCap = 0;
  private predT = 0;
  private unsubs: (() => void)[] = [];
  private readonly cap = {
    ok: false,
    type: 'jumbo' as PlaneTypeId,
    pos: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    vel: new THREE.Vector3(),
    agl: 0,
    span: 30,
    length: 30,
    fires: [false, false, false, false],
  };

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ev = this.ctx.events;
    this.unsubs.push(
      ev.on('controlChanged', (e) => this.onSwap(e.mode === 'plane')),
      ev.on('skytraffic.boarded', () => this.onSwap(true)),
      // T7 (asked): the plane system hands the REAL airframe (its damage) to the sky itself and says which id
      (ev as unknown as { on(n: string, f: (e: unknown) => void): () => void }).on('planes.leftBehind', (e) => this.onHanded(e)),
      ev.on('originShift', ({ delta }) => {
        this.cap.pos.x -= delta.x;
        this.cap.pos.z -= delta.z;
        for (const g of this.ghosts) {
          g.impact.x -= delta.x;
          g.impact.z -= delta.z;
        }
      }),
    );
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    const sky = this.ctx.skyTraffic;
    // still flying ones go back to the sky's own pilotless flight (straight on, sinking)
    for (const g of this.ghosts) {
      try {
        if (sky?.byId(g.id)?.ctrl === g.ctrl) sky.control(g.id, null);
      } catch {
        /* gone */
      }
    }
    this.ghosts.length = 0;
    this.ctx.director?.offer?.(null, 'become.ghost');
  }

  /** Physics steps since the last capture (the swap extrapolates the pose by them). */
  postStep(dt: number): void {
    this.sinceCap += dt;
  }

  update(dt: number): void {
    this.clock += dt;
    this.capture();
    this.sinceCap = 0;
    if (this.ghosts.length) this.tend(dt);
  }

  // ─────────────────────────────── capture + swap ───────────────────────────────
  /** Where your plane is right now, while you fly it intact (cheap: copies, no allocation). */
  private capture(): void {
    const { ctx } = this;
    const P = ctx.planes;
    const c = this.cap;
    c.ok = false;
    if (ctx.game.mode !== 'plane' || !P.active || P.crashed || P.wrecked === true || !P.currentType) return;
    const s = P.state;
    const root = P.visual?.root;
    if (!root || s.onGround) return;
    root.getWorldPosition(c.pos);
    root.getWorldQuaternion(c.quat);
    if (!Number.isFinite(c.pos.x + c.pos.y + c.pos.z)) return;
    c.vel.copy(s.velocity);
    c.agl = s.altitudeAgl;
    c.type = P.currentType;
    c.span = P.visual?.dims.span ?? 30;
    c.length = P.visual?.dims.length ?? 30;
    for (let i = 0; i < 4; i++) {
      const e = s.engines[i];
      c.fires[i] = !!e && (e.status === 'fire' || e.status === 'destroyed');
    }
    c.ok = true;
  }

  /** You just swapped (Become) or boarded a sky plane: was the old controllable a plane in the air? */
  private onSwap(newIsPlane: boolean): void {
    const c = this.cap;
    if (!c.ok) return;
    c.ok = false; // one ghost per flight
    if (!this.enabled || !BECOME.leaveBehind) return;
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    if (c.agl < 6 || (c.vel.length() < BECOME.minSpeed && c.agl < BECOME.minAgl)) return;
    try {
      this.leave(sky, newIsPlane);
    } catch (err) {
      reportError('[become] leave-behind failed', err);
    }
  }

  /** The plane system handed your airframe to the sky (sky id): fly it like a ghost, no fresh copy. */
  private onHanded(e: unknown): void {
    const id = Number((e as { skyId?: unknown } | null)?.skyId);
    const sky = this.ctx.skyTraffic;
    const p = Number.isFinite(id) && sky ? sky.byId(id) : null;
    if (!sky || !p || p.gone || p.hit || this.ghosts.some((g) => g.id === id)) return;
    this.cap.ok = false;
    if (!this.enabled || !BECOME.leaveBehind) return;
    try {
      this.attach(sky, p, p.vel, p.visual.root.quaternion, p.visual.dims.length, p.visual.dims.span);
    } catch (err) {
      reportError('[become] leave-behind (handed) failed', err);
    }
  }

  private leave(sky: ISkyTraffic, newIsPlane: boolean): void {
    const { ctx } = this;
    const c = this.cap;
    const pos = _v.copy(c.pos).addScaledVector(c.vel, Math.min(this.sinceCap, 0.1));
    // someone already handed it to the sky (H06 vacating it…): one plane, not two
    for (const p of sky.all()) {
      if (!p.gone && !p.hit && p.type === c.type && p.pos.distanceToSquared(pos) < 900) return;
    }
    // a plane → plane swap: the new plane sits right here → the old one moves aside (left), back and down
    const hl = Math.hypot(c.vel.x, c.vel.z);
    const fx = hl > 1 ? c.vel.x / hl : 0;
    const fz = hl > 1 ? c.vel.z / hl : 1;
    if (newIsPlane && ctx.game.mode === 'plane' && ctx.planes.active) {
      const np = ctx.planes.state.position;
      const need = (c.span + (ctx.planes.visual?.dims.span ?? c.span)) * 0.5 + BECOME.swapGap;
      if (np.distanceToSquared(pos) < need * need * 1.6) {
        // left = (fz, 0, -fx) (CLAUDE.md: right = (-cos yaw, 0, sin yaw))
        pos.x += fz * need - fx * c.length * 0.3;
        pos.z += -fx * need - fz * c.length * 0.3;
        pos.y -= BECOME.swapDrop;
      }
    }
    this.makeRoom(sky);
    const id = sky.adopt({ type: c.type, pos, quat: c.quat, vel: c.vel, pilotless: true });
    const p = sky.byId(id);
    if (!p) return;
    const g = this.attach(sky, p, c.vel, c.quat, c.length, c.span);
    // burning engines burn on (TODO(G03): the real airframe keeps its own damage once T7 hands it over)
    const hp = CONFIG.missiles.skyPartHp;
    for (let i = 0; i < 4; i++) if (c.fires[i]) sky.damage(g.id, `engine${i + 1}`, hp * 1.05);
  }

  /** Too many ghosts: the oldest goes straight down. */
  private makeRoom(sky: ISkyTraffic): void {
    const max = Math.max(1, Math.round(BECOME.maxGhosts));
    while (this.ghosts.length >= max) {
      const o = this.ghosts.shift()!;
      const op = sky.byId(o.id);
      if (op && !op.hit && !op.gone) sky.markHit(op);
    }
  }

  /** Take the sky plane over with the ghost controller, tell everyone, offer WATCH IT. */
  private attach(sky: ISkyTraffic, p: SkyPlane, vel: THREE.Vector3, quat: THREE.Quaternion, length: number, span: number): Ghost {
    const { ctx } = this;
    this.makeRoom(sky);
    const g = this.makeGhost(p.id, p.type, length, span, vel, quat);
    sky.control(p.id, g.ctrl);
    this.ghosts.push(g);
    this.made++;
    ctx.events.emit('become.leftBehind', { id: p.id, type: p.type, position: p.pos.clone() });
    ctx.events.emit('toast', { text: `👻 Your ${SKY_LABEL[p.type] ?? p.type} flies on with nobody at the controls`, ms: 2400 });
    this.offer(g, BECOME.offerSeconds);
    return g;
  }

  private makeGhost(id: number, type: PlaneTypeId, length: number, span: number, vel: THREE.Vector3, quat: THREE.Quaternion): Ghost {
    const hs = Math.hypot(vel.x, vel.z);
    const cruise = SKY_SPEED[type] ?? 120;
    // the bank it had (left wing down = +): the left wing is the airframe's +X
    _lw.set(1, 0, 0).applyQuaternion(quat);
    const bank = clamp(-Math.asin(clamp(_lw.y, -1, 1)), -1.2, 1.2);
    _w.set(0, 0, 1).applyQuaternion(quat);
    const gamma = clamp(Math.atan2(vel.y, Math.max(1, hs)), -1.4, 0.6);
    const g: Ghost = {
      id, type, size: length, span, t: 0,
      gamma, gamma0: gamma,
      heading: hs > 2 ? Math.atan2(vel.x, vel.z) : Math.atan2(_w.x, _w.z),
      speed: Math.max(vel.length(), cruise * BECOME.speedMin),
      bank,
      spiral: Math.abs(bank) > 0.08 ? (bank > 0 ? 1 : -1) : id % 2 ? 1 : -1,
      cruise,
      impact: new THREE.Vector3(),
      eta: -1,
      predAt: 0,
      offeredImpact: false,
      down: false,
      downT: 0,
      ctrl: () => {},
    };
    g.ctrl = (p, b, dt) => this.fly(g, p, b, dt);
    return g;
  }

  // ─────────────────────────────── the ghost controller (fixed step, from AirTraffic) ───────────────────────────────
  /**
   * Nobody at the controls: the nose drops into a dive that steepens over diveRamp s (a plane left diving keeps
   * diving, one left climbing arcs over), one wing goes down and the turn tightens into a spiral, gravity winds the
   * speed up. Ends on the ground: near you the colliders and the breakup do it (a real crash), far away the analytic
   * ground does (like the sky's own planes).
   */
  private fly(g: Ghost, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const C = BECOME;
    g.t += dt;
    const t = b.translation();
    if (t.y < this.groundY(t.x, t.z) + 1.5) {
      this.crash(g, p);
      return;
    }
    const want = Math.min(g.gamma0, -(C.diveMin + (C.diveMax - C.diveMin) * smooth01(g.t / Math.max(1, C.diveRamp))));
    g.gamma += clamp(want - g.gamma, -C.pitchRate * dt, C.pitchRate * dt);
    g.speed += (-GRAV * Math.sin(g.gamma) * 0.85 - (g.speed - g.cruise) * 0.03) * dt;
    g.speed = clamp(g.speed, g.cruise * C.speedMin, g.cruise * C.speedMax);
    const bw = g.spiral * Math.min(C.bankMax, C.bank0 + g.t * C.bankRate);
    g.bank += clamp(bw - g.bank, -C.rollRate * dt, C.rollRate * dt);
    // coordinated turn: left wing down (+) = yaw grows (toward +X, a left turn)
    g.heading += ((GRAV * Math.tan(g.bank)) / Math.max(30, g.speed)) * C.turnK * dt;
    const cg = Math.cos(g.gamma);
    _lv.x = Math.sin(g.heading) * cg * g.speed;
    _lv.y = Math.sin(g.gamma) * g.speed;
    _lv.z = Math.cos(g.heading) * cg * g.speed;
    _e.set(-g.gamma, g.heading, -g.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(ZERO, true);
    b.setLinvel(_lv, true);
    p.vel.set(_lv.x, _lv.y, _lv.z);
    p.yaw = g.heading;
    p.speed = g.speed;
    p.bank = -g.bank;
    p.alt = t.y;
  }

  private crash(g: Ghost, p: SkyPlane): void {
    g.down = true;
    p.down = true;
    try {
      this.ctx.skyTraffic?.markHit(p);
      this.ctx.breakup.explodeTotal(p.tracked);
    } catch {
      /* already in pieces */
    }
  }

  private groundY(x: number, z: number): number {
    let g = 0;
    try {
      const v = this.ctx.world.groundHeightAt(x, z);
      g = Number.isFinite(v) ? v : 0;
    } catch {
      g = 0;
    }
    return Math.max(g, CONFIG.world.waterLevel ?? 0);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private tend(dt: number): void {
    const sky = this.ctx.skyTraffic;
    this.predT -= dt;
    const predict = this.predT <= 0;
    if (predict) this.predT = 0.25;
    for (let i = this.ghosts.length - 1; i >= 0; i--) {
      const g = this.ghosts[i];
      const p = sky?.byId(g.id) ?? null;
      if (!sky || !p || p.gone) {
        this.ghosts.splice(i, 1);
        continue;
      }
      if (p.down) g.down = true;
      if (g.down) {
        if (g.downT === 0) this.ctx.features.map?.unmark(`become.ghost.${g.id}`);
        g.downT += dt;
        if (g.downT > 4) this.ghosts.splice(i, 1);
        continue;
      }
      // nobody comes back for it: after ghostLife it gives up and falls
      if (!p.hit && g.t > BECOME.ghostLife) sky.markHit(p);
      if (predict) {
        this.predict(g, p);
        this.markMap(g);
      }
      // the impact is close: offer WATCH IT again (the newest ghost only)
      const eta = this.etaOf(g);
      if (!g.offeredImpact && eta > 0 && eta < BECOME.offerImpact && i === this.ghosts.length - 1) {
        g.offeredImpact = true;
        this.offer(g, Math.min(eta + 1, BECOME.offerImpact));
      }
    }
  }

  /** The map (U02): a glowing mark where it will hit, with the countdown (tap it = a director cut there). */
  private markMap(g: Ghost): void {
    const map = this.ctx.features.map;
    const e = this.etaOf(g);
    if (!map || e <= 0 || e > 90) return;
    const o = this.ctx.origin.offset;
    map.mark({ kind: 'crash', ax: g.impact.x + o.x, az: g.impact.z + o.z, radius: Math.max(30, g.size), label: `👻 ${Math.ceil(e)} s`, key: `become.ghost.${g.id}`, seconds: 0.8 });
  }

  /** Game seconds to the predicted impact now (< 0 = unknown). */
  private etaOf(g: Ghost): number {
    return g.eta > 0 ? Math.max(0.05, g.eta - (this.clock - g.predAt)) : -1;
  }

  /**
   * Where and when it hits (LOCAL, game s): a hit plane falls ballistically; a ghost flies its controller forward in
   * 0.5 s steps (≤ 20 s, one ground sample each), then straight on. ~4 Hz per ghost.
   */
  private predict(g: Ghost, p: SkyPlane): void {
    g.predAt = this.clock;
    g.eta = -1;
    let x = p.pos.x, y = p.pos.y, z = p.pos.z;
    if (!Number.isFinite(x + y + z)) return;
    if (p.hit) {
      const b = p.tracked?.body;
      if (!b) return;
      let lv: { x: number; y: number; z: number };
      try {
        lv = b.linvel();
      } catch {
        return;
      }
      const a = Math.abs(CONFIG.planes.gravity || GRAV);
      let gy = this.groundY(x, z);
      let tt = 0;
      for (let k = 0; k < 3; k++) {
        const h = y - gy;
        if (h <= 0) break;
        tt = (lv.y + Math.sqrt(lv.y * lv.y + 2 * a * h)) / a;
        gy = this.groundY(x + lv.x * tt, z + lv.z * tt);
      }
      if (tt > 0) {
        g.impact.set(x + lv.x * tt, gy, z + lv.z * tt);
        g.eta = tt;
      }
      return;
    }
    const C = BECOME;
    let gam = g.gamma, hd = g.heading, sp = g.speed, bk = g.bank, tt = 0;
    const step = 0.5;
    for (let k = 0; k < 40; k++) {
      const age = g.t + tt;
      const want = Math.min(g.gamma0, -(C.diveMin + (C.diveMax - C.diveMin) * smooth01(age / Math.max(1, C.diveRamp))));
      gam += clamp(want - gam, -C.pitchRate * step, C.pitchRate * step);
      sp = clamp(sp + (-GRAV * Math.sin(gam) * 0.85 - (sp - g.cruise) * 0.03) * step, g.cruise * C.speedMin, g.cruise * C.speedMax);
      const bw = g.spiral * Math.min(C.bankMax, C.bank0 + age * C.bankRate);
      bk += clamp(bw - bk, -C.rollRate * step, C.rollRate * step);
      hd += ((GRAV * Math.tan(bk)) / Math.max(30, sp)) * C.turnK * step;
      const cg = Math.cos(gam);
      const nx = x + Math.sin(hd) * cg * sp * step, ny = y + Math.sin(gam) * sp * step, nz = z + Math.cos(hd) * cg * sp * step;
      tt += step;
      const gy = this.groundY(nx, nz);
      if (ny <= gy) {
        // between the two samples
        const f = clamp((y - gy) / Math.max(1e-3, y - ny), 0, 1);
        g.impact.set(x + (nx - x) * f, gy, z + (nz - z) * f);
        g.eta = tt - step * (1 - f);
        return;
      }
      x = nx;
      y = ny;
      z = nz;
    }
    // still in the air after 20 s: straight on from there
    const vy = Math.sin(gam) * sp;
    if (vy > -1) return;
    const vh = Math.cos(gam) * sp;
    let gy = this.groundY(x, z);
    let t2 = 0;
    for (let k = 0; k < 3; k++) {
      t2 = Math.max(0, (y - gy) / -vy);
      gy = this.groundY(x + Math.sin(hd) * vh * t2, z + Math.cos(hd) * vh * t2);
    }
    g.impact.set(x + Math.sin(hd) * vh * t2, gy, z + Math.cos(hd) * vh * t2);
    g.eta = tt + t2;
  }

  // ─────────────────────────────── WATCH IT ───────────────────────────────
  private offer(g: Ghost, seconds: number): void {
    const d = this.ctx.director;
    if (!d?.offer) return;
    const id = g.id;
    d.offer({ id: 'become.ghost', label: 'WATCH IT', icon: '👁', seconds, run: () => this.watch(id) });
  }

  /** The newest ghost still in the air (or the one with this id). */
  find(id?: number): Ghost | null {
    if (id !== undefined && Number.isFinite(id)) return this.ghosts.find((g) => g.id === id && !g.down) ?? null;
    for (let i = this.ghosts.length - 1; i >= 0; i--) if (!this.ghosts[i].down) return this.ghosts[i];
    return null;
  }

  /** WATCH IT: the director follows it down to the impact (flyby passes, the lens waiting below, the hit). */
  watch(id?: number): string {
    const { ctx } = this;
    const g = this.find(id);
    if (!g) return 'error: no plane of yours in the sky (fly, then become anything else: it flies on empty)';
    const sky = ctx.skyTraffic;
    const p = sky?.byId(g.id);
    if (!sky || !p || p.gone || p.down) return 'error: it already crashed';
    const d = ctx.director;
    if (!d?.follow) return 'error: no director camera (?no=director)';
    d.offer?.(null, 'become.ghost');
    const gid = g.id;
    return d.follow({
      subject: p.visual.root,
      size: g.size,
      kind: 'ghost',
      predict: (out) => {
        const e = this.etaOf(g);
        if (e > 0) out.copy(g.impact);
        return e;
      },
      alive: () => {
        const q = sky.byId(gid);
        return !!q && !q.gone && !q.down && !g.down;
      },
      velocity: (out) => {
        const q = sky.byId(gid);
        return q ? out.copy(q.vel) : null;
      },
    });
  }

  /** Send it down now (it was hit: falls with its momentum). */
  drop(id?: number): string {
    const g = this.find(id);
    const sky = this.ctx.skyTraffic;
    const p = g && sky ? sky.byId(g.id) : null;
    if (!g || !sky || !p || p.gone) return 'error: no plane of yours in the sky';
    if (!p.hit) sky.markHit(p);
    return `#${g.id} ${SKY_LABEL[g.type] ?? g.type} is going down`;
  }

  /** Agent state / commands: one row per ghost (allocates: readers only). */
  rows(): { id: number; type: PlaneTypeId; alt: number; speedKmh: number; dive: number; impactIn: number; falling: boolean; down: boolean }[] {
    const sky = this.ctx.skyTraffic;
    return this.ghosts.map((g) => {
      const p = sky?.byId(g.id);
      const e = this.etaOf(g);
      return {
        id: g.id,
        type: g.type,
        alt: Math.round(p?.pos.y ?? 0),
        speedKmh: Math.round((p?.vel.length() ?? 0) * 3.6),
        dive: Math.round((-g.gamma * 180) / Math.PI),
        impactIn: e > 0 ? +e.toFixed(1) : -1,
        falling: !!p?.hit,
        down: g.down,
      };
    });
  }
}
