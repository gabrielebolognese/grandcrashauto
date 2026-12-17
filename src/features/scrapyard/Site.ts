import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { towerLayout, yardLayout, type YardLayout } from './layout';
import { yardStatics } from './geo';
import type { ScrapyardSiteInfo, YardSize } from './types';

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);

/** One stack column (site frame). Slabs [0, n) are still stacked; slots of the stacked ones live in Site.slots. */
export interface Col {
  u: number;
  v: number;
  n0: number;
  n: number;
  base: number;
  coll: RAPIER.Collider | null;
  queued: boolean;
}

/** A settled slab: instanced + one static box collider. */
export interface HeapSlab {
  slot: number;
  coll: RAPIER.Collider | null;
}

export function glowMaterial(): THREE.Material {
  return libMaterial('emissive.neon');
}

/**
 * T6-N01 · One scrapyard: ABSOLUTE centre + yaw (seeded layout), and while built: a root group at the pad (statics
 * + glow + the moving parts, site frame), the static colliders (one ctx.colliders entry), the stack columns.
 */
export class Site implements ScrapyardSiteInfo {
  readonly position = new THREE.Vector3();
  built = false;
  building = false;
  layout: YardLayout | null = null;
  root: THREE.Group | null = null;
  shredMesh: THREE.Mesh | null = null;
  moving: THREE.InstancedMesh | null = null;
  staticId = -1;
  shredStaticId = -1;
  cols: Col[] = [];
  slots = new Int32Array(0);
  /** Per slab: du, dv, dyaw; paint rgb. */
  jit = new Float32Array(0);
  paint = new Float32Array(0);
  heap: HeapSlab[] = [];
  collOn = false;
  /** Pad top (LOCAL y = absolute y: no vertical shift). */
  y = 0;
  /** Ground drop at the west / east gate (ramps). */
  ramps: [number, number] = [0, 0];
  skirt = 2;
  c = 1;
  s = 0;
  /** Town key (S05) or '' for the city / spawned yards. */
  town = '';
  dist = Infinity;

  constructor(
    readonly id: number,
    readonly name: string,
    readonly size: YardSize,
    readonly seed: number,
    public ax: number,
    public az: number,
    readonly yaw: number,
  ) {
    this.c = Math.cos(yaw);
    this.s = Math.sin(yaw);
  }

  get W(): number {
    return this.size === 'city' ? 260 : this.size === 'town' ? 120 : 8;
  }

  get D(): number {
    return this.size === 'city' ? 160 : this.size === 'town' ? 80 : 6;
  }

  get full(): boolean {
    return this.size !== 'tower';
  }

  get radius(): number {
    return Math.sqrt(this.W * this.W + this.D * this.D) / 2;
  }

