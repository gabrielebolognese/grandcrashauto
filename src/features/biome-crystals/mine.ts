import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { libMaterial } from '../../core/materials';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { createCrystalMaterial } from '../../terrain/material';
import { pushPrism, soupGeometry, type PrismSoup } from '../../terrain/models/crystalPrism';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { between, mat, pushBox, pushCyl } from './geo';
import type { Pulses } from './pulses';
import type { ShardRain } from './shards';
import { SiteLattice, type CrystalSite, type SiteKind } from './sites';
import type { CrystalSound } from './sound';

/**
 * B13-b · crystal mines: a crystal-veined rock outcrop with twin timber portals, a steel headframe on top, a timber
 * loading gantry and a glowing ore heap at the far end. A rail loop runs out of one portal, 150 m across the plateau
 * (sleepers, trestles where the ground dips), round the far end and back into the other: six ore carts heaped with
 * glowing crystal roll round it for ever (wheel clacks). Within 350 m the visible carts are kinematic bodies: ram
 * one (≥ 6 m/s) and it DERAILS (a real body, tumbling, spilling its glowing ore as shards); a blast derails the carts
 * it reaches and pops the closest in a crystal burst. A blast at the portals = CAVE-IN: the portals collapse under
 * rubble, a geyser of crystal shards erupts from the mountain, the headframe topples (also a D01 destructible on its
 * own) and the line stops. Site lattice: one per 8 km cell where the crystal fields hold flat-ish ground (sites.ts).
 * Frame: root at the portal face (ABSOLUTE − origin, core shifts it), local +X = out of the mountain along the line.
 */

const L = 150; // straight length beyond the portals (m)
const RT = 8; // turn radius = half the track spacing
const XIN = -20; // the hidden turn inside the mountain
const DS = 2; // rail height samples (m of arc length)
const P = 2 * (L - XIN) + 2 * Math.PI * RT;
const CARTS = 6;

