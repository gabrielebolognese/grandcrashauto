import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { VOX_COL, voxCol } from '../../terrain/gen/voxel';
import { VC } from './config';

/**
 * B22 · cubes: every blast in the Voxel lands (or any `voxel` style blast) throws bevelled cubes (4 / 2 / 1 m) that
 * tumble, bounce down the terraces and STAY where they land. ONE InstancedMesh (flying slots first, then the
 * persistent ring: ≤ 2,000 settled cubes, the oldest fade). The ≤ 48 nearest flying cubes are Rapier boxes, the rest
 * fly analytically (gravity, spin, bounces off the ground and off the piles, walls of the terraces turn them back).
 * Big blasts (≥ 25 m) RAIN cubes onto pile anchors up to 200 m away that later blasts reuse: bomb the same spot ten
 * times and the anchors grow into cube mountains. 4 m cubes stack on a per-column height map (4 m columns, ABSOLUTE
 * keys, the terrain's own grid) and slump to a lower neighbour when they would make a 2-step cliff, so piles grow as
 * 45° pyramids; every 16 m pile cell near the player gets a heightfield collider through the column tops (drivable
 * ramps). Positions ABSOLUTE (Float64 x / z); the mesh sits at an ABSOLUTE anchor (noOriginShift, re-based > 20 km).
 */

export const FCAP = 224;
/** Persistent slots: the 2,000 cap + room for the ones still fading out. */
export const PMAX = 2000 + 192;
const NSLOT = FCAP + PMAX;
const OFF = 4194304; // 2^22 columns ≈ ±16,000 km
const colKey = (ci: number, cj: number) => (ci + OFF) * 8388608 + (cj + OFF);
const cellKey = (cx: number, cz: number) => (cx + OFF) * 8388608 + (cz + OFF);

/** Cube palettes (sRGB hex). */
export const CUBE_PAL = {
  ground: [0x7ed46a, 0x5fb04a, 0xa8e07a, 0xc89a6a, 0xc89a6a, 0xb08458, 0xf4e0a0],
  high: [0x9aa0aa, 0x7a808a, 0x9aa0aa, 0xc89a6a, 0x7ed46a],
  snow: [0xf4f8ff, 0xf4f8ff, 0x9aa0aa, 0xdfe8f4],
  tree: [0x4fb85a, 0x8ad06a, 0x4fb85a, 0xa0703a],
  tower: [0xfff4e0, 0xd9d2c5, 0xb8a6e8, 0xffe39a, 0x9aa0aa],
};

/** A unit cube with chamfered edges (44 flat triangles; faces white, chamfers darker: reads bevelled). */
export function bevelCubeGeometry(c = 0.09): THREE.BufferGeometry {
  const h = 0.5;
  const k = 0.5 - c;
  const pos: number[] = [];
  const col: number[] = [];
  const P = (a: number, va: number, b: number, vb: number, cc: number, vc: number): number[] => {
    const p = [0, 0, 0];
    p[a] = va;
    p[b] = vb;
    p[cc] = vc;
    return p;
  };
  const tri = (a: number[], b: number[], d: number[], shade: number): void => {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
    const e2x = d[0] - a[0], e2y = d[1] - a[1], e2z = d[2] - a[2];
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const cx = a[0] + b[0] + d[0];
    const cy = a[1] + b[1] + d[1];
    const cz = a[2] + b[2] + d[2];
    const out = nx * cx + ny * cy + nz * cz >= 0;
    const list = out ? [a, b, d] : [a, d, b];
    for (const v of list) {
      pos.push(v[0], v[1], v[2]);
      col.push(shade, shade, shade);
    }
  };
  const quad = (a: number[], b: number[], c2: number[], d: number[], shade: number): void => {
    tri(a, b, c2, shade);
    tri(a, c2, d, shade);
  };
  // 6 faces
  for (let a = 0; a < 3; a++) {
    const u = (a + 1) % 3;
    const v = (a + 2) % 3;
    for (const s of [-1, 1]) {
      quad(P(a, s * h, u, -k, v, -k), P(a, s * h, u, k, v, -k), P(a, s * h, u, k, v, k), P(a, s * h, u, -k, v, k), 1);
    }
  }
  // 12 edges
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const t = 3 - a - b;
      for (const sa of [-1, 1]) {
        for (const sb of [-1, 1]) {
          quad(P(a, sa * h, b, sb * k, t, -k), P(a, sa * h, b, sb * k, t, k), P(a, sa * k, b, sb * h, t, k), P(a, sa * k, b, sb * h, t, -k), 0.8);
        }
      }
    }
  }
  // 8 corners
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) tri([sx * h, sy * k, sz * k], [sx * k, sy * h, sz * k], [sx * k, sy * k, sz * h], 0.7);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

