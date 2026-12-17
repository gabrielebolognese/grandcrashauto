import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { addUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { towersInRect, type TowerSite } from '../../terrain/gen/voxel';
import { CUBE_PAL, type CubeSystem } from './cubes';
import type { VoxelSound } from './sound';

/**
 * B22 · Pixel Towers: cube castles 80–220 m standing on the voxel.tower lattice (src/terrain/gen/voxel.ts; the def
 * flattens a pad under each). A tower is a stack of 16 m CHUNKS (4 × 4 × 4 cubes each: a stone base, a cream keep
 * with lilac bands, a spire on the big ones, butter tops), drawn as ONE InstancedMesh of boxes whose shader cuts every
 * chunk into its 64 bevelled cubes (seams, per-cube tone, windows that glow at night). Within 2 km a tower is ONE D01
 * destructible with a part per chunk; within 1.3 km every chunk has a fixed cuboid collider (cars, planes, the hero
 * hit it). A destroyed chunk breaks off (a spray of cubes at the hit), every chunk left without support falls in a
 * wave up the tower (scripted: lean away from the blow, tumble, ≤ 160 at once) and SHATTERS into tumbling 4 m cubes
 * where it lands (D01 crush there), so a felled tower leaves cube piles round its pad. A jumbo through the Pixel
 * Tower = slow-mo, a big moment. Broken chunks stay broken until a world restore. ABSOLUTE positions, anchor-relative
 * matrices (the mesh is noOriginShift, re-based far away).
 */

const CH = 16;
const CAP = 1200;
const FCAP = 160;
const BUILD_R = 8500;
const DROP_R = 10000;
const D01_R = 2000;
const COL_R = 1300;

const STONE = 0xc8c2b8;
const STONE_L = 0xd9d2c5;
const CREAM = 0xfff4e0;
const LILAC = 0xb8a6e8;
const BUTTER = 0xffe39a;
const CORAL = 0xff9a8a;

interface Chunk {
  /** Centre relative to the tower's site (x, z) and its pad (y up). */
  x: number;
  y: number;
  z: number;
  col: number;
  layer: number;
  alive: boolean;
}
interface Tower {
  site: TowerSite;
  key: string;
  base: number;
  height: number;
  chunks: Chunk[];
  handle: DestructibleHandle | null;
  colliders: (RAPIER_T.Collider | null)[];
  standing: number;
  seen: number;
  /** The last blow's direction (the support wave leans the same way). */
  lastDx: number;
  lastDz: number;
}
interface Fall {
  x: number;
  z: number;
  y: number;
  vx: number;
  vy: number;
  vz: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  wx: number;
  wy: number;
  wz: number;
  col: number;
  delay: number;
  age: number;
  on: boolean;
}

function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The chunk lattice of a tower (deterministic from its site). */
export function towerLayout(t: TowerSite): Chunk[] {
  const L = Math.max(5, Math.round(t.h / 4));
  const rnd = prng(t.s);
  const out: Chunk[] = [];
  const add = (cx: number, cz: number, k: number, col: number) => out.push({ x: cx * CH, y: k * CH + CH / 2, z: cz * CH, col, layer: k, alive: true });
  const band = rnd() < 0.5 ? LILAC : CORAL;
  if (t.big) {
    const baseL = Math.round(L * 0.3);
    const keepL = Math.round(L * 0.8);
    for (let k = 0; k < baseL; k++) for (const bx of [-1, 0, 1]) for (const bz of [-1, 0, 1]) add(bx, bz, k, k === baseL - 1 ? STONE_L : STONE);
    // corner turrets
    for (const bx of [-1, 1]) {
      for (const bz of [-1, 1]) {
        add(bx, bz, baseL, CREAM);
        add(bx, bz, baseL + 1, BUTTER);
      }
    }
    for (let k = baseL; k < keepL; k++) for (const kx of [-0.5, 0.5]) for (const kz of [-0.5, 0.5]) add(kx, kz, k, (k - baseL) % 3 === 2 ? band : CREAM);
    for (let k = keepL; k < L; k++) add(0, 0, k, k === L - 1 ? BUTTER : k % 2 ? band : CREAM);
  } else {
    const baseL = Math.max(2, Math.round(L * 0.3));
    for (let k = 0; k < baseL; k++) for (const bx of [-0.5, 0.5]) for (const bz of [-0.5, 0.5]) add(bx, bz, k, k === baseL - 1 ? STONE_L : STONE);
    for (let k = baseL; k < L; k++) add(0, 0, k, k === L - 1 ? BUTTER : (k - baseL) % 3 === 2 ? band : CREAM);
    // a side turret on most
    if (rnd() < 0.7) {
      const sx = rnd() < 0.5 ? -1 : 1;
      for (let k = baseL; k < Math.min(L - 1, baseL + 2 + Math.floor(rnd() * 3)); k++) add(sx, 0, k, k % 2 ? band : CREAM);
    }
  }
  return out;
}

/** The chunk box material: every 16 m box shows its 4 × 4 × 4 bevelled cubes, windows glow at night. */
function chunkMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0 });
  m.name = 'voxel.chunk';
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vVxO;\nvarying vec3 vVxN;\nvarying vec3 vVxI;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vVxO = position;
vVxN = normal;
vVxI = vec3(0.0);
#ifdef USE_INSTANCING
vVxI = instanceMatrix[3].xyz;
#endif`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNight;\nvarying vec3 vVxO;\nvarying vec3 vVxN;\nvarying vec3 vVxI;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
float vxWin = 0.0;
{
  vec3 q = (vVxO + 0.5) * 4.0;
  vec3 qi = floor(q - vVxN * 0.02);
  vec3 f = fract(q);
  vec3 d = min(f, 1.0 - f);
  vec3 ip = 1.0 - abs(vVxN);
  vec3 dd = mix(vec3(1.0), d, step(0.5, ip));
  float e = min(dd.x, min(dd.y, dd.z));
  float aa = max(fwidth(q.x) + fwidth(q.y) + fwidth(q.z), 1e-4);
  float seam = (1.0 - smoothstep(0.02, 0.02 + 1.5 * aa, e)) * (1.0 - smoothstep(0.25, 0.5, aa));
  float bev = (1.0 - smoothstep(0.04, 0.1, e)) * step(0.5, vVxN.y);
  float h = fract(sin(dot(qi + floor(vVxI * 0.37), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  diffuseColor.rgb *= (0.92 + 0.12 * h) * (1.0 + 0.07 * bev) * (1.0 - 0.3 * seam);
  vxWin = step(0.84, h) * (1.0 - step(0.5, abs(vVxN.y))) * step(0.5, qi.y) * (1.0 - seam);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.22, 0.36), vxWin);
}`,
      )
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.78, 0.42) * vxWin * uNight * 1.6;');
  };
  m.customProgramCacheKey = () => 'voxel-chunk-v1';
  return m;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(CH, CH, CH);
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class PixelTowers {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly geometry: THREE.BoxGeometry;
  readonly towers = new Map<string, Tower>();
  /** Broken chunk indices per tower key (session; cleared by a world restore). */
  private readonly broken = new Map<string, Set<number>>();
  private readonly falls: Fall[] = [];
  private readonly pending: { t: Tower; part: number; x: number; y: number; z: number; dx: number; dz: number; power: number }[] = [];
  private scanT = 0;
  private ancX = 0;
  private ancZ = 0;
  private ancSet = false;
  private dirty = true;
  private staticN = 0;
  private slowUntil = 0;
  private clock = 0;
  stats = { towers: 0, chunks: 0, broken: 0, falling: 0, colliders: 0, felled: 0 };

  constructor(private ctx: GameContext, private cubes: CubeSystem, private sound: VoxelSound) {
    this.geometry = new THREE.BoxGeometry(1, 1, 1);
    this.material = chunkMaterial();
    const m = new THREE.InstancedMesh(this.geometry, this.material, CAP + FCAP);
    m.name = 'voxel.towers';
    m.userData.owner = 'voxel';
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.castShadow = true;
    m.receiveShadow = true;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array((CAP + FCAP) * 3), 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    m.count = 0;
    m.visible = false;
    this.mesh = m;
    for (let i = 0; i < FCAP; i++) this.falls.push({ x: 0, z: 0, y: 0, vx: 0, vy: 0, vz: 0, qx: 0, qy: 0, qz: 0, qw: 1, wx: 0, wy: 0, wz: 0, col: 0, delay: 0, age: 0, on: false });
  }

  private isVoxel(ax: number, az: number): boolean {
    const o = this.ctx.origin.offset;
    try {
      return this.ctx.terrain?.biomeDefAt?.(ax - o.x, az - o.z)?.key === 'voxel';
    } catch {
      return false;
    }
  }

  /** Pixel Tower sites in the Voxel lands within r of an ABSOLUTE point, nearest first. */
  sitesNear(ax: number, az: number, r: number): TowerSite[] {
    const list = towersInRect(CONFIG.game.seed, ax - r, az - r, ax + r, az + r, []).filter((t) => this.isVoxel(t.x, t.z));
    list.sort((a, b) => (a.x - ax) * (a.x - ax) + (a.z - az) * (a.z - az) - ((b.x - ax) * (b.x - ax) + (b.z - az) * (b.z - az)));
    return list;
  }

  /** The tower's height (m) above its pad and its pad level for a site (builds nothing). */
  measure(t: TowerSite): { base: number; height: number } {
    const hit = this.measured.get(t.key);
    if (hit) return hit;
    const o = this.ctx.origin.offset;
    let base = 0;
    try {
      base = this.ctx.world.groundHeightAt(t.x - o.x, t.z - o.z);
    } catch {
      /* keep */
    }
    const ch = towerLayout(t);
    let top = 0;
    for (const c of ch) top = Math.max(top, c.y + CH / 2);
    const res = { base, height: top };
    if (this.measured.size > 256) this.measured.clear();
    this.measured.set(t.key, res);
    return res;
  }
  private readonly measured = new Map<string, { base: number; height: number }>();

  /** The tower's height (m) from its layout alone, no terrain probe (the lazy places list, ASK-T1-mxr31e5j). */
  heightOf(t: TowerSite): number {
    const hit = this.measured.get(t.key);
    if (hit) return hit.height;
    let top = 0;
    for (const c of towerLayout(t)) top = Math.max(top, c.y + CH / 2);
    return top;
  }

  // ─────────────────────────────── streaming ───────────────────────────────

  private scan(fax: number, faz: number): void {
    const list = towersInRect(CONFIG.game.seed, fax - BUILD_R, faz - BUILD_R, fax + BUILD_R, faz + BUILD_R, []);
    const now = this.clock;
    for (const s of list) {
      const t = this.towers.get(s.key);
      if (t) {
        t.seen = now;
        continue;
      }
      if (!this.isVoxel(s.x, s.z)) continue;
      const m = this.measure(s);
      const chunks = towerLayout(s);
      const br = this.broken.get(s.key);
      let standing = 0;
      if (br) for (const i of br) if (chunks[i]) chunks[i].alive = false;
      for (const c of chunks) if (c.alive) standing++;
      this.towers.set(s.key, { site: s, key: s.key, base: m.base, height: m.height, chunks, handle: null, colliders: [], standing, seen: now, lastDx: 0, lastDz: 0 });
      this.dirty = true;
    }
    for (const [k, t] of this.towers) {
      const dx = t.site.x - fax;
      const dz = t.site.z - faz;
      if (dx * dx + dz * dz > DROP_R * DROP_R) {
        this.unregister(t);
        this.dropColliders(t);
        this.towers.delete(k);
        this.dirty = true;
      }
    }
  }

  private register(t: Tower): void {
    const dmg = this.ctx.damage;
    if (!dmg || t.handle) return;
    const o = this.ctx.origin.offset;
    const H = t.height;
    const W = t.site.big ? 3 * CH : 2 * CH + CH;
    try {
      t.handle = dmg.register({
        kind: 'structure',
        material: 'stone',
        center: _v.set(t.site.x - o.x, t.base + H / 2, t.site.z - o.z),
        half: new THREE.Vector3(W / 2 + 2, H / 2, W / 2 + 2),
        yaw: 0,
        hp: Infinity,
        height: H,
        owner: t,
        parts: t.chunks.map((c) => ({ offset: new THREE.Vector3(c.x, c.y - H / 2, c.z), half: new THREE.Vector3(CH / 2, CH / 2, CH / 2), hp: c.alive ? (c.layer === 0 ? 260 : 170) : 0, material: 'stone' as const })),
        resist: { bullet: 0.15, fire: 0 },
        onHit: () => {},
        onPartDestroyed: (_h, part, hit) => this.queue(t, part, hit),
        onRestore: () => {},
      });
      // parts already broken this session stay broken
      const ph = t.handle.partHp;
      if (ph) t.chunks.forEach((c, i) => (ph[i] = c.alive ? ph[i] : 0));
    } catch {
      t.handle = null;
    }
  }
  private unregister(t: Tower): void {
    if (!t.handle) return;
    try {
      t.handle.unregister();
    } catch {
      /* gone */
    }
    t.handle = null;
  }

  private buildColliders(t: Tower): void {
    const world = this.ctx.physics.world;
    if (!world || t.colliders.length) return;
    const o = this.ctx.origin.offset;
    for (const c of t.chunks) {
      if (!c.alive) {
        t.colliders.push(null);
        continue;
      }
      try {
        const col = world.createCollider(
          RAPIER.ColliderDesc.cuboid(CH / 2, CH / 2, CH / 2)
            .setTranslation(t.site.x + c.x - o.x, t.base + c.y, t.site.z + c.z - o.z)
            .setCollisionGroups(groups(G.WORLD))
            .setFriction(0.8),
        );
        this.ctx.physics.tag(col, { kind: 'building', material: 'rock' });
        t.colliders.push(col);
      } catch {
        t.colliders.push(null);
      }
    }
  }
  private dropColliders(t: Tower): void {
    for (const c of t.colliders) {
      if (!c) continue;
      try {
        this.ctx.physics.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    t.colliders.length = 0;
  }

  // ─────────────────────────────── breaking ───────────────────────────────

  private queue(t: Tower, part: number, hit: DamageHit): void {
    // D01 callback: only queue (falls unregister nothing here)
    const d = hit.dir;
    this.pending.push({ t, part, x: hit.point.x, y: hit.point.y, z: hit.point.z, dx: d.x, dz: d.z, power: Math.min(3, 0.6 + hit.amount / 400) });
  }

  /** Break a chunk off (ABSOLUTE push direction dx / dz, power 0..3). */
  private breakChunk(t: Tower, i: number, dx: number, dz: number, power: number, delay: number): void {
    const c = t.chunks[i];
    if (!c || !c.alive) return;
    c.alive = false;
    t.standing--;
    let br = this.broken.get(t.key);
    if (!br) this.broken.set(t.key, (br = new Set()));
    br.add(i);
    this.stats.broken++;
    const col = t.colliders[i];
    if (col) {
      try {
        this.ctx.physics.removeCollider(col);
      } catch {
        /* gone */
      }
      t.colliders[i] = null;
    }
    const ph = t.handle?.partHp;
    if (ph && ph[i] > 0) ph[i] = 0;
    this.dirty = true;
    // the chunk falls: pushed off the blow, leaning outward the higher it was
    const f = this.falls.find((x) => !x.on);
    if (!f) return;
    const lean = 0.25 + c.layer * 0.06;
    const ox = c.x / CH;
    const oz = c.z / CH;
    f.on = true;
    f.x = t.site.x + c.x;
    f.z = t.site.z + c.z;
    f.y = t.base + c.y;
    f.vx = (dx * 7 + ox * 3) * power * lean + (Math.random() - 0.5) * 3;
    f.vz = (dz * 7 + oz * 3) * power * lean + (Math.random() - 0.5) * 3;
    f.vy = (Math.random() - 0.2) * 3 * power;
    f.qx = 0;
    f.qy = 0;
    f.qz = 0;
    f.qw = 1;
    f.wx = (dz * 0.9 + (Math.random() - 0.5) * 0.6) * power;
    f.wy = (Math.random() - 0.5) * 0.4;
    f.wz = (-dx * 0.9 + (Math.random() - 0.5) * 0.6) * power;
    f.col = c.col;
    f.delay = delay;
    f.age = 0;
  }

  /** Chunks with nothing under them (no alive chunk of the layer below overlapping their footprint). */
  private unsupported(t: Tower, out: number[]): void {
    for (let i = 0; i < t.chunks.length; i++) {
      const c = t.chunks[i];
      if (!c.alive || c.layer === 0) continue;
      let ok = false;
      for (const b of t.chunks) {
        if (!b.alive || b.layer !== c.layer - 1) continue;
        if (Math.abs(b.x - c.x) < CH - 0.1 && Math.abs(b.z - c.z) < CH - 0.1) {
          ok = true;
          break;
        }
      }
      if (!ok) out.push(i);
    }
  }

  private readonly scratch: number[] = [];
  private processPending(): void {
    if (!this.pending.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const touched = new Set<Tower>();
    for (const p of this.pending) {
      const t = p.t;
      if (!this.towers.has(t.key)) continue;
      const c = t.chunks[p.part];
      if (!c || !c.alive) continue;
      let dx = p.dx;
      let dz = p.dz;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l < 1e-3) {
        dx = c.x;
        dz = c.z;
        const l2 = Math.sqrt(dx * dx + dz * dz) || 1;
        dx /= l2;
        dz /= l2;
      } else {
        dx /= l;
        dz /= l;
      }
      this.breakChunk(t, p.part, dx, dz, p.power, 0);
      // a spray of cubes where it broke
      this.cubes.eject(p.x, p.y, p.z, 10, 9, false, CUBE_PAL.tower, 0.7, 0);
      touched.add(t);
      t.lastDx = dx;
      t.lastDz = dz;
    }
    this.pending.length = 0;
    // the support wave: everything left hanging falls, a little later the higher it is
    for (const t of touched) {
      let rounds = 0;
      let fell = 0;
      for (;;) {
        const u = this.scratch;
        u.length = 0;
        this.unsupported(t, u);
        if (!u.length || rounds++ > 40) break;
        for (const i of u) {
          this.breakChunk(t, i, t.lastDx, t.lastDz, 0.8, 0.12 * rounds);
          fell++;
        }
      }
      const d = cam.distanceTo(_v.set(t.site.x - o.x, t.base + t.height * 0.5, t.site.z - o.z));
      this.sound.groan(d, Math.min(1.2, 0.3 + fell * 0.05));
      if (fell >= 6) {
        this.stats.felled++;
        ctx.events.emit('toast', { text: `🟩 ${t.site.big ? 'The Pixel Tower' : 'A pixel tower'} is coming down: ${fell} chunks falling` });
        ctx.events.emit('bigMoment', { position: _v.clone(), score: t.site.big ? 2.4 : 1.4, kind: 'voxel.tower', radius: t.height * 2 });
        if (d < 1500 && t.site.big) {
          ctx.game.holdTimeScale('voxel.tower', 0.45);
          this.slowUntil = this.clock + 2.2;
        }
      }
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────

  update(dt: number, active: boolean): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.clock += realDt;
    if (this.slowUntil > 0 && this.clock > this.slowUntil) {
      this.slowUntil = 0;
      ctx.game.holdTimeScale('voxel.tower', null);
    }
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const fax = f.x + o.x;
    const faz = f.z + o.z;
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 2;
      if (active) this.scan(fax, faz);
      else if (this.towers.size) {
        for (const t of this.towers.values()) {
          this.unregister(t);
          this.dropColliders(t);
        }
        this.towers.clear();
        this.dirty = true;
      }
      // D01 handles + colliders for the near ones
      let cols = 0;
      for (const t of this.towers.values()) {
        const dx = t.site.x - fax;
        const dz = t.site.z - faz;
        const d2 = dx * dx + dz * dz;
        if (d2 < D01_R * D01_R) this.register(t);
        else if (d2 > (D01_R + 500) * (D01_R + 500)) this.unregister(t);
        if (d2 < COL_R * COL_R) this.buildColliders(t);
        else if (d2 > (COL_R + 400) * (COL_R + 400)) this.dropColliders(t);
        for (const c of t.colliders) if (c) cols++;
      }
      this.stats.colliders = cols;
    }
    this.processPending();
    let anyFall = false;
    for (let i = 0; i < this.falls.length; i++) if (this.falls[i].on) anyFall = true;
    if (!this.towers.size && !anyFall) {
      this.mesh.visible = false;
      this.mesh.count = 0;
      this.ancSet = false;
      return;
    }
    if (!this.ancSet || Math.abs(fax - this.ancX) > 20000 || Math.abs(faz - this.ancZ) > 20000) {
      this.ancX = fax;
      this.ancZ = faz;
      this.ancSet = true;
      this.dirty = true;
    }
    this.mesh.position.set(this.ancX - o.x, 0, this.ancZ - o.z);
    this.mesh.updateMatrix();
    if (this.dirty) this.writeStatic();
    this.updateFalls(dt);
  }

  private writeStatic(): void {
    this.dirty = false;
    const m = this.mesh;
    let n = 0;
    let chunks = 0;
    for (const t of this.towers.values()) {
      for (const c of t.chunks) {
        if (!c.alive || n >= CAP) continue;
        _p.set(t.site.x + c.x - this.ancX, t.base + c.y, t.site.z + c.z - this.ancZ);
        _q.identity();
        _m.compose(_p, _q, _s);
        m.setMatrixAt(n, _m);
        m.setColorAt(n, _c.setHex(c.col));
        n++;
        chunks++;
      }
    }
    for (let i = n; i < this.staticN; i++) m.setMatrixAt(i, ZERO);
    const hi = Math.max(n, this.staticN);
    this.staticN = n;
    if (hi > 0) {
      addUpdateRange(m.instanceMatrix, 0, hi * 16);
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) {
        addUpdateRange(m.instanceColor, 0, hi * 3);
        m.instanceColor.needsUpdate = true;
      }
    }
    this.stats.towers = this.towers.size;
    this.stats.chunks = chunks;
  }

  private updateFalls(dt: number): void {
    const m = this.mesh;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const g = 20;
    let k = 0;
    let falling = 0;
    for (const f of this.falls) {
      if (!f.on) continue;
      if (f.delay > 0) {
        f.delay -= dt;
      } else {
        f.age += dt;
        f.vy -= g * dt;
        f.x += f.vx * dt;
        f.z += f.vz * dt;
        f.y += f.vy * dt;
        const h = 0.5 * dt;
        const dx = h * (f.wx * f.qw + f.wy * f.qz - f.wz * f.qy);
        const dy = h * (f.wy * f.qw + f.wz * f.qx - f.wx * f.qz);
        const dz = h * (f.wz * f.qw + f.wx * f.qy - f.wy * f.qx);
        const dw = h * (-f.wx * f.qx - f.wy * f.qy - f.wz * f.qz);
        f.qx += dx;
        f.qy += dy;
        f.qz += dz;
        f.qw += dw;
        const inv = 1 / Math.sqrt(f.qx * f.qx + f.qy * f.qy + f.qz * f.qz + f.qw * f.qw);
        f.qx *= inv;
        f.qy *= inv;
        f.qz *= inv;
        f.qw *= inv;
        const floor = this.cubes.floorAt(f.x, f.z);
        if (f.y - CH * 0.45 < floor || f.age > 14) {
          // SHATTER: the chunk lands and bursts into tumbling 4 m cubes
          f.on = false;
          _v.set(f.x - o.x, Math.max(floor, f.y - CH * 0.4), f.z - o.z);
          this.cubes.eject(_v.x, _v.y, _v.z, 12, 14, false, CUBE_PAL.tower, 0.55 + Math.min(0.6, -f.vy * 0.02), 0);
          try {
            ctx.damage?.apply({ position: _v.clone(), radius: 14, impulse: 14, kind: 'crush', source: 'voxel.tower', falloff: 'smooth' });
          } catch {
            /* no D01 */
          }
          ctx.fx.dust(_v, 1.6, 0xe8e0d0);
          const cam = ctx.engine.camera.position;
          this.sound.land(cam.distanceTo(_v), 4, 20);
          continue;
        }
      }
      falling++;
      if (k >= FCAP) continue;
      _p.set(f.x - this.ancX, f.y, f.z - this.ancZ);
      _q.set(f.qx, f.qy, f.qz, f.qw);
      _m.compose(_p, _q, _s);
      m.setMatrixAt(CAP + k, _m);
      m.setColorAt(CAP + k, _c.setHex(f.col));
      k++;
    }
    for (let i = k; i < FCAP; i++) m.setMatrixAt(CAP + i, ZERO);
    this.stats.falling = falling;
    m.count = falling > 0 ? CAP + FCAP : this.staticN;
    m.visible = m.count > 0;
    if (falling > 0 || this.wasFalling) {
      addUpdateRange(m.instanceMatrix, CAP * 16, FCAP * 16);
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) {
        addUpdateRange(m.instanceColor, CAP * 3, FCAP * 3);
        m.instanceColor.needsUpdate = true;
      }
    }
    this.wasFalling = falling > 0;
  }
  private wasFalling = false;

  // ─────────────────────────────── API ───────────────────────────────

  /** The nearest standing tower (ABSOLUTE site) within r, the big Pixel Tower first when `big`. */
  nearest(ax: number, az: number, r: number, big = false): TowerSite | null {
    const list = this.sitesNear(ax, az, r);
    if (big) {
      const b = list.find((t) => t.big);
      if (b) return b;
    }
    return list[0] ?? null;
  }

  /** Fell a built tower from its base toward a heading (unit dx / dz). */
  topple(key: string, dx: number, dz: number): number {
    const t = this.towers.get(key);
    if (!t) return 0;
    const before = this.stats.broken;
    for (let i = 0; i < t.chunks.length; i++) {
      const c = t.chunks[i];
      if (c.alive && c.layer === 0 && (c.x * dx + c.z * dz >= -0.1 || t.chunks.filter((x) => x.layer === 0).length <= 4)) {
        this.pending.push({ t, part: i, x: t.site.x + c.x - this.ctx.origin.offset.x, y: t.base + c.y, z: t.site.z + c.z - this.ctx.origin.offset.z, dx, dz, power: 1.6 });
      }
    }
    this.processPending();
    return this.stats.broken - before;
  }

  tower(key: string): { base: number; height: number; standing: number; total: number } | null {
    const t = this.towers.get(key);
    return t ? { base: t.base, height: t.height, standing: t.standing, total: t.chunks.length } : null;
  }

  /** World restore: every broken chunk stands again. */
  restore(): void {
    this.broken.clear();
    for (const t of this.towers.values()) {
      this.unregister(t);
      this.dropColliders(t);
    }
    this.towers.clear();
    for (const f of this.falls) f.on = false;
    this.scanT = 0;
    this.dirty = true;
  }

  dispose(): void {
    for (const t of this.towers.values()) {
      this.unregister(t);
      this.dropColliders(t);
    }
    this.towers.clear();
    if (this.slowUntil > 0) this.ctx.game.holdTimeScale('voxel.tower', null);
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}
