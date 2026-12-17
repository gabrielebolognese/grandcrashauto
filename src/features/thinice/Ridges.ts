import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { ICE } from './config';
import { BROKEN, type RidgeLift, type Sheet } from './Sheet';
import type { Floes } from './Floes';
import { ridgeSound } from './sound';

/**
 * T6-N05-b · pressure ridges: a big blast shoves the sheet outward and the ice piles up in a ring around it, like a
 * lake's pressure ridge forming in a second: the sheet buckles up (Sheet `aLift` vertex channel, smooth hump either
 * side of the ring) and tilted slabs punch up through it along the ring (one InstancedPool of the floe slab, ~3
 * plates per segment). Every segment has a tilted cuboid collider: a 1 m ice wall from one side, a kicker ramp from
 * the other (cars jump them). A segment whose tile breaks later collapses into the water.
 * ABSOLUTE positions are kept; the pool is origin-shift free, the colliders are parentless (core shifts them).
 */

interface Plate {
  slot: number;
  ax: number;
  ay: number; // m above the sheet top
  az: number;
  q: THREE.Quaternion;
  sx: number;
  sy: number;
  sz: number;
  rise: number; // m it rises from
}

interface Seg {
  tile: number;
  ax: number;
  az: number;
  delay: number;
  plates: Plate[];
  col: number; // collider handle, NaN = none
  colQ: THREE.Quaternion;
  hx: number;
  hz: number;
  /** -1 = standing, else seconds collapsing */
  fall: number;
  done: boolean;
}

interface Ridge {
  sheet: Sheet;
  lift: RidgeLift;
  t: number;
  segs: Seg[];
  tiles: number[]; // tiles whose corners the swell touches (rewritten while it rises)
  settled: boolean;
  checkT: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _v = new THREE.Vector3();
const RISE = 0.75; // s
const FALL = 1.6; // s

export class Ridges {
  readonly list: Ridge[] = [];
  private pool: InstancedPool | null = null;
  private plates = 0;

  constructor(private ctx: GameContext, private floes: Floes) {}

  private ensurePool(): InstancedPool | null {
    if (this.pool) return this.pool;
    const g = this.floes.slabGeometry;
    const m = this.floes.slabMaterial;
    if (!g || !m) return null;
    this.pool = new InstancedPool({ owner: 'thinice', geometry: g, material: m, capacity: 1200, castShadow: true, receiveShadow: true, name: 'thinice.ridges', ctx: this.ctx, maxDistance: 1400 });
    this.pool.object.userData.owner = 'thinice';
    this.ctx.engine.scene.add(this.pool.object);
    return this.pool;
  }

