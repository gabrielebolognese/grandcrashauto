import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { ANIMALS, birdBudget } from './config';
import {
  BIRD_GLSL_BEGIN, BIRD_GLSL_HEAD, BIRD_GLSL_POSE, HEAD_DT, KIND_GOOSE, KIND_GULL, KIND_PIGEON, KIND_STARLING, MAXF,
  airness, bRnd, birdId, birdPos, fallXZ, landTime, newFlockParams,
} from './birdMath';
import { BirdSound } from './sound';
import type { BirdKindName, FlockInfo, FlockSpawn } from './types';
import { addUpdateRange } from '../../core/nogc';

/**
 * C05 · Birds. Every bird of every flock is ONE instanced draw (InstancedBufferGeometry, 18 triangles a bird): the
 * vertex shader flies them (birdMath.ts: murmurations, circling gulls / pigeons, goose V's, ground flocks pecking and
 * taking off, scatter bursts), the CPU only moves flock centres and writes 8 vec4 uniforms per flock. A knocked bird
 * (blast, F02 shockwave, a plane / car / hero through the flock) gets its fall written into its instance attributes
 * once (start ABSOLUTE x/z + time, velocity, landing time): the shader tumbles it down a ballistic arc with drag, it
 * lies on the ground with its wings spread, then fades. Bird strike: a plane swallowing birds rolls 35 % per engine.
 */

const CAP = 2400;
const TAU = Math.PI * 2;

interface KindDef {
  kind: number;
  size: number;
  R: number;
  alt: number;
  count: number;
  ground: boolean;
  airUp: number;
}

export const BIRD_KIND: Record<BirdKindName, KindDef> = {
  starling: { kind: KIND_STARLING, size: 0.4, R: 55, alt: 90, count: 800, ground: false, airUp: 0 },
  gull: { kind: KIND_GULL, size: 1.3, R: 40, alt: 38, count: 24, ground: false, airUp: 16 },
  goose: { kind: KIND_GOOSE, size: 1.7, R: 0, alt: 120, count: 21, ground: false, airUp: 0 },
  pigeon: { kind: KIND_PIGEON, size: 0.62, R: 7, alt: 14, count: 30, ground: true, airUp: 13 },
};
const KIND_NAMES: BirdKindName[] = ['starling', 'gull', 'goose', 'pigeon'];

/** Body / wing / wing tip / head / beak colours per kind (sRGB). */
const PALETTE: number[][] = [
  [0x2b2833, 0x1f1d26, 0x121117, 0x3a3242, 0xd8b44a], // starling: oily black, purple sheen
  [0xf6f6f2, 0xb8c0ca, 0x1b1b20, 0xffffff, 0xe8b830], // gull: white, grey mantle, black tips
  [0x8e7d68, 0x6f6352, 0x3b342c, 0x1d1b19, 0x2b2723], // goose: grey-brown, black neck
  [0x8a90a2, 0x9ba2b2, 0x40444f, 0x6d7a96, 0xcfa07a], // pigeon: blue-grey, dark bars
];

type FlockState = 'air' | 'ground' | 'landing';

export class Flock {
  readonly p = newFlockParams();
  id = 0;
  ui = 0;
  kind: BirdKindName = 'starling';
  count = 0;
  alive = 0;
  ambient: string | null = null;
  canLand = false;
  state: FlockState = 'air';
  rb = 60;
  /** Vertical half-extent of the flight pattern around the centre (sweep gate). */
  vb = 40;
  airAlt = 90;
  airUp = 0;
  readonly home = new THREE.Vector3();
  readonly target = new THREE.Vector3();
  retarget = 0;
  lastBurst = -100;
  quietT = 0;
  age = 0;
  leaving = false;
  leaveX = 0;
  leaveZ = 0;
  /** Bird time after which every knocked bird has faded (flock can go when nobody is alive). */
  corpsesUntil = 0;
  gridT = -100;
  gcx = 0;
  gcz = 0;
  gx0 = 0;
  gz0 = 0;
  gstep = 1;
  readonly grid = new Float32Array(25);
  groundT = 0;
  cryT = 3;
}

/** One mover that can scatter / hit birds this frame (player, sky planes). */
interface Mover {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  vx: number;
  vy: number;
  vz: number;
  speed: number;
  r: number;
  air: boolean;
  /** Engine segments (x,y,z now; px,py,pz before; r) for bird strikes, n = count. */
  en: number;
  eng: Float64Array;
  hit: Uint8Array;
  /** Engine button number (1-based, planes.explodeEngine) and part name (skyTraffic.damage). */
  idx: Uint8Array;
  part: string[];
}

const newMover = (): Mover => ({
  ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, vx: 0, vy: 0, vz: 0, speed: 0, r: 1, air: false, en: 0,
  eng: new Float64Array(8 * 7), hit: new Uint8Array(8), idx: new Uint8Array(8), part: new Array<string>(8).fill(''),
});

const STONE_HITS = 16;
const _q = { x: 0, y: 0, z: 0 };
const _q2 = { x: 0, y: 0, z: 0 };
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _hand: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

/** Squared distance from point (x,y,z) to segment a→b. */
function segD2(x: number, y: number, z: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const L2 = ux * ux + uy * uy + uz * uz;
  let s = 0;
  if (L2 > 1e-9) s = Math.max(0, Math.min(1, ((x - ax) * ux + (y - ay) * uy + (z - az) * uz) / L2));
  const dx = x - (ax + ux * s), dy = y - (ay + uy * s), dz = z - (az + uz * s);
  return dx * dx + dy * dy + dz * dz;
}

