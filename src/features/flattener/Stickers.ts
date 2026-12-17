import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { DefBatch } from '../fleet/render/FleetRenderer';
import { FLAT } from './config';

/**
 * T6-N10 · Stickers: everything the drum irons. Vehicles become a slot in their OWN fleet batch (V01) drawn through a
 * flattened matrix (× 1.18 wide / long, 6 cm thick): the real model, its paint, its painted windows, as a sticker, at
 * zero extra draw calls. Props / posts / trees use one generic InstancedPool (a rounded plank, instance colours).
 * Peel: stickers near a blast become fluttering sheets (kinematic leaf motion, the same instance moved every frame,
 * no bodies) that land on whatever is below (a ray every 0.25 s: roofs, cars, the road).
 */

const enum Kind {
  Fleet = 0,
  Pool = 1,
}

interface Rec {
  live: boolean;
  kind: Kind;
  batch: DefBatch | null;
  slot: number;
  /** LOCAL position of the sticker origin (ground point under the thing's centre). */
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Ground normal. */
  nx: number;
  ny: number;
  nz: number;
  /** Scale (x, y, z) of the instance matrix. */
  sx: number;
  sy: number;
  sz: number;
  /** Index into the flutter list, −1 = lying flat. */
  fl: number;
}

interface Sheet {
  rec: number;
  vx: number;
  vy: number;
  vz: number;
  spin: number;
  phase: number;
  rate: number;
  rock: number;
  rayT: number;
  /** Height of whatever is below (from the last ray). */
  floor: number;
  age: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const D2R = Math.PI / 180;
/** Stickers lie above the ironed strip (+0.05 m, polygon offset): no z-fight between the two from afar. */
const STRIP_CLEAR = 0.08;
const RAY_GROUPS = groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLANE);

