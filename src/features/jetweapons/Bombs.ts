import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { skySurface } from '../../missiles/ground';
import { weaponAt, weaponDef } from '../weapons/registry';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import './events';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _vi = new THREE.Vector3();
const _off = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _side = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** Seconds a fired store stays off its hardpoint (P03 spec): heat-seeker 6, rocket pod (emptied) 10, bombs 8. */
const RELOAD: Record<string, number> = { aam: 6, rocketPod: 10, bomb: 8, clusterBomb: 8, guidedBomb: 8 };
const POD_ROUNDS = 19;
const BOMBS = new Set(['bomb', 'clusterBomb', 'guidedBomb']);

interface Tracked {
  i: number;
  seq: number;
  t: number;
  /** cluster: AGL at release (≥ 300 opens at 300 m AGL, lower opens 2.5 s after release) */
  agl0: number;
  /** guided: the impact point it steers to without a lock (LOCAL) */
  aim: THREE.Vector3;
}

export interface BombCamLike {
  /** The cam rides this projectile now (a cluster canister opened: follow a bomblet). */
  retarget(i: number, seq: number): void;
  readonly riding: { i: number; seq: number } | null;
}

/**
 * P03 bombs: the CCIP prediction (an analytic drag + gravity arc against the ground, 8 samples + bisection), the
 * cluster canister that bursts 300 m over the ground into 24 bomblets on a 90 × 40 m ellipse along its track, the
 * guided bomb that glides (lift) and steers ≤ 0.25 rad/s toward its lock or its release-time impact point, the
 * fired-store reloads on the jet's hardpoints (visual.setStore) and the `bombRelease` events.
 */
