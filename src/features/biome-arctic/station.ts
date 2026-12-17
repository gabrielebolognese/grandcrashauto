import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { libMaterial, sharedBasic } from '../../core/materials';
import { G, RAPIER as R, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { SEA_ICE } from '../../world/env/seaIce';
import type { DamageHit, DestructibleHandle } from '../damage/types';

/**
 * B08 · the RESEARCH STATION (`arctic.station`): one per 20 km arctic cell (75 %), on flat ground 180–700 m inland of
 * a sea shore, facing the frozen sea. Five red / yellow domes in an arc, two long huts, a 12 m radar dome on its tower,
 * a 40 m antenna mast with guy wires and a red beacon, three fuel tanks, the generator shed with its transformer, and
 * a 1.6 km ICE RUNWAY marked by lights on the sea ice in front (when the sea is there).
 * 4 draw calls (unit cubes + cylinders + spheres in ic.flat, lamps in basic), one fixed body, D01 per piece:
 *  - fuel tanks EXPLODE (D01 `explodes`: they chain each other), huts / shed / domes flatten into rubble,
 *  - the MAST topples (a 2.2 s fall about its foot, a dust thud where it lands), the RADOME breaks off its tower and
 *    ROLLS away as a 12 m ball, the TRANSFORMER blows: sparks, a bang, every light goes out.
 *  - AURORA STORM overload (`overload()`): the radar dish sparks and arcs for 6 s, then a scripted D01 'electric'
 *    hit blows the transformer.
 * Station frame: origin = site ground, +Z = toward the sea (yaw baked in the root), y up.
 */

const CELL = 20000;
const SALT = 8901;
const MIX = newBiomeMix();
const SEA = newSeaInfo();
const INFO = newInfo();
const RED = 0xd8452f;
const YELLOW = 0xf2c13c;
const WHITE = 0xeef2f6;
const GREY = 0x8a9096;
const DARK = 0x3a3e44;

export interface StationSite {
  key: string;
  ax: number;
  az: number;
  y: number;
  /** unit direction toward the sea (ABSOLUTE frame) */
  sx: number;
  sz: number;
  /** distance to the shore (m) along the sea direction, runway start/length (0 = no runway) */
  shore: number;
  runway: number;
  name: string;
}

let arcticIdx = -2;
function arcticAt(ax: number, az: number): boolean {
  if (arcticIdx === -2) arcticIdx = biomeIndexOf('arctic');
  if (arcticIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === arcticIdx && m.t + m.u < 0.3;
}

const NAMES = ['Polaris', 'Borealis', 'Frostline', 'Halley', 'Nordlys', 'Kestrel', 'Rime', 'Aurora', 'Glacier', 'Tern', 'Skua', 'Qilak'];
const SITES = new Map<number, StationSite | null>();

/** The station of a 20 km cell (memoized; ~0.5 ms cold). */
export function stationAtCell(i: number, j: number, seed = CONFIG.game.seed): StationSite | null {
  const key = i * 100003 + j;
  const hit = SITES.get(key);
  if (hit !== undefined) return hit;
  let best: StationSite | null = null;
  let bestScore = Infinity;
  if (hash2(seed, i, j, SALT) < 0.75) {
    for (let k = 0; k < 18; k++) {
      const x = (i + 0.1 + 0.8 * hash2(seed, i, j, SALT + 1 + k * 2)) * CELL;
      const z = (j + 0.1 + 0.8 * hash2(seed, i, j, SALT + 2 + k * 2)) * CELL;
      const c = seaSigned(x, z, seed, SEA).c;
      if (c < 180 || c > 700) continue;
      if (!arcticAt(x, z)) continue;
      const h = sampleTerrain(x, z, INFO, seed);
      if (h < 3 || h > 90) continue;
      let lo = h;
      let hi = h;
      for (let a = 0; a < 6; a++) {
        const ang = (a / 6) * Math.PI * 2;
        const g = sampleTerrain(x + Math.cos(ang) * 55, z + Math.sin(ang) * 55, INFO, seed);
        lo = Math.min(lo, g);
        hi = Math.max(hi, g);
      }
      const score = hi - lo + Math.abs(c - 320) / 120;
      if (hi - lo > 7 || score >= bestScore) continue;
      // toward the sea: −∇c
      const e = 40;
      let gx = seaSigned(x + e, z, seed, SEA).c - seaSigned(x - e, z, seed, SEA).c;
      let gz = seaSigned(x, z + e, seed, SEA).c - seaSigned(x, z - e, seed, SEA).c;
      const gl = Math.sqrt(gx * gx + gz * gz);
      if (!(gl > 1e-3)) continue;
      gx /= -gl;
      gz /= -gl;
      bestScore = score;
      best = { key: `${i}_${j}`, ax: x, az: z, y: (lo + hi) / 2, sx: gx, sz: gz, shore: c, runway: 0, name: `${NAMES[Math.floor(hash2(seed, i, j, SALT + 60) * NAMES.length)]} Station` };
    }
  }
  if (best) {
    // the ice runway: 1.6 km straight out over the frozen sea, starting 150 m past the shore
    const start = best.shore + 150;
    let ok = true;
    for (let s = 0; s <= 10 && ok; s++) {
      const d = start + (s / 10) * 1600;
      for (const side of [-30, 30]) {
        const px = best.ax + best.sx * d - best.sz * side;
        const pz = best.az + best.sz * d + best.sx * side;
        if (seaSigned(px, pz, seed, SEA).c > -50) ok = false;
      }
    }
    if (ok) best.runway = 1600;
  }
  SITES.set(key, best);
  if (SITES.size > 400) SITES.clear();
  return best;
}

/** The nearest station within `rings` cells of ABSOLUTE (ax, az). */
export function nearestStation(ax: number, az: number, rings = 1): StationSite | null {
  const ci = Math.floor(ax / CELL);
  const cj = Math.floor(az / CELL);
  let best: StationSite | null = null;
  let bd = Infinity;
  for (let dj = -rings; dj <= rings; dj++) {
    for (let di = -rings; di <= rings; di++) {
      const s = stationAtCell(ci + di, cj + dj);
      if (!s) continue;
      const d = (s.ax - ax) * (s.ax - ax) + (s.az - az) * (s.az - az);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
  }
  return best;
}

// ─────────────────────────────── geometry ───────────────────────────────
let CUBE: THREE.BoxGeometry | null = null;
let CYL: THREE.CylinderGeometry | null = null;
let SPH: THREE.SphereGeometry | null = null;
let LAMP: THREE.SphereGeometry | null = null;
const cube = () => (CUBE ??= new THREE.BoxGeometry(1, 1, 1));
const cyl = () => (CYL ??= (() => {
  const g = new THREE.CylinderGeometry(0.5, 0.5, 1, 14);
  g.translate(0, 0.5, 0); // base at y = 0
  return g;
})());
const sph = () => (SPH ??= new THREE.SphereGeometry(1, 22, 14));
const lampGeo = () => (LAMP ??= new THREE.SphereGeometry(0.5, 8, 6));
const lampMat = () => sharedBasic({ color: 0xffffff });

export function stationWarmList(ctx: GameContext): { material: THREE.Material; instanced?: true | 'color'; geometry?: THREE.BufferGeometry }[] {
  return [
    { material: libMaterial('ic.flat', ctx), instanced: 'color', geometry: cyl() },
    { material: lampMat(), instanced: 'color', geometry: lampGeo() },
  ];
}

type PieceKind = 'hut' | 'dome' | 'tank' | 'mast' | 'radar' | 'shed' | 'transformer' | 'misc';
interface Inst {
  mesh: 0 | 1 | 2; // cube, cyl, sphere
  id: number;
  m: THREE.Matrix4;
}
interface Piece {
  kind: PieceKind;
  insts: Inst[];
  cols: number[];
  center: THREE.Vector3; // station frame
  half: THREE.Vector3;
  h: DestructibleHandle | null;
  dead: boolean;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };

/** A built station (root group at the site, LOCAL; shifted by core). */
export class Station {
  readonly root = new THREE.Group();
  private meshes: THREE.InstancedMesh[] = [];
  private lamps: THREE.InstancedMesh;
  private lampColors: number[] = [];
  private body: RAPIER.RigidBody | null = null;
  private pieces: Piece[] = [];
  private queue: (() => void)[] = [];
  private mastFall: { t: number; ax: THREE.Vector3; piece: Piece; base: THREE.Matrix4[] } | null = null;
  private ball: { handle: number; inst: Inst; t: number } | null = null;
  lightsOut = false;
  private sparkT = 0;
  overloadT = 0;
  destroyed = 0;
  private beaconT = 0;
  private beaconIdx = -1;

  constructor(private ctx: GameContext, readonly site: StationSite) {
    this.root.name = 'arctic.station';
    this.root.userData.owner = 'arctic';
    const mat = libMaterial('ic.flat', ctx);
    const caps = [90, 24, 10];
    const geos = [cube(), cyl(), sph()];
    for (let k = 0; k < 3; k++) {
      const im = new THREE.InstancedMesh(geos[k], mat, caps[k]);
      im.count = 0;
      im.castShadow = true;
      im.receiveShadow = true;
      im.name = `arctic.station.${['cubes', 'cyl', 'sph'][k]}`;
      this.meshes.push(im);
      this.root.add(im);
    }
    this.lamps = new THREE.InstancedMesh(lampGeo(), lampMat(), 140);
    this.lamps.count = 0;
    this.lamps.name = 'arctic.station.lamps';
    this.root.add(this.lamps);
  }

  /** Build at the site (LOCAL origin offset applied now). */
  build(): void {
    const ctx = this.ctx;
    const S = this.site;
    const o = ctx.origin.offset;
    const yaw = Math.atan2(S.sx, S.sz); // +Z → the sea direction
    this.root.position.set(S.ax - o.x, S.y - 0.3, S.az - o.z);
    this.root.rotation.set(0, yaw, 0);
    this.root.updateMatrixWorld(true);
    _q.setFromEuler(_e.set(0, yaw, 0));
    const bd = R.RigidBodyDesc.fixed().setTranslation(this.root.position.x, this.root.position.y, this.root.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    this.body = ctx.physics.world.createRigidBody(bd);
    // ── domes in an arc (red / yellow) on low rings ──
    const domes: [number, number, number][] = [[-30, -10, 6], [-16, -19, 6.5], [0, -23, 7], [16, -19, 6.5], [30, -10, 6]];
    domes.forEach(([x, z, r], k) => {
      const P = this.piece('dome', x, r * 0.5, z, r, r * 0.6, r);
      this.cylA(P, x, 0, z, r * 1.02, 1.0, GREY);
      this.sphA(P, x, 0.8, z, r, k % 2 ? YELLOW : RED);
      for (let w = 0; w < 4; w++) {
        const a = (w / 4) * Math.PI - Math.PI / 2 + 0.3;
        this.lamp(x + Math.sin(a) * r * 0.97, 2.2, z + Math.cos(a) * r * 0.97, 0.5, 0xffd08a);
      }
      this.ballCol(P, x, 0.8, z, r);
    });
    // ── two long huts ──
    const huts: [number, number, number][] = [[-22, 8, RED], [20, 12, YELLOW]];
    for (const [x, z, col] of huts) {
      const P = this.piece('hut', x, 2.2, z, 13, 2.4, 3.6);
      this.cubeA(P, x, 2, z, 26, 4, 7, col);
      this.cubeA(P, x, 4.25, z, 26.6, 0.5, 7.6, WHITE);
      for (let w = -5; w <= 5; w++) this.lamp(x + w * 2.2, 2.4, z + 3.56, 0.55, 0xffdca0);
      this.boxCol(P, x, 2.2, z, 13.3, 2.4, 3.8);
    }
    // ── the radar dome on its tower ──
    {
      const P = this.piece('radar', 0, 10, 6, 6, 10, 6);
      this.cubeA(P, 0, 4, 6, 5, 8, 5, GREY);
      this.sphA(P, 0, 8 + 5.6, 6, 6, 0xf4f6f8);
      this.boxCol(P, 0, 4, 6, 2.5, 4, 2.5);
      this.ballCol(P, 0, 13.6, 6, 6);
    }
    // ── the 40 m antenna mast (3 sections, guy wires, a red beacon) ──
    {
      const P = this.piece('mast', -42, 20, 4, 0.6, 20, 0.6);
      for (let k = 0; k < 3; k++) this.cubeA(P, -42, 13.33 * k + 6.66, 4, 0.7 - k * 0.12, 13.33, 0.7 - k * 0.12, k % 2 ? WHITE : RED);
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2 + 0.4;
        const fx = Math.cos(a) * 18;
        const fz = Math.sin(a) * 18;
        // a thin cable from 34 m up the mast to its anchor
        const L = Math.sqrt(fx * fx + fz * fz + 34 * 34);
        _p.set(-42 + fx / 2, 17, 4 + fz / 2);
        _n.set(fx, -34, fz).normalize();
        _q.setFromUnitVectors(new THREE.Vector3(0, 1, 0), _n);
        _s.set(0.07, L, 0.07);
        this.inst(P, 0, _m.compose(_p, _q, _s), 0x2a2c30);
      }
      this.beaconIdx = this.lamp(-42, 40.6, 4, 1.1, 0xff2a1a);
      this.boxCol(P, -42, 20, 4, 0.45, 20, 0.45);
    }
    // ── three fuel tanks (they explode and chain) ──
    const tanks: [number, number][] = [[36, 4], [36, 13], [44, 8.5]];
    for (const [x, z] of tanks) {
      const P = this.piece('tank', x, 3, z, 3.4, 3, 3.4);
      this.cylA(P, x, 0, z, 6.6, 6, WHITE);
      this.cylA(P, x, 4.2, z, 6.7, 0.8, RED);
      this.cylCol(P, x, 3, z, 3.3, 3);
    }
    // ── generator shed + transformer ──
    {
      const P = this.piece('shed', 40, 2.3, -8, 4.5, 2.3, 3);
      this.cubeA(P, 40, 2.25, -8, 9, 4.5, 6, 0x6f7f74);
      this.cubeA(P, 40, 4.7, -8, 9.4, 0.4, 6.4, WHITE);
      this.cylA(P, 43, 4.5, -6, 0.5, 3, DARK);
      this.boxCol(P, 40, 2.3, -8, 4.6, 2.3, 3.1);
      this.lamp(35.4, 3.8, -8, 0.5, 0xffe2a0);
    }
    {
      const P = this.piece('transformer', 33.5, 1.5, -11, 1.1, 1.5, 1.1);
      this.cubeA(P, 33.5, 1.5, -11, 2.2, 3, 2.2, DARK);
      this.cylA(P, 33, 3, -11, 0.35, 0.9, 0xb8c0c8);
      this.cylA(P, 34, 3, -11, 0.35, 0.9, 0xb8c0c8);
      this.boxCol(P, 33.5, 1.5, -11, 1.1, 1.5, 1.1);
    }
    // ── a windsock pole and a few lamp posts ──
    {
      const P = this.piece('misc', 8, 3, 30, 0.2, 3, 0.2);
      this.cylA(P, 8, 0, 30, 0.2, 7, GREY);
      this.cubeA(P, 9, 6.5, 30, 2, 0.5, 0.5, 0xff7a1a);
    }
    for (const [x, z] of [[-10, 18], [10, 22], [-38, -4], [26, -2]] as [number, number][]) {
      const P = this.piece('misc', x, 2, z, 0.2, 2, 0.2);
      this.cylA(P, x, 0, z, 0.2, 4.5, DARK);
      this.lamp(x, 4.7, z, 0.6, 0xfff0c8);
    }
    // ── the ice runway lights (on the sea ice, 1.6 km straight out) ──
    if (S.runway > 0) {
      const iceY = CONFIG.world.waterLevel + SEA_ICE.top + 0.25 - (S.y - 0.3);
      const z0 = S.shore + 150;
      for (let d = 0; d <= S.runway; d += 64) {
        this.lamp(-24, iceY, z0 + d, 0.7, d < 10 ? 0x4cff7a : d > S.runway - 64 ? 0xff3a2a : 0xfff4d8);
        this.lamp(24, iceY, z0 + d, 0.7, d < 10 ? 0x4cff7a : d > S.runway - 64 ? 0xff3a2a : 0xfff4d8);
      }
      for (let x = -18; x <= 18; x += 6) this.lamp(x, iceY, z0, 0.6, 0x4cff7a);
    }
    for (const im of this.meshes) {
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
      im.computeBoundingSphere();
    }
    this.lamps.instanceMatrix.needsUpdate = true;
    if (this.lamps.instanceColor) this.lamps.instanceColor.needsUpdate = true;
    this.lamps.computeBoundingSphere();
    ctx.engine.scene.add(this.root);
    this.register();
  }

  // ── builders ──
  private piece(kind: PieceKind, x: number, y: number, z: number, hx: number, hy: number, hz: number): Piece {
    const p: Piece = { kind, insts: [], cols: [], center: new THREE.Vector3(x, y, z), half: new THREE.Vector3(hx, hy, hz), h: null, dead: false };
    this.pieces.push(p);
    return p;
  }
  private inst(P: Piece, mesh: 0 | 1 | 2, m: THREE.Matrix4, color: number): void {
    const im = this.meshes[mesh];
    const id = im.count;
    if (id >= im.instanceMatrix.count) return;
    im.count = id + 1;
    im.setMatrixAt(id, m);
    im.setColorAt(id, _c.set(color));
    P.insts.push({ mesh, id, m: m.clone() });
  }
  private cubeA(P: Piece, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number): void {
    this.inst(P, 0, _m.compose(_p.set(x, y, z), _q.identity(), _s.set(sx, sy, sz)), color);
  }
  private cylA(P: Piece, x: number, y: number, z: number, d: number, h: number, color: number): void {
    this.inst(P, 1, _m.compose(_p.set(x, y, z), _q.identity(), _s.set(d, h, d)), color);
  }
  private sphA(P: Piece, x: number, y: number, z: number, r: number, color: number): void {
    this.inst(P, 2, _m.compose(_p.set(x, y, z), _q.identity(), _s.set(r, r, r)), color);
  }
  private lamp(x: number, y: number, z: number, r: number, color: number): number {
    const id = this.lamps.count;
    if (id >= this.lamps.instanceMatrix.count) return -1;
    this.lamps.count = id + 1;
    this.lamps.setMatrixAt(id, _m.compose(_p.set(x, y, z), _q.identity(), _s.set(r, r, r)));
    this.lamps.setColorAt(id, _c.set(color));
    this.lampColors.push(color);
    return id;
  }
  private addCol(P: Piece, d: RAPIER.ColliderDesc): void {
    if (!this.body) return;
    const c = this.ctx.physics.world.createCollider(d.setCollisionGroups(groups(G.WORLD)).setFriction(0.7), this.body);
    this.ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { station: this.site.key } });
    P.cols.push(c.handle);
  }
  private boxCol(P: Piece, x: number, y: number, z: number, hx: number, hy: number, hz: number): void {
    this.addCol(P, R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z));
  }
  private ballCol(P: Piece, x: number, y: number, z: number, r: number): void {
    this.addCol(P, R.ColliderDesc.ball(r).setTranslation(x, y, z));
  }
  private cylCol(P: Piece, x: number, y: number, z: number, r: number, hh: number): void {
    this.addCol(P, R.ColliderDesc.cylinder(hh, r).setTranslation(x, y, z));
  }

  /** Station frame → LOCAL world. */
  private toWorld(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld();
    return out.copy(v).applyMatrix4(this.root.matrixWorld);
  }

  // ─────────────────────────────── D01 ───────────────────────────────
  private register(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const yaw = this.root.rotation.y;
    for (const P of this.pieces) {
      if (P.kind === 'misc') continue;
      const hp = P.kind === 'tank' ? 110 : P.kind === 'transformer' ? 60 : P.kind === 'mast' ? 260 : P.kind === 'radar' ? 380 : P.kind === 'dome' ? 420 : 650;
      P.h = dmg.register({
        kind: P.kind === 'hut' || P.kind === 'shed' ? 'building' : P.kind === 'transformer' ? 'prop' : 'structure',
        material: 'metal',
        center: this.toWorld(P.center, _w),
        half: P.half.clone(),
        yaw,
        hp,
        height: P.half.y * 2,
        colliders: P.cols.slice(),
        owner: this,
        explodes: P.kind === 'tank' ? { radius: 18, impulse: 2800, delay: [0.12, 0.5], ignite: 1 } : undefined,
        onHit: () => {},
        onDestroyed: (_h: DestructibleHandle, hit: DamageHit | null) => {
          // never touch colliders / bodies inside D01's callback: next update
          this.queue.push(() => this.kill(P, hit));
        },
        onRestore: () => {
          this.queue.push(() => this.restore());
        },
      });
    }
  }

  private needRebuild = false;
  private restore(): void {
    this.needRebuild = true;
  }
  /** The owner rebuilds the whole station when D01 restores a piece. */
  get wantsRebuild(): boolean {
    return this.needRebuild;
  }

  private hide(P: Piece): void {
    for (const I of P.insts) {
      const im = this.meshes[I.mesh];
      im.setMatrixAt(I.id, ZERO);
      im.instanceMatrix.needsUpdate = true;
    }
  }

  private dropCols(P: Piece): void {
    const w = this.ctx.physics.world;
    for (const h of P.cols) {
      const c = w.getCollider(h);
      if (c) this.ctx.physics.removeCollider(c);
    }
    P.cols.length = 0;
  }

  private kill(P: Piece, hit: DamageHit | null): void {
    if (P.dead) return;
    P.dead = true;
    this.destroyed++;
    const ctx = this.ctx;
    const c = this.toWorld(P.center, _w);
    const dmg = ctx.damage;
    if (P.kind === 'mast') {
      this.dropCols(P);
      // topple about its foot, away from the hit
      const dir = hit ? _n.copy(c).sub(hit.input.position).setY(0) : _n.set(Math.random() - 0.5, 0, Math.random() - 0.5);
      if (dir.lengthSq() < 1e-4) dir.set(1, 0, 0);
      dir.normalize();
      // station-frame axis (horizontal, perpendicular to the fall direction)
      const inv = _m2.copy(this.root.matrixWorld).invert();
      const dl = dir.clone().transformDirection(inv);
      const ax = new THREE.Vector3(dl.z, 0, -dl.x).normalize();
      this.mastFall = { t: 0, ax, piece: P, base: P.insts.map((I) => I.m.clone()) };
      ctx.events.emit('toast', { text: `📡 ${this.site.name}: the mast is coming down` });
      return;
    }
    if (P.kind === 'radar') {
      this.dropCols(P);
      // the tower folds; the radome breaks off and rolls away as a 12 m ball
      const tower = P.insts[0];
      const im0 = this.meshes[0];
      _m.copy(tower.m);
      _m.decompose(_p, _q, _s);
      _s.y *= 0.4;
      _p.y = _s.y / 2;
      im0.setMatrixAt(tower.id, _m.compose(_p, _q, _s));
      im0.instanceMatrix.needsUpdate = true;
      const dome = P.insts[1];
      const pw = this.toWorld(_p.set(0, 13.6, 6), new THREE.Vector3());
      const bd = R.RigidBodyDesc.dynamic().setTranslation(pw.x, pw.y, pw.z).setLinearDamping(0.05).setAngularDamping(0.2);
      const b = ctx.physics.world.createRigidBody(bd);
      const cd = R.ColliderDesc.ball(6).setDensity(14).setFriction(0.6).setRestitution(0.25).setCollisionGroups(groups(G.DEBRIS, G.ALL));
      const col = ctx.physics.world.createCollider(cd, b);
      ctx.physics.tag(col, { kind: 'debris', material: 'metal', data: { radome: 1 } });
      const push = hit ? _n.copy(pw).sub(hit.input.position).setY(0) : _n.set(Math.random() - 0.5, 0, Math.random() - 0.5);
      if (push.lengthSq() < 1e-4) push.set(1, 0, 0);
      push.normalize().multiplyScalar(b.mass() * 9);
      b.applyImpulse({ x: push.x, y: b.mass() * 4, z: push.z }, true);
      this.ball = { handle: b.handle, inst: dome, t: 0 };
      ctx.fx.explosion(pw, 1.2);
      dmg?.debris.burst(pw, { count: 10, size: 1.2, look: 'metal', color: 0xf4f6f8, speed: 10 });
      return;
    }
    this.hide(P);
    this.dropCols(P);
    if (P.kind === 'transformer') {
      ctx.fx.explosion(c, 0.8);
      for (let k = 0; k < 6; k++) ctx.fx.sparks(c, _n.set(Math.random() - 0.5, 1, Math.random() - 0.5).normalize(), 1.4);
      this.setLights(false);
      ctx.events.emit('toast', { text: `⚡ ${this.site.name}: the transformer blew — lights out` });
      return;
    }
    const size = Math.max(P.half.x, P.half.z);
    dmg?.rubble.addPile({ center: _p.set(c.x, c.y - P.half.y, c.z), halfX: P.half.x * 1.1, halfZ: P.half.z * 1.1, height: Math.max(1.2, P.half.y * 0.5), yaw: this.root.rotation.y, look: 'metal', color: P.kind === 'dome' ? RED : P.kind === 'tank' ? WHITE : 0x8a6a5a, smoke: 1 });
    dmg?.debris.burst(c, { count: Math.min(16, 4 + Math.round(size)), size: Math.min(2.2, 0.5 + size * 0.15), look: 'metal', color: P.kind === 'dome' ? RED : WHITE, speed: 12, hot: P.kind === 'tank' ? 1 : 0 });
    if (P.kind === 'tank') ctx.fx.fuelFire?.({ position: c.clone(), size: 5, duration: 40, onWater: false });
    if (P.kind === 'hut' || P.kind === 'shed') this.setLights(false, P);
  }

  private setLights(on: boolean, near?: Piece): void {
    if (!near) this.lightsOut = !on;
    const L = this.lamps;
    for (let i = 0; i < L.count; i++) {
      if (near) {
        L.getMatrixAt(i, _m);
        _p.setFromMatrixPosition(_m);
        if (Math.abs(_p.x - near.center.x) > near.half.x + 1 || Math.abs(_p.z - near.center.z) > near.half.z + 1) continue;
      }
      L.setColorAt(i, _c.set(on ? this.lampColors[i] : 0x15181c));
    }
    if (L.instanceColor) L.instanceColor.needsUpdate = true;
  }

  /** A scripted aurora overload: the dish arcs for `s` seconds, then the transformer blows (D01 'electric'). */
  overload(s = 6): string {
    if (this.overloadT > 0) return 'already overloading';
    const T = this.pieces.find((p) => p.kind === 'transformer');
    if (!T || T.dead) return 'the transformer is already gone';
    this.overloadT = s;
    this.sparkT = 0;
    return `${this.site.name}: the radar dish overloads (arcs for ${s} s, then the transformer blows)`;
  }

  update(dt: number): void {
    // deferred D01 actions
    while (this.queue.length) this.queue.shift()!();
    const ctx = this.ctx;
    // the mast falls
    const F = this.mastFall;
    if (F) {
      F.t += dt;
      const k = Math.min(1, F.t / 2.2);
      const ang = (Math.PI / 2 - 0.05) * k * k;
      _q.setFromAxisAngle(F.ax, ang);
      const foot = _p.set(-42, 0, 4);
      for (let i = 0; i < F.piece.insts.length; i++) {
        const I = F.piece.insts[i];
        const im = this.meshes[I.mesh];
        // rotate about the foot: T(foot) · R · T(−foot) · M
        _m.makeTranslation(-foot.x, -foot.y, -foot.z).premultiply(_m2.makeRotationFromQuaternion(_q)).premultiply(_m2.makeTranslation(foot.x, foot.y, foot.z));
        im.setMatrixAt(I.id, _m.multiply(F.base[i]));
        im.instanceMatrix.needsUpdate = true;
      }
      if (this.beaconIdx >= 0) {
        _s.set(-42, 40.6, 4).sub(foot).applyQuaternion(_q).add(foot);
        this.lamps.setMatrixAt(this.beaconIdx, _m.compose(_s, _q.identity(), _w.set(1.1, 1.1, 1.1)));
        this.lamps.instanceMatrix.needsUpdate = true;
      }
      if (k >= 1) {
        this.mastFall = null;
        // the thud: dust along where it lies, a shake
        const dirL = _n.set(0, 1, 0).applyAxisAngle(F.ax, Math.PI / 2 - 0.05);
        for (let d = 8; d <= 40; d += 8) {
          const p = this.toWorld(_p.set(-42 + dirL.x * d, 0.5, 4 + dirL.z * d), _w);
          ctx.fx.dust(p, 1.2, 0xeef4fa);
        }
        ctx.cameraRig.shake(0.35, 0.6);
      }
    }
    // the radome rolls
    const B = this.ball;
    if (B) {
      B.t += dt;
      const b = ctx.physics.world.getRigidBody(B.handle);
      if (!b || B.t > 60) {
        if (b) ctx.physics.removeBody(b);
        this.meshes[B.inst.mesh].setMatrixAt(B.inst.id, ZERO);
        this.meshes[B.inst.mesh].instanceMatrix.needsUpdate = true;
        this.ball = null;
      } else {
        const t = b.translation(_t as RAPIER.Vector);
        const r = b.rotation(_r as RAPIER.Rotation);
        this.root.updateMatrixWorld();
        _m2.copy(this.root.matrixWorld).invert();
        _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(6, 6, 6));
        this.meshes[B.inst.mesh].setMatrixAt(B.inst.id, _m.premultiply(_m2));
        this.meshes[B.inst.mesh].instanceMatrix.needsUpdate = true;
      }
    }
    // the overload: arcs over the dish, then the transformer
    if (this.overloadT > 0) {
      this.overloadT -= dt;
      this.sparkT -= dt;
      if (this.sparkT <= 0) {
        this.sparkT = 0.08 + Math.random() * 0.15;
        const p = this.toWorld(_p.set((Math.random() - 0.5) * 9, 12 + Math.random() * 7, 6 + (Math.random() - 0.5) * 9), _w);
        ctx.fx.sparks(p, _n.set(Math.random() - 0.5, 0.6, Math.random() - 0.5).normalize(), 1 + Math.random());
        if (Math.random() < 0.3) ctx.fx.flash?.(p.x, p.y, p.z, 2.5, 0.12, 60);
        if (Math.random() < 0.15) ctx.env.addFlash?.(0.25, 0.25, 0x7affc0);
      }
      if (this.overloadT <= 0) {
        const T = this.pieces.find((q) => q.kind === 'transformer');
        if (T && !T.dead) {
          const p = this.toWorld(T.center, new THREE.Vector3());
          if (ctx.damage) ctx.damage.apply({ position: p, radius: 6, impulse: 900, kind: 'electric', damage: 400, source: 'arctic.aurora' });
          else this.kill(T, null);
        }
      }
    }
    // the mast's red beacon blinks
    if (this.beaconIdx >= 0 && !this.lightsOut) {
      this.beaconT += dt;
      const on = this.beaconT % 1.6 < 0.5;
      this.lamps.setColorAt(this.beaconIdx, _c.set(on ? 0xff2a1a : 0x401008));
      if (this.lamps.instanceColor) this.lamps.instanceColor.needsUpdate = true;
    }
  }

  /** The point to look at / aim at (LOCAL). */
  aimPoint(out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(_p.set(0, 10, 0), out);
  }

  stats(): { name: string; destroyed: number; lightsOut: boolean; runway: number; overloading: boolean } {
    return { name: this.site.name, destroyed: this.destroyed, lightsOut: this.lightsOut, runway: this.site.runway, overloading: this.overloadT > 0 };
  }

  dispose(): void {
    const ctx = this.ctx;
    for (const P of this.pieces) {
      P.h?.unregister();
      P.h = null;
    }
    if (this.ball) {
      const b = ctx.physics.world.getRigidBody(this.ball.handle);
      if (b) ctx.physics.removeBody(b);
      this.ball = null;
    }
    if (this.body) {
      const b = ctx.physics.world.getRigidBody(this.body.handle);
      if (b) ctx.physics.removeBody(b);
      this.body = null;
    }
    this.root.removeFromParent();
    for (const im of this.meshes) im.dispose();
    this.lamps.dispose();
  }
}
