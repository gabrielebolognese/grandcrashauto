import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { SKY_LABEL, SKY_SPEED, type SkyPlane } from '../../missiles/AirTraffic';
import type { ISkyTraffic } from '../../missiles/skyTraffic';
import type { PlaneTypeId } from '../../plane/types';
import { BECOME } from './config';
import { len2 } from '../../core/math';

const GRAV = 9.81;
const ZERO = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
/** Reused Rapier getter target (fly() runs every frame per ghost). */
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _w = new THREE.Vector3();
const _lw = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const smooth01 = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

/** What nobody at the controls changes each step: flight-path angle, heading, speed, bank (a Ghost is one too). */
interface Drift {
  gamma: number;
  heading: number;
  speed: number;
  bank: number;
}
/** The predictor's copy (no allocation per prediction). */
const _sim: Drift = { gamma: 0, heading: 0, speed: 0, bank: 0 };

/**
 * One step of the ghost controller (`age` = game s since you left it; fly() and predict() share it). The nose drops
 * into a dive that steepens over diveRamp s (sooner and steeper when hurt), one wing goes down and the turn tightens
 * into a spiral (a torn / dead side rolls it harder and further: asym), gravity winds the speed up.
 */
function drift(g: Ghost, s: Drift, age: number, dt: number): void {
  const C = BECOME;
  const a = Math.abs(g.asym);
  const ramp = Math.max(1, C.diveRamp * (1 - 0.6 * g.hurt));
  const dmax = Math.min(1.3, C.diveMax + 0.3 * g.hurt);
  const want = Math.min(g.gamma0, -(C.diveMin + (dmax - C.diveMin) * smooth01(age / ramp)));
  s.gamma += clamp(want - s.gamma, -C.pitchRate * dt, C.pitchRate * dt);
  s.speed = clamp(s.speed + (-GRAV * Math.sin(s.gamma) * 0.85 - (s.speed - g.cruise) * 0.03) * dt, g.cruise * C.speedMin, g.cruise * C.speedMax);
  const bw = g.spiral * Math.min(Math.min(1.35, C.bankMax + 0.45 * a), C.bank0 + 0.3 * a + age * C.bankRate * (1 + 3 * a));
  const rr = C.rollRate * (1 + 2 * a) * dt;
  s.bank += clamp(bw - s.bank, -rr, rr);
  // coordinated turn: left wing down (+) = yaw grows (toward +X, a left turn)
  s.heading += ((GRAV * Math.tan(s.bank)) / Math.max(30, s.speed)) * C.turnK * dt;
}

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
  /** Its damage at the hand-over: asym −1..1 (+ = the LEFT side lost more: torn left wing, dead left engines → it
   * rolls left, harder) and hurt 0..1 (how much sooner and steeper it dives). A whole airframe = 0, 0. */
  asym: number;
  hurt: number;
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
 * controls: its nose drops, a wing goes down, it winds into a steepening spiral dive and ploughs into whatever is below,
 * a real breakup. The director offers WATCH IT (follow it down to the impact).
 *
 * The plane system (T7) decides and does the hand-over: it gives the REAL airframe (torn parts, broken joints,
 * charring, burning engines and their fires) to the sky as a pilotless plane (`skyTraffic.adopt`), moves it aside on a
 * plane → plane swap, and emits 'planes.leftBehind' {skyId} synchronously (gate: CONFIG.features.become.leaveBehind +
 * this session switch through `ctx.features.become.leaveBehind`, minSpeed / minAgl, intact and airborne). Here: the
 * ghost controller that flies it down (shaped by its damage: a torn wing / dead engines on one side roll it into that
 * side, harder and sooner), the impact prediction, the map mark and WATCH IT.
 */
