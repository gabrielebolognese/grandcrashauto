import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { TL } from './config';

const DEG = Math.PI / 180;
/** Members over every zone (the spec's ≤ 150 addForce per fixed step). */
const CAP = 150;

/** A tilt zone as the API / agent state shows it (ABSOLUTE centre, degrees). */
export interface ZoneInfo {
  ax: number;
  az: number;
  r: number;
  angle: number;
  heading: number;
}

interface Zone {
  x: number;
  z: number;
  y0: number;
  r: number;
  h: number;
  angle: number;
  heading: number;
  gx: number;
  gy: number;
  gz: number;
  shape: RAPIER_T.Cylinder;
  dustT: number;
}

const _c = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _f = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();

/**
 * T2-N11 · tilt zones: vertical cylinders where gravity points sideways (any angle). 10 Hz membership through
 * `intersectionsWithShape` (dynamic bodies only, ≤ 150 over all zones); each fixed step a member gets
 * m × (g_zone − g_world) as a persistent Rapier force, applied as the DELTA from what we added last step (Rapier keeps
 * user forces until resetForces: other systems' forces stay untouched). Leaving a zone takes our share back off.
 * No draw calls: the rim breathes dust now and then (fx pools) so you can see where it is.
 */
export class TiltZones {
  private readonly list: Zone[] = [];
  private readonly h = new Float64Array(CAP);
  private readonly zi = new Int8Array(CAP);
  private readonly f = new Float32Array(CAP * 3);
  private n = 0;
  private readonly nh = new Float64Array(CAP);
  private readonly nzi = new Int8Array(CAP);
  private nn = 0;
  private qZone = 0;
  private pollT = 0;

  constructor(private readonly ctx: GameContext) {}

  get count(): number {
    return this.list.length;
  }

  info(): ZoneInfo[] {
    const o = this.ctx.origin.offset;
    return this.list.map((z) => ({ ax: Math.round(z.x + o.x), az: Math.round(z.z + o.z), r: Math.round(z.r), angle: Math.round(z.angle), heading: Math.round(z.heading) }));
  }