export class Bombs {
  /** The newest bomb you dropped (bomb cam), -1 = none. */
  last = { i: -1, seq: -1 };
  private canisters: Tracked[] = [];
  private guided: Tracked[] = [];
  private reload = new Map<string, number>();
  private podShots = new Map<string, number>();
  private relEv = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), weapon: '' };
  cam: BombCamLike | null = null;

  constructor(private ctx: GameContext, private w: () => Weapons | null) {}

  /** X01 weaponFired from you: store reloads, bomb tracking, release events. */
  onFired(e: { weapon: string; host: string; position: THREE.Vector3; mount?: string; team?: string }): void {
    if (e.team !== 'player') return;
    const { ctx } = this;
    const w = this.w();
    if (!w) return;
    // the store leaves its hardpoint (jets): missiles and bombs at once, a pod once it rippled all 19
    const P = ctx.planes;
    const vis = P.visual;
    if (e.host === 'jet' && e.mount && vis?.setStore && RELOAD[e.weapon] !== undefined && vis.hardpoints?.some((h) => h.name === e.mount && h.store === e.weapon)) {
      let empty = true;
      if (e.weapon === 'rocketPod') {
        const n = (this.podShots.get(e.mount) ?? 0) + 1;
        this.podShots.set(e.mount, n);
        empty = n >= POD_ROUNDS;
      }
      if (empty) {
        vis.setStore(e.mount, false);
        this.reload.set(e.mount, RELOAD[e.weapon]);
        this.podShots.delete(e.mount);
      }
    }
    if (!BOMBS.has(e.weapon) || w.lastSpawned < 0) return;
    const i = w.lastSpawned, seq = w.lastSeq;
    this.last.i = i;
    this.last.seq = seq;
    const pool = w.pool;
    if (!pool) return;
    if (e.weapon === 'clusterBomb') {
      const agl = pool.py[i] - skySurface(ctx, pool.px[i], pool.pz[i]);
      this.canisters.push({ i, seq, t: 0, agl0: agl, aim: new THREE.Vector3() });
    } else if (e.weapon === 'guidedBomb') {
      const g: Tracked = { i, seq, t: 0, agl0: 0, aim: new THREE.Vector3() };
      _p.set(pool.px[i], pool.py[i], pool.pz[i]);
      _v.set(pool.vx[i], pool.vy[i], pool.vz[i]);
      const def = weaponDef('guidedBomb');
      if (!this.predict(_p, _v, def, g.aim, null)) g.aim.copy(_p).addScaledVector(_v, 8).setY(skySurface(ctx, g.aim.x, g.aim.z));
      this.guided.push(g);
    }
    const ev = this.relEv;
    ev.position.set(pool.px[i], pool.py[i], pool.pz[i]);
    ev.velocity.set(pool.vx[i], pool.vy[i], pool.vz[i]);
    ev.weapon = e.weapon;
    ctx.events.emit('bombRelease', ev);
  }

  update(dt: number): void {
    // fired stores come back on their hardpoints
    if (this.reload.size) {
      const vis = this.ctx.planes.visual;
      for (const [m, t] of this.reload) {
        const left = t - dt;
        if (left > 0) {
          this.reload.set(m, left);
          continue;
        }
        this.reload.delete(m);
        vis?.setStore?.(m, true);
      }
    }
    const w = this.w();
    if (!w?.pool) return;
    for (let k = this.canisters.length - 1; k >= 0; k--) {
      const c = this.canisters[k];
      if (!w.isLive(c.i, c.seq)) {
        this.canisters.splice(k, 1);
        continue;
      }
      c.t += dt;
      const P = w.pool;
      const agl = P.py[c.i] - skySurface(this.ctx, P.px[c.i], P.pz[c.i]);
      if ((c.agl0 >= 300 && agl <= 300) || (c.agl0 < 300 && c.t >= 2.5)) {
        this.canisters.splice(k, 1);
        this.open(w, c);
      }
    }
    for (let k = this.guided.length - 1; k >= 0; k--) {
      const g = this.guided[k];
      if (!w.isLive(g.i, g.seq)) {
        this.guided.splice(k, 1);
        continue;
      }
      g.t += dt;
      this.steer(w, g, dt);
    }
  }

  /** Reset (R, a new plane, Become): stores back on, nothing tracked. */
  clear(): void {
    const vis = this.ctx.planes.visual;
    for (const m of this.reload.keys()) vis?.setStore?.(m, true);
    this.reload.clear();
    this.podShots.clear();
    this.canisters.length = 0;
    this.guided.length = 0;
    this.last.i = this.last.seq = -1;
  }

  shift(dx: number, dz: number): void {
    for (const g of this.guided) {
      g.aim.x -= dx;
      g.aim.z -= dz;
    }
  }

  /**
   * The canister bursts: 24 bomblets spread to land on a 90 × 40 m ellipse along its track (velocity offsets over the
   * fall time), a pop of smoke and casing, the bomb cam follows the middle of the carpet.
   */
  private open(w: Weapons, c: Tracked): void {
    const { ctx } = this;
    const P = w.pool!;
    const i = c.i;
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _v.set(P.vx[i], P.vy[i], P.vz[i]);
    const host = P.hosts[i];
    if (!w.removeProjectile(i, c.seq)) return;
    const g = Math.abs(CONFIG.physics.gravity);
    const h = Math.max(5, _p.y - skySurface(ctx, _p.x, _p.z));
    const vy = -_v.y; // downward speed
    const tf = Math.max(1.2, (vy + Math.sqrt(Math.max(0, vy * vy + 2 * g * h))) / g);
    _fwd.set(_v.x, 0, _v.z);
    if (_fwd.lengthSq() < 1) _fwd.set(0, 0, 1);
    _fwd.normalize();
    _side.crossVectors(UP, _fwd).normalize();
    const def = weaponDef('bomblet');
    if (!def) return;
    const n = 24;
    let mid = -1, midSeq = -1;
    for (let k = 0; k < n; k++) {
      // a uniform point in the ellipse (semi-axes 45 m along, 20 m across), reached over the fall time
      const r = Math.sqrt((k + 0.5) / n);
      const a = k * 2.39996 + Math.random() * 0.3;
      const along = Math.cos(a) * r * 45, across = Math.sin(a) * r * 20;
      _vi.copy(_v).addScaledVector(_fwd, along / tf).addScaledVector(_side, across / tf);
      _vi.y += (Math.random() - 0.5) * 3;
      _off.copy(_p).addScaledVector(_fwd, (Math.random() - 0.5) * 1.5).addScaledVector(_side, (Math.random() - 0.5) * 1.5);
      _d.copy(_vi).normalize();
      const j = w.spawnProjectile({ weapon: def, position: _off, dir: _d, inherit: _vi, speed: 0, host, exclude: host?.excludeBody ?? null });
      if (k === 0 && j >= 0) {
        mid = j;
        midSeq = w.lastSeq;
      }
    }
    // the burst: a dull pop, a white puff, the casing halves
    ctx.fx.smoke(_p, 1.4);
    ctx.fx.flash?.(_p.x, _p.y, _p.z, 6, 5, 120); // decay = a rate (1/s)
    ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 6, size: 0.35, kind: 'metal' });
    w.sound.shot('thump', _p, 0.7);
    if (mid >= 0 && this.cam?.riding && this.cam.riding.i === i && this.cam.riding.seq === c.seq) this.cam.retarget(mid, midSeq);
    if (this.last.i === i && this.last.seq === c.seq) {
      this.last.i = mid;
      this.last.seq = midSeq;
    }
  }

  /** The guided bomb glides: lift holds it on a line to the aim, the velocity turns toward it ≤ 0.25 rad/s. */
  private steer(w: Weapons, g: Tracked, dt: number): void {
    const P = w.pool!;
    const i = g.i;
    const t = P.targets[i];
    let aim = g.aim;
    if (t && t.alive()) {
      t.refresh?.();
      aim = t.pos;
    }
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _v.set(P.vx[i], P.vy[i], P.vz[i]);
    const speed = _v.length();
    if (speed < 1 || g.t < 0.4) return;
    _d.copy(aim).sub(_p);
    const dist = _d.length();
    if (dist < 1) return;
    _d.multiplyScalar(1 / dist);
    _a.copy(_v).multiplyScalar(1 / speed);
    // the last 200 m: it points straight at it (terminal)
    const rate = dist < 200 ? 2.5 : 0.25;
    const ang = _a.angleTo(_d);
    const maxT = rate * dt;
    if (ang > 1e-4) _a.lerp(_d, Math.min(1, maxT / ang)).normalize();
    P.vx[i] = _a.x * speed;
    P.vy[i] = _a.y * speed;
    P.vz[i] = _a.z * speed;
    // lift: falling steeper than the line of sight → the wings hold it up (≤ 0.85 g): it stretches its glide
    if (_d.y > _a.y && dist > 200) P.vy[i] += Math.abs(CONFIG.physics.gravity) * Math.min(0.85, (_d.y - _a.y) * 4) * dt;
  }

  /**
   * CCIP: where a bomb of `def` released from `p0` with velocity `v0` (LOCAL) lands. Linear drag k like X01's
   * integration: p(t) = p0 + v∞·t + (v0 − v∞)(1 − e^(−kt))/k with v∞ = g/k. 8 samples to the ground, 5 bisections.
   * Fills `out` (+ `line`: points along the arc, up to line.length) and returns the number of line points (0 = none).
   */
  predict(p0: THREE.Vector3, v0: THREE.Vector3, def: WeaponDef | null, out: THREE.Vector3, line: THREE.Vector3[] | null): number {
    const k = Math.max(0, def?.projectile.drag ?? 0);
    const g = -Math.abs(CONFIG.physics.gravity) * (def?.projectile.gravity ?? 1);
    const pos = (t: number, o: THREE.Vector3) => {
      if (k < 1e-4) return o.set(p0.x + v0.x * t, p0.y + v0.y * t + 0.5 * g * t * t, p0.z + v0.z * t);
      const e = (1 - Math.exp(-k * t)) / k;
      const vt = g / k;
      return o.set(p0.x + v0.x * e, p0.y + vt * t + (v0.y - vt) * e, p0.z + v0.z * e);
    };
    const ctx = this.ctx;
    const h0 = p0.y - skySurface(ctx, p0.x, p0.z);
    if (h0 < 1) return 0;
    // fall time over flat ground at the release height (+ margin for valleys), then 8 samples along it
    const vy = -v0.y;
    const gg = -g;
    const T = Math.min(90, ((vy + Math.sqrt(Math.max(0, vy * vy + 2 * gg * (h0 + 60)))) / gg) * 1.25 + 1);
    let ta = 0, tb = -1;
    for (let s = 1; s <= 8; s++) {
      const t = T * (s / 8) * (s / 8);
      pos(t, _a);
      if (_a.y <= skySurface(ctx, _a.x, _a.z)) {
        tb = t;
        break;
      }
      ta = t;
    }
    if (tb < 0) return 0;
    for (let it = 0; it < 5; it++) {
      const tm = (ta + tb) * 0.5;
      pos(tm, _a);
      if (_a.y <= skySurface(ctx, _a.x, _a.z)) tb = tm;
      else ta = tm;
    }
    pos(tb, out);
    out.y = skySurface(ctx, out.x, out.z);
    if (!line) return 1;
    const n = line.length;
    for (let s = 0; s < n; s++) pos((tb * s) / (n - 1), line[s]);
    return n;
  }
}

/** The def of a live pool projectile (bomb cam labels). */
export function defOf(w: Weapons, i: number): WeaponDef | null {
  const P = w.pool;
  return P && i >= 0 ? weaponAt(P.def[i]) : null;
}