export const MINE_KIND: SiteKind = {
  kind: 'mine',
  cell: 8000,
  chance: 0.75,
  tries: 10,
  salt: 6300,
  judge(c, p) {
    const cs = Math.cos(c.yaw);
    const sn = Math.sin(c.yaw);
    let lo = Infinity;
    let hi = -Infinity;
    for (const x of [-30, 0, 30, 60, 90, 120, 150, 175]) {
      for (const z of [-11, 11]) {
        const h = p.ground(c.ax + x * cs + z * sn, c.az - x * sn + z * cs);
        if (!Number.isFinite(h)) return NaN;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    if (hi - lo > 18 || lo < 8) return NaN;
    if (p.crystal(c.ax + 170 * cs, c.az - 170 * sn) < 0.7) return NaN;
    c.ay = p.ground(c.ax, c.az);
    return -(hi - lo);
  },
};

interface Cart {
  s: number;
  body: RAPIER.RigidBody | null;
  derailed: boolean;
  gone: boolean;
  /** last clack (arc length) */
  ck: number;
}

interface LiveMine {
  site: CrystalSite;
  root: THREE.Group;
  meshes: THREE.Mesh[];
  rubble: THREE.Mesh;
  head: THREE.Group;
  headH: number;
  cartMesh: THREE.InstancedMesh;
  loadMesh: THREE.InstancedMesh;
  body: RAPIER.RigidBody | null;
  headCol: RAPIER.Collider | null;
  headDmg: DestructibleHandle | null;
  ys: Float32Array;
  carts: Cart[];
  dead: boolean;
  /** headframe topple: angle, rate, direction (root-local), state 0 standing / 1 falling / 2 down */
  hT: number;
  hW: number;
  hx: number;
  hz: number;
  hState: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Euler();
const _ax = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const PT = { x: 0, z: 0, hx: 1, hz: 0 };

/** The loop at arc length s (root-local x / z + unit heading), shared object. */
function pathAt(s: number): typeof PT {
  s = ((s % P) + P) % P;
  const S1 = L - XIN;
  const S2 = S1 + Math.PI * RT;
  const S3 = S2 + S1;
  if (s < S1) {
    PT.x = XIN + s;
    PT.z = -RT;
    PT.hx = 1;
    PT.hz = 0;
  } else if (s < S2) {
    const f = (s - S1) / RT;
    PT.x = L + RT * Math.sin(f);
    PT.z = -RT * Math.cos(f);
    PT.hx = Math.cos(f);
    PT.hz = Math.sin(f);
  } else if (s < S3) {
    PT.x = L - (s - S2);
    PT.z = RT;
    PT.hx = -1;
    PT.hz = 0;
  } else {
    const f = (s - S3) / RT;
    PT.x = XIN - RT * Math.sin(f);
    PT.z = RT * Math.cos(f);
    PT.hx = -Math.cos(f);
    PT.hz = -Math.sin(f);
  }
  return PT;
}

let cartGeo: THREE.BufferGeometry | null = null;
let loadGeo: THREE.BufferGeometry | null = null;
/** An ore cart (long axis +Z, wheels on y = 0): riveted steel hopper on a dark chassis. */
function cartGeometry(): THREE.BufferGeometry {
  if (cartGeo) return cartGeo;
  const o: PrismSoup = { pos: [], col: [] };
  pushBox(o, mat(_m, 0, 0.55, 0), 0.85, 0.18, 1.35, 0x2c2a30, 0x3a3840);
  pushBox(o, mat(_m, 0, 1.25, 0), 1.0, 0.55, 1.5, 0x8a4a2a, 0x6a3a22);
  pushBox(o, mat(_m, 0, 1.25, 1.52), 1.02, 0.6, 0.06, 0x5a5a66);
  pushBox(o, mat(_m, 0, 1.25, -1.52), 1.02, 0.6, 0.06, 0x5a5a66);
  pushBox(o, mat(_m, 0, 1.83, 0), 1.08, 0.06, 1.58, 0x6a6a76, 0x9a9aa6);
  for (const x of [-0.78, 0.78]) for (const z of [-0.95, 0.95]) pushCyl(o, mat(_m, x, 0.36, z, 0, Math.PI / 2), 0.36, 0.36, 0.16, 8, 0x1e1e24);
  cartGeo = soupGeometry(o);
  return cartGeo;
}
/** Its load: a heap of glowing crystals poking out of the hopper (crystal material). */
function loadGeometry(): THREE.BufferGeometry {
  if (loadGeo) return loadGeo;
  const o: PrismSoup = { pos: [], col: [] };
  const C = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0x7ad8ff, 0xff8ae8];
  let k = 0;
  for (const [x, z, ax, az, l] of [
    [0, 0, 0.1, 0.05, 1.3],
    [-0.5, 0.6, -0.4, 0.2, 0.9],
    [0.55, -0.55, 0.35, -0.3, 1.0],
    [0.4, 0.75, 0.3, 0.4, 0.7],
    [-0.5, -0.7, -0.3, -0.35, 0.8],
  ] as [number, number, number, number, number][]) {
    pushPrism(o, x, 1.5, z, ax, 1, az, l, 0.28, 6, 0x4a3a90, C[k % C.length], 0xffffff, 1.8, 0.85, k);
    k++;
  }
  loadGeo = soupGeometry(o);
  return loadGeo;
}

export class CrystalMines {
  readonly lattice: SiteLattice;
  readonly crystalMat: THREE.MeshStandardMaterial;
  private live = new Map<string, LiveMine>();
  private building = new Set<string>();
  private scanT = 0;
  private list: CrystalSite[] = [];
  private toDerail: { m: LiveMine; i: number; dx: number; dz: number; pop: boolean }[] = [];
  private toCave: LiveMine[] = [];
  private clackT = 0;
  stats = { live: 0, carts: 0, bodies: 0, derailed: 0, popped: 0, caveIns: 0 };

  constructor(private ctx: GameContext, private shards: ShardRain, private pulses: Pulses, private sound: CrystalSound) {
    this.lattice = new SiteLattice(ctx, MINE_KIND);
    this.crystalMat = createCrystalMaterial('crystals.mine');
  }

  get vc(): THREE.Material {
    return libMaterial('vc.flat', this.ctx);
  }

  update(dt: number, active: boolean): void {
    if (!active || !CFG.mine.on) {
      if (this.live.size) this.clearAll();
      return;
    }
    while (this.toCave.length) this.caveIn(this.toCave.pop()!);
    while (this.toDerail.length) {
      const d = this.toDerail.pop()!;
      this.derail(d.m, d.i, d.dx, d.dz, d.pop);
    }
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      this.scan(f.x + off.x, f.z + off.z);
    }
    this.clackT -= dt;
    let bodies = 0;
    for (const m of this.live.values()) bodies += this.step(m, dt, f);
    this.stats.bodies = bodies;
  }

  private scan(fx: number, fz: number): void {
    const R0 = CFG.mine.range;
    this.lattice.near(fx, fz, R0, this.list);
    for (const s of this.list) {
      if (len2(s.ax - fx, s.az - fz) > R0 || this.live.has(s.key) || this.building.has(s.key)) continue;
      this.building.add(s.key);
      const job = this.build(s);
      this.ctx.tasks.enqueue('crystals.mine.build', () => {
        try {
          const r = job.next();
          if (!r.done) return false;
        } catch (err) {
          reportError('[crystals] mine build failed', err);
        }
        this.building.delete(s.key);
        return true;
      });
    }
    for (const m of [...this.live.values()]) if (len2(m.site.ax - fx, m.site.az - fz) > R0 + 1000) this.drop(m);
    this.stats.live = this.live.size;
  }

  /** root-local → ABSOLUTE */
  private abs(s: CrystalSite, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    out.x = s.ax + x * c + z * sn;
    out.z = s.az - x * sn + z * c;
    return out;
  }

  // ─────────────────────────────── build (sliced) ───────────────────────────────

  private *build(s: CrystalSite): Generator<void, void, void> {
    const ctx = this.ctx;
    const A = { x: 0, z: 0 };
    const ground = (x: number, z: number) => {
      this.abs(s, x, z, A);
      return groundAbs(A.x, A.z);
    };
    // rail heights along the loop: ground, smoothed over ±12 m, never below the ground; level inside the mountain
    const n = Math.ceil(P / DS);
    const raw = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const p = pathAt(k * DS);
      raw[k] = p.x < 2 ? s.ay : ground(p.x, p.z);
      if (k % 24 === 23) yield;
    }
    const ys = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      let a = 0;
      for (let d = -6; d <= 6; d++) a += raw[(k + d + n) % n];
      ys[k] = Math.max(a / 13, raw[k] + 0.1) + 0.35;
    }
    yield;
    // ── static: rails, sleepers, trestles, the outcrop, portals, gantry, shed ──
    const o: PrismSoup = { pos: [], col: [] };
    const RAIL = 0x6a6a74;
    const WOOD = 0x6a4a32;
    for (let k = 0; k < n; k++) {
      const p = pathAt(k * DS);
      if (p.x < -0.5) continue;
      const x = p.x;
      const z = p.z;
      const y = ys[k];
      const yaw = Math.atan2(p.hx, p.hz);
      const y2 = ys[(k + 1) % n];
      const pitch = Math.atan2(y2 - y, DS);
      _e.set(-pitch, yaw, 0, 'YXZ');
      _m.compose(_p.set(x, y, z), _q.setFromEuler(_e), _s.set(1, 1, 1));
      // two rails (local ±0.75 across) + a sleeper
      for (const sx of [-0.75, 0.75]) pushBox(o, _m2.copy(_m).multiply(mat(new THREE.Matrix4(), sx, 0.1, DS / 2, 0)), 0.07, 0.08, DS / 2 + 0.05, RAIL, 0xa8a8b4);
      pushBox(o, _m2.copy(_m).multiply(mat(new THREE.Matrix4(), 0, -0.06, 0.5, 0)), 1.25, 0.08, 0.16, WOOD);
      // trestle where the rails ride high over a dip
      const gy = raw[k];
      if (k % 3 === 0 && y - gy > 1.4) {
        for (const sx of [-1.1, 1.1]) {
          const lx = x + Math.cos(yaw) * sx;
          const lz = z - Math.sin(yaw) * sx;
          const b = between(_m2, lx, gy - 0.5, lz, lx, y - 0.1, lz);
          pushBox(o, b.m.multiply(mat(new THREE.Matrix4(), 0, b.len / 2, 0)), 0.16, b.len / 2, 0.16, WOOD);
        }
        pushBox(o, _m2.copy(_m).multiply(mat(new THREE.Matrix4(), 0, -0.4, 0, 0)), 1.3, 0.12, 0.14, WOOD);
      }
      if (k % 40 === 39) yield;
    }
    const ay = s.ay;
    // the outcrop: pale banded bedrock blocks around the portals
    const ROCK = 0xc8c4d4;
    const ROCK2 = 0xb4aecc;
    pushBox(o, mat(_m, -16, ay + 6, 0), 16, 14, 24, ROCK, 0xe6e2ec);
    pushBox(o, mat(_m, -24, ay + 22, -6, 0.3, 0.12), 12, 6, 14, ROCK2, 0xdcd8e8);
    pushBox(o, mat(_m, -20, ay + 18, 14, -0.4, -0.1, 0.08), 10, 7, 9, ROCK, 0xe6e2ec);
    pushBox(o, mat(_m, -10, ay + 3, -22, 0.5), 9, 9, 8, ROCK2);
    pushBox(o, mat(_m, -12, ay + 2, 23, -0.6), 8, 8, 7, ROCK2);
    // twin portals: a black mouth in a timber frame
    for (const z of [-RT, RT]) {
      pushBox(o, mat(_m, 0.12, ay + 2.4, z), 0.15, 2.5, 2.1, 0x0c0a12);
      for (const sz of [-2.3, 2.3]) pushBox(o, mat(_m, 0.5, ay + 2.5, z + sz), 0.3, 2.7, 0.25, WOOD);
      pushBox(o, mat(_m, 0.5, ay + 5.35, z), 0.4, 0.3, 2.8, WOOD, 0x7a5a40);
    }
    // a sign board over the portals
    pushBox(o, mat(_m, 0.7, ay + 7.4, 0), 0.12, 1.1, 6.5, 0x2a3a5a, 0x3a4a6a);
    // the loading gantry over both tracks near the far end + its chute hopper
    const gx = L - 34;
    const gk = Math.round((gx - XIN) / DS);
    const gy = Math.max(ys[gk] ?? ay, ys[Math.round((L - XIN + Math.PI * RT + (L - gx)) / DS) % n] ?? ay);
    for (const z of [-RT - 3.4, 0, RT + 3.4]) for (const dx of [-3, 3]) pushBox(o, mat(_m, gx + dx, gy + 3.8, z), 0.25, 4.2, 0.25, WOOD);
    pushBox(o, mat(_m, gx, gy + 8.2, 0), 3.6, 0.35, RT + 4, WOOD, 0x7a5a40);
    for (const z of [-RT, RT]) pushBox(o, mat(_m, gx, gy + 9.8, z), 2.4, 1.6, 2.4, 0x5a5a66, 0x7a7a86);
    // the shed + a lamp mast by the portals
    const shedY = ground(14, -22);
    pushBox(o, mat(_m, 14, shedY + 2, -22), 5, 2.4, 3.5, 0xe8e2d6, 0xf4f0e8);
    pushBox(o, mat(_m, 14, shedY + 4.7, -22, 0, 0, 0.18), 5.6, 0.25, 2.2, 0x3aa8b8);
    pushBox(o, mat(_m, 14, shedY + 4.7, -22, 0, 0, -0.18), 5.6, 0.25, 2.2, 0x2a8a9a);
    pushCyl(o, mat(_m, 8, ay, 13), 0.18, 0.14, 11, 6, 0x4a4a54);
    yield;
    const stat = new THREE.Mesh(soupGeometry(o), this.vc);
    stat.castShadow = true;
    stat.receiveShadow = true;
    // ── crystals: veins on the outcrop, framing the portals, the ore heap ──
    const c: PrismSoup = { pos: [], col: [] };
    const CC = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0x7ad8ff, 0xff6ade];
    let k = 0;
    const seedR = (i: number) => {
      const x = Math.sin(s.seed * 0.001 + i * 12.9898) * 43758.5453;
      return x - Math.floor(x);
    };
    for (let i = 0; i < 16; i++) {
      const x = -30 + seedR(i) * 26;
      const z = -20 + seedR(i + 40) * 40;
      const top = ay + 18 + seedR(i + 80) * 6;
      pushPrism(c, x, top - 3, z, (seedR(i + 120) - 0.5) * 0.8, 1, (seedR(i + 160) - 0.5) * 0.8, 4 + seedR(i + 200) * 9, 0.9 + seedR(i + 240) * 1.6, 6, 0x4a3a90, CC[k++ % CC.length], 0xffffff, 2, 0.88, i);
    }
    for (const z of [-RT, RT]) for (const sz of [-1, 1]) pushPrism(c, 0.6, ay + 0.5, z + sz * 3.1, 0.25, 1, sz * 0.45, 4.6, 0.55, 6, 0x4a3a90, CC[k++ % CC.length], 0xffffff, 2, 0.85, sz);
    const hx = L + 24;
    const hy = ground(hx, 0);
    for (let i = 0; i < 14; i++) {
      const a = seedR(i + 300) * Math.PI * 2;
      const r = seedR(i + 340) * 6;
      pushPrism(c, hx + Math.cos(a) * r, hy - 0.5, Math.sin(a) * r, Math.cos(a) * 0.6, 1, Math.sin(a) * 0.6, 2 + (6 - r) * 0.9, 0.7 + seedR(i + 380), 6, 0x4a3a90, CC[k++ % CC.length], 0xffffff, 2, 0.85, i);
    }
    const crys = new THREE.Mesh(soupGeometry(c), this.crystalMat);
    crys.castShadow = true;
    // ── rubble (hidden until a cave-in) ──
    const rb: PrismSoup = { pos: [], col: [] };
    for (let i = 0; i < 12; i++) {
      const z = (i % 2 ? RT : -RT) + (seedR(i + 500) - 0.5) * 5;
      pushBox(rb, mat(_m, 1 + seedR(i + 520) * 4, ay + 0.6 + seedR(i + 540) * 2.6, z, seedR(i + 560) * 3, seedR(i + 580) * 0.6, seedR(i + 600) * 0.5), 1 + seedR(i + 620) * 1.6, 0.8 + seedR(i + 640), 1 + seedR(i + 660) * 1.4, i % 3 ? ROCK2 : ROCK, 0xe6e2ec);
    }
    const rubble = new THREE.Mesh(soupGeometry(rb), this.vc);
    rubble.visible = false;
    rubble.castShadow = true;
    yield;
    // ── the headframe (its own group: it topples) ──
    const H = 26;
    const hf: PrismSoup = { pos: [], col: [] };
    const STEEL = 0x8a2a2a;
    for (const lx of [-2.5, 2.5]) for (const lz of [-2.5, 2.5]) {
      const b = between(_m2, lx, 0, lz, lx * 0.45, H, lz * 0.45);
      pushBox(hf, b.m.multiply(mat(new THREE.Matrix4(), 0, b.len / 2, 0)), 0.22, b.len / 2, 0.22, STEEL, 0xaa3a3a);
    }
    for (let j = 1; j <= 4; j++) {
      const y = (j / 5) * H;
      const w = 2.5 - (2.5 - 1.1) * (y / H);
      pushBox(hf, mat(_m, 0, y, w), w, 0.12, 0.12, STEEL);
      pushBox(hf, mat(_m, 0, y, -w), w, 0.12, 0.12, STEEL);
      pushBox(hf, mat(_m, w, y, 0), 0.12, 0.12, w, STEEL);
      pushBox(hf, mat(_m, -w, y, 0), 0.12, 0.12, w, STEEL);
    }
    pushBox(hf, mat(_m, 0, H + 0.3, 0), 1.6, 0.3, 1.6, 0x5a5a66);
    pushCyl(hf, mat(_m, -0.4, H + 2.6, 0, 0, Math.PI / 2), 2.2, 2.2, 0.3, 14, 0x3a3a44);
    pushCyl(hf, mat(_m, 0.4, H + 2.6, 0, 0, Math.PI / 2), 2.2, 2.2, 0.3, 14, 0x3a3a44);
    pushBox(hf, mat(_m, 0, H + 1.4, 0), 0.2, 1.3, 0.2, 0x3a3a44);
    const headMesh = new THREE.Mesh(soupGeometry(hf), this.vc);
    headMesh.castShadow = true;
    const head = new THREE.Group();
    head.position.set(-14, ay + 20, 0);
    head.add(headMesh);
    // ── carts ──
    const cartMesh = new THREE.InstancedMesh(cartGeometry(), this.vc, CARTS);
    const loadMesh = new THREE.InstancedMesh(loadGeometry(), this.crystalMat, CARTS);
    for (const im of [cartMesh, loadMesh]) {
      im.frustumCulled = false;
      im.castShadow = true;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    yield;
    // ── assemble ──
    const off = ctx.origin.offset;
    const root = new THREE.Group();
    root.name = `crystals.mine.${s.key}`;
    root.userData.owner = 'crystals';
    root.position.set(s.ax - off.x, 0, s.az - off.z);
    root.rotation.y = s.yaw;
    root.add(stat, crys, rubble, head, cartMesh, loadMesh);
    root.traverse((q) => (q.userData.owner = 'crystals'));
    const carts: Cart[] = [];
    for (let i = 0; i < CARTS; i++) carts.push({ s: (i / CARTS) * P, body: null, derailed: false, gone: false, ck: 0 });
    const m: LiveMine = { site: s, root, meshes: [stat, crys, rubble, headMesh], rubble, head, headH: H, cartMesh, loadMesh, body: null, headCol: null, headDmg: null, ys, carts, dead: false, hT: 0, hW: 0, hx: 1, hz: 0, hState: 0 };
    ctx.engine.scene.add(root);
    root.updateMatrixWorld(true);
    this.live.set(s.key, m);
    try {
      this.buildBody(m, ground(hx, 0));
    } catch (err) {
      reportError('[crystals] mine colliders failed', err);
    }
    this.stats.live = this.live.size;
  }

  private buildBody(m: LiveMine, heapY: number): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const root = m.root;
    const ay = m.site.ay;
    _q.setFromAxisAngle(UP, m.site.yaw);
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(root.position.x, 0, root.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    m.body = body;
    const tag = { kind: 'building' as const, material: 'rock' as const, data: { crystalMine: m.site.key } };
    const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number) => {
      const c = w.createCollider(R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(c, tag);
      return c;
    };
    box(-16, ay + 6, 0, 16, 14, 24);
    box(L + 24, heapY + 2, 0, 5, 3, 5);
    const shedY = groundAbs(...this.absXZ(m.site, 14, -22));
    box(14, shedY + 2.4, -22, 5, 2.4, 3.5);
    m.headCol = box(m.head.position.x, m.head.position.y + m.headH / 2, 0, 2.4, m.headH / 2, 2.4);
    const dmg = ctx.damage;
    if (dmg) {
      const c = Math.cos(m.site.yaw);
      const s = Math.sin(m.site.yaw);
      const hx = m.head.position.x;
      _p.set(root.position.x + hx * c, m.head.position.y + m.headH / 2, root.position.z - hx * s);
      m.headDmg = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: _p,
        half: new THREE.Vector3(2.6, m.headH / 2, 2.6),
        yaw: m.site.yaw,
        hp: CFG.mine.headHp,
        height: m.headH,
        colliders: [m.headCol.handle],
        onHit: () => {},
        onDestroyed: (_h, hit) => {
          // fall away from the blow (root-local)
          let dx = 1;
          let dz = 0.3;
          if (hit) {
            const wx = hit.point.x - root.position.x;
            const wz = hit.point.z - root.position.z;
            const lx = wx * c - wz * s - hx;
            const lz = wx * s + wz * c;
            const d = len2(lx, lz);
            if (d > 0.5) {
              dx = -lx / d;
              dz = -lz / d;
            }
          }
          this.topple(m, dx, dz);
        },
      });
    }
    for (const cart of m.carts) cart.body = null;
  }

  private absXZ(s: CrystalSite, x: number, z: number): [number, number] {
    const A = this.abs(s, x, z, { x: 0, z: 0 });
    return [A.x, A.z];
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** Rail height at arc length s (lerp of the samples). */
  private railY(m: LiveMine, s: number): number {
    const n = m.ys.length;
    const u = ((((s % P) + P) % P) / DS);
    const k = Math.floor(u);
    const f = u - k;
    return m.ys[k % n] + (m.ys[(k + 1) % n] - m.ys[k % n]) * f;
  }

  /** Cart pose at s → root-local matrix (also leaves the root-local position in _p and the quaternion in _q). */
  private cartPose(m: LiveMine, s: number): THREE.Matrix4 {
    const p = pathAt(s);
    const y = this.railY(m, s);
    const y2 = this.railY(m, s + 1.5);
    const y0 = this.railY(m, s - 1.5);
    _e.set(-Math.atan2(y2 - y0, 3), Math.atan2(p.hx, p.hz), 0, 'YXZ');
    _q.setFromEuler(_e);
    return _m.compose(_p.set(p.x, y + 0.2, p.z), _q, _s.set(1, 1, 1));
  }

  private step(m: LiveMine, dt: number, f: THREE.Vector3): number {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const root = m.root;
    const c = Math.cos(m.site.yaw);
    const sn = Math.sin(m.site.yaw);
    const fx = f.x - root.position.x;
    const fz = f.z - root.position.z;
    const near = len2(fx, fz) < CFG.mine.bodies;
    const speed = m.dead ? 0 : CFG.mine.speed;
    const cam = ctx.engine.camera.position;
    let bodies = 0;
    let dirty = false;
    for (let i = 0; i < m.carts.length; i++) {
      const cart = m.carts[i];
      if (cart.gone) continue;
      if (cart.derailed) {
        const b = cart.body;
        if (!b || !w.bodies.contains(b.handle)) {
          cart.gone = true;
          cart.body = null;
          m.cartMesh.setMatrixAt(i, ZERO);
          m.loadMesh.setMatrixAt(i, ZERO);
          dirty = true;
          continue;
        }
        bodies++;
        const t = b.translation(_t as RAPIER.Vector);
        const r = b.rotation(_r as RAPIER.Rotation);
        _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(1, 1, 1));
        _m2.copy(root.matrixWorld).invert().multiply(_m);
        m.cartMesh.setMatrixAt(i, _m2);
        dirty = true;
        continue;
      }
      cart.s = (cart.s + speed * dt) % P;
      const pose = this.cartPose(m, cart.s);
      const hidden = _p.x < -1;
      if (hidden) {
        m.cartMesh.setMatrixAt(i, ZERO);
        m.loadMesh.setMatrixAt(i, ZERO);
      } else {
        m.cartMesh.setMatrixAt(i, pose);
        m.loadMesh.setMatrixAt(i, pose);
      }
      dirty = true;
      // a kinematic body while visible and near
      const want = near && !hidden;
      if (want && !cart.body) this.cartBody(m, i);
      else if (!want && cart.body) this.dropCartBody(cart);
      if (cart.body) {
        bodies++;
        // root-local → LOCAL world
        const lx = _p.x;
        const lz = _p.z;
        _t.x = root.position.x + lx * c + lz * sn;
        _t.y = _p.y;
        _t.z = root.position.z - lx * sn + lz * c;
        _q2.setFromAxisAngle(UP, m.site.yaw).multiply(_q);
        cart.body.setNextKinematicTranslation(_t);
        cart.body.setNextKinematicRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w });
      }
      // wheel clacks over the rail joints (near the camera, rate limited)
      if (!hidden && speed > 0 && Math.floor(cart.s / 6) !== cart.ck) {
        cart.ck = Math.floor(cart.s / 6);
        if (this.clackT <= 0) {
          const d = len2(root.position.x + _p.x * c + _p.z * sn - cam.x, root.position.z - _p.x * sn + _p.z * c - cam.z);
          if (d < 90) {
            this.sound.clack(d);
            this.clackT = 0.12;
          }
        }
      }
    }
    if (dirty) {
      m.cartMesh.instanceMatrix.needsUpdate = true;
      m.loadMesh.instanceMatrix.needsUpdate = true;
    }
    if (m.hState === 1) this.stepTopple(m, dt);
    return bodies;
  }

  private cartBody(m: LiveMine, i: number): void {
    const w = this.ctx.physics.world;
    try {
      const b = w.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(m.root.position.x, m.site.ay, m.root.position.z));
      const col = w.createCollider(R.ColliderDesc.cuboid(1.05, 0.95, 1.55).setTranslation(0, 1.05, 0).setMass(900).setFriction(0.6).setCollisionGroups(groups(G.PROP, G.ALL)), b);
      this.ctx.physics.tag(col, { kind: 'prop', material: 'metal', data: { mineCart: i, mine: m.site.key } });
      m.carts[i].body = b;
    } catch (err) {
      reportError('[crystals] cart body failed', err);
    }
  }

  private dropCartBody(cart: Cart): void {
    const b = cart.body;
    cart.body = null;
    if (!b) return;
    try {
      this.ctx.physicsBudget?.untrack(b);
      if (this.ctx.physics.world.bodies.contains(b.handle)) this.ctx.physics.world.removeRigidBody(b);
    } catch {
      /* gone */
    }
  }

  /** Queue: a cart hit by the player (impact event) at `speed` m/s. */
  hitCart(key: string, i: number, speed: number): void {
    const m = this.live.get(key);
    if (!m || speed < CFG.mine.derailSpeed) return;
    const cart = m.carts[i];
    if (!cart || cart.derailed || cart.gone || !cart.body) return;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const t = cart.body.translation(_t as RAPIER.Vector);
    const d = len2(t.x - f.x, t.z - f.z) || 1;
    this.toDerail.push({ m, i, dx: (t.x - f.x) / d, dz: (t.z - f.z) / d, pop: speed > CFG.mine.popSpeed });
  }

  /** A blast at a LOCAL point: carts it reaches derail (the closest pop), a blast at the portals caves the mine in. */
  blastAt(p: THREE.Vector3, radius: number): void {
    for (const m of this.live.values()) {
      const root = m.root;
      const c = Math.cos(m.site.yaw);
      const sn = Math.sin(m.site.yaw);
      const wx = p.x - root.position.x;
      const wz = p.z - root.position.z;
      const lx = wx * c - wz * sn;
      const lz = wx * sn + wz * c;
      if (!m.dead && lx < 10 + radius * 0.4 && lx > -8 && Math.abs(lz) < RT + 6 + radius * 0.4 && Math.abs(p.y - m.site.ay) < 14 && radius >= 3) this.toCave.push(m);
      for (let i = 0; i < m.carts.length; i++) {
        const cart = m.carts[i];
        if (cart.derailed || cart.gone || !cart.body) continue;
        const t = cart.body.translation(_t as RAPIER.Vector);
        const d = Math.sqrt((t.x - p.x) ** 2 + (t.y - p.y) ** 2 + (t.z - p.z) ** 2);
        if (d > radius + 3) continue;
        const k = d || 1;
        this.toDerail.push({ m, i, dx: (t.x - p.x) / k, dz: (t.z - p.z) / k, pop: d < radius * 0.5 });
      }
    }
  }

  private seg: number[] = [];
  private derail(m: LiveMine, i: number, dx: number, dz: number, pop: boolean): void {
    const cart = m.carts[i];
    const b = cart.body;
    if (!b || cart.derailed || cart.gone) return;
    const w = this.ctx.physics.world;
    if (!w.bodies.contains(b.handle)) return;
    const t = b.translation(_t as RAPIER.Vector);
    const x = t.x;
    const y = t.y;
    const z = t.z;
    // the ore spills (glowing shards out of the hopper)
    const seg = this.seg;
    seg.length = 0;
    seg.push(x, y + 1.5, z, x + dx * 0.5, y + 2.4, z + dz * 0.5, 1.2);
    this.shards.burst(seg, pop ? 120 : 45, dx, dz, pop, 0);
    m.loadMesh.setMatrixAt(i, ZERO);
    m.loadMesh.instanceMatrix.needsUpdate = true;
    const cam = this.ctx.engine.camera.position;
    const dist = len2(x - cam.x, z - cam.z);
    if (pop) {
      // the crystal ore goes up: the cart is gone in a flash of shards
      this.dropCartBody(cart);
      cart.derailed = true;
      cart.gone = true;
      m.cartMesh.setMatrixAt(i, ZERO);
      m.cartMesh.instanceMatrix.needsUpdate = true;
      _p.set(x, y + 1, z);
      this.ctx.fx.flash?.(x, y + 2, z, 2.5, 0.4, 120);
      this.ctx.fx.glassShards(_p, 16);
      this.ctx.damage?.debris.burst(_p, { count: 12, size: 0.8, look: 'metal', speed: 16 });
      try {
        this.ctx.damage?.apply({ position: _p, radius: 7, impulse: 9000, kind: 'explosion', damage: 260, source: 'crystals.cart' });
      } catch (err) {
        reportError('[crystals] cart pop failed', err);
      }
      this.sound.shatter(dist, 0.35);
      this.pulses.ring(x, z, 50, 1, 0x5ff0ff, 2, 10);
      this.stats.popped++;
      return;
    }
    try {
      b.setBodyType(R.RigidBodyType.Dynamic, true);
      b.applyImpulse({ x: dx * 900 * 7, y: 900 * 4, z: dz * 900 * 7 }, true);
      b.setAngvel({ x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 4 }, true);
      this.ctx.physicsBudget?.track(b, { owner: 'crystals', priority: 2, onRemove: () => {
        cart.body = null;
      } });
    } catch (err) {
      reportError('[crystals] derail failed', err);
    }
    cart.derailed = true;
    this.sound.crack(dist);
    this.sound.clack(dist);
    this.stats.derailed++;
  }

  // ─────────────────────────────── cave-in + headframe ───────────────────────────────

  caveIn(m: LiveMine): void {
    if (m.dead) return;
    m.dead = true;
    m.rubble.visible = true;
    this.stats.caveIns++;
    const root = m.root;
    const c = Math.cos(m.site.yaw);
    const sn = Math.sin(m.site.yaw);
    const ay = m.site.ay;
    const L2W = (lx: number, lz: number, out: THREE.Vector3, y: number) => out.set(root.position.x + lx * c + lz * sn, y, root.position.z - lx * sn + lz * c);
    // a geyser of crystal out of the mountain above the portals
    const seg = this.seg;
    seg.length = 0;
    for (const z of [-RT, RT]) {
      L2W(-2, z, _v, ay + 4);
      L2W(-6, z * 0.6, _p, ay + 30);
      seg.push(_v.x, _v.y, _v.z, _p.x, _p.y, _p.z, 3);
    }
    this.shards.burst(seg, 380, c, -sn, true, 4);
    L2W(2, 0, _p, ay + 3);
    this.ctx.fx.dust(_p, 4, 0xe8e4f4);
    this.ctx.fx.flash?.(_p.x, ay + 12, _p.z, 4, 0.5, 260);
    try {
      this.ctx.damage?.apply({ position: _p, radius: 16, impulse: 16000, kind: 'explosion', damage: 400, source: 'crystals.mine' });
    } catch (err) {
      reportError('[crystals] cave-in blast failed', err);
    }
    const cam = this.ctx.engine.camera.position;
    const d = len2(_p.x - cam.x, _p.z - cam.z);
    this.sound.shatter(d, 1);
    if (d < 800) this.ctx.cameraRig.shake(Math.min(0.8, 0.8 * (1 - d / 800)), 1.2);
    this.pulses.ring(_p.x, _p.z, 90, 1.8, 0xff4fd8, 2.4, 16);
    this.ctx.game.slowMo(0.5, 1.2);
    this.ctx.events.emit('toast', { text: '⛏️💎 CAVE-IN', ms: 2000 });
    // the headframe goes over the edge, away from the portals
    if (m.hState === 0) this.topple(m, -1, (Math.random() - 0.5) * 0.6);
    // the carts out in the open roll to a stop (speed 0); a blast near them derails them on its own
  }

  private topple(m: LiveMine, dx: number, dz: number): void {
    if (m.hState !== 0) return;
    const d = len2(dx, dz) || 1;
    m.hx = dx / d;
    m.hz = dz / d;
    m.hState = 1;
    m.hT = 0.03;
    m.hW = 0.05;
    if (m.headDmg) {
      try {
        m.headDmg.unregister();
      } catch {
        /* gone */
      }
      m.headDmg = null;
    }
    const w = this.ctx.physics.world;
    if (m.headCol) {
      try {
        if (w.colliders.contains(m.headCol.handle)) w.removeCollider(m.headCol, true);
      } catch {
        /* gone */
      }
      m.headCol = null;
    }
    const cam = this.ctx.engine.camera.position;
    this.sound.crack(len2(m.root.position.x - cam.x, m.root.position.z - cam.z));
  }

  private stepTopple(m: LiveMine, dt: number): void {
    // θ'' = 3g / 2H · sin θ (a rod tipping about its foot)
    m.hW += ((3 * 9.81) / (2 * m.headH)) * Math.sin(m.hT) * dt;
    m.hT += m.hW * dt;
    const end = 1.32;
    if (m.hT >= end) {
      m.hT = end;
      m.hState = 2;
      // the crown hits the ground: crush + dust
      const root = m.root;
      const c = Math.cos(m.site.yaw);
      const sn = Math.sin(m.site.yaw);
      const lx = m.head.position.x + m.hx * m.headH * Math.sin(end);
      const lz = m.hz * m.headH * Math.sin(end);
      _p.set(root.position.x + lx * c + lz * sn, m.head.position.y + m.headH * Math.cos(end), root.position.z - lx * sn + lz * c);
      try {
        this.ctx.damage?.apply({ position: _p, radius: 9, impulse: 9000, kind: 'crush', damage: 500, source: 'crystals.mine' });
      } catch (err) {
        reportError('[crystals] headframe crush failed', err);
      }
      this.ctx.fx.dust(_p, 2.6, 0xd8d0c4);
      this.ctx.damage?.debris.burst(_p, { count: 10, size: 1, look: 'metal', speed: 10 });
      const cam = this.ctx.engine.camera.position;
      const d = len2(_p.x - cam.x, _p.z - cam.z);
      this.sound.crack(d);
      if (d < 500) this.ctx.cameraRig.shake(0.4 * (1 - d / 500), 0.6);
    }
    // rotate about the horizontal axis perpendicular to the fall direction (root-local)
    _ax.set(m.hz, 0, -m.hx);
    m.head.quaternion.setFromAxisAngle(_ax, m.hT);
  }

  // ─────────────────────────────── api ───────────────────────────────

  nearestLive(fx: number, fz: number): LiveMine | null {
    let best: LiveMine | null = null;
    let bd = Infinity;
    for (const m of this.live.values()) {
      const d = len2(m.site.ax - fx, m.site.az - fz);
      if (d < bd) {
        bd = d;
        best = m;
      }
    }
    return best;
  }

  /** A viewpoint: 70 m out beside the line, looking back at the portals (ABSOLUTE + heading vector). */
  viewOf(s: CrystalSite): { x: number; z: number; dx: number; dz: number } {
    const A = this.abs(s, 70, -26, { x: 0, z: 0 });
    const B = this.abs(s, 0, 0, { x: 0, z: 0 });
    return { x: A.x, z: A.z, dx: B.x - A.x, dz: B.z - A.z };
  }

  /** Commands: derail every visible cart near you / cave the mine in. */
  derailAll(m: LiveMine): number {
    let n = 0;
    const c = Math.cos(m.site.yaw);
    const sn = Math.sin(m.site.yaw);
    for (let i = 0; i < m.carts.length; i++) {
      const cart = m.carts[i];
      if (cart.derailed || cart.gone) continue;
      if (!cart.body) this.cartBody(m, i);
      const b = cart.body;
      if (!b) continue;
      // put it where it is drawn right now (it may have been parked at the root)
      this.cartPose(m, cart.s);
      if (_p.x < -1) {
        this.dropCartBody(cart);
        continue;
      }
      const p = pathAt(cart.s);
      b.setTranslation({ x: m.root.position.x + _p.x * c + _p.z * sn, y: _p.y, z: m.root.position.z - _p.x * sn + _p.z * c }, true);
      // sideways off the rails
      const side = i % 2 ? 1 : -1;
      const lx = -p.hz * side;
      const lz = p.hx * side;
      this.toDerail.push({ m, i, dx: lx * c + lz * sn, dz: -lx * sn + lz * c, pop: false });
      n++;
    }
    return n;
  }

  private drop(m: LiveMine): void {
    for (const cart of m.carts) this.dropCartBody(cart);
    if (m.headDmg) {
      try {
        m.headDmg.unregister();
      } catch {
        /* gone */
      }
      m.headDmg = null;
    }
    if (m.body) {
      try {
        this.ctx.physics.world.removeRigidBody(m.body);
      } catch {
        /* gone */
      }
      m.body = null;
    }
    m.root.removeFromParent();
    for (const q of m.meshes) q.geometry.dispose();
    m.cartMesh.dispose();
    m.loadMesh.dispose();
    this.live.delete(m.site.key);
    this.stats.live = this.live.size;
  }

  restore(): void {
    for (const m of [...this.live.values()]) this.drop(m);
    this.scanT = 0;
  }

  private clearAll(): void {
    for (const m of [...this.live.values()]) this.drop(m);
  }

  dispose(): void {
    this.clearAll();
    this.ctx.tasks.cancel('crystals.mine.build');
    this.lattice.dispose();
    this.crystalMat.dispose();
    cartGeo?.dispose();
    loadGeo?.dispose();
    cartGeo = null;
    loadGeo = null;
  }
}

const GINFO = newInfo();
/** Natural ground (ABSOLUTE). */
function groundAbs(ax: number, az: number): number {
  return sampleTerrain(ax, az, GINFO);
}