  /** A ring of pressure ridge around ABSOLUTE (cx, cz), radius R (m), strength k 0..1+. Returns segments made. */
  add(s: Sheet, cx: number, cz: number, Rr: number, k: number): number {
    const pool = this.ensurePool();
    if (!pool || !s.ready || s.thawing) return 0;
    while (this.list.length >= ICE.ridgeMax) this.remove(this.list[0]);
    const T = s.tileSize;
    const H = Math.min(2.4, 0.9 + k * 0.9);
    const C = Math.PI * 2 * Rr;
    const nSeg = Math.max(12, Math.min(ICE.ridgeSegs, Math.ceil(C / 3.6)));
    const L = C / nSeg;
    const lift: RidgeLift = { cx, cz, R: Rr, H, k: 0 };
    const rg: Ridge = { sheet: s, lift, t: 0, segs: [], tiles: [], settled: false, checkT: 0.25 };
    const plateTh = Math.max(0.28, Math.min(1.0, s.thickness * 1.3));
    const a0 = Math.random() * Math.PI * 2;
    for (let n = 0; n < nSeg; n++) {
      const a = a0 + (n / nSeg) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ax = cx + ca * Rr;
      const az = cz + sa * Rr;
      const tile = s.tileAtAbs(ax, az);
      if (tile < 0 || s.state[tile] === BROKEN) continue;
      // yaw so the local +X runs along the ring's tangent (-sin a, cos a)
      const yaw = Math.atan2(-ca, -sa);
      const seg: Seg = { tile, ax, az, delay: Math.random() * 0.3, plates: [], col: NaN, colQ: new THREE.Quaternion(), hx: L * 0.5, hz: 1.1 + H * 0.35, fall: -1, done: false };
      const nP = this.plates + 3 <= pool.capacity ? 3 : 0;
      for (let i = 0; i < nP; i++) {
        const along = (i - 1) * L * 0.34 + (Math.random() - 0.5) * L * 0.2;
        const out = (Math.random() - 0.5) * 2.2;
        const tilt = (0.45 + Math.random() * 0.75) * (Math.random() < 0.5 ? -1 : 1);
        _e.set(tilt, yaw + (Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 0.3, 'YXZ');
        const sz = (1.3 + Math.random() * 1.4) * H;
        const p: Plate = {
          slot: -1,
          ax: ax - sa * along + ca * out,
          az: az + ca * along + sa * out,
          ay: Math.abs(Math.sin(tilt)) * sz * 0.32 - 0.15,
          q: new THREE.Quaternion().setFromEuler(_e),
          sx: L * (0.55 + Math.random() * 0.35),
          sy: plateTh * (0.8 + Math.random() * 0.5),
          sz,
          rise: 1.2 + sz * 0.55,
        };
        p.slot = pool.add(this.plateMatrix(s, p, 0));
        if (p.slot >= 0) {
          seg.plates.push(p);
          this.plates++;
        }
      }
      // the collider: a slab tilted about the tangent (one side a ramp, the other a wall)
      _e.set(n % 2 ? 0.36 : -0.36, yaw, 0, 'YXZ');
      seg.colQ.setFromEuler(_e);
      rg.segs.push(seg);
    }
    if (!rg.segs.length) return 0;
    // the tiles the swell reaches
    const reach = Rr + T * 1.2;
    const i0 = Math.floor((cx - reach - s.ax0) / T);
    const i1 = Math.floor((cx + reach - s.ax0) / T);
    const j0 = Math.floor((cz - reach - s.az0) / T);
    const j1 = Math.floor((cz + reach - s.az0) / T);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const t = s.tileAt(i, j);
        if (t < 0) continue;
        const dx = s.ax0 + (i + 0.5) * T - cx;
        const dz = s.az0 + (j + 0.5) * T - cz;
        if (Math.abs(Math.sqrt(dx * dx + dz * dz) - Rr) < T * 1.75) rg.tiles.push(t);
      }
    }
    s.ridges.push(lift);
    this.list.push(rg);
    // the sound + the shudder (a few dust puffs along the ring, the rest is the slabs rising)
    const o = this.ctx.origin.offset;
    _p.set(cx - o.x, s.top, cz - o.z);
    ridgeSound(this.ctx, _p, Rr, k);
    this.ctx.cameraRig.shake(0.18 + Math.min(0.3, k * 0.15), 0.9);
    return rg.segs.length;
  }

  private plateMatrix(s: Sheet, p: Plate, e: number): THREE.Matrix4 {
    const o = this.ctx.origin.offset;
    _p.set(p.ax - o.x, s.top + p.ay - (1 - e) * p.rise, p.az - o.z);
    return _m.compose(_p, p.q, _s.set(p.sx, p.sy, p.sz));
  }