interface PileCol {
  ci: number;
  cj: number;
  /** Ground under the column (m). */
  base: number;
  /** Persistent slots, bottom → top. */
  stack: number[];
}
interface PileCell {
  cx: number;
  cz: number;
  collider: RAPIER_T.Collider | null;
  dirty: boolean;
  built: number;
}
export interface Anchor {
  x: number;
  z: number;
  hits: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class CubeSystem {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.Material;
  readonly geometry: THREE.BufferGeometry;
  stats = { thrown: 0, settled: 0, faded: 0, bodies: 0, flying: 0, persistent: 0, piles: 0, colliders: 0, rains: 0, tallest: 0 };
  /** Called when a cube lands hard (sound / dust): LOCAL position, size, speed. */
  onLand: ((x: number, y: number, z: number, size: number, speed: number) => void) | null = null;

  // anchor (ABSOLUTE) the instance matrices are relative to
  private ancX = 0;
  private ancZ = 0;
  private ancSet = false;

  // flying
  private readonly fx = new Float64Array(FCAP);
  private readonly fz = new Float64Array(FCAP);
  private readonly fy = new Float32Array(FCAP);
  private readonly fvx = new Float32Array(FCAP);
  private readonly fvy = new Float32Array(FCAP);
  private readonly fvz = new Float32Array(FCAP);
  private readonly fq = new Float32Array(FCAP * 4);
  private readonly fw = new Float32Array(FCAP * 3);
  private readonly fs = new Float32Array(FCAP);
  private readonly fcol = new Int32Array(FCAP);
  private readonly fage = new Float32Array(FCAP);
  private readonly fmode = new Uint8Array(FCAP); // 0 free · 1 analytic · 2 body
  private readonly fbody: (RAPIER_T.RigidBody | null)[] = new Array(FCAP).fill(null);
  private readonly fhits = new Uint8Array(FCAP);
  private flyN = 0;
  private flyHi = 0;
  private bodyN = 0;

  // persistent
  private readonly px = new Float64Array(PMAX);
  private readonly pz = new Float64Array(PMAX);
  private readonly py = new Float32Array(PMAX);
  private readonly ps = new Float32Array(PMAX);
  private readonly pyaw = new Float32Array(PMAX);
  private readonly pcol = new Int32Array(PMAX);
  private readonly pkey = new Float64Array(PMAX).fill(-1);
  private readonly pstate = new Uint8Array(PMAX); // 0 free · 1 alive · 2 fading
  private readonly pborn = new Float64Array(PMAX);
  private readonly pt = new Float32Array(PMAX); // fade time left
  // settle tween (from the flying pose)
  private readonly tw = new Float32Array(PMAX); // time left
  private readonly tx0 = new Float64Array(PMAX);
  private readonly tz0 = new Float64Array(PMAX);
  private readonly ty0 = new Float32Array(PMAX);
  private readonly tq0 = new Float32Array(PMAX * 4);
  private animN = 0;
  private pAlive = 0;
  private pHi = 0;
  private clock = 0;
  private pLo = NSLOT;
  private pDirtyHi = -1;

  private readonly piles = new Map<number, PileCol>();
  private readonly cells = new Map<number, PileCell>();
  private cellT = 0;
  readonly anchors: Anchor[] = [];

  constructor(private ctx: GameContext) {
    this.geometry = bevelCubeGeometry();
    this.material = libMaterial('vc.flat');
    const m = new THREE.InstancedMesh(this.geometry, this.material, NSLOT);
    m.name = 'voxel.cubes';
    m.userData.owner = 'voxel';
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.castShadow = true;
    m.receiveShadow = true;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(NSLOT * 3), 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < NSLOT; i++) m.setMatrixAt(i, ZERO);
    m.count = 0;
    m.visible = false;
    this.mesh = m;
  }

  get persistCap(): number {
    return Math.min(2000, this.ctx.quality?.level === 'low' ? VC.persistLow : VC.persist);
  }
  get bodyCap(): number {
    return Math.min(FCAP, this.ctx.quality?.level === 'low' ? VC.bodiesLow : VC.bodies);
  }
  get flying(): number {
    return this.flyN;
  }
  get persistent(): number {
    return this.pAlive;
  }
  get bodies(): number {
    return this.bodyN;
  }

  // ─────────────────────────────── ground / piles ───────────────────────────────

  private ground(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    try {
      return this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
    } catch {
      return 0;
    }
  }
  /** Top of the column (pile or ground) at ABSOLUTE column indices. */
  private colTop(ci: number, cj: number): number {
    const c = this.piles.get(colKey(ci, cj));
    if (c) return c.base + VOX_COL * c.stack.length;
    return this.ground(VOX_COL * ci + 1, VOX_COL * cj + 1);
  }
  /** Highest surface (ground or pile) under an ABSOLUTE point. */
  floorAt(ax: number, az: number): number {
    const g = this.ground(ax, az);
    const c = this.piles.get(colKey(voxCol(ax), voxCol(az)));
    if (c && c.stack.length) {
      const t = c.base + VOX_COL * c.stack.length;
      if (t > g) return t;
    }
    return g;
  }
  /** Pile height (cubes) at an ABSOLUTE point. */
  pileAt(ax: number, az: number): number {
    return this.piles.get(colKey(voxCol(ax), voxCol(az)))?.stack.length ?? 0;
  }