export class LeaveBehind {
  readonly ghosts: Ghost[] = [];
  /** Session switch (`ghost on|off`); CONFIG.features.become.leaveBehind is the master switch. */
  enabled = true;
  /** Ghost planes made this session. */
  made = 0;
  private clock = 0;
  private predT = 0;
  private unsubs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ev = this.ctx.events;
    this.unsubs.push(
      // the plane system handed your airframe to the sky (Become away, a mid-air swap, boarding a sky plane)
      ev.on('planes.leftBehind', (e) => this.onHanded(e.skyId)),
      ev.on('originShift', ({ delta }) => {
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

  update(dt: number): void {
    this.clock += dt;
    if (this.ghosts.length) this.tend(dt);
  }

  // ─────────────────────────────── hand-over ───────────────────────────────
  /** The plane system handed your airframe to the sky (sky id): the ghost controller flies it down. */
  private onHanded(id: number): void {
    const sky = this.ctx.skyTraffic;
    const p = Number.isFinite(id) && sky ? sky.byId(id) : null;
    if (!sky || !p || p.gone || p.hit || this.ghosts.some((g) => g.id === id)) return;
    if (!this.enabled || !BECOME.leaveBehind) return;
    try {
      this.attach(sky, p);
    } catch (err) {
      reportError('[become] leave-behind (handed) failed', err);
    }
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
  private attach(sky: ISkyTraffic, p: SkyPlane): Ghost {
    const { ctx } = this;
    this.makeRoom(sky);
    const g = this.makeGhost(p.id, p.type, p.visual.dims.length, p.visual.dims.span, p.vel, p.visual.root.quaternion);
    this.assess(g, p);
    sky.control(p.id, g.ctrl);
    this.ghosts.push(g);
    this.made++;
    ctx.events.emit('become.leftBehind', { id: p.id, type: p.type, position: p.pos.clone() });
    const name = SKY_LABEL[p.type] ?? p.type;
    const side = g.asym > 0 ? 'left' : 'right';
    const text =
      Math.abs(g.asym) >= 0.25
        ? `👻 Your ${name} rolls into its crippled ${side} side, nobody at the controls`
        : g.hurt >= 0.25
          ? `👻 Your ${name} limps on, hurt, with nobody at the controls`
          : `👻 Your ${name} flies on with nobody at the controls`;
    ctx.events.emit('toast', { text, ms: 2400 });
    this.offer(g, BECOME.offerSeconds);
    return g;
  }

  /**
   * How the real airframe is hurt (once, at the hand-over): wing area lost and engines dead per side. A torn left wing
   * drops the left side, a dead left engine yaws the nose left (asymmetric thrust): both roll it into a left spiral,
   * harder the worse it is (asym); losses on both sides make it dive sooner and steeper (hurt). Root space: LEFT = +X.
   */
  private assess(g: Ghost, p: SkyPlane): void {
    const v = p.visual;
    const hp = CONFIG.missiles.skyPartHp;
    let wl = 0, wr = 0, lostL = 0, lostR = 0, el = 0, er = 0, deadL = 0, deadR = 0, eAll = 0, eDead = 0;
    for (const part of v.parts) {
      const side = part.com.x > 0.5 ? 1 : part.com.x < -0.5 ? -1 : 0;
      const on = part.object.parent === v.root;
      if (part.kind === 'wing' && side) {
        const a = part.liftArea ?? part.halfExtents.x * part.halfExtents.z * 4;
        if (side > 0) {
          wl += a;
          if (!on) lostL += a;
        } else {
          wr += a;
          if (!on) lostR += a;
        }
      } else if (part.kind === 'engine') {
        const dead = !on || (p.dmg?.get(part.name) ?? 0) >= hp;
        eAll++;
        if (dead) eDead++;
        if (side > 0) {
          el++;
          if (dead) deadL++;
        } else if (side < 0) {
          er++;
          if (dead) deadR++;
        }
      }
    }
    const wingL = wl > 0 ? lostL / wl : 0, wingR = wr > 0 ? lostR / wr : 0;
    const engL = el ? deadL / el : 0, engR = er ? deadR / er : 0;
    g.asym = clamp((wingL - wingR) * 1.6 + (engL - engR) * 0.45, -1, 1);
    g.hurt = clamp((wingL + wingR) * 0.9 + (eAll ? (eDead / eAll) * 0.35 : 0) + (p.tracked?.brokenJoints.size ? 0.15 : 0) + p.limp * 0.2, 0, 1);
    if (Math.abs(g.asym) > 0.05) g.spiral = g.asym > 0 ? 1 : -1;
  }

  private makeGhost(id: number, type: PlaneTypeId, length: number, span: number, vel: THREE.Vector3, quat: THREE.Quaternion): Ghost {
    const hs = len2(vel.x, vel.z);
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
      asym: 0,
      hurt: 0,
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
   * Nobody at the controls (`drift`: a plane left diving keeps diving, one left climbing arcs over). Ends on the
   * ground: near you the colliders and the breakup do it (a real crash), far away the analytic ground does (like the
   * sky's own planes).
   */
  private fly(g: Ghost, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    g.t += dt;
    const t = b.translation(_bt);
    if (t.y < this.groundY(t.x, t.z) + 1.5) {
      this.crash(g, p);
      return;
    }
    drift(g, g, g.t, dt);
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
    const s = _sim;
    s.gamma = g.gamma;
    s.heading = g.heading;
    s.speed = g.speed;
    s.bank = g.bank;
    let tt = 0;
    const step = 0.5;
    for (let k = 0; k < 40; k++) {
      drift(g, s, g.t + tt, step);
      const cg = Math.cos(s.gamma);
      const nx = x + Math.sin(s.heading) * cg * s.speed * step, ny = y + Math.sin(s.gamma) * s.speed * step, nz = z + Math.cos(s.heading) * cg * s.speed * step;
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
    const vy = Math.sin(s.gamma) * s.speed;
    if (vy > -1) return;
    const vh = Math.cos(s.gamma) * s.speed;
    const hd = s.heading;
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
  rows(): { id: number; type: PlaneTypeId; alt: number; speedKmh: number; dive: number; bank: number; hurt: number; impactIn: number; falling: boolean; down: boolean }[] {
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
        bank: Math.round((g.bank * 180) / Math.PI),
        hurt: +g.hurt.toFixed(2),
        impactIn: e > 0 ? +e.toFixed(1) : -1,
        falling: !!p?.hit,
        down: g.down,
      };
    });
  }
}