/** The bird mesh: 1 m wingspan, nose +Z, wings ±X (|x| > 0.06 flaps), up +Y. Non-indexed, flat normals. */
function birdGeometry(): { pos: Float32Array; nrm: Float32Array; reg: Float32Array } {
  const P: number[] = [], N: number[] = [], G: number[] = [];
  const c = new THREE.Vector3(0, 0.003, 0.04);
  const tri = (a: number[], b: number[], d: number[], region: number, mode: 'out' | 'up') => {
    const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b), D = new THREE.Vector3(...d);
    const n = new THREE.Vector3().subVectors(B, A).cross(new THREE.Vector3().subVectors(D, A)).normalize();
    const flip = mode === 'up' ? n.y < 0 : n.dot(new THREE.Vector3().addVectors(A, B).add(D).multiplyScalar(1 / 3).sub(c)) < 0;
    const vs = flip ? [A, D, B] : [A, B, D];
    if (flip) n.negate();
    for (const v of vs) {
      P.push(v.x, v.y, v.z);
      N.push(n.x, n.y, n.z);
      G.push(region);
    }
  };
  const Nn = [0, 0.012, 0.25], L = [0.055, 0, 0.05], Rr = [-0.055, 0, 0.05], U = [0, 0.045, 0.05], D = [0, -0.04, 0.05], T = [0, 0.006, -0.17];
  tri(Nn, U, L, 3, 'out');
  tri(Nn, L, D, 3, 'out');
  tri(Nn, D, Rr, 3, 'out');
  tri(Nn, Rr, U, 3, 'out');
  tri(T, L, U, 0, 'out');
  tri(T, D, L, 0, 'out');
  tri(T, Rr, D, 0, 'out');
  tri(T, U, Rr, 0, 'out');
  tri([0, 0.004, -0.12], [0.056, 0, -0.27], [-0.056, 0, -0.27], 0, 'up');
  tri([0.014, 0.008, 0.235], [-0.014, 0.008, 0.235], [0, 0.004, 0.3], 4, 'up');
  for (const s of [1, -1]) {
    const RF = [0.045 * s, 0.012, 0.11], RB = [0.045 * s, 0.012, -0.06], MF = [0.26 * s, 0.004, 0.1], MB = [0.26 * s, 0.004, -0.1];
    const TF = [0.42 * s, 0, 0.05], TP = [0.5 * s, 0, -0.09];
    tri(RF, MF, MB, 1, 'up');
    tri(RF, MB, RB, 1, 'up');
    tri(MF, TF, TP, 2, 'up');
    tri(MF, TP, MB, 2, 'up');
  }
  return { pos: new Float32Array(P), nrm: new Float32Array(N), reg: new Float32Array(G) };
}

export class Birds {
  readonly flocks: Flock[] = [];
  private readonly byUi: (Flock | null)[] = new Array<Flock | null>(MAXF).fill(null);
  /** Bird clock (game time, slowed in slow-mo); the shader's uBirdT. */
  t = 0;
  private nextId = 1;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.MeshLambertMaterial | null = null;
  mesh: THREE.Mesh | null = null;
  private aSlot: THREE.InstancedBufferAttribute | null = null;
  private aKA: THREE.InstancedBufferAttribute | null = null;
  private aKB: THREE.InstancedBufferAttribute | null = null;
  private readonly knocked = new Uint8Array(CAP);
  private dLo = CAP;
  private dHi = 0;
  private readonly U = {
    uBirdT: { value: 0 },
    uPixK: { value: 0.002 },
    uLie: { value: 40 },
    uFA: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFB: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFC: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFD: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFE: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFF: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFG: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uFH: { value: Array.from({ length: MAXF }, () => new THREE.Vector4()) },
    uPal: { value: [] as THREE.Vector3[] },
    /** Tint of petrified birds (the last petrify's colour, linear). */
    uStoneCol: { value: new THREE.Color(0.78, 0.76, 0.72) },
  };
  /** Petrified birds' landings (one per flock per call): x, y, z LOCAL, bird time of landing, count. */
  private readonly stoneHits = new Float64Array(STONE_HITS * 5);
  private stoneN = 0;
  /** Last knockBird's landing (LOCAL x/z, ground y, bird time). */
  private readonly land = { x: 0, y: 0, z: 0, t: 0 };
  readonly sound: BirdSound;
  readonly stats = { knocked: 0, strikes: 0, engineFires: 0, scatters: 0, hits: 0 };
  private readonly player = newMover();
  private playerOk = false;
  private hasPrev = false;
  private readonly prev = new THREE.Vector3();
  private readonly sky = newMover();
  private strikeCd = 0;
  private readonly skyCd = new Map<number, number>();
  private slowT = 0;
  private perfId = -1;
  /** Knocks this frame per flock (feather bursts): sum x/y/z + count. */
  private readonly fx = new Float64Array(MAXF * 4);

  constructor(private ctx: GameContext) {
    this.sound = new BirdSound(ctx);
  }

