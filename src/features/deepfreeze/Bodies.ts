import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { InstancedPool } from '../../core/InstancedPool';
import type { GameContext } from '../../game/contracts';
import { playerBody } from '../god-strings/Ends';
import { DF } from './config';
import type { Chunks } from './Shatter';
import { shatterSound } from './sound';

/**
 * T4-N09 · frozen bodies. The front hands over dynamic bodies (cars, traffic, props, debris, wreck pieces); each
 * slows to 10 % over 0.6 s, then turns FIXED (its type stored), wrapped in a frost shell (ONE InstancedPool, a
 * faceted rounded block scaled to its collider box). Everything frozen is brittle: your vehicle closing in at > 6 m/s,
 * any D01 hit, a horn crack ring or a flash thaw bursts it into ice chunks + D06 shards, the body comes back dynamic
 * with the push, and the burst knocks its frozen neighbours over (a chain through a jam / a car park).
 * Thaw = staggered release (Dynamic again, falls over / slides, the shell melts). Handles in a Float64Array.
 */

const FIXED = RAPIER.RigidBodyType.Fixed;
const DYNAMIC = RAPIER.RigidBodyType.Dynamic;
const QUERY = groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS);

const _t = { x: 0, y: 0, z: 0 };
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _qr = { x: 0, y: 0, z: 0, w: 1 };
const _cen = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _o = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Color();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

/** Phase per record. */
const SLOW = 0;
const FROZEN = 1;

export class Bodies {
  readonly pool: InstancedPool;
  readonly cap: number;
  private h: Float64Array;
  private phase: Uint8Array;
  private t: Float32Array;
  private slot: Int32Array;
  /** shell box in the body frame: centre offset + half extents */
  private ox: Float32Array;
  private oy: Float32Array;
  private oz: Float32Array;
  private hx: Float32Array;
  private hy: Float32Array;
  private hz: Float32Array;
  /** LOCAL centre (shell) and bounding radius */
  private cx: Float32Array;
  private cy: Float32Array;
  private cz: Float32Array;
  private rad: Float32Array;
  private mass: Float32Array;
  /** pending shatter time (game s since freeze system clock), −1 none; push velocity for it */
  private sAt: Float32Array;
  private sv: Float32Array;
  /** pending release (thaw) time, −1 none */
  private rAt: Float32Array;
  private n = 0;
  private clock = 0;
  private known = new Set<number>();
  /** Shattered / thawed this session: never frozen again until the next freeze. */
  private spent = new Set<number>();
  // ball query
  private ball: RAPIER_T.Ball | null = null;
  private qCols = new Float64Array(4096);
  private qN = 0;
  private readonly qCb = (c: RAPIER_T.Collider): boolean => {
    if (this.qN < this.qCols.length) this.qCols[this.qN++] = c.handle;
    return this.qN < this.qCols.length;
  };
  private candH = new Float64Array(512);
  private candD = new Float32Array(512);
  private candN = 0;
  readonly stats = { frozen: 0, shattered: 0, released: 0 };
  /** Called after a body shatters (LOCAL point, size): the system chains people / sounds. */
  onShatter: ((x: number, y: number, z: number, r: number) => void) | null = null;

  constructor(private ctx: GameContext, geometry: THREE.BufferGeometry, material: THREE.Material, private chunks: Chunks) {
    this.cap = Math.max(8, Math.round(ctx.quality.isMobile ? DF.maxFrozenPhone : DF.maxFrozen));
    this.pool = new InstancedPool({ owner: 'deepfreeze', name: 'deepfreeze.shells', geometry, material, capacity: this.cap, colors: true, ctx });
    const c = this.cap;
    this.h = new Float64Array(c);
    this.phase = new Uint8Array(c);
    this.t = new Float32Array(c);
    this.slot = new Int32Array(c);
    this.ox = new Float32Array(c);
    this.oy = new Float32Array(c);
    this.oz = new Float32Array(c);
    this.hx = new Float32Array(c);
    this.hy = new Float32Array(c);
    this.hz = new Float32Array(c);
    this.cx = new Float32Array(c);
    this.cy = new Float32Array(c);
    this.cz = new Float32Array(c);
    this.rad = new Float32Array(c);
    this.mass = new Float32Array(c);
    this.sAt = new Float32Array(c);
    this.sv = new Float32Array(c * 3);
    this.rAt = new Float32Array(c);
  }

  /** A new freeze: everything may freeze again. */
  resetSpent(): void {
    this.spent.clear();
  }