  add(ax: number, az: number, r: number, angle: number, heading: number): string {
    const o = this.ctx.origin.offset;
    const x = ax - o.x, z = az - o.z;
    let y0 = 0;
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(g)) y0 = g;
    } catch {
      /* no ground */
    }
    // the oldest goes when full
    if (this.list.length >= Math.max(1, TL.zoneMax)) this.remove(0);
    const a = angle * DEG, hd = heading * DEG;
    const H = TL.zoneH;
    this.list.push({
      x, z, y0, r, h: H, angle, heading,
      gx: Math.sin(a) * Math.sin(hd),
      gy: -Math.cos(a),
      gz: -Math.sin(a) * Math.cos(hd),
      shape: new RAPIER.Cylinder(H / 2 + 10, r),
      dustT: 0,
    });
    this.pollT = 1; // poll at once
    this.rim(this.list[this.list.length - 1], 10);
    return `🌀 tilt zone: ${Math.round(r)} m wide, gravity ${Math.round(angle)}° toward ${Math.round(((heading % 360) + 360) % 360)}° inside (${this.list.length}/${TL.zoneMax})`;
  }

  clear(): string {
    const n = this.list.length;
    while (this.list.length) this.remove(this.list.length - 1);
    return n ? `cleared ${n} tilt zone${n === 1 ? '' : 's'}` : 'no tilt zones';
  }

  private remove(i: number): void {
    const world = this.ctx.physics.world;
    // take our forces off the members of zone i, renumber the rest
    let w = 0;
    for (let k = 0; k < this.n; k++) {
      if (this.zi[k] === i) {
        this.unforce(world, k);
        continue;
      }
      this.h[w] = this.h[k];
      this.zi[w] = this.zi[k] > i ? this.zi[k] - 1 : this.zi[k];
      this.f[w * 3] = this.f[k * 3];
      this.f[w * 3 + 1] = this.f[k * 3 + 1];
      this.f[w * 3 + 2] = this.f[k * 3 + 2];
      w++;
    }
    this.n = w;
    this.list.splice(i, 1);
  }

  private unforce(world: RAPIER_T.World, k: number): void {
    const b = world?.getRigidBody(this.h[k]);
    if (!b) return;
    const fx = this.f[k * 3], fy = this.f[k * 3 + 1], fz = this.f[k * 3 + 2];
    if (fx || fy || fz) {
      _f.x = -fx;
      _f.y = -fy;
      _f.z = -fz;
      b.addForce(_f, true);
    }
  }

  /** 10 Hz: who is inside (nearest zones first, ≤ CAP); leavers lose our force, stayers keep their bookkeeping. */
  private poll(): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    this.nn = 0;
    for (let i = 0; i < this.list.length; i++) {
      const z = this.list[i];
      _c.x = z.x;
      _c.y = z.y0 + z.h / 2 - 10;
      _c.z = z.z;
      this.qZone = i;
      try {
        world.intersectionsWithShape(_c, _rot, z.shape, this.onBody, RAPIER.QueryFilterFlags.ONLY_DYNAMIC | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
      } catch {
        /* query failed: keep the old list */
        return;
      }
    }
    // reconcile: leavers → force off; stayers keep f
    for (let k = 0; k < this.n; k++) {
      const h = this.h[k];
      let j = -1;
      for (let q = 0; q < this.nn; q++)
        if (this.nh[q] === h) {
          j = q;
          break;
        }
      if (j < 0 || this.nzi[j] !== this.zi[k]) {
        this.unforce(world, k);
        this.f[k * 3] = this.f[k * 3 + 1] = this.f[k * 3 + 2] = Number.NaN; // mark: taken off
      }
    }
    // the new table, carrying f over for stayers
    const keepF = this.tmpF;
    for (let q = 0; q < this.nn; q++) {
      const h = this.nh[q];
      let fx = 0, fy = 0, fz = 0;
      for (let k = 0; k < this.n; k++) {
        if (this.h[k] !== h) continue;
        const a = this.f[k * 3];
        if (a === a) {
          fx = a;
          fy = this.f[k * 3 + 1];
          fz = this.f[k * 3 + 2];
        }
        break;
      }
      keepF[q * 3] = fx;
      keepF[q * 3 + 1] = fy;
      keepF[q * 3 + 2] = fz;
    }
    for (let q = 0; q < this.nn; q++) {
      this.h[q] = this.nh[q];
      this.zi[q] = this.nzi[q];
      this.f[q * 3] = keepF[q * 3];
      this.f[q * 3 + 1] = keepF[q * 3 + 1];
      this.f[q * 3 + 2] = keepF[q * 3 + 2];
    }
    this.n = this.nn;
  }

  private readonly tmpF = new Float32Array(CAP * 3);

  private readonly onBody = (col: RAPIER_T.Collider): boolean => {
    if (this.nn >= CAP) return false;
    const b = col.parent();
    if (!b || !b.isDynamic()) return true;
    const h = b.handle;
    for (let q = 0; q < this.nn; q++) if (this.nh[q] === h) return true;
    this.nh[this.nn] = h;
    this.nzi[this.nn++] = this.qZone;
    return true;
  };

  fixedUpdate(_dt: number): void {
    if (!this.list.length) return;
    this.pollT += _dt;
    if (this.pollT >= 0.1) {
      this.pollT = 0;
      this.poll();
    }
    const world = this.ctx.physics.world;
    if (!world || !this.n) return;
    const gm = Math.abs(CONFIG.physics.gravity);
    const gd = CONFIG.physics.gravityDir ?? { x: 0, y: -1, z: 0 };
    const zoneCap = TL.zoneBodies;
    for (let k = 0; k < this.n && k < zoneCap; k++) {
      const b = world.getRigidBody(this.h[k]);
      if (!b || !b.isDynamic()) continue;
      const z = this.list[this.zi[k]];
      if (!z) continue;
      const m = b.mass();
      if (!(m > 0)) continue;
      const wx = m * gm * (z.gx - gd.x), wy = m * gm * (z.gy - gd.y), wz = m * gm * (z.gz - gd.z);
      const i3 = k * 3;
      const dx = wx - this.f[i3], dy = wy - this.f[i3 + 1], dz = wz - this.f[i3 + 2];
      if (dx * dx + dy * dy + dz * dz < 1e-6 * m * m) continue;
      _f.x = dx;
      _f.y = dy;
      _f.z = dz;
      b.addForce(_f, true);
      this.f[i3] = wx;
      this.f[i3 + 1] = wy;
      this.f[i3 + 2] = wz;
    }
  }

  /** Per frame: the rim breathes dust (within 1.5 km of you). */
  update(dt: number, me: THREE.Vector3): void {
    for (const z of this.list) {
      z.dustT -= dt;
      if (z.dustT > 0) continue;
      z.dustT = 0.7;
      const dx = z.x - me.x, dz = z.z - me.z;
      if (dx * dx + dz * dz > 1500 * 1500) continue;
      this.rim(z, 3);
    }
  }

  private rim(z: Zone, n: number): void {
    const fx = this.ctx.fx;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      _p.set(z.x + Math.cos(a) * z.r, z.y0 + 1, z.z + Math.sin(a) * z.r);
      try {
        const g = this.ctx.world.groundHeightAt(_p.x, _p.z);
        if (Number.isFinite(g)) _p.y = g + 1;
        fx.dust(_p, 1.1, 0xcfd8ff);
      } catch {
        return;
      }
    }
  }

  shift(dx: number, dz: number): void {
    for (const z of this.list) {
      z.x -= dx;
      z.z -= dz;
    }
  }

  dispose(): void {
    const world = this.ctx.physics.world;
    for (let k = 0; k < this.n; k++) this.unforce(world, k);
    this.n = 0;
    this.list.length = 0;
  }
}