  init(): void {
    const g = birdGeometry();
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(g.pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(g.nrm, 3));
    geo.setAttribute('aRegion', new THREE.BufferAttribute(g.reg, 1));
    const slot = new Float32Array(CAP * 4);
    const ka = new Float32Array(CAP * 4);
    const kb = new Float32Array(CAP * 4);
    for (let i = 0; i < CAP; i++) {
      slot[i * 4] = -1;
      slot[i * 4 + 2] = 0.5;
      ka[i * 4 + 3] = -1;
    }
    this.aSlot = new THREE.InstancedBufferAttribute(slot, 4).setUsage(THREE.DynamicDrawUsage);
    this.aKA = new THREE.InstancedBufferAttribute(ka, 4).setUsage(THREE.DynamicDrawUsage);
    this.aKB = new THREE.InstancedBufferAttribute(kb, 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aSlot', this.aSlot);
    geo.setAttribute('aKnockA', this.aKA);
    geo.setAttribute('aKnockB', this.aKB);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = geo;
    const col = new THREE.Color();
    for (const pal of PALETTE) for (const hex of pal) {
      col.setHex(hex);
      this.U.uPal.value.push(new THREE.Vector3(col.r, col.g, col.b));
    }
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    const U = this.U;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U, { uOrigin: GLOBAL_UNIFORMS.uOrigin });
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${BIRD_GLSL_HEAD}`)
        .replace('#include <beginnormal_vertex>', BIRD_GLSL_POSE)
        .replace('#include <begin_vertex>', BIRD_GLSL_BEGIN);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vBirdCol;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vBirdCol;');
    };
    mat.customProgramCacheKey = () => 'gca.animals.birds.1';
    this.mat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'animals.birds';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.visible = false;
    mesh.userData.noOriginShift = true; // flock centres live in uniforms (shifted on the CPU), fallen birds are ABSOLUTE
    mesh.userData.owner = 'animals';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    try {
      warmMaterials(this.ctx, [{ material: mat, geometry: geo }]);
    } catch (err) {
      reportError('[animals] bird warm-up failed', err);
    }
    this.perfId = this.ctx.perf.id('animals.birds');
  }

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale('animals.strike', null);
    this.slowT = 0;
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
    this.flocks.length = 0;
    this.byUi.fill(null);
  }

  // ───────────────────────────── budget / queries ─────────────────────────────
  budget(): number {
    return Math.min(CAP, birdBudget(this.ctx.quality.level, this.ctx.quality.isMobile));
  }

  get alive(): number {
    let n = 0;
    for (const f of this.flocks) n += f.alive;
    return n;
  }

  get used(): number {
    let n = 0;
    for (const f of this.flocks) n += f.count;
    return n;
  }

  info(f: Flock): FlockInfo {
    const o = this.ctx.origin.offset;
    return {
      id: f.id, kind: f.kind, count: f.count, alive: f.alive, ax: Math.round(f.p.cx + o.x), az: Math.round(f.p.cz + o.z),
      y: Math.round(f.p.cy), grounded: f.state !== 'air', ambient: !!f.ambient,
    };
  }

  byId(id: number): Flock | null {
    return this.flocks.find((f) => f.id === id) ?? null;
  }

  // ───────────────────────────── add / remove ─────────────────────────────
  /** First contiguous free range of n slots (or the largest smaller one): [start, n]. */
  private alloc(n: number): [number, number] {
    const used = this.flocks.map((f) => [f.p.start, f.count] as const).sort((a, b) => a[0] - b[0]);
    let s = 0, bestS = 0, bestN = 0;
    for (const [a, c] of used) {
      const gap = a - s;
      if (gap >= n) return [s, n];
      if (gap > bestN) {
        bestN = gap;
        bestS = s;
      }
      s = Math.max(s, a + c);
    }
    const tail = CAP - s;
    if (tail >= n) return [s, n];
    return tail > bestN ? [s, tail] : [bestS, bestN];
  }

  groundAt(x: number, z: number): number {
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = 0;
      const w = this.ctx.terrain?.waterAt(x, z);
      if (w !== null && w !== undefined && Number.isFinite(w) && w > g) g = w;
    } catch {
      /* streaming */
    }
    return g;
  }

  add(o: FlockSpawn & { ambient?: string | null }): Flock | null {
    if (!this.mesh || !ANIMALS.birds) return null;
    const K = BIRD_KIND[o.kind];
    if (!K) return null;
    let want = Math.max(1, Math.round(o.count ?? K.count));
    // budget: ambient flocks make room for asked-for ones
    const budget = this.budget();
    if (!o.ambient) {
      for (let i = this.flocks.length - 1; i >= 0 && this.used + want > budget; i--) if (this.flocks[i].ambient) this.remove(this.flocks[i]);
    }
    want = Math.min(want, budget - this.used);
    if (want < 1) return null;
    let ui = this.byUi.indexOf(null);
    if (ui < 0) {
      const old = this.flocks.find((f) => f.ambient) ?? (o.ambient ? null : this.flocks[0]);
      if (!old) return null;
      this.remove(old);
      ui = this.byUi.indexOf(null);
      if (ui < 0) return null;
    }
    const [start, n] = this.alloc(want);
    if (n < 1) return null;
    const f = new Flock();
    f.id = this.nextId++;
    f.ui = ui;
    f.kind = o.kind;
    f.count = n;
    f.alive = n;
    f.ambient = o.ambient ?? null;
    const p = f.p;
    p.kind = K.kind;
    p.seed = Math.floor(Math.random() * 65535) + 1;
    p.phase = Math.random() * TAU;
    p.start = start;
    p.size = K.size;
    p.R = o.kind === 'goose' ? 0 : Math.max(2, o.radius ?? (o.kind === 'starling' ? K.R * Math.min(1.6, Math.max(0.55, Math.sqrt(n / 800))) : K.R));
    p.heading = o.heading ?? 0;
    p.sk.fill(0);
    p.st.fill(-100);
    const gx = o.position.x, gz = o.position.z;
    const gy = this.groundAt(gx, gz);
    f.canLand = o.ground ?? K.ground;
    f.airUp = K.airUp || 16;
    p.cx = gx;
    p.cz = gz;
    if (f.canLand) {
      p.groundY = gy + 0.02;
      p.cy = p.groundY + f.airUp;
      p.flushT = 1e6;
      p.landT = -2e6;
      f.state = 'ground';
    } else {
      p.groundY = gy;
      f.airAlt = Math.max(15, o.position.y - gy > 5 ? o.position.y - gy : K.alt);
      p.cy = gy + f.airAlt;
      p.flushT = -1e6;
      p.landT = -2e6;
      f.state = 'air';
    }
    f.home.set(p.cx, p.cy, p.cz);
    f.target.copy(f.home);
    f.retarget = 4 + Math.random() * 6;
    f.rb = this.boundOf(f);
    // instance attributes
    const S = this.aSlot!.array as Float32Array, A = this.aKA!.array as Float32Array;
    for (let s = start; s < start + n; s++) {
      S[s * 4] = ui;
      S[s * 4 + 1] = 0;
      S[s * 4 + 2] = 0.5;
      A[s * 4 + 3] = -1;
      this.knocked[s] = 0;
    }
    this.mark(start, n);
    this.byUi[ui] = f;
    this.flocks.push(f);
    this.refreshCount();
    return f;
  }

  private boundOf(f: Flock): number {
    const p = f.p;
    f.vb = p.kind === KIND_STARLING ? p.R * 0.9 + 25 : p.kind === KIND_GOOSE ? 35 : p.kind === KIND_GULL && !f.canLand ? p.R * 0.3 + 30 : f.airUp + p.R * 0.3 + 25;
    switch (p.kind) {
      case KIND_STARLING:
        return p.R * 2.4 + 25;
      case KIND_GULL:
        return p.R * 1.4 + 25;
      case KIND_GOOSE: {
        const vs = Math.ceil(f.count / 25);
        return 13 * 2.9 + (vs - 1) * 40 + 30;
      }
      default:
        return p.R * 1.6 + f.airUp + 28;
    }
  }

  remove(f: Flock): void {
    const i = this.flocks.indexOf(f);
    if (i < 0) return;
    this.flocks.splice(i, 1);
    if (this.byUi[f.ui] === f) this.byUi[f.ui] = null;
    const S = this.aSlot!.array as Float32Array, A = this.aKA!.array as Float32Array;
    for (let s = f.p.start; s < f.p.start + f.count; s++) {
      S[s * 4] = -1;
      A[s * 4 + 3] = -1;
      this.knocked[s] = 0;
    }
    this.mark(f.p.start, f.count);
    this.refreshCount();
  }

  clear(): void {
    for (let i = this.flocks.length - 1; i >= 0; i--) this.remove(this.flocks[i]);
    this.stoneN = 0;
  }

  private refreshCount(): void {
    let end = 0;
    for (const f of this.flocks) end = Math.max(end, f.p.start + f.count);
    if (this.geo) this.geo.instanceCount = end;
    if (this.mesh) this.mesh.visible = end > 0;
  }

  private mark(start: number, n: number): void {
    this.dLo = Math.min(this.dLo, start);
    this.dHi = Math.max(this.dHi, start + n);
  }

  private flushDirty(): void {
    if (this.dHi <= this.dLo) return;
    const off = this.dLo * 4, cnt = (this.dHi - this.dLo) * 4;
    for (const a of [this.aSlot!, this.aKA!, this.aKB!]) {
      addUpdateRange(a, off, cnt);
      a.needsUpdate = true;
    }
    this.dLo = CAP;
    this.dHi = 0;
  }

  // ───────────────────────────── knock ─────────────────────────────
  private buildGrid(f: Flock): void {
    const p = f.p;
    const ext = f.rb + 90;
    f.gstep = (ext * 2) / 4;
    f.gx0 = p.cx - ext;
    f.gz0 = p.cz - ext;
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) f.grid[j * 5 + i] = this.groundAt(f.gx0 + i * f.gstep, f.gz0 + j * f.gstep);
    f.gridT = this.t;
    f.gcx = p.cx;
    f.gcz = p.cz;
  }

  /** Ground (or water) height under a falling bird: bilinear on the flock's 5×5 grid (rebuilt when stale). */
  private gridGround(f: Flock, x: number, z: number): number {
    if (this.t - f.gridT > 4 || Math.abs(f.p.cx - f.gcx) > f.gstep * 0.5 || Math.abs(f.p.cz - f.gcz) > f.gstep * 0.5) this.buildGrid(f);
    const u = Math.max(0, Math.min(3.999, (x - f.gx0) / f.gstep));
    const v = Math.max(0, Math.min(3.999, (z - f.gz0) / f.gstep));
    const i = Math.floor(u), j = Math.floor(v), fu = u - i, fv = v - j;
    const g = f.grid;
    const a = g[j * 5 + i] + (g[j * 5 + i + 1] - g[j * 5 + i]) * fu;
    const b = g[(j + 1) * 5 + i] + (g[(j + 1) * 5 + i + 1] - g[(j + 1) * 5 + i]) * fu;
    return a + (b - a) * fv;
  }

  /** The bird's velocity now (finite difference of the flight function + the centre's motion). */
  private birdVel(f: Flock, slot: number, px: number, py: number, pz: number, out: { x: number; y: number; z: number }): void {
    birdPos(_q2, slot, f.p, this.t - HEAD_DT);
    out.x = (px - _q2.x) / HEAD_DT + f.p.vx;
    out.y = (py - _q2.y) / HEAD_DT + f.p.vy;
    out.z = (pz - _q2.z) / HEAD_DT + f.p.vz;
  }

  /** Write a bird's fall (it leaves the flight function). drag k (1/s), char 0..1 (blackened by a fireball). */
  private knockBird(f: Flock, slot: number, px: number, py: number, pz: number, vx: number, vy: number, vz: number, drag: number, char: number): void {
    if (this.knocked[slot]) return;
    this.knocked[slot] = 1;
    f.alive--;
    const k = Math.max(0.08, drag);
    const far = fallXZ(k, 2.5);
    let gy = this.gridGround(f, px + vx * far, pz + vz * far);
    let tl = landTime(py, vy, k, gy);
    const xf = fallXZ(k, tl);
    gy = this.gridGround(f, px + vx * xf, pz + vz * xf);
    tl = landTime(py, vy, k, gy);
    const o = this.ctx.origin.offset;
    const i4 = slot * 4;
    const A = this.aKA!.array as Float32Array, B = this.aKB!.array as Float32Array, S = this.aSlot!.array as Float32Array;
    A[i4] = px + o.x;
    A[i4 + 1] = py;
    A[i4 + 2] = pz + o.z;
    A[i4 + 3] = Math.max(1e-3, this.t);
    B[i4] = vx;
    B[i4 + 1] = vy;
    B[i4 + 2] = vz;
    B[i4 + 3] = tl;
    S[i4 + 1] = char < 0 ? -1 : Math.max(0, Math.min(1, char));
    this.land.x = px + vx * xf;
    this.land.y = gy;
    this.land.z = pz + vz * xf;
    this.land.t = this.t + tl;
    S[i4 + 2] = k;
    this.mark(slot, 1);
    f.corpsesUntil = Math.max(f.corpsesUntil, this.t + tl + ANIMALS.lieSeconds + 4);
    this.stats.knocked++;
    const fx = this.fx, j = f.ui * 4;
    fx[j] += px;
    fx[j + 1] += py;
    fx[j + 2] += pz;
    fx[j + 3]++;
  }

  /** Feathers where birds were knocked this call / frame (one burst per flock), the knock event. */
  private feathers(source: string, vx = 0, vy = 0, vz = 0): void {
    const fx = this.fx;
    for (let i = 0; i < MAXF; i++) {
      const n = fx[i * 4 + 3];
      if (n <= 0) continue;
      _ev.set(fx[i * 4] / n, fx[i * 4 + 1] / n, fx[i * 4 + 2] / n);
      fx[i * 4] = fx[i * 4 + 1] = fx[i * 4 + 2] = fx[i * 4 + 3] = 0;
      const f = this.byUi[i];
      const big = f ? f.p.size > 1 : false;
      _v.set(vx * 0.5, vy * 0.5 + 1, vz * 0.5);
      try {
        this.ctx.fx.debrisBurst?.({ position: _ev, velocity: _v, count: Math.min(60, 8 + Math.round(n * (big ? 4 : 1.5))), size: big ? 0.22 : 0.12, kind: 'paper' });
      } catch {
        /* fx busy */
      }
      this.ctx.events.emit('animals.knock', { position: _ev, count: n, source });
    }
  }

  /**
   * Birds within radius of center (LOCAL) are knocked out of the sky: outward + up at 5–40 m/s by strength, tumbling,
   * charred above strength 0.6. The rest of each hit flock bursts away. Returns birds knocked.
   */
  knock(center: THREE.Vector3, radius: number, strength: number, source = 'blast'): number {
    if (!this.mesh || !(radius > 0) || !this.flocks.length) return 0;
    const s = Math.max(0, Math.min(1, Number.isFinite(strength) ? strength : 0.5));
    const perf = this.ctx.perf;
    perf.begin(this.perfId);
    let total = 0;
    const r2 = radius * radius;
    for (let fi = 0; fi < this.flocks.length; fi++) {
      const f = this.flocks[fi];
      if (f.alive <= 0) continue;
      const p = f.p;
      const dx = p.cx - center.x, dy = p.cy - center.y, dz = p.cz - center.z;
      const dc = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dc - f.rb > radius) {
        // outside the front: startled when it is close and strong
        if (dc - f.rb < radius + 60 + 200 * s) this.burst(f, center.x, center.y, center.z, 0.5 + 0.5 * s);
        continue;
      }
      if (s < 0.02) {
        this.burst(f, center.x, center.y, center.z, 1);
        continue;
      }
      let n = 0;
      const end = p.start + f.count;
      for (let slot = p.start; slot < end; slot++) {
        if (this.knocked[slot]) continue;
        birdPos(_q, slot, p, this.t);
        const ex = _q.x - center.x, ey = _q.y - center.y, ez = _q.z - center.z;
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 > r2) continue;
        const d = Math.sqrt(d2) || 1;
        const px = _q.x, py = _q.y, pz = _q.z;
        this.birdVel(f, slot, px, py, pz, _q);
        const r = bRnd(birdId(slot, p.seed), 9);
        const sp = (5 + 35 * s) * (0.7 + 0.6 * r);
        const up = 2 + 7 * s * r;
        const char = s > 0.6 && d < radius * 0.8 ? (s - 0.6) * 2.5 * (0.5 + r) : 0;
        this.knockBird(f, slot, px, py, pz, _q.x * 0.4 + (ex / d) * sp, _q.y * 0.4 + (ey / d) * sp + up, _q.z * 0.4 + (ez / d) * sp, 0.35 + 0.4 * r, char);
        n++;
      }
      if (n > 0) {
        total += n;
        this.burst(f, center.x, center.y, center.z, 1);
      }
    }
    if (total > 0) this.feathers(source);
    perf.end(this.perfId);
    return total;
  }

  /**
   * T5 (ASK-T2 petrify): birds within radius of center (LOCAL) turn to stone in mid-air (tint hex, packed sRGB), keep a
   * little of their momentum, drop like rocks and burst into stone chips where they land. The rest of each flock flees.
   */
  petrify(center: THREE.Vector3, radius: number, hex: number): number {
    if (!this.mesh || !(radius > 0) || !this.flocks.length) return 0;
    this.U.uStoneCol.value.setHex(hex);
    let total = 0;
    const r2 = radius * radius;
    for (let fi = 0; fi < this.flocks.length; fi++) {
      const f = this.flocks[fi];
      if (f.alive <= 0) continue;
      const p = f.p;
      const dx = p.cx - center.x, dy = p.cy - center.y, dz = p.cz - center.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) - f.rb > radius) continue;
      let n = 0, lx = 0, ly = 0, lz = 0, lt = 0;
      const end = p.start + f.count;
      for (let slot = p.start; slot < end; slot++) {
        if (this.knocked[slot]) continue;
        birdPos(_q, slot, p, this.t);
        const ex = _q.x - center.x, ey = _q.y - center.y, ez = _q.z - center.z;
        if (ex * ex + ey * ey + ez * ez > r2) continue;
        const px = _q.x, py = _q.y, pz = _q.z;
        this.birdVel(f, slot, px, py, pz, _q);
        this.knockBird(f, slot, px, py, pz, _q.x * 0.35, Math.max(0, _q.y) * 0.3 + 0.5, _q.z * 0.35, 0.08, -1);
        lx += this.land.x;
        ly += this.land.y;
        lz += this.land.z;
        lt = Math.max(lt, this.land.t);
        n++;
      }
      if (n > 0) {
        total += n;
        this.burst(f, center.x, center.y, center.z, 1);
        if (this.stoneN < STONE_HITS) {
          const h = this.stoneN++ * 5;
          this.stoneHits[h] = lx / n;
          this.stoneHits[h + 1] = ly / n;
          this.stoneHits[h + 2] = lz / n;
          this.stoneHits[h + 3] = lt;
          this.stoneHits[h + 4] = n;
        }
      }
    }
    return total;
  }

  /** Stone birds that have landed this frame: chips + dust where the flock's stones came down. */
  private stoneLandings(): void {
    for (let i = this.stoneN - 1; i >= 0; i--) {
      const h = i * 5;
      if (this.t < this.stoneHits[h + 3]) continue;
      const n = this.stoneHits[h + 4];
      _ev.set(this.stoneHits[h], this.stoneHits[h + 1] + 0.2, this.stoneHits[h + 2]);
      _v.set(0, 3 + Math.min(4, n * 0.2), 0);
      try {
        this.ctx.fx.debrisBurst?.({ position: _ev, velocity: _v, count: Math.min(60, 6 + n * 2), size: 0.16, kind: 'panel' });
        this.ctx.fx.dust(_ev, Math.min(3, 0.6 + n * 0.08));
      } catch {
        /* fx busy */
      }
      this.ctx.events.emit('animals.knock', { position: _ev, count: n, source: 'petrify' });
      // swap-remove
      const last = --this.stoneN * 5;
      if (h !== last) for (let k = 0; k < 5; k++) this.stoneHits[h + k] = this.stoneHits[last + k];
    }
  }

  /** Startle every flock whose bounds come within radius of center. Returns flocks scattered. */
  scatterNear(center: THREE.Vector3, radius: number, k = 1): number {
    let n = 0;
    for (const f of this.flocks) {
      const p = f.p;
      const dx = p.cx - center.x, dy = p.cy - center.y, dz = p.cz - center.z;
      if (Math.sqrt(dx * dx + dy * dy + dz * dz) - f.rb > radius) continue;
      if (this.burst(f, center.x, center.y, center.z, k)) n++;
    }
    return n;
  }

  /**
   * A scatter burst away from (x,y,z): ground flocks take off, flying ones burst and re-form (3 burst slots, 2 s apart,
   * so an old slot has faded before it is reused). Returns false while cooling down.
   */
  burst(f: Flock, x: number, y: number, z: number, k: number): boolean {
    if (this.t - f.lastBurst < 2 || f.alive <= 0) return false;
    const p = f.p;
    let j = 0;
    for (let i = 1; i < 3; i++) if (p.st[i] < p.st[j]) j = i;
    p.sx[j] = x;
    p.sy[j] = y;
    p.sz[j] = z;
    p.st[j] = this.t;
    p.sk[j] = Math.max(0.1, Math.min(1.5, k));
    f.lastBurst = this.t;
    f.quietT = 0;
    if (f.canLand && f.state === 'ground') {
      f.state = 'air';
      p.flushT = this.t;
    }
    this.stats.scatters++;
    _ev.set(p.cx, f.state === 'air' && !f.canLand ? p.cy : p.groundY + 1, p.cz);
    this.sound.flutter(_ev, f.alive, p.size > 1);
    this.ctx.events.emit('animals.scatter', { position: _ev, count: f.alive });
    return true;
  }

  // ───────────────────────────── sweeps (plane / car / hero through a flock) ─────────────────────────────
  /** Birds within m.r of the mover's segment this frame are hit. Engine segments mark m.hit[i]. Returns hits. */
  /** Does the mover's segment (± r) overlap the flock's height band? */
  private inBand(f: Flock, m: Mover): boolean {
    const p = f.p;
    const lo = f.canLand ? p.groundY - 3 : p.cy - f.vb, hi = p.cy + f.vb;
    return Math.min(m.ay, m.by) - m.r < hi && Math.max(m.ay, m.by) + m.r > lo;
  }

  private sweep(f: Flock, m: Mover): number {
    if (!this.inBand(f, m)) return 0;
    const p = f.p;
    const r2 = m.r * m.r;
    let n = 0;
    const end = p.start + f.count;
    for (let slot = p.start; slot < end; slot++) {
      if (this.knocked[slot]) continue;
      birdPos(_q, slot, p, this.t);
      if (segD2(_q.x, _q.y, _q.z, m.ax, m.ay, m.az, m.bx, m.by, m.bz) > r2) continue;
      const px = _q.x, py = _q.y, pz = _q.z;
      for (let e = 0; e < m.en; e++) {
        const E = m.eng, o = e * 7;
        const er = E[o + 6] + 2.5;
        if (segD2(px, py, pz, E[o + 3], E[o + 4], E[o + 5], E[o], E[o + 1], E[o + 2]) < er * er) m.hit[e] = 1;
      }
      const r = bRnd(birdId(slot, p.seed), 9);
      const kv = 0.55 + 0.45 * r;
      const lat = (r - 0.5) * 8;
      this.knockBird(f, slot, px, py, pz, m.vx * kv + lat, m.vy * kv + 2 + 5 * r, m.vz * kv - lat, 0.5 + 0.5 * r, 0);
      n++;
    }
    if (n > 0) {
      this.stats.hits += n;
      this.burst(f, m.bx, m.by, m.bz, 1);
      this.feathers('hit', m.vx, m.vy, m.vz);
    }
    return n;
  }

  /** The player as a mover (LOCAL segment from last frame), plane engines for bird strikes. */
  private readPlayer(dt: number): void {
    const ctx = this.ctx;
    this.playerOk = false;
    if (ctx.game.state !== 'driving') {
      this.hasPrev = false;
      return;
    }
    const m = this.player;
    m.en = 0;
    m.hit.fill(0);
    const mode = ctx.game.mode as string;
    let x: number, y: number, z: number;
    const pl = ctx.planes;
    if (mode === 'plane' && pl?.active) {
      const st = pl.state;
      x = st.position.x;
      y = st.position.y;
      z = st.position.z;
      m.vx = st.velocity.x;
      m.vy = st.velocity.y;
      m.vz = st.velocity.z;
      const vis = pl.visual;
      m.r = vis ? Math.max(3, vis.dims.span * 0.42) : 8;
      m.air = true;
      if (vis && !pl.wrecked) {
        const n = Math.min(8, vis.engines.length);
        for (let i = 0; i < n; i++) {
          const e = vis.engines[i];
          _w.copy(e.thrustPoint).applyQuaternion(st.quaternion).add(st.position);
          const o = i * 7, E = m.eng;
          E[o] = _w.x;
          E[o + 1] = _w.y;
          E[o + 2] = _w.z;
          E[o + 3] = _w.x - m.vx * dt;
          E[o + 4] = _w.y - m.vy * dt;
          E[o + 5] = _w.z - m.vz * dt;
          E[o + 6] = Math.max(0.4, e.radius);
          m.idx[i] = e.index || i + 1;
          m.part[i] = e.part;
        }
        m.en = n;
      }
    } else {
      const h = ctx.control.handoff(_hand);
      x = h.position.x;
      y = h.position.y;
      z = h.position.z;
      m.vx = h.velocity.x;
      m.vy = h.velocity.y;
      m.vz = h.velocity.z;
      m.air = !h.grounded && h.agl > 3;
      m.r = mode === 'car' ? 1.6 : mode === 'foot' ? 0.7 : mode.includes('heli') ? 7 : 2;
    }
    if (!this.hasPrev || (x - this.prev.x) ** 2 + (z - this.prev.z) ** 2 > 400 * 400) this.prev.set(x, y, z);
    m.ax = this.prev.x;
    m.ay = this.prev.y;
    m.az = this.prev.z;
    m.bx = x;
    m.by = y;
    m.bz = z;
    m.speed = Math.sqrt(m.vx * m.vx + m.vy * m.vy + m.vz * m.vz);
    this.prev.set(x, y, z);
    this.hasPrev = true;
    this.playerOk = true;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    if (!this.mesh) return;
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('animals.strike', null);
    }
    if (!this.flocks.length) {
      this.t += dt;
      this.hasPrev = false;
      return;
    }
    const perf = this.ctx.perf;
    perf.begin(this.perfId);
    try {
      // the clock first: hit tests below see the birds exactly where this frame draws them
      this.t += dt;
      this.readPlayer(dt);
      for (let i = this.flocks.length - 1; i >= 0; i--) this.stepFlock(this.flocks[i], dt);
      if (this.playerOk) this.strike(this.player, -1);
      if (this.stoneN) this.stoneLandings();
      this.skyPlanes(dt);
      // retire emptied flocks once their fallen birds faded
      for (let i = this.flocks.length - 1; i >= 0; i--) {
        const f = this.flocks[i];
        if (f.alive <= 0 && this.t > f.corpsesUntil) this.remove(f);
      }
      this.flushDirty();
      this.writeUniforms();
    } catch (err) {
      reportError('[animals] birds update failed', err);
    }
    perf.end(this.perfId);
  }

  private stepFlock(f: Flock, dt: number): void {
    const p = f.p;
    f.age += dt;
    const ox = p.cx, oy = p.cy, oz = p.cz;
    if (f.leaving) {
      p.cx += f.leaveX * 14 * dt;
      p.cz += f.leaveZ * 14 * dt;
      p.cy += 4 * dt;
    } else if (p.kind === KIND_STARLING) {
      // the murmuration drifts around its home, at a height over the ground below the target
      f.retarget -= dt;
      if (f.retarget <= 0) {
        f.retarget = 10 + Math.random() * 12;
        const a = Math.random() * TAU, r = Math.random() * 160;
        f.target.set(f.home.x + Math.cos(a) * r, 0, f.home.z + Math.sin(a) * r);
        f.target.y = this.groundAt(f.target.x, f.target.z) + f.airAlt * (0.85 + Math.random() * 0.3);
      }
      const tx = f.target.x - p.cx, ty = f.target.y - p.cy, tz = f.target.z - p.cz;
      const L = Math.sqrt(tx * tx + tz * tz);
      const sp = Math.min(6, L * 0.25);
      if (L > 0.5) {
        p.cx += (tx / L) * sp * dt;
        p.cz += (tz / L) * sp * dt;
      }
      p.cy += Math.max(-3, Math.min(3, ty * 0.3)) * dt;
    } else if (p.kind === KIND_GOOSE) {
      p.cx += Math.sin(p.heading) * 13 * dt;
      p.cz += Math.cos(p.heading) * 13 * dt;
      f.groundT -= dt;
      if (f.groundT <= 0) {
        f.groundT = 1;
        f.target.y = this.groundAt(p.cx + Math.sin(p.heading) * 150, p.cz + Math.cos(p.heading) * 150) + f.airAlt;
        if (f.target.y < f.home.y - 400) f.target.y = f.home.y;
      }
      p.cy += Math.max(-2.5, Math.min(4, (f.target.y - p.cy) * 0.2)) * dt;
    }
    if (dt > 1e-5) {
      p.vx = (p.cx - ox) / dt;
      p.vy = (p.cy - oy) / dt;
      p.vz = (p.cz - oz) / dt;
    }
    // ground flocks: land again once it has been quiet for a while
    if (f.canLand) {
      f.quietT += dt;
      if (f.state === 'air' && this.t - p.flushT > 14 && f.quietT > 8 && !f.leaving) {
        f.state = 'landing';
        p.landT = this.t;
      } else if (f.state === 'landing' && this.t - p.landT > 6.2) f.state = 'ground';
    }
    // gull cries
    if (p.kind === KIND_GULL && f.alive > 0) {
      f.cryT -= dt;
      if (f.cryT <= 0) {
        f.cryT = 2.5 + Math.random() * 6;
        _ev.set(p.cx, f.state === 'air' ? p.cy : p.groundY, p.cz);
        this.sound.cry(_ev);
      }
    }
    if (!this.playerOk || f.alive <= 0) return;
    // the player: scatter / flush / hit
    const m = this.player;
    const d = Math.sqrt(segD2(p.cx, f.state === 'air' ? p.cy : p.groundY, p.cz, m.ax, m.ay, m.az, m.bx, m.by, m.bz));
    if (d < 70) f.quietT = 0;
    if (f.canLand && f.state !== 'air') {
      if ((m.speed > 3 && d < 6 + m.speed * ANIMALS.flushK + p.R) || d < p.R + 3) this.burst(f, m.bx, m.by, m.bz, Math.min(1, 0.5 + m.speed / 30));
    } else if (m.speed > 8 && (m.air || p.kind === KIND_PIGEON) && d < f.rb + ANIMALS.scatterReach) {
      this.burst(f, m.bx, m.by, m.bz, Math.min(1, 0.5 + m.speed / 60));
    }
    if (m.speed > 2.5 && d < f.rb + m.r + 3) this.sweep(f, m);
  }

  /** Bird strike: engines that swallowed birds this frame roll strikeChance (once per pass, 4 s apart). */
  private strike(m: Mover, skyId: number): void {
    let any = false;
    for (let e = 0; e < m.en; e++) if (m.hit[e]) any = true;
    if (!any) return;
    const ctx = this.ctx;
    const t = this.t;
    if (skyId < 0 ? t < this.strikeCd : (this.skyCd.get(skyId) ?? -1) > t) return;
    if (skyId < 0) this.strikeCd = t + 4;
    else {
      if (this.skyCd.size > 64) this.skyCd.clear();
      this.skyCd.set(skyId, t + 4);
    }
    this.stats.strikes++;
    const fired: number[] = [];
    for (let e = 0; e < m.en; e++) {
      if (!m.hit[e]) continue;
      const o = e * 7;
      _ev.set(m.eng[o], m.eng[o + 1], m.eng[o + 2]);
      _v.set(m.vx * 0.6, m.vy * 0.6, m.vz * 0.6);
      try {
        ctx.fx.debrisBurst?.({ position: _ev, velocity: _v, count: 30, size: 0.16, kind: 'paper' });
      } catch {
        /* fx busy */
      }
      if (Math.random() >= ANIMALS.strikeChance) {
        ctx.events.emit('animals.birdStrike', { position: _ev, engine: 0, sky: skyId >= 0 });
        continue;
      }
      fired.push(m.idx[e]);
      this.stats.engineFires++;
      try {
        if (skyId >= 0) ctx.skyTraffic?.damage(skyId, m.part[e], (CONFIG.missiles.skyPartHp || 75) * 1.05);
        else ctx.planes.explodeEngine(m.idx[e]);
      } catch (err) {
        reportError('[animals] bird strike failed', err);
      }
      ctx.events.emit('animals.birdStrike', { position: _ev, engine: m.idx[e], sky: skyId >= 0 });
    }
    if (skyId >= 0) return;
    _ev.set(m.bx, m.by, m.bz);
    this.sound.thump(_ev);
    ctx.events.emit('vibrate', { pattern: fired.length ? [60, 40, 120] : 40 });
    ctx.events.emit('toast', { text: fired.length ? `🐦 BIRD STRIKE · engine ${fired.join(' + ')} on fire` : '🐦 Bird strike! The engines swallowed birds', ms: 2600 });
    if (fired.length && ANIMALS.strikeSlowmo > 0) {
      ctx.game.holdTimeScale('animals.strike', 0.3);
      this.slowT = ANIMALS.strikeSlowmo;
    }
  }

  /** P04 sky traffic through flocks: hits, scatter, bird strikes (engines catch fire through skyTraffic.damage). */
  private skyPlanes(dt: number): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    let all;
    try {
      all = sky.all();
    } catch {
      return;
    }
    const m = this.sky;
    for (let i = 0; i < all.length; i++) {
      const sp = all[i];
      if (sp.hit || sp.down || !sp.visual) continue;
      let near: Flock | null = null;
      for (const f of this.flocks) {
        if (f.alive <= 0) continue;
        const dx = sp.pos.x - f.p.cx, dy = sp.pos.y - f.p.cy, dz = sp.pos.z - f.p.cz;
        const reach = f.rb + ANIMALS.scatterReach + sp.visual.dims.span;
        if (dx * dx + dy * dy + dz * dz < reach * reach) {
          near = f;
          break;
        }
      }
      if (!near) continue;
      m.bx = sp.pos.x;
      m.by = sp.pos.y;
      m.bz = sp.pos.z;
      m.vx = sp.vel.x;
      m.vy = sp.vel.y;
      m.vz = sp.vel.z;
      m.ax = m.bx - m.vx * dt;
      m.ay = m.by - m.vy * dt;
      m.az = m.bz - m.vz * dt;
      m.speed = sp.vel.length();
      m.r = Math.max(3, sp.visual.dims.span * 0.42);
      m.air = true;
      m.hit.fill(0);
      const q = sp.visual.root.quaternion;
      const n = Math.min(8, sp.visual.engines.length);
      for (let e = 0; e < n; e++) {
        _w.copy(sp.visual.engines[e].thrustPoint).applyQuaternion(q).add(sp.pos);
        const o = e * 7, E = m.eng;
        E[o] = _w.x;
        E[o + 1] = _w.y;
        E[o + 2] = _w.z;
        E[o + 3] = _w.x - m.vx * dt;
        E[o + 4] = _w.y - m.vy * dt;
        E[o + 5] = _w.z - m.vz * dt;
        E[o + 6] = Math.max(0.4, sp.visual.engines[e].radius);
        m.idx[e] = sp.visual.engines[e].index || e + 1;
        m.part[e] = sp.visual.engines[e].part || `engine${e + 1}`;
      }
      m.en = n;
      for (const f of this.flocks) {
        if (f.alive <= 0) continue;
        const d = Math.sqrt(segD2(f.p.cx, f.p.cy, f.p.cz, m.ax, m.ay, m.az, m.bx, m.by, m.bz));
        if (d < f.rb + ANIMALS.scatterReach) this.burst(f, m.bx, m.by, m.bz, 1);
        if (d < f.rb + m.r + 3) this.sweep(f, m);
      }
      this.strike(m, sp.id);
    }
  }

  private writeUniforms(): void {
    const U = this.U;
    for (let i = 0; i < MAXF; i++) {
      const f = this.byUi[i];
      if (!f) continue;
      const p = f.p;
      U.uFA.value[i].set(p.cx, p.cy, p.cz, p.R);
      U.uFB.value[i].set(p.kind, p.seed, p.start, p.size);
      U.uFC.value[i].set(p.vx, p.vy, p.vz, p.heading);
      U.uFD.value[i].set(p.sx[0], p.sy[0], p.sz[0], p.st[0]);
      U.uFE.value[i].set(p.sx[1], p.sy[1], p.sz[1], p.st[1]);
      U.uFF.value[i].set(p.sx[2], p.sy[2], p.sz[2], p.st[2]);
      U.uFG.value[i].set(p.sk[0], p.sk[1], p.sk[2], p.groundY);
      U.uFH.value[i].set(p.flushT, p.landT, p.phase, 0);
    }
    U.uBirdT.value = this.t;
    U.uLie.value = ANIMALS.lieSeconds;
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    const h = this.ctx.engine.renderer.domElement.height || 720;
    const fpx = (h * 0.5) / Math.tan(THREE.MathUtils.degToRad((cam.fov || 60) * 0.5));
    U.uPixK.value = 1.7 / Math.max(100, fpx);
  }

  /** Floating origin: flock centres, homes, targets, scatter origins are LOCAL; fallen birds are ABSOLUTE. */
  shift(dx: number, dz: number): void {
    for (const f of this.flocks) {
      const p = f.p;
      p.cx -= dx;
      p.cz -= dz;
      f.home.x -= dx;
      f.home.z -= dz;
      f.target.x -= dx;
      f.target.z -= dz;
      for (let k = 0; k < 3; k++) {
        p.sx[k] -= dx;
        p.sz[k] -= dz;
      }
      f.gridT = -100;
    }
    this.prev.x -= dx;
    this.prev.z -= dz;
    for (let i = 0; i < this.stoneN; i++) {
      this.stoneHits[i * 5] -= dx;
      this.stoneHits[i * 5 + 2] -= dz;
    }
    this.writeUniforms();
  }

  /** Is the flock grounded right now (air-blend below one half)? */
  grounded(f: Flock): boolean {
    return f.canLand && airness(f.p, this.t, 0.5, 0.5) < 0.5;
  }

  static kindOf(n: number): BirdKindName {
    return KIND_NAMES[n] ?? 'starling';
  }
}