  get count(): number {
    return this.n;
  }

  get full(): boolean {
    return this.n >= this.cap;
  }

  /**
   * Find dynamic bodies within the scan radius of the LOCAL point (px, py, pz) that `inside(x, z)` (the front) holds,
   * nearest the player first; freeze up to `max`. Returns how many started freezing.
   */
  scan(px: number, py: number, pz: number, r: number, max: number, inside: (x: number, z: number) => boolean): number {
    if (this.n >= this.cap || max <= 0) return 0;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!this.ball || Math.abs(this.ball.radius - r) > 1) this.ball = new RAPIER.Ball(r);
    _cen.x = px;
    _cen.y = py;
    _cen.z = pz;
    this.qN = 0;
    try {
      ctx.physicsBudget.thawNear?.(px, py, pz, r);
    } catch {
      /* optional */
    }
    try {
      world.intersectionsWithShape(_cen, _rot, this.ball, this.qCb, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, QUERY);
    } catch (err) {
      reportError('[deepfreeze] scan failed', err);
      return 0;
    }
    const me = playerBody(ctx);
    const meH = me ? me.handle : NaN;
    this.candN = 0;
    for (let k = 0; k < this.qN && this.candN < this.candH.length; k++) {
      const c = world.getCollider(this.qCols[k]);
      const b = c?.parent();
      if (!b) continue;
      const h = b.handle;
      if (h === meH || this.known.has(h) || this.spent.has(h)) continue;
      if (!b.isDynamic() || !b.isEnabled()) continue;
      // the player's own collider group (planes, the hero, a mount)
      if (b.numColliders() > 0 && ((b.collider(0).collisionGroups() >>> 16) & G.PLAYER) !== 0) continue;
      let dup = false;
      for (let i = 0; i < this.candN; i++) if (this.candH[i] === h) {
        dup = true;
        break;
      }
      if (dup) continue;
      const tr = b.translation(_t);
      if (!inside(tr.x, tr.z)) continue;
      this.candH[this.candN] = h;
      this.candD[this.candN] = (tr.x - px) * (tr.x - px) + (tr.z - pz) * (tr.z - pz);
      this.candN++;
    }
    // nearest first (small insertion pass over the picks)
    let made = 0;
    while (made < max && this.n < this.cap) {
      let best = -1;
      let bd = Infinity;
      for (let i = 0; i < this.candN; i++) if (this.candD[i] < bd) {
        bd = this.candD[i];
        best = i;
      }
      if (best < 0) break;
      this.candD[best] = Infinity;
      const b = world.getRigidBody(this.candH[best]);
      if (b && this.freeze(b)) made++;
    }
    return made;
  }

  private freeze(b: RAPIER_T.RigidBody): boolean {
    try {
      // box of the colliders in the body frame
      const bt = b.translation(_t);
      const br = b.rotation(_qr);
      _qi.set(br.x, br.y, br.z, br.w).invert();
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      const nc = Math.min(8, b.numColliders());
      for (let k = 0; k < nc; k++) {
        const c = b.collider(k);
        if (c.isSensor()) continue;
        const ct = c.translation();
        _a.set(ct.x - bt.x, ct.y - bt.y, ct.z - bt.z).applyQuaternion(_qi);
        let ex = 0.5, ey = 0.5, ez = 0.5;
        const sh = c.shape as unknown as { halfExtents?: { x: number; y: number; z: number }; radius?: number; halfHeight?: number };
        if (sh.halfExtents) {
          ex = sh.halfExtents.x;
          ey = sh.halfExtents.y;
          ez = sh.halfExtents.z;
        } else if (sh.radius !== undefined) {
          ex = ez = sh.radius;
          ey = sh.radius + (sh.halfHeight ?? 0);
        } else {
          const r = Math.cbrt(Math.max(1, c.mass() || 50) / 300);
          ex = ey = ez = Math.max(0.4, r);
        }
        minX = Math.min(minX, _a.x - ex);
        minY = Math.min(minY, _a.y - ey);
        minZ = Math.min(minZ, _a.z - ez);
        maxX = Math.max(maxX, _a.x + ex);
        maxY = Math.max(maxY, _a.y + ey);
        maxZ = Math.max(maxZ, _a.z + ez);
      }
      if (!(maxX > minX)) return false;
      const hx = (maxX - minX) / 2, hy = (maxY - minY) / 2, hz = (maxZ - minZ) / 2;
      if (hx > 40 || hz > 40 || hy > 30) return false; // ships / megastructures: not a frost shell
      const i = this.n;
      this.h[i] = b.handle;
      this.phase[i] = SLOW;
      this.t[i] = 0;
      this.ox[i] = (maxX + minX) / 2;
      this.oy[i] = (maxY + minY) / 2;
      this.oz[i] = (maxZ + minZ) / 2;
      this.hx[i] = hx * 1.08 + 0.12;
      this.hy[i] = hy * 1.08 + 0.12;
      this.hz[i] = hz * 1.08 + 0.12;
      this.rad[i] = Math.sqrt(hx * hx + hy * hy + hz * hz);
      this.mass[i] = b.mass() || 100;
      this.sAt[i] = -1;
      this.rAt[i] = -1;
      _c.setRGB(0.86 + Math.random() * 0.1, 0.95, 1);
      this.shellMatrix(i, b, 0.3);
      this.slot[i] = this.pool.add(_m, _c);
      this.known.add(b.handle);
      this.n++;
      this.stats.frozen++;
      return true;
    } catch (err) {
      reportError('[deepfreeze] freeze failed', err);
      return false;
    }
  }

  /** Shell world matrix of record i on body b, scaled by k (grows in while it freezes). Also refreshes the centre. */
  private shellMatrix(i: number, b: RAPIER_T.RigidBody, k: number): void {
    const bt = b.translation(_t);
    const br = b.rotation(_qr);
    _q.set(br.x, br.y, br.z, br.w);
    _o.set(this.ox[i], this.oy[i], this.oz[i]).applyQuaternion(_q);
    _p.set(bt.x + _o.x, bt.y + _o.y, bt.z + _o.z);
    this.cx[i] = _p.x;
    this.cy[i] = _p.y;
    this.cz[i] = _p.z;
    _s.set(this.hx[i] * k, this.hy[i] * k, this.hz[i] * k);
    _m.compose(_p, _q, _s);
  }

  private kill(i: number): void {
    this.known.delete(this.h[i]);
    if (this.slot[i] >= 0) this.pool.remove(this.slot[i]);
    const j = --this.n;
    if (i !== j) {
      this.h[i] = this.h[j];
      this.phase[i] = this.phase[j];
      this.t[i] = this.t[j];
      this.slot[i] = this.slot[j];
      this.ox[i] = this.ox[j];
      this.oy[i] = this.oy[j];
      this.oz[i] = this.oz[j];
      this.hx[i] = this.hx[j];
      this.hy[i] = this.hy[j];
      this.hz[i] = this.hz[j];
      this.cx[i] = this.cx[j];
      this.cy[i] = this.cy[j];
      this.cz[i] = this.cz[j];
      this.rad[i] = this.rad[j];
      this.mass[i] = this.mass[j];
      this.sAt[i] = this.sAt[j];
      this.sv[i * 3] = this.sv[j * 3];
      this.sv[i * 3 + 1] = this.sv[j * 3 + 1];
      this.sv[i * 3 + 2] = this.sv[j * 3 + 2];
      this.rAt[i] = this.rAt[j];
    }
  }

  /** Per frame (game dt): slow-downs, pending shatters / releases, your vehicle ploughing through. */
  update(dt: number): void {
    this.clock += dt;
    if (!this.n) return;
    const world = this.ctx.physics.world;
    const me = playerBody(this.ctx);
    let mx = 0, my = 0, mz = 0, mvx = 0, mvy = 0, mvz = 0, msp = 0;
    if (me) {
      const t = me.translation(_t);
      mx = t.x;
      my = t.y;
      mz = t.z;
      const v = me.linvel(_v);
      mvx = v.x;
      mvy = v.y;
      mvz = v.z;
      msp = Math.sqrt(mvx * mvx + mvy * mvy + mvz * mvz);
    }
    const decay = Math.exp(-dt * (2.3 / Math.max(0.05, DF.slowS)));
    for (let i = this.n - 1; i >= 0; i--) {
      const b = world.getRigidBody(this.h[i]);
      if (!b) {
        this.kill(i); // the owner removed it (debris recycled, a despawn)
        continue;
      }
      if (this.phase[i] === SLOW) {
        this.t[i] += dt;
        const k = Math.min(1, this.t[i] / Math.max(0.05, DF.slowS));
        try {
          const v = b.linvel(_v);
          _w.x = v.x * decay;
          _w.y = v.y * decay;
          _w.z = v.z * decay;
          b.setLinvel(_w, true);
          const w = b.angvel(_v);
          _w.x = w.x * decay;
          _w.y = w.y * decay;
          _w.z = w.z * decay;
          b.setAngvel(_w, true);
          this.shellMatrix(i, b, 0.3 + 0.7 * k);
          this.pool.set(this.slot[i], _m);
          if (k >= 1) {
            _w.x = _w.y = _w.z = 0;
            b.setLinvel(_w, false);
            b.setAngvel(_w, false);
            b.setBodyType(FIXED, false);
            this.phase[i] = FROZEN;
          }
        } catch (err) {
          reportError('[deepfreeze] slow failed', err);
          this.kill(i);
          continue;
        }
      }
      // pending shatter / release
      if (this.sAt[i] >= 0 && this.clock >= this.sAt[i]) {
        this.shatterNow(i, b, this.sv[i * 3], this.sv[i * 3 + 1], this.sv[i * 3 + 2]);
        continue;
      }
      if (this.rAt[i] >= 0 && this.clock >= this.rAt[i]) {
        this.release(i, b);
        continue;
      }
      // your vehicle ploughing in: closing speed > shatterSpeed within reach
      if (me && msp > DF.shatterSpeed && this.sAt[i] < 0) {
        const dx = this.cx[i] - mx, dy = this.cy[i] - my, dz = this.cz[i] - mz;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const reach = this.rad[i] + 2.6 + msp * dt * 2.5;
        if (d < reach) {
          const closing = d > 0.01 ? (mvx * dx + mvy * dy + mvz * dz) / d : msp;
          if (closing > DF.shatterSpeed) this.queueShatter(i, 0, mvx * 0.9, mvy * 0.5 + 2, mvz * 0.9);
        }
      }
    }
  }

  private queueShatter(i: number, delay: number, vx: number, vy: number, vz: number): void {
    if (this.sAt[i] >= 0) return;
    this.sAt[i] = this.clock + delay;
    this.sv[i * 3] = vx;
    this.sv[i * 3 + 1] = vy;
    this.sv[i * 3 + 2] = vz;
  }

  /** Every frozen body within r of a LOCAL point shatters, staggered by distance (s per m), pushed outward at `push`. */
  shatterWithin(x: number, y: number, z: number, r: number, push: number, perM = 0.004): number {
    let k = 0;
    for (let i = 0; i < this.n; i++) {
      const dx = this.cx[i] - x, dy = this.cy[i] - y, dz = this.cz[i] - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r + this.rad[i]) continue;
      const u = d > 0.1 ? 1 / d : 0;
      this.queueShatter(i, d * perM, dx * u * push, push * 0.4 + 1.5, dz * u * push);
      k++;
    }
    return k;
  }

  /** Flash thaw: everything, staggered over `span` s by distance from a LOCAL point. */
  shatterAll(x: number, z: number, span: number): number {
    let far = 1;
    for (let i = 0; i < this.n; i++) far = Math.max(far, Math.sqrt((this.cx[i] - x) ** 2 + (this.cz[i] - z) ** 2));
    for (let i = 0; i < this.n; i++) {
      const d = Math.sqrt((this.cx[i] - x) ** 2 + (this.cz[i] - z) ** 2);
      this.queueShatter(i, (d / far) * span + Math.random() * 0.1, rr(-3, 3), rr(3, 6), rr(-3, 3));
    }
    return this.n;
  }

  /** Thaw: release each body when `when(x, z)` (seconds from now, from its LOCAL centre) comes. */
  thawAll(when: (x: number, z: number) => number): void {
    for (let i = 0; i < this.n; i++) if (this.rAt[i] < 0) this.rAt[i] = this.clock + Math.max(0, when(this.cx[i], this.cz[i]));
  }

  private shatterNow(i: number, b: RAPIER_T.RigidBody, vx: number, vy: number, vz: number): void {
    const ctx = this.ctx;
    const x = this.cx[i], y = this.cy[i], z = this.cz[i], r = this.rad[i];
    try {
      b.setBodyType(DYNAMIC, true);
      b.setLinvel({ x: vx, y: vy, z: vz }, true);
      b.setAngvel({ x: rr(-2, 2), y: rr(-1.5, 1.5), z: rr(-2, 2) }, true);
    } catch (err) {
      reportError('[deepfreeze] shatter release failed', err);
    }
    this.spent.add(this.h[i]);
    this.kill(i);
    this.stats.shattered++;
    // ice + shards
    let gy = y - this.hyOf(r);
    try {
      gy = Math.max(gy - 1.5, ctx.world.groundHeightAt(x, z));
    } catch {
      /* keep */
    }
    const big = Math.min(2, r / 2.5);
    this.chunks.burst(x, y, z, Math.max(0.4, r * 0.55), Math.round(30 + 50 * Math.min(1, r / 4)), vx, vy, vz, gy, 0.7 + 0.5 * big);
    _a.set(x, y, z);
    _b.set(vx * 0.5, vy * 0.5 + 2, vz * 0.5);
    try {
      ctx.glass?.shardBurst(_a, Math.max(1, r * 1.2), 0xdff3ff, _b);
      ctx.glass?.shardBurst(_a, Math.max(0.8, r * 0.8), 0xbfe8ff, _b);
    } catch {
      /* optional */
    }
    try {
      ctx.fx.dust(_a, Math.min(2, 0.6 + r * 0.3), 0xeaf6ff);
    } catch {
      /* optional */
    }
    shatterSound(ctx, _a, 0.6 + big * 0.5);
    // crumple what was inside (cars: V05 / D01) without re-shattering our own: source deepfreeze.*
    try {
      ctx.damage?.apply({ position: _a.clone(), radius: Math.max(2.5, r), impulse: 6000 + this.mass[i] * 4, kind: 'impact', source: 'deepfreeze.shatter', push: false });
    } catch {
      /* optional */
    }
    // chain: the frozen neighbours go over like pins
    const gap = DF.chainGap;
    const [d0, d1] = DF.chainDelay;
    for (let k = 0; k < this.n; k++) {
      if (this.sAt[k] >= 0) continue;
      const dx = this.cx[k] - x, dy = this.cy[k] - y, dz = this.cz[k] - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r + this.rad[k] + gap) continue;
      const u = d > 0.1 ? 1 / d : 0;
      this.queueShatter(k, rr(d0, d1), dx * u * 5, 2.5, dz * u * 5);
    }
    this.onShatter?.(x, y, z, r);
  }

  private hyOf(r: number): number {
    return Math.min(2, r * 0.5);
  }

  private release(i: number, b: RAPIER_T.RigidBody): void {
    try {
      b.setBodyType(DYNAMIC, true);
      b.setLinvel({ x: rr(-0.3, 0.3), y: 0, z: rr(-0.3, 0.3) }, true);
      b.setAngvel({ x: rr(-0.4, 0.4), y: 0, z: rr(-0.4, 0.4) }, true);
    } catch (err) {
      reportError('[deepfreeze] release failed', err);
    }
    // the shell melts into a few small chunks sliding off
    this.chunks.burst(this.cx[i], this.cy[i], this.cz[i], Math.max(0.3, this.rad[i] * 0.5), 6, 0, 0, 0, this.cy[i] - this.hyOf(this.rad[i]), 0.5);
    this.spent.add(this.h[i]);
    this.kill(i);
    this.stats.released++;
  }

  /** Thaw: a few drops fall off random shells (call ~10×/s). */
  drip(): void {
    if (!this.n) return;
    for (let k = 0; k < 2; k++) {
      const i = Math.floor(Math.random() * this.n);
      const hx = this.hx[i] * 0.8, hz = this.hz[i] * 0.8;
      const y = this.cy[i] - this.hy[i] * 0.85;
      this.chunks.drop(this.cx[i] + rr(-hx, hx), y, this.cz[i] + rr(-hz, hz), rr(0.07, 0.14), y - Math.max(0.3, this.hy[i] * 0.4));
    }
  }

  /** Everything frozen goes back to dynamic now (cleanup / dispose): no fx. */
  releaseAll(): void {
    const world = this.ctx.physics.world;
    for (let i = this.n - 1; i >= 0; i--) {
      const b = world.getRigidBody(this.h[i]);
      if (b) {
        try {
          b.setBodyType(DYNAMIC, true);
        } catch {
          /* gone */
        }
      }
      this.kill(i);
    }
  }

  /** LOCAL centre of the nearest frozen body to (x, z) within r, or null. */
  nearest(x: number, z: number, r: number, out: THREE.Vector3): THREE.Vector3 | null {
    let best = -1;
    let bd = r * r;
    for (let i = 0; i < this.n; i++) {
      const d = (this.cx[i] - x) ** 2 + (this.cz[i] - z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best < 0 ? null : out.set(this.cx[best], this.cy[best], this.cz[best]);
  }

  onOriginShift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.cx[i] -= dx;
      this.cz[i] -= dz;
    }
  }

  dispose(): void {
    this.releaseAll();
    this.pool.object.removeFromParent();
    this.pool.dispose();
  }
}