  update(dt: number): void {
    const pool = this.pool;
    if (!pool || !this.list.length) return;
    const o = this.ctx.origin.offset;
    let fx = 0;
    for (let r = this.list.length - 1; r >= 0; r--) {
      const rg = this.list[r];
      const s = rg.sheet;
      if (!s.ready || !s.mesh) {
        this.remove(rg);
        continue;
      }
      rg.t += dt;
      // the swell rises with the slabs
      if (rg.lift.k < 1) {
        rg.lift.k = Math.min(1, rg.t / (RISE + 0.3));
        for (let i = 0; i < rg.tiles.length; i++) s.writeTile(rg.tiles[i]);
      }
      let busy = rg.lift.k < 1;
      rg.checkT -= dt;
      const check = rg.checkT <= 0;
      if (check) rg.checkT = 0.25;
      for (let n = 0; n < rg.segs.length; n++) {
        const sg = rg.segs[n];
        if (sg.done) continue;
        if (sg.fall < 0) {
          const e0 = (rg.t - sg.delay) / RISE;
          if (e0 < 1.05) {
            busy = true;
            if (e0 > 0) {
              const e = 1 - (1 - Math.min(1, e0)) ** 3;
              for (const p of sg.plates) pool.set(p.slot, this.plateMatrix(s, p, e));
              if (e0 >= 1) this.addCollider(s, sg);
              else if (e0 < 0.25 && fx < 3 && Math.random() < 0.08) {
                fx++;
                this.ctx.fx.dust(_v.set(sg.ax - o.x, s.top + 0.5, sg.az - o.z), 0.8, 0xeef6ff);
              }
            }
          } else if (Number.isNaN(sg.col)) {
            // a long frame jumped past the end of the rise: the final pose + the collider
            for (const p of sg.plates) pool.set(p.slot, this.plateMatrix(s, p, 1));
            this.addCollider(s, sg);
          }
          if (check && (s.thawing || s.state[sg.tile] === BROKEN)) {
            sg.fall = 0;
            this.dropCollider(sg);
            if (fx++ < 3) {
              _v.set(sg.ax - o.x, s.level, sg.az - o.z);
              this.ctx.fx.splash?.({ position: _v, velocity: _p.set(0, 3, 0), size: 2.5 });
            }
          }
          continue;
        }
        // collapsing into the water: sink + tip over, then gone
        busy = true;
        sg.fall += dt;
        const f = Math.min(1, sg.fall / FALL);
        for (const p of sg.plates) {
          _q.copy(p.q);
          _e.set(f * 0.9, 0, f * 0.4, 'YXZ');
          _q.multiply(_q2.setFromEuler(_e));
          _p.set(p.ax - o.x, s.top + p.ay - f * f * (2.5 + p.sz), p.az - o.z);
          pool.set(p.slot, _m.compose(_p, _q, _s.set(p.sx, p.sy, p.sz)));
        }
        if (f >= 1) this.killSeg(sg);
      }
      rg.settled = !busy;
      if (s.thawing && !busy) this.remove(rg);
    }
  }

  private addCollider(s: Sheet, sg: Seg): void {
    if (!Number.isNaN(sg.col) || s.thawing) return;
    const o = this.ctx.origin.offset;
    const q = sg.colQ;
    _rot.x = q.x;
    _rot.y = q.y;
    _rot.z = q.z;
    _rot.w = q.w;
    const desc = R.ColliderDesc.cuboid(sg.hx, 0.45, sg.hz)
      .setTranslation(sg.ax - o.x, s.top + 0.1, sg.az - o.z)
      .setRotation(_rot)
      .setFriction(0.5)
      .setRestitution(0.05)
      .setCollisionGroups(groups(G.WORLD));
    const c = this.ctx.physics.world.createCollider(desc);
    this.ctx.physics.tag(c, { kind: 'ground', material: 'snow' });
    sg.col = c.handle;
  }

  private dropCollider(sg: Seg): void {
    if (Number.isNaN(sg.col)) return;
    const w = this.ctx.physics.world;
    const c = w.getCollider(sg.col);
    if (c) w.removeCollider(c, false);
    sg.col = NaN;
  }

  private killSeg(sg: Seg): void {
    if (sg.done) return;
    sg.done = true;
    this.dropCollider(sg);
    for (const p of sg.plates) {
      if (p.slot >= 0) this.pool?.remove(p.slot);
      p.slot = -1;
      this.plates--;
    }
    sg.plates.length = 0;
  }

  private remove(rg: Ridge): void {
    for (const sg of rg.segs) this.killSeg(sg);
    const i = this.list.indexOf(rg);
    if (i >= 0) this.list.splice(i, 1);
    const li = rg.sheet.ridges.indexOf(rg.lift);
    if (li >= 0) {
      rg.sheet.ridges.splice(li, 1);
      if (rg.sheet.mesh) for (let k = 0; k < rg.tiles.length; k++) rg.sheet.writeTile(rg.tiles[k]);
    }
  }

  /** Every ridge on a sheet (or all) goes at once (thaw / drop / cleanup). */
  clear(sheet?: Sheet): void {
    for (let r = this.list.length - 1; r >= 0; r--) if (!sheet || this.list[r].sheet === sheet) this.remove(this.list[r]);
  }

  get count(): number {
    return this.list.length;
  }

  dispose(): void {
    this.clear();
    if (this.pool) {
      this.pool.object.removeFromParent();
      this.pool.dispose();
      this.pool = null;
    }
  }
}