  /** Moving part i: a box (site frame centre, size, yaw about Y then pitch about X / roll about Z), colour. */
  part(i: number, u: number, y: number, v: number, sx: number, sy: number, sz: number, rx = 0, ry = 0, rz = 0, color = -1): void {
    const m = this.moving;
    if (!m) return;
    _e.set(rx, ry, rz, 'YXZ');
    _q.setFromEuler(_e);
    _pp.set(u, y, v);
    _ss.set(sx, sy, sz);
    m.setMatrixAt(i, _m.compose(_pp, _q, _ss));
    m.instanceMatrix.needsUpdate = true;
    if (color >= 0) {
      m.setColorAt(i, _col.setHex(color));
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  /** Refresh the LOCAL centre from the origin offset. */
  sync(ctx: GameContext): void {
    const o = ctx.origin.offset;
    this.position.set(this.ax - o.x, this.y, this.az - o.z);
  }

  /** Site frame (u, y above the pad, v) → LOCAL world. */
  toWorld(u: number, y: number, v: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.position;
    return out.set(p.x + u * this.c + v * this.s, p.y + y, p.z - u * this.s + v * this.c);
  }

  /** LOCAL world x / z → site u (out.x), v (out.y). */
  toSite(x: number, z: number, out: { x: number; y: number }): { x: number; y: number } {
    const dx = x - this.position.x, dz = z - this.position.z;
    out.x = dx * this.c - dz * this.s;
    out.y = dx * this.s + dz * this.c;
    return out;
  }

  /** Measure the ground under the yard (ABSOLUTE samples → the pad height, skirt, gate ramps). */
  survey(ctx: GameContext): void {
    const o = ctx.origin.offset;
    if (!this.full) {
      this.y = groundAt(ctx, this.ax - o.x, this.az - o.z);
      return;
    }
    let max = -Infinity, min = Infinity;
    const W = this.W, D = this.D;
    for (let i = 0; i <= 8; i++) {
      for (let j = 0; j <= 5; j++) {
        const u = -W / 2 + (W * i) / 8, v = -D / 2 + (D * j) / 5;
        const x = this.ax + u * this.c + v * this.s, z = this.az - u * this.s + v * this.c;
        const h = groundAt(ctx, x - o.x, z - o.z);
        if (h > max) max = h;
        if (h < min) min = h;
      }
    }
    this.y = Math.max(0.05, max + 0.06);
    this.skirt = Math.max(1.5, this.y - min + 1.5);
    for (let k = 0; k < 2; k++) {
      const u = (k ? 1 : -1) * (W / 2 + 6);
      const x = this.ax + u * this.c, z = this.az - u * this.s;
      this.ramps[k] = Math.max(0, this.y - groundAt(ctx, x - o.x, z - o.z));
    }
  }

  /** Statics + glow meshes under a root at the pad (added to the scene by the caller). */
  buildMeshes(ctx: GameContext, budget: number): void {
    if (this.size === 'tower') {
      this.layout = towerLayout(Math.max(0, Math.min(10, budget)));
      const root = new THREE.Group();
      root.name = `scrapyard.${this.id}`;
      root.userData.owner = 'scrapyard';
      this.sync(ctx);
      root.position.copy(this.position);
      root.rotation.y = this.yaw;
      this.root = root;
      return;
    }
    this.layout = yardLayout(this.size, this.seed, budget);
    const st = yardStatics(this.layout, this.seed, this.skirt, this.ramps);
    const root = new THREE.Group();
    root.name = `scrapyard.${this.id}`;
    root.userData.owner = 'scrapyard';
    this.sync(ctx);
    root.position.copy(this.position);
    root.rotation.y = this.yaw;
    const solid = new THREE.Mesh(st.solid, yardSolidMaterial());
    solid.castShadow = true;
    solid.receiveShadow = true;
    solid.userData.owner = 'scrapyard';
    const glow = new THREE.Mesh(st.glow, glowMaterial());
    glow.userData.owner = 'scrapyard';
    const shred = new THREE.Mesh(st.shredder, yardSolidMaterial());
    shred.castShadow = true;
    shred.receiveShadow = true;
    shred.userData.owner = 'scrapyard';
    // moving parts (platen, rods, rotors, crane): ONE instanced unit box in the site frame
    const mv = new THREE.InstancedMesh(unitBox(), libMaterial('ic.flat'), MOVING);
    mv.castShadow = true;
    mv.receiveShadow = true;
    mv.frustumCulled = false;
    mv.userData.owner = 'scrapyard';
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < MOVING; i++) {
      mv.setMatrixAt(i, _m);
      mv.setColorAt(i, _col.setHex(0x9aa0a8));
    }
    root.add(solid, glow, shred, mv);
    this.root = root;
    this.shredMesh = shred;
    this.moving = mv;
  }

  /** The static colliders of the yard, LOCAL at call time (ctx.colliders build callback). */
  buildColliders(ctx: GameContext): RAPIER.Collider[] {
    const L = this.layout;
    const out: RAPIER.Collider[] = [];
    if (!L || !this.full) return out;
    this.sync(ctx);
    const { physics } = ctx;
    const w = L.W / 2, d = L.D / 2;
    const box = (u: number, y: number, v: number, hx: number, hy: number, hz: number, kind: 'ground' | 'building' | 'staticProp', mat: 'gravel' | 'metal' | 'concrete' | 'rock', rot?: THREE.Quaternion) => {
      const p = this.toWorld(u, y, v, _v);
      _q.setFromAxisAngle(UP, this.yaw);
      if (rot) _q.multiply(rot);
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setTranslation(p.x, p.y, p.z)
        .setRotation(_q)
        .setFriction(kind === 'ground' ? 1.0 : 0.7)
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = physics.world.createCollider(desc);
      physics.tag(c, { kind, material: mat });
      out.push(c);
    };
    // pad + gate ramps
    box(0, -0.5, 0, w + 0.5, 0.5, d + 0.5, 'ground', 'gravel');
    for (let k = 0; k < 2; k++) {
      const h = this.ramps[k];
      if (h < 0.12) continue;
      const len = Math.max(4, h * 5);
      const sx = k ? 1 : -1;
      _q2.setFromAxisAngle(_z, sx * -Math.atan2(h, len));
      box(sx * (w + len / 2), h / 2 - 0.2, 0, Math.sqrt(len * len + h * h) / 2, 0.2, 6.5, 'ground', 'concrete', _q2);
    }
    // fence (6 runs, gates in the aisle)
    const gate = 6.5, fh = 1.6;
    box(0, fh, -d, w, fh, 0.1, 'building', 'metal');
    box(0, fh, d, w, fh, 0.1, 'building', 'metal');
    for (const sx of [-1, 1]) {
      box(sx * w, fh, -(d + gate) / 2, 0.1, fh, (d - gate) / 2, 'building', 'metal');
      box(sx * w, fh, (d + gate) / 2, 0.1, fh, (d - gate) / 2, 'building', 'metal');
    }
    for (const m of L.masts) box(m.u, 7, m.v, 0.2, 7, 0.2, 'staticProp', 'metal');
    for (const c of L.cabins) box(c.u, 1.55, c.v, 3, 1.55, 1.25, 'building', 'metal');
    // crusher: side walls, back plate, control box, conveyor, catch bin
    const cr = L.crusher;
    for (const s of [-1, 1]) box(cr.u + s * 2.0, 1.7, cr.v, 0.4, 1.7, 3.2, 'building', 'metal');
    box(cr.u, 0.8, cr.v + 3.25, 1.6, 0.8, 0.25, 'building', 'metal');
    box(L.crusherBox.u, 0.65, L.crusherBox.v, 0.45, 0.65, 0.3, 'staticProp', 'metal');
    const b = L.belt;
    box(b.u, b.y / 2, (b.v0 + b.v1) / 2, 1.25, b.y / 2, (b.v1 - b.v0) / 2, 'building', 'metal');
    for (const s of [-1, 1]) box(b.u + s * 2.2, 0.8, b.v1 + 2, 0.12, 0.8, 2, 'building', 'metal');
    box(b.u, 0.8, b.v1 + 4, 2.3, 0.8, 0.12, 'building', 'metal');
    // tyre mountain (cone)
    {
      const T = L.tyres;
      const p = this.toWorld(T.u, T.h / 2, T.v, _v);
      const c = physics.world.createCollider(RAPIER.ColliderDesc.cone(T.h / 2, T.r).setTranslation(p.x, p.y, p.z).setFriction(1.1).setCollisionGroups(groups(G.WORLD, G.ALL)));
      physics.tag(c, { kind: 'staticProp', material: 'rock' });
      out.push(c);
    }
    // crane base + mast
    box(L.crane.u, 0.4, L.crane.v, 2.2, 0.4, 2.2, 'building', 'concrete');
    box(L.crane.u, 11.4, L.crane.v, 0.95, 10.6, 0.95, 'building', 'metal');
    return out;
  }

  /** The shredder plinth / hopper / ramp colliders (its own entry: the shredder can blow up). */
  buildShredderColliders(ctx: GameContext): RAPIER.Collider[] {
    const L = this.layout;
    const out: RAPIER.Collider[] = [];
    if (!L) return out;
    this.sync(ctx);
    const { physics } = ctx;
    const S = L.shredder;
    const box = (u: number, y: number, v: number, hx: number, hy: number, hz: number, mat: 'concrete' | 'metal', rot?: THREE.Quaternion) => {
      const p = this.toWorld(u, y, v, _v);
      _q.setFromAxisAngle(UP, this.yaw);
      if (rot) _q.multiply(rot);
      const c = physics.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(p.x, p.y, p.z).setRotation(_q).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)));
      physics.tag(c, { kind: 'building', material: mat });
      out.push(c);
    };
    const { u, v, top, hu, hv, pu, pv } = S;
    box(u, top / 2, v - (pv + hv) / 2, pu, top / 2, (pv - hv) / 2, 'concrete');
    box(u, top / 2, v + (pv + hv) / 2, pu, top / 2, (pv - hv) / 2, 'concrete');
    box(u - (pu + hu) / 2, top / 2, v, (pu - hu) / 2, top / 2, hv, 'concrete');
    box(u + (pu + hu) / 2, top / 2, v, (pu - hu) / 2, top / 2, hv, 'concrete');
    box(u, 1.3, v, hu, 1.3, hv, 'metal'); // pit floor (under the rotors)
    _e.set(0, 0, 0.35);
    box(u - hu - 0.5, top + 1.4, v, 0.15, 1.5, hv + 0.7, 'metal', _q2.setFromEuler(_e));
    _e.set(0, 0, -0.35);
    box(u + hu + 0.5, top + 1.4, v, 0.15, 1.5, hv + 0.7, 'metal', _q2.setFromEuler(_e));
    _e.set(0.35, 0, 0);
    box(u, top + 1.4, v - hv - 0.5, hu + 0.7, 1.5, 0.15, 'metal', _q2.setFromEuler(_e));
    // ramp
    const R = L.ramp;
    const rl = R.foot - R.head;
    const slope = Math.atan2(top, rl);
    const hyp = Math.sqrt(rl * rl + top * top);
    _q2.setFromAxisAngle(_x, slope);
    box(R.u, top / 2 - 0.25 * Math.cos(slope), (R.foot + R.head) / 2, R.w / 2, 0.25, hyp / 2, 'concrete', _q2);
    for (const s of [-1, 1]) box(R.u + s * (R.w / 2 + 0.1), top / 2 + 0.2, (R.foot + R.head) / 2, 0.12, 0.45, hyp / 2, 'metal', _q2);
    box(L.shredBox.u, 0.65, L.shredBox.v, 0.45, 0.65, 0.3, 'metal');
    return out;
  }
}

const _v = new THREE.Vector3();
const _pp = new THREE.Vector3();
const _ss = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _col = new THREE.Color();
const _x = new THREE.Vector3(1, 0, 0);
/** Moving part slots: crusher 0–3, shredder rotors 4–15, crane 16–31. */
export const MOVING = 32;
let _unit: THREE.BufferGeometry | null = null;
function unitBox(): THREE.BufferGeometry {
  return (_unit ??= new THREE.BoxGeometry(1, 1, 1));
}
const _z = new THREE.Vector3(0, 0, 1);

export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const h = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(h) ? h : 0;
  } catch {
    return 0;
  }
}

export function yardSolidMaterial(): THREE.Material {
  return libMaterial('vc.flat');
}

/** Slabs / cubes: vertex colour × instance paint, a little sheen (old paint on steel). */
export function slabMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('scrapyard.slab', () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.62, metalness: 0.25 }));
}