/** A rounded plank: x ±0.5, z ±0.5, y 0..1, an inner panel slightly darker (vertex colours tint the instance colour). */
function plankGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const nrm: number[] = [];
  const ring = 12;
  const pts: [number, number][] = [];
  for (let i = 0; i < ring; i++) {
    const a = (i / ring) * Math.PI * 2;
    const c = Math.cos(a), s = Math.sin(a);
    // superellipse corners: a plank, not a disc
    const k = 0.5 / Math.pow(Math.pow(Math.abs(c), 4) + Math.pow(Math.abs(s), 4), 0.25);
    pts.push([c * k, s * k]);
  }
  const top = (x: number, z: number, shade: number) => {
    pos.push(x, 1, z);
    nrm.push(0, 1, 0);
    col.push(shade, shade, shade);
  };
  for (let i = 0; i < ring; i++) {
    const [ax, az] = pts[i], [bx, bz] = pts[(i + 1) % ring];
    // outer band (full colour) and inner panel (shaded): the sticker's "print"
    top(0, 0, 0.78);
    top(bx * 0.62, bz * 0.62, 0.78);
    top(ax * 0.62, az * 0.62, 0.78);
    top(ax * 0.62, az * 0.62, 1);
    top(bx * 0.62, bz * 0.62, 1);
    top(bx, bz, 1);
    top(ax * 0.62, az * 0.62, 1);
    top(bx, bz, 1);
    top(ax, az, 1);
    // rim
    const nx = (ax + bx) / 2, nz = (az + bz) / 2;
    const nl = Math.sqrt(nx * nx + nz * nz) || 1;
    for (const [x, y, z] of [[ax, 0, az], [bx, 1, bz], [bx, 0, bz], [ax, 0, az], [ax, 1, az], [bx, 1, bz]] as const) {
      pos.push(x, y, z);
      nrm.push(nx / nl, 0, nz / nl);
      col.push(0.55, 0.55, 0.55);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeBoundingSphere();
  return g;
}

export class Stickers {
  private recs: Rec[] = [];
  private head = 0;
  private n = 0;
  private sheets: Sheet[] = [];
  private pool: InstancedPool | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private mat: THREE.Material | null = null;
  private rayObj: RAPIER.Ray | null = null;
  private near: number[] = [];
  private nearD: number[] = [];
  /** Stats. */
  peeled = 0;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.n;
  }

  get flutter(): number {
    return this.sheets.length;
  }

  private cap(): number {
    return this.ctx.quality.level === 'high' ? FLAT.stickers.capHigh : FLAT.stickers.capLow;
  }

  /** Material for the warm-up list. */
  material(): THREE.Material {
    if (!this.mat) {
      // instance colour × vertex shade: a vc + ic material of our own (shared by key)
      this.mat = libMaterial('ic.flat', this.ctx);
    }
    return this.mat;
  }

  private ensurePool(): InstancedPool {
    if (this.pool) return this.pool;
    this.geo = plankGeometry();
    // the plank's vertex shade is baked into the colour: ic.flat does not read vertex colours, so drop them
    this.geo.deleteAttribute('color');
    this.pool = new InstancedPool({ owner: 'flattener', geometry: this.geo, material: this.material(), capacity: FLAT.stickers.capHigh, colors: true, receiveShadow: true, maxDistance: 1600, name: 'flattener.stickers', ctx: this.ctx });
    this.pool.object.userData.owner = 'flattener';
    this.ctx.engine.scene.add(this.pool.object);
    return this.pool;
  }

  private slotRec(): number {
    const cap = this.cap();
    while (this.recs.length < cap) this.recs.push({ live: false, kind: Kind.Pool, batch: null, slot: -1, x: 0, y: 0, z: 0, yaw: 0, nx: 0, ny: 1, nz: 0, sx: 1, sy: 1, sz: 1, fl: -1 });
    const len = Math.min(cap, this.recs.length);
    if (this.head >= len) this.head = 0;
    const i = this.head;
    this.head = (this.head + 1) % len;
    const r = this.recs[i];
    if (r.live) this.retire(i);
    return i;
  }

  private retire(i: number): void {
    const r = this.recs[i];
    if (!r.live) return;
    if (r.fl >= 0) this.dropSheet(r.fl);
    if (r.kind === Kind.Fleet) r.batch?.remove(r.slot);
    else this.pool?.remove(r.slot);
    r.live = false;
    r.batch = null;
    this.n--;
  }

  /** The matrix of a sticker lying flat (or fluttering: extra rock / tilt). */
  private compose(r: Rec, rockX = 0, rockZ = 0): THREE.Matrix4 {
    _y.set(r.nx, r.ny, r.nz);
    _z.set(Math.sin(r.yaw), 0, Math.cos(r.yaw));
    _z.addScaledVector(_y, -_z.dot(_y)).normalize();
    _x.crossVectors(_y, _z);
    _m.makeBasis(_x, _y, _z);
    if (rockX !== 0 || rockZ !== 0) {
      _e.set(rockX, 0, rockZ, 'YXZ');
      _m.multiply(_m2.makeRotationFromEuler(_e));
    }
    _m.scale(_s.set(r.sx, r.sy, r.sz));
    _m.setPosition(r.x, r.y, r.z);
    return _m;
  }

  /**
   * A vehicle sticker in its fleet def's batch. pos = LOCAL ground point under the vehicle centre, up = ground normal.
   * len / wid / hgt = the vehicle's size (m), color = its paint.
   */
  addVehicle(defId: string, color: THREE.Color, pos: THREE.Vector3, yaw: number, up: THREE.Vector3, hgt: number, seed: number, keepWheels: boolean, scale = 1): boolean {
    const fleet = this.ctx.fleet as FleetSystem | undefined;
    if (!fleet) return this.addFlat(pos, yaw, up, 2, 4.4, color);
    const def = fleet.def(defId);
    if (!def) return this.addFlat(pos, yaw, up, 2, 4.4, color);
    const batch = fleet.batch(def.id) as unknown as DefBatch;
    const i = this.slotRec();
    const r = this.recs[i];
    const S = FLAT.stickers;
    r.kind = Kind.Fleet;
    r.batch = batch;
    r.x = pos.x;
    r.y = pos.y + STRIP_CLEAR + Math.random() * 0.012;
    r.z = pos.z;
    r.yaw = yaw;
    r.nx = up.x;
    r.ny = up.y;
    r.nz = up.z;
    // a re-sized fleet car (G06 editor, giants) keeps its footprint; the sheet stays `thick` m whatever the size
    const sc = Number.isFinite(scale) && scale > 0 ? scale : 1;
    r.sx = S.spread * sc;
    r.sz = S.spread * sc;
    r.sy = S.thick / Math.max(0.5, hgt || def.body.height);
    r.fl = -1;
    const slot = batch.add(this.compose(r), color, seed);
    r.slot = slot;
    if (!keepWheels && batch.whHide) batch.whHide[slot] = 0xffff;
    r.live = true;
    this.n++;
    return true;
  }

  /** A generic sticker (props, posts, trees, rubble): w × l (m), colour. */
  addFlat(pos: THREE.Vector3, yaw: number, up: THREE.Vector3, w: number, l: number, color: THREE.Color): boolean {
    const pool = this.ensurePool();
    const i = this.slotRec();
    const r = this.recs[i];
    r.kind = Kind.Pool;
    r.batch = null;
    r.x = pos.x;
    r.y = pos.y + STRIP_CLEAR - 0.01 + Math.random() * 0.012;
    r.z = pos.z;
    r.yaw = yaw;
    r.nx = up.x;
    r.ny = up.y;
    r.nz = up.z;
    r.sx = w;
    r.sy = FLAT.stickers.thick;
    r.sz = l;
    r.fl = -1;
    const slot = pool.add(this.compose(r), color);
    if (slot < 0) return false;
    r.slot = slot;
    r.live = true;
    this.n++;
    return true;
  }

  // ─────────────────────────────── peel / flutter ───────────────────────────────
  /** Up to `per` stickers within r of c (nearest first) lift off as sheets. power 1 = a blast, ~0.25 = a VIBRO hop. */
  peel(c: THREE.Vector3, r: number, power = 1, dir: THREE.Vector3 | null = null): number {
    const S = FLAT.stickers;
    const room = S.peelMax - this.sheets.length;
    if (room <= 0 || this.n === 0) return 0;
    const per = Math.min(room, power < 0.5 ? 12 : S.peelPer);
    const near = this.near, nd = this.nearD;
    near.length = nd.length = 0;
    const r2 = r * r;
    for (let i = 0; i < this.recs.length; i++) {
      const q = this.recs[i];
      if (!q.live || q.fl >= 0) continue;
      const dx = q.x - c.x, dz = q.z - c.z, dy = q.y - c.y;
      const d2 = dx * dx + dz * dz + dy * dy * 0.25;
      if (d2 > r2) continue;
      // insertion into the nearest `per`
      let k = nd.length;
      if (k >= per && d2 >= nd[k - 1]) continue;
      if (k < per) {
        near.push(i);
        nd.push(d2);
      } else k--;
      while (k > 0 && nd[k - 1] > d2) {
        near[k] = near[k - 1];
        nd[k] = nd[k - 1];
        k--;
      }
      near[k] = i;
      nd[k] = d2;
    }
    for (let j = 0; j < near.length; j++) {
      const i = near[j];
      const q = this.recs[i];
      const d = Math.sqrt(nd[j]);
      const k = Math.max(0.15, 1 - d / r);
      let hx = q.x - c.x, hz = q.z - c.z;
      const hl = Math.sqrt(hx * hx + hz * hz);
      if (hl > 1e-3) {
        hx /= hl;
        hz /= hl;
      } else {
        hx = Math.random() - 0.5;
        hz = Math.random() - 0.5;
      }
      if (dir) {
        hx = hx * 0.5 + dir.x * 0.5;
        hz = hz * 0.5 + dir.z * 0.5;
      }
      const drift = S.drift * k * power + 1.5;
      const sh: Sheet = {
        rec: i,
        vx: hx * drift,
        vy: power * (7 + 13 * k) + Math.random() * 4 * power + 1.5,
        vz: hz * drift,
        spin: (Math.random() - 0.5) * 4,
        phase: Math.random() * 6.28,
        rate: 1.6 + Math.random() * 1.4,
        rock: 0,
        rayT: 0.25,
        floor: q.y,
        age: 0,
      };
      q.fl = this.sheets.length;
      this.sheets.push(sh);
    }
    this.peeled += near.length;
    return near.length;
  }

  private dropSheet(fi: number): void {
    const sh = this.sheets;
    const last = sh.length - 1;
    if (fi < 0 || fi > last) return;
    const r = this.recs[sh[fi].rec];
    if (r && r.fl === fi) r.fl = -1;
    if (fi !== last) {
      sh[fi] = sh[last];
      const moved = this.recs[sh[fi].rec];
      if (moved) moved.fl = fi;
    }
    sh.pop();
  }

  /** Every frame (game dt): sheets fall like leaves and land on whatever is below. */
  update(dt: number): void {
    if (!this.sheets.length || dt <= 0) return;
    const S = FLAT.stickers;
    const world = this.ctx.physics.world;
    const rock = S.rockDeg * D2R;
    for (let i = this.sheets.length - 1; i >= 0; i--) {
      const s = this.sheets[i];
      const r = this.recs[s.rec];
      if (!r || !r.live) {
        this.dropSheet(i);
        continue;
      }
      s.age += dt;
      // a sheet: falls at a terminal leaf speed, swings side to side (the swing turns fall into drift)
      s.vy = Math.max(-S.fall, s.vy - 9.81 * dt * (s.vy > 0 ? 1 : 0.6));
      const drag = Math.exp(-0.5 * dt);
      s.vx *= drag;
      s.vz *= drag;
      s.phase += s.rate * dt;
      const sw = Math.cos(s.phase);
      s.rock = Math.sin(s.phase) * rock * Math.min(1, s.age * 1.5);
      const cy = Math.cos(r.yaw), sy = Math.sin(r.yaw);
      const swing = sw * 2.2 * (s.vy < 0 ? 1 : 0.3);
      r.x += (s.vx + cy * swing) * dt;
      r.z += (s.vz - sy * swing) * dt;
      r.y += s.vy * dt * (1 - 0.35 * Math.abs(Math.sin(s.phase)));
      r.yaw += s.spin * dt;
      // what is below (roofs, cars, the ground)
      if ((s.rayT -= dt) <= 0) {
        s.rayT = 0.25;
        let floor = -Infinity;
        try {
          const g = this.ctx.world.groundHeightAt(r.x, r.z);
          if (Number.isFinite(g)) floor = g;
        } catch {
          /* world */
        }
        const ray = (this.rayObj ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
        ray.origin.x = r.x;
        ray.origin.y = r.y + 0.5;
        ray.origin.z = r.z;
        const hit = world.castRay(ray, 400, true, undefined, RAY_GROUPS);
        if (hit) floor = Math.max(floor, r.y + 0.5 - hit.timeOfImpact);
        s.floor = floor;
      }
      if (s.vy < 0 && r.y <= s.floor + 0.04 && s.age > 0.3) {
        // landed: face down wherever it is (a roof, a car, the road)
        r.y = s.floor + 0.03 + Math.random() * 0.01;
        r.nx = 0;
        r.ny = 1;
        r.nz = 0;
        this.write(r);
        this.dropSheet(i);
        continue;
      }
      if (s.age > 40) {
        this.dropSheet(i);
        continue;
      }
      this.write(r, s.rock, s.rock * 0.45 * sw);
    }
  }

  private write(r: Rec, rx = 0, rz = 0): void {
    const m = this.compose(r, rx, rz);
    if (r.kind === Kind.Fleet) r.batch?.set(r.slot, m);
    else this.pool?.set(r.slot, m);
  }

  clear(): void {
    for (let i = 0; i < this.recs.length; i++) if (this.recs[i].live) this.retire(i);
    this.sheets.length = 0;
    this.head = 0;
  }

  originShift(dx: number, dz: number): void {
    // fleet batches and the pool shift their own matrices; the records follow
    for (const r of this.recs) {
      if (!r.live) continue;
      r.x -= dx;
      r.z -= dz;
    }
  }

  dispose(): void {
    this.clear();
    this.pool?.object.removeFromParent();
    this.pool?.dispose();
    this.pool = null;
    this.geo?.dispose();
    this.geo = null;
  }
}

/** Paint colour helper (hex → THREE.Color, reused). */
export function paint(hex: number): THREE.Color {
  return _c.setHex(hex);
}