  private markCells(ci: number, cj: number): void {
    const cx = Math.floor(ci / 4);
    const cz = Math.floor(cj / 4);
    const ex = (ci & 3) === 0 ? 1 : 0;
    const ez = (cj & 3) === 0 ? 1 : 0;
    for (let dz = 0; dz <= ez; dz++) {
      for (let dx = 0; dx <= ex; dx++) {
        const k = cellKey(cx - dx, cz - dz);
        let cell = this.cells.get(k);
        if (!cell) {
          cell = { cx: cx - dx, cz: cz - dz, collider: null, dirty: true, built: -1 };
          this.cells.set(k, cell);
        }
        cell.dirty = true;
      }
    }
  }

  // ─────────────────────────────── throwing ───────────────────────────────

  /**
   * Throw cubes from a LOCAL point: `count` cubes, `rain` = aim at pile anchors (big blasts), `palette` colours,
   * `power` scales the speeds, `rethrow` re-launches settled cubes within that many m first.
   */
  eject(x: number, y: number, z: number, R: number, count: number, rain: boolean, palette: readonly number[], power = 1, rethrow = 0): number {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const ax = x + o.x;
    const az = z + o.z;
    this.ensureAnchor(ax, az);
    let thrown = 0;
    if (rethrow > 0) thrown += this.rethrow(ax, y, az, rethrow, R);
    // rain anchors: reuse the ones near, else make new ones
    let an0: Anchor | null = null;
    let an1: Anchor | null = null;
    let an2: Anchor | null = null;
    let an3: Anchor | null = null;
    if (rain) {
      this.stats.rains++;
      const found: Anchor[] = [];
      for (const a of this.anchors) {
        const dx = a.x - ax;
        const dz = a.z - az;
        if (dx * dx + dz * dz < 230 * 230) found.push(a);
      }
      const base = Math.random() * Math.PI * 2;
      while (found.length < 3) {
        const ang = base + (found.length / 3) * Math.PI * 2 + (Math.random() - 0.5) * 0.8;
        const d = 50 + Math.random() * 70;
        const a: Anchor = { x: VOX_COL * Math.round((ax + Math.sin(ang) * d - 1) / VOX_COL) + 1, z: VOX_COL * Math.round((az + Math.cos(ang) * d - 1) / VOX_COL) + 1, hits: 0 };
        if (this.anchors.length >= 64) this.anchors.shift();
        this.anchors.push(a);
        found.push(a);
      }
      found.sort((a, b) => b.hits - a.hits);
      an0 = found[0];
      an1 = found[1];
      an2 = found[2];
      an3 = found[3] ?? null;
      for (const a of found) a.hits++;
    }
    const cam = ctx.engine.camera.position;
    const near = (x - cam.x) * (x - cam.x) + (y - cam.y) * (y - cam.y) + (z - cam.z) * (z - cam.z) < VC.bodyNear * VC.bodyNear;
    const g = VC.gravity;
    for (let k = 0; k < count; k++) {
      const r = Math.random();
      const s = r < VC.big ? 4 : r < VC.big + VC.mid ? 2 : 1;
      const col = palette[(Math.random() * palette.length) | 0];
      // start inside the blast
      const sx = ax + (Math.random() - 0.5) * R * 0.4;
      const sz = az + (Math.random() - 0.5) * R * 0.4;
      const sy = y + 1 + Math.random() * R * 0.15;
      let vx: number, vy: number, vz: number;
      if (rain) {
        // ballistic onto a pile anchor (big cubes tight, small ones spread)
        const pick = Math.random();
        const a = pick < 0.34 ? an0! : pick < 0.62 ? an1! : pick < 0.85 || !an3 ? an2! : an3;
        const spread = s === 4 ? 5 : s === 2 ? 12 : 20;
        const ra = Math.random() * Math.PI * 2;
        const rr = spread * Math.sqrt(Math.random());
        let tx = a.x + Math.sin(ra) * rr;
        let tz = a.z + Math.cos(ra) * rr;
        // a few go far (up to rainReach)
        if (Math.random() < 0.12) {
          const ang = Math.random() * Math.PI * 2;
          const d = 80 + Math.random() * (VC.rainReach - 80);
          tx = ax + Math.sin(ang) * d;
          tz = az + Math.cos(ang) * d;
        }
        const ty = this.floorAt(tx, tz) + s;
        const T = 2.6 + Math.random() * 1.9;
        vx = (tx - sx) / T;
        vz = (tz - sz) / T;
        vy = (ty - sy) / T + 0.5 * g * T;
      } else {
        const ang = Math.random() * Math.PI * 2;
        const sp = (6 + Math.random() * 10 + R * 0.35) * power * (s === 4 ? 0.8 : 1.1);
        vx = Math.sin(ang) * sp;
        vz = Math.cos(ang) * sp;
        vy = (9 + Math.random() * 12 + R * 0.25) * power;
      }
      const body = near && s >= 2 && this.bodyN < this.bodyCap;
      if (this.spawn(sx, sy, sz, vx, vy, vz, s, col, body) < 0) break;
      thrown++;
    }
    this.stats.thrown += thrown;
    return thrown;
  }

  /** Settled cubes within r of an ABSOLUTE point fly again (whole pile columns, top first). */
  private rethrow(ax: number, y: number, az: number, r: number, R: number): number {
    let n = 0;
    const r2 = r * r;
    for (let i = 0; i < PMAX && this.flyN < FCAP; i++) {
      if (this.pstate[i] !== 1) continue;
      const dx = this.px[i] - ax;
      const dz = this.pz[i] - az;
      const dy = this.py[i] - y;
      if (dx * dx + dz * dz + dy * dy * 0.25 > r2) continue;
      const key = this.pkey[i];
      if (key >= 0) {
        // the whole column, top down
        const c = this.piles.get(key);
        if (c) {
          while (c.stack.length && this.flyN < FCAP) {
            const sl = c.stack[c.stack.length - 1];
            n += this.relaunch(sl, ax, az, R) ? 1 : 0;
          }
          continue;
        }
      }
      n += this.relaunch(i, ax, az, R) ? 1 : 0;
    }
    return n;
  }
  private relaunch(i: number, ax: number, az: number, R: number): boolean {
    const x = this.px[i];
    const z = this.pz[i];
    const y = this.py[i];
    const s = this.ps[i];
    const col = this.pcol[i];
    this.freePersistent(i, false);
    let dx = x - ax;
    let dz = z - az;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= d;
    dz /= d;
    const sp = 8 + Math.random() * 8 + R * 0.3;
    return this.spawn(x, y + 0.5, z, dx * sp, 10 + Math.random() * 10 + R * 0.2, dz * sp, s, col, false) >= 0;
  }

  /** A flying cube at an ABSOLUTE position. Returns its slot or −1. */
  spawn(ax: number, y: number, az: number, vx: number, vy: number, vz: number, s: number, col: number, body: boolean): number {
    let j = -1;
    for (let i = 0; i < FCAP; i++) {
      if (this.fmode[i] === 0) {
        j = i;
        break;
      }
    }
    if (j < 0) return -1;
    this.ensureAnchor(ax, az);
    this.fx[j] = ax;
    this.fz[j] = az;
    this.fy[j] = y;
    this.fvx[j] = vx;
    this.fvy[j] = vy;
    this.fvz[j] = vz;
    _q.setFromEuler(_e.set(Math.random() * 6.3, Math.random() * 6.3, Math.random() * 6.3));
    this.fq[j * 4] = _q.x;
    this.fq[j * 4 + 1] = _q.y;
    this.fq[j * 4 + 2] = _q.z;
    this.fq[j * 4 + 3] = _q.w;
    const spin = (4 + Math.random() * 6) / Math.sqrt(s);
    this.fw[j * 3] = (Math.random() - 0.5) * spin;
    this.fw[j * 3 + 1] = (Math.random() - 0.5) * spin;
    this.fw[j * 3 + 2] = (Math.random() - 0.5) * spin;
    this.fs[j] = s;
    this.fcol[j] = col;
    this.fage[j] = 0;
    this.fhits[j] = 0;
    this.fmode[j] = 1;
    this.fbody[j] = null;
    if (body) this.makeBody(j);
    this.flyN++;
    if (j + 1 > this.flyHi) this.flyHi = j + 1;
    _c.setHex(col);
    this.mesh.setColorAt(j, _c);
    this.markColor(j);
    return j;
  }

  private makeBody(j: number): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    const o = this.ctx.origin.offset;
    const s = this.fs[j];
    try {
      const b = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(this.fx[j] - o.x, this.fy[j], this.fz[j] - o.z)
          .setRotation({ x: this.fq[j * 4], y: this.fq[j * 4 + 1], z: this.fq[j * 4 + 2], w: this.fq[j * 4 + 3] })
          .setLinvel(this.fvx[j], this.fvy[j], this.fvz[j])
          .setAngvel({ x: this.fw[j * 3], y: this.fw[j * 3 + 1], z: this.fw[j * 3 + 2] })
          .setLinearDamping(0.05)
          .setAngularDamping(0.25)
          .setCcdEnabled(true),
      );
      const c = world.createCollider(
        RAPIER.ColliderDesc.cuboid(s * 0.48, s * 0.48, s * 0.48)
          .setDensity(s >= 4 ? 90 : 160)
          .setFriction(0.75)
          .setRestitution(VC.restitution)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE)),
        b,
      );
      this.ctx.physics.tag(c, { kind: 'debris', material: 'rock' });
      this.fbody[j] = b;
      this.fmode[j] = 2;
      this.bodyN++;
    } catch {
      this.fbody[j] = null;
      this.fmode[j] = 1;
    }
  }

  private freeFlying(j: number): void {
    const b = this.fbody[j];
    if (b) {
      try {
        this.ctx.physics.removeBody(b);
      } catch {
        /* gone */
      }
      this.fbody[j] = null;
      this.bodyN--;
    }
    this.fmode[j] = 0;
    this.flyN--;
    this.mesh.setMatrixAt(j, ZERO);
    this.markMatrix(j); // uploaded even when no cube flies any more (no frozen ghost)
    if (j + 1 === this.flyHi) while (this.flyHi > 0 && this.fmode[this.flyHi - 1] === 0) this.flyHi--;
  }

  // ─────────────────────────────── settling ───────────────────────────────

  private settle(j: number): void {
    const s = this.fs[j];
    const ax = this.fx[j];
    const az = this.fz[j];
    const y = this.fy[j];
    const col = this.fcol[j];
    const qx = this.fq[j * 4], qy = this.fq[j * 4 + 1], qz = this.fq[j * 4 + 2], qw = this.fq[j * 4 + 3];
    this.freeFlying(j);
    const i = this.allocPersistent();
    if (i < 0) return;
    this.pborn[i] = this.clock;
    this.ps[i] = s;
    this.pcol[i] = col;
    this.tw[i] = 0.28;
    this.tx0[i] = ax;
    this.tz0[i] = az;
    this.ty0[i] = y;
    this.tq0[i * 4] = qx;
    this.tq0[i * 4 + 1] = qy;
    this.tq0[i * 4 + 2] = qz;
    this.tq0[i * 4 + 3] = qw;
    this.animN++;
    if (s >= 4) {
      // stack on the column grid, slumping to a lower neighbour (piles grow as 45° pyramids)
      let ci = voxCol(ax);
      let cj = voxCol(az);
      for (let step = 0; step < 10; step++) {
        const top = this.colTop(ci, cj);
        let best = top;
        let bi = ci;
        let bj = cj;
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (!di && !dj) continue;
            const t = this.colTop(ci + di, cj + dj);
            if (t < best - 0.01) {
              best = t;
              bi = ci + di;
              bj = cj + dj;
            }
          }
        }
        if (top - best < VOX_COL - 0.05) break;
        ci = bi;
        cj = bj;
      }
      const key = colKey(ci, cj);
      let c = this.piles.get(key);
      if (!c) {
        c = { ci, cj, base: this.ground(VOX_COL * ci + 1, VOX_COL * cj + 1), stack: [] };
        this.piles.set(key, c);
      }
      this.px[i] = VOX_COL * ci + 1;
      this.pz[i] = VOX_COL * cj + 1;
      this.py[i] = c.base + VOX_COL * c.stack.length + 2;
      this.pyaw[i] = 0;
      this.pkey[i] = key;
      c.stack.push(i);
      if (c.stack.length > this.stats.tallest) this.stats.tallest = c.stack.length;
      this.markCells(ci, cj);
    } else {
      // a loose little cube lying flat where it came down
      this.px[i] = ax;
      this.pz[i] = az;
      this.py[i] = this.floorAt(ax, az) + s * 0.5;
      this.pyaw[i] = Math.atan2(2 * (qw * qy + qx * qz), 1 - 2 * (qy * qy + qx * qx));
      this.pkey[i] = -1;
    }
    _c.setHex(col);
    this.mesh.setColorAt(FCAP + i, _c);
    this.markColor(FCAP + i);
    this.stats.settled++;
  }

  private allocPersistent(): number {
    const cap = this.persistCap;
    // over the cap: the oldest goes (a pile cube: its column's TOP cube instead, nothing floats)
    while (this.pAlive >= cap) {
      let old = -1;
      let ob = Infinity;
      for (let i = 0; i < PMAX; i++) {
        if (this.pstate[i] === 1 && this.pborn[i] < ob) {
          ob = this.pborn[i];
          old = i;
        }
      }
      if (old < 0) break;
      const key = this.pkey[old];
      const c = key >= 0 ? this.piles.get(key) : undefined;
      const victim = c && c.stack.length ? c.stack[c.stack.length - 1] : old;
      if (victim !== old) this.pborn[old] = this.clock; // the bottom one stays (younger now)
      this.freePersistent(victim, true);
    }
    for (let i = 0; i < PMAX; i++) {
      if (this.pstate[i] !== 0) continue;
      this.pstate[i] = 1;
      this.pAlive++;
      if (i + 1 > this.pHi) this.pHi = i + 1;
      return i;
    }
    return -1;
  }

  /** Take a settled cube out (fade = shrink away first). Pile cubes leave their column at once. */
  private freePersistent(i: number, fade: boolean): void {
    if (this.pstate[i] !== 1) return;
    const key = this.pkey[i];
    if (key >= 0) {
      const c = this.piles.get(key);
      if (c) {
        const at = c.stack.lastIndexOf(i);
        if (at >= 0) c.stack.splice(at, 1);
        if (!c.stack.length) this.piles.delete(key);
        this.markCells(c.ci, c.cj);
      }
      this.pkey[i] = -1;
    }
    this.pAlive--;
    if (this.tw[i] > 0) {
      this.tw[i] = 0;
      this.animN--;
    }
    if (fade) {
      this.pstate[i] = 2;
      this.pt[i] = VC.fadeS;
      this.animN++;
      this.stats.faded++;
    } else {
      this.pstate[i] = 0;
      this.mesh.setMatrixAt(FCAP + i, ZERO);
      this.markMatrix(FCAP + i);
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────

  private ensureAnchor(ax: number, az: number): void {
    if (this.ancSet) return;
    this.ancX = ax;
    this.ancZ = az;
    this.ancSet = true;
  }

  private markMatrix(slot: number): void {
    if (slot < this.pLo) this.pLo = slot;
    if (slot > this.pDirtyHi) this.pDirtyHi = slot;
  }
  private colorLo = NSLOT;
  private colorHi = -1;
  private markColor(slot: number): void {
    if (slot < this.colorLo) this.colorLo = slot;
    if (slot > this.colorHi) this.colorHi = slot;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    const o = ctx.origin.offset;
    const any = this.flyN > 0 || this.pAlive > 0 || this.animN > 0;
    if (!this.ancSet || !any) {
      this.mesh.visible = false;
      this.mesh.count = 0;
      this.ancSet = this.ancSet && any;
      if (!any) this.maintainCells(dt, true);
      return;
    }
    // re-base far from the anchor (float precision)
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fax = f.x + o.x;
    const faz = f.z + o.z;
    if (Math.abs(fax - this.ancX) > 20000 || Math.abs(faz - this.ancZ) > 20000) {
      this.ancX = fax;
      this.ancZ = faz;
      for (let i = 0; i < PMAX; i++) if (this.pstate[i] === 1) this.writePersistent(i);
    }
    this.mesh.position.set(this.ancX - o.x, 0, this.ancZ - o.z);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld();

    this.updateFlying(dt);
    if (this.animN > 0) this.updateAnims(dt);
    this.maintainCells(dt, false);

    // uploads: the flying block + dirty persistent range
    const count = this.pHi > 0 ? FCAP + this.pHi : this.flyHi;
    this.mesh.count = count;
    this.mesh.visible = count > 0;
    const im = this.mesh.instanceMatrix;
    let ranged = false;
    if (this.flyHi > 0) {
      addUpdateRange(im, 0, this.flyHi * 16);
      ranged = true;
    }
    if (this.pDirtyHi >= this.pLo) {
      addUpdateRange(im, this.pLo * 16, (this.pDirtyHi - this.pLo + 1) * 16);
      ranged = true;
    }
    if (ranged) im.needsUpdate = true;
    this.pLo = NSLOT;
    this.pDirtyHi = -1;
    const ic = this.mesh.instanceColor;
    if (ic && this.colorHi >= this.colorLo) {
      addUpdateRange(ic, this.colorLo * 3, (this.colorHi - this.colorLo + 1) * 3);
      ic.needsUpdate = true;
    }
    this.colorLo = NSLOT;
    this.colorHi = -1;
    this.stats.flying = this.flyN;
    this.stats.bodies = this.bodyN;
    this.stats.persistent = this.pAlive;
    this.stats.piles = this.piles.size;
  }

  private updateFlying(dt: number): void {
    const o = this.ctx.origin.offset;
    const g = VC.gravity;
    const world = this.ctx.physics.world;
    for (let j = 0; j < this.flyHi; j++) {
      const mode = this.fmode[j];
      if (mode === 0) continue;
      this.fage[j] += dt;
      const s = this.fs[j];
      if (mode === 2) {
        const b = this.fbody[j];
        if (!b || !world || !world.bodies.contains(b.handle)) {
          this.fbody[j] = null;
          this.bodyN--;
          this.fmode[j] = 1;
          continue;
        }
        const t = b.translation(_rt);
        const q = b.rotation(_rq);
        const lv = b.linvel(_rv);
        this.fx[j] = t.x + o.x;
        this.fz[j] = t.z + o.z;
        this.fy[j] = t.y;
        this.fq[j * 4] = q.x;
        this.fq[j * 4 + 1] = q.y;
        this.fq[j * 4 + 2] = q.z;
        this.fq[j * 4 + 3] = q.w;
        const sp2 = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
        if (b.isSleeping() || (this.fage[j] > 1.2 && sp2 < 0.6) || this.fage[j] > VC.maxFlight || t.y < -400) {
          this.settle(j);
          continue;
        }
      } else {
        // analytic: gravity, spin, bounces (terrain + piles), terrace walls turn it back
        const vx = this.fvx[j];
        const vz = this.fvz[j];
        let vy = this.fvy[j] - g * dt;
        const ox = this.fx[j];
        const oz = this.fz[j];
        const nx = ox + vx * dt;
        const nz = oz + vz * dt;
        let ny = this.fy[j] + vy * dt;
        const half = s * 0.5;
        const floor = this.floorAt(nx, nz);
        if (ny - half < floor) {
          const prevBottom = this.fy[j] - half;
          if (floor - prevBottom > 1.2 && vy > -25) {
            // a wall (terrace step / pile side): bounce back horizontally, keep falling here
            this.fvx[j] = -vx * 0.35;
            this.fvz[j] = -vz * 0.35;
            this.fvy[j] = vy;
            this.fy[j] = ny;
            if (ny - half < this.floorAt(ox, oz)) this.fy[j] = this.floorAt(ox, oz) + half;
            continue;
          }
          ny = floor + half;
          const hs = Math.sqrt(vx * vx + vz * vz);
          if (this.fhits[j] === 0 && this.onLand) this.onLand(nx - o.x, ny, nz - o.z, s, -vy);
          this.fhits[j]++;
          if ((-vy < VC.settleSpeed * 2.5 && hs < 3.5) || this.fhits[j] > 6) {
            this.fx[j] = nx;
            this.fz[j] = nz;
            this.fy[j] = ny;
            this.settle(j);
            continue;
          }
          vy = -vy * VC.restitution;
          this.fvx[j] = vx * 0.7;
          this.fvz[j] = vz * 0.7;
          this.fw[j * 3] *= 0.65;
          this.fw[j * 3 + 1] *= 0.65;
          this.fw[j * 3 + 2] *= 0.65;
        }
        this.fx[j] = nx;
        this.fz[j] = nz;
        this.fy[j] = ny;
        this.fvy[j] = vy;
        // spin: q += ½ dt (ω ⊗ q)
        const qi = j * 4;
        const wx = this.fw[j * 3], wy = this.fw[j * 3 + 1], wz = this.fw[j * 3 + 2];
        let qx = this.fq[qi], qy = this.fq[qi + 1], qz = this.fq[qi + 2], qw = this.fq[qi + 3];
        const h = 0.5 * dt;
        const dx = h * (wx * qw + wy * qz - wz * qy);
        const dy = h * (wy * qw + wz * qx - wx * qz);
        const dz = h * (wz * qw + wx * qy - wy * qx);
        const dw = h * (-wx * qx - wy * qy - wz * qz);
        qx += dx;
        qy += dy;
        qz += dz;
        qw += dw;
        const inv = 1 / Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
        this.fq[qi] = qx * inv;
        this.fq[qi + 1] = qy * inv;
        this.fq[qi + 2] = qz * inv;
        this.fq[qi + 3] = qw * inv;
        if (this.fage[j] > VC.maxFlight || ny < -400) {
          this.settle(j);
          continue;
        }
      }
      _p.set(this.fx[j] - this.ancX, this.fy[j], this.fz[j] - this.ancZ);
      _q.set(this.fq[j * 4], this.fq[j * 4 + 1], this.fq[j * 4 + 2], this.fq[j * 4 + 3]);
      _s.setScalar(s);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(j, _m);
    }
  }

  private updateAnims(dt: number): void {
    let n = 0;
    for (let i = 0; i < this.pHi; i++) {
      const st = this.pstate[i];
      if (st === 2) {
        n++;
        this.pt[i] -= dt;
        if (this.pt[i] <= 0) {
          this.pstate[i] = 0;
          this.animN--;
          this.mesh.setMatrixAt(FCAP + i, ZERO);
          this.markMatrix(FCAP + i);
          continue;
        }
        this.writePersistent(i, this.pt[i] / VC.fadeS);
      } else if (st === 1 && this.tw[i] > 0) {
        n++;
        this.tw[i] -= dt;
        if (this.tw[i] <= 0) {
          this.tw[i] = 0;
          this.animN--;
        }
        this.writePersistent(i);
      }
    }
    if (n === 0) this.animN = 0;
    // shrink pHi past freed slots
    while (this.pHi > 0 && this.pstate[this.pHi - 1] === 0) this.pHi--;
  }

  private writePersistent(i: number, scale = 1): void {
    const s = this.ps[i] * scale;
    const t = this.tw[i] > 0 ? 1 - this.tw[i] / 0.28 : 1;
    _q.setFromAxisAngle(_v.set(0, 1, 0), this.pyaw[i]);
    if (t < 1) {
      const e = t * t * (3 - 2 * t);
      _p.set(this.tx0[i] + (this.px[i] - this.tx0[i]) * e - this.ancX, this.ty0[i] + (this.py[i] - this.ty0[i]) * e, this.tz0[i] + (this.pz[i] - this.tz0[i]) * e - this.ancZ);
      _q2.set(this.tq0[i * 4], this.tq0[i * 4 + 1], this.tq0[i * 4 + 2], this.tq0[i * 4 + 3]);
      _q.slerpQuaternions(_q2, _q, e);
    } else {
      _p.set(this.px[i] - this.ancX, this.py[i], this.pz[i] - this.ancZ);
    }
    _s.setScalar(s);
    _m.compose(_p, _q, _s);
    this.mesh.setMatrixAt(FCAP + i, _m);
    this.markMatrix(FCAP + i);
  }

  // ─────────────────────────────── pile colliders ───────────────────────────────

  private readonly hf = new Float32Array(25);
  private readonly order: PileCell[] = [];

  /** Heightfield colliders for the pile cells near the player (≤ VC.pileColliders, nearest first, rate-limited). */
  private maintainCells(dt: number, idle: boolean): void {
    if ((this.cellT -= dt) > 0) return;
    this.cellT = 0.25;
    if (!this.cells.size) {
      this.stats.colliders = 0;
      return;
    }
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fax = f.x + o.x;
    const faz = f.z + o.z;
    const near2 = VC.pileNear * VC.pileNear;
    const ord = this.order;
    ord.length = 0;
    for (const [k, c] of this.cells) {
      // a cell with no pile column among its 5 × 5 samples goes away
      if (c.dirty && !this.cellHasPile(c)) {
        this.dropCollider(c);
        this.cells.delete(k);
        continue;
      }
      const dx = c.cx * 16 + 8 - fax;
      const dz = c.cz * 16 + 8 - faz;
      if (dx * dx + dz * dz < near2) ord.push(c);
      else this.dropCollider(c);
    }
    if (idle) return;
    ord.sort((a, b) => {
      const ax = a.cx * 16 + 8 - fax, az = a.cz * 16 + 8 - faz, bx = b.cx * 16 + 8 - fax, bz = b.cz * 16 + 8 - faz;
      return ax * ax + az * az - (bx * bx + bz * bz);
    });
    let built = 0;
    let live = 0;
    for (let i = 0; i < ord.length; i++) {
      const c = ord[i];
      if (i >= VC.pileColliders) {
        this.dropCollider(c);
        continue;
      }
      if ((c.dirty || !c.collider) && built < 3 && this.clock - c.built > 0.4) {
        this.buildCollider(c);
        built++;
      }
      if (c.collider) live++;
    }
    this.stats.colliders = live;
  }

  private cellHasPile(c: PileCell): boolean {
    for (let dj = 0; dj <= 4; dj++) for (let di = 0; di <= 4; di++) if (this.piles.has(colKey(c.cx * 4 + di, c.cz * 4 + dj))) return true;
    return false;
  }

  private buildCollider(c: PileCell): void {
    const world = this.ctx.physics.world;
    this.dropCollider(c);
    c.dirty = false;
    c.built = this.clock;
    if (!world) return;
    const H = this.hf;
    // samples at the 5 × 5 column centres (column-major for Rapier: j + i·5, i along x)
    for (let i = 0; i <= 4; i++) {
      for (let j = 0; j <= 4; j++) {
        const ci = c.cx * 4 + i;
        const cj = c.cz * 4 + j;
        const col = this.piles.get(colKey(ci, cj));
        H[j + i * 5] = col && col.stack.length ? col.base + VOX_COL * col.stack.length : this.ground(VOX_COL * ci + 1, VOX_COL * cj + 1) - 0.6;
      }
    }
    const o = this.ctx.origin.offset;
    // centre of the field = the middle sample (column cx·4 + 2)
    const cxAbs = VOX_COL * (c.cx * 4 + 2) + 1;
    const czAbs = VOX_COL * (c.cz * 4 + 2) + 1;
    try {
      const desc = RAPIER.ColliderDesc.heightfield(4, 4, H, { x: 16, y: 1, z: 16 }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
        .setTranslation(cxAbs - o.x, 0, czAbs - o.z)
        .setCollisionGroups(groups(G.WORLD))
        .setFriction(0.95);
      const col = world.createCollider(desc);
      this.ctx.physics.tag(col, { kind: 'ground', material: 'rock' });
      c.collider = col;
    } catch {
      c.collider = null;
    }
  }

  private dropCollider(c: PileCell): void {
    if (!c.collider) return;
    try {
      this.ctx.physics.removeCollider(c.collider);
    } catch {
      /* gone */
    }
    c.collider = null;
  }

  // ─────────────────────────────── misc ───────────────────────────────

  /** Remove everything (cubes clear, world clean-up). */
  clear(): void {
    for (let j = 0; j < FCAP; j++) if (this.fmode[j] !== 0) this.freeFlying(j);
    for (let i = 0; i < PMAX; i++) {
      if (this.pstate[i] !== 0) {
        this.pstate[i] = 0;
        this.mesh.setMatrixAt(FCAP + i, ZERO);
      }
      this.pkey[i] = -1;
      this.tw[i] = 0;
    }
    this.pAlive = 0;
    this.pHi = 0;
    this.animN = 0;
    for (const c of this.cells.values()) this.dropCollider(c);
    this.cells.clear();
    this.piles.clear();
    this.anchors.length = 0;
    this.flyHi = 0;
    this.flyN = 0;
    this.bodyN = 0;
    this.stats.tallest = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.ancSet = false;
  }

  /** The tallest pile (ABSOLUTE top centre) or null. */
  tallestPile(): { x: number; z: number; y: number; cubes: number } | null {
    let best: PileCol | null = null;
    for (const c of this.piles.values()) if (!best || c.stack.length > best.stack.length) best = c;
    if (!best) return null;
    return { x: VOX_COL * best.ci + 1, z: VOX_COL * best.cj + 1, y: best.base + VOX_COL * best.stack.length, cubes: best.stack.length };
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
  }
}
