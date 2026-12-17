import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { StructureSite } from '../structures/types';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import type { SegmentDef, LinkDef, StructureHandle } from '../collapse/types';
import { prewarm } from '../../core/warm';
import { GL, SG, stripMaterial } from './geo';
import { BLVD, CROSS, GRADE, LAKE, ROUND, SIGNS, TOWERS, type SignDef, type TowerDef } from './layout';
import { frameOf, type StripFrame } from './gen';
import { podium, towerBands, type BandOut } from './towers';
import { WELCOME_LEG, signFrame, signTubes, tubeGeometry, tubeLocal, tubeMaterial, type Tube } from './signs';
import { buildFar, type FarLod } from './far';
import { STRIP } from './config';
import type { SlotMachine } from './slot';
import type { Roulette } from './roulette';
import type { Fountain } from './fountain';
import type { Show } from './show';
import type { StripSound } from './sound';
import type { StripCrowds } from './crowd';

/**
 * T5-N04 · One Jackpot Strip (built by the S01 streamer through StripSystem). Far: one silhouette + the sky beam and
 * the pink glow dome (visible from 15 km). Near (≤ STRIP.nearR, sliced through ctx.tasks): the deck (boulevard, median
 * palms, roundabout ring, cross road, promenade, lake basin) + the podiums in ONE static mesh; the tower bands, the
 * sign frames and the turntable in ONE BatchedMesh; every neon tube of every sign in ONE InstancedMesh; parentless
 * colliders (core shifts them): the deck slab, podiums, lake rim, tower bands (bound to the D03 bands), sign pylons.
 * Root: top-level, unrotated, at the frame origin (LOCAL x / z, y = the deck height at the origin); strip-frame →
 * root-relative = rotate by the frame yaw (`rel`).
 */

const UP = new THREE.Vector3(0, 1, 0);
const XAX = new THREE.Vector3(1, 0, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

export interface TowerRt {
  def: TowerDef;
  index: number;
  /** strip-frame yaw of the tower (its +X faces the boulevard) */
  yaw: number;
  bands: BandOut[];
  ids: number[];
  /** root-relative rest frames (instance matrices) */
  rest: THREE.Matrix4[];
  /** LOCAL rest centre of each band (for D03 + colliders) */
  cols: number[][];
  h: StructureHandle | null;
  /** Own fall logic (the Dice Stack: real dice bodies, no D03): down? / bring it down now. */
  isDown?: () => boolean;
  collapse?: () => void;
}

export interface SignRt {
  def: SignDef;
  index: number;
  id: number;
  tubes: Tube[];
  t0: number;
  /** tube matrices in the sign frame */
  local: THREE.Matrix4[];
  /** 0 standing · 1 falling · 2 down */
  state: number;
  ang: number;
  vel: number;
  dir: number;
  off: Uint8Array;
  wave: number;
  waveFrom: number;
  sparks: number;
  dmg: DestructibleHandle | null;
  col: number[];
}

/** Hooks the gameplay modules plug into (slot machine, roulette, fountain, implosion). */
export interface StripPart {
  /** Add to the static deck mesh (strip frame) before it is built. */
  addStatic?(g: SG, s: Strip): void;
  build?(s: Strip): Generator<void, void, void>;
  fixed?(dt: number): void;
  update?(dt: number): void;
  shift?(dx: number, dz: number): void;
  reset?(): void;
  dispose?(): void;
}

export class Strip {
  readonly f: StripFrame;
  readonly root: THREE.Group;
  readonly name: string;
  readonly key: string;
  /** distance (m) from the focus to the nearest point of the boulevard axis, strip-frame focus position */
  dist = Infinity;
  fx = 0;
  fz = 0;
  far: FarLod | null = null;
  // near
  nearState: 0 | 1 | 2 = 0; // none · building · built
  private nearJob: Generator<void, void, void> | null = null;
  deck: THREE.Mesh | null = null;
  batch: THREE.BatchedMesh | null = null;
  tubes: THREE.InstancedMesh | null = null;
  readonly towers: TowerRt[] = [];
  readonly signs: SignRt[] = [];
  /** parentless static colliders (handles) */
  private statics: number[] = [];
  readonly parts: StripPart[] = [];
  slot: SlotMachine | null = null;
  roulette: Roulette | null = null;
  fountain: Fountain | null = null;
  show: Show | null = null;
  sound: StripSound | null = null;
  crowds: StripCrowds | null = null;
  private hidden = false;
  /** performance.now() until which the near build waits for its shader warm-up (0 = ready) */
  private warmAt = 0;
  private nearVisible = false;
  private readonly tubeOn = new THREE.Color();
  private readonly tubeOffC = new THREE.Color(0.035, 0.03, 0.04);
  private readonly phone: boolean;

  constructor(readonly ctx: GameContext, readonly site: StructureSite) {
    this.f = frameOf(site);
    this.name = site.name;
    this.key = site.key;
    this.phone = ctx.quality.level === 'low';
    const root = new THREE.Group();
    root.name = `strip-${site.key}`;
    root.userData.owner = 'strip';
    const o = ctx.origin.offset;
    root.position.set(this.f.ax - o.x, this.f.ay, this.f.az - o.z);
    this.root = root;
  }

  // ─────────────────────────────── frames ───────────────────────────────
  /** Strip frame → root-relative. */
  rel(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x * this.f.cs + z * this.f.sn, y, -x * this.f.sn + z * this.f.cs);
  }

  /** Strip frame → LOCAL (scene). */
  local(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return this.rel(x, y, z, out).add(this.root.position);
  }

  /** LOCAL → strip frame (y relative to the frame origin). */
  toStrip(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const dx = p.x - this.root.position.x, dz = p.z - this.root.position.z;
    return out.set(dx * this.f.cs - dz * this.f.sn, p.y - this.root.position.y, dx * this.f.sn + dz * this.f.cs);
  }

  /** Strip-frame deck height (relative to the root) at z. */
  dy(z: number): number {
    return -GRADE * z;
  }

  /** ABSOLUTE x / z of a strip-frame point. */
  abs(x: number, z: number): { x: number; z: number } {
    return { x: this.f.ax + x * this.f.cs + z * this.f.sn, z: this.f.az - x * this.f.sn + z * this.f.cs };
  }

  /** World (root) yaw of a strip-frame yaw. */
  yawOf(y: number): number {
    return this.f.yaw + y;
  }

  // ─────────────────────────────── far ───────────────────────────────
  *buildFar(): Generator<void, void, void> {
    this.ctx.engine.scene.add(this.root); // first: an origin shift mid-build moves it with the rest
    yield;
    this.far = buildFar(this);
    this.root.add(this.far.group);
  }

  // ─────────────────────────────── near ───────────────────────────────
  /** Start the sliced near build (ctx.tasks). */
  startNear(): void {
    if (this.nearState !== 0) return;
    this.nearState = 1;
    const it = this.buildNear();
    this.nearJob = it;
    this.ctx.tasks.enqueue('strip', () => {
      if (this.nearJob !== it) return true;
      try {
        const r = it.next();
        if (r.done) {
          this.nearJob = null;
          this.nearState = 2;
          return true;
        }
        return false;
      } catch (err) {
        reportError('[strip] near build failed', err);
        this.nearJob = null;
        this.nearState = 2;
        return true;
      }
    });
  }

  private *buildNear(): Generator<void, void, void> {
    const ctx = this.ctx;
    const mat = stripMaterial();
    // 1 · static deck + podiums
    const g = new SG();
    yield* this.deckGeometry(g);
    for (const p of this.parts) p.addStatic?.(g, this);
    for (const t of TOWERS) podium(g, t, (z) => this.dy(z));
    yield;
    const deck = new THREE.Mesh(g.build(), mat);
    deck.name = 'strip-deck';
    deck.userData.owner = 'strip';
    deck.rotation.y = this.f.yaw;
    deck.receiveShadow = true;
    deck.castShadow = !this.phone;
    deck.visible = false;
    this.root.add(deck);
    this.deck = deck;
    yield;
    // 2 · tower bands (one tower per step)
    const geos: THREE.BufferGeometry[] = [];
    for (let i = 0; i < TOWERS.length; i++) {
      const def = TOWERS[i];
      const bands = towerBands(def, this.phone);
      this.towers.push({ def, index: i, yaw: def.x < 0 ? 0 : Math.PI, bands, ids: [], rest: [], cols: [], h: null });
      for (const b of bands) geos.push(b.geo);
      yield;
    }
    // 3 · sign frames + tube list
    const signGeos: THREE.BufferGeometry[] = [];
    let nTubes = 0;
    for (let i = 0; i < SIGNS.length; i++) {
      const d = SIGNS[i];
      signGeos.push(signFrame(d));
      const tubes = signTubes(d);
      const local = tubes.map((t) => tubeLocal(t, 0.32, new THREE.Matrix4()));
      this.signs.push({ def: d, index: i, id: -1, tubes, t0: nTubes, local, state: 0, ang: 0, vel: 0, dir: 0, off: new Uint8Array(tubes.length), wave: 0, waveFrom: 0, sparks: 0, dmg: null, col: [] });
      nTubes += tubes.length;
    }
    yield;
    // 4 · the batch (movers)
    let verts = 0;
    for (const x of geos) verts += x.getAttribute('position').count;
    for (const x of signGeos) verts += x.getAttribute('position').count;
    const extra = this.extraGeometries();
    for (const x of extra) verts += x.getAttribute('position').count;
    // + 40 spare instances: the parts add more instances of their geometries (the 24 fence segments)
    const b = new THREE.BatchedMesh(geos.length + signGeos.length + extra.length + 40, verts + 64, 0, mat);
    b.name = 'strip-batch';
    b.userData.owner = 'strip';
    b.castShadow = true;
    b.receiveShadow = true;
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.visible = false;
    let gi = 0;
    for (const t of this.towers) {
      for (let k = 0; k < t.bands.length; k++) {
        const gid = b.addGeometry(geos[gi++]);
        const id = b.addInstance(gid);
        t.ids.push(id);
        const band = t.bands[k];
        const m = this.bandRest(t, band, new THREE.Matrix4());
        t.rest.push(m);
        b.setMatrixAt(id, m);
      }
      yield;
    }
    for (const s of this.signs) {
      const gid = b.addGeometry(signGeos[s.index]);
      s.id = b.addInstance(gid);
      b.setMatrixAt(s.id, this.signMatrix(s, _m));
    }
    this.extraIds = extra.map((x) => b.addInstance(b.addGeometry(x)));
    for (const x of [...geos, ...signGeos, ...extra]) x.dispose();
    this.root.add(b);
    this.batch = b;
    yield;
    // 5 · neon tubes (one instanced draw for the whole strip)
    const tm = new THREE.InstancedMesh(tubeGeometry(this.phone ? 5 : 6), tubeMaterial(), Math.max(1, nTubes));
    tm.name = 'strip-tubes';
    tm.userData.owner = 'strip';
    tm.frustumCulled = false;
    tm.visible = false;
    tm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.root.add(tm);
    this.tubes = tm;
    for (const s of this.signs) this.writeTubes(s, true);
    for (const s of this.signs) for (let k = 0; k < s.tubes.length; k++) this.tubeColor(s, k, true);
    tm.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    yield;
    // 6 · colliders (deck slab, podiums, lake rim), then the bands (bound to D03) and the sign pylons
    this.staticColliders();
    yield;
    for (const t of this.towers) {
      this.registerTower(t);
      yield;
    }
    for (const s of this.signs) this.registerSign(s);
    yield;
    // 7 · gameplay parts (slot machine, roulette, fountain…)
    for (const p of this.parts) if (p.build) yield* p.build(this);
    // shader programs before the first show (compileAsync with the real lights / target)
    // the near objects show once their programs are ready (or after 4 s at the latest)
    this.warmAt = performance.now() + 4000;
    try {
      const vis = this.nearObjects.concat(this.deck ?? [], this.batch ?? [], this.tubes ?? []);
      for (const o of vis) o.visible = true;
      prewarm(ctx, this.root)
        .then(() => (this.warmAt = 0))
        .catch(() => (this.warmAt = 0))
        .finally(() => {
          if (!this.nearVisible) for (const o of vis) o.visible = false;
        });
      for (const o of vis) o.visible = false;
    } catch {
      this.warmAt = 0;
    }
    yield;
  }

  /** Instance ids of `extraGeometries()` (turntable…). */
  extraIds: number[] = [];
  /** Extra movers the parts add to the batch (set before the near build). */
  extraGeos: (() => THREE.BufferGeometry)[] = [];
  private extraGeometries(): THREE.BufferGeometry[] {
    return this.extraGeos.map((f) => f());
  }

  /** Root-relative rest frame of a tower band. */
  bandRest(t: TowerRt, band: BandOut, out: THREE.Matrix4): THREE.Matrix4 {
    const d = t.def;
    const c = Math.cos(t.yaw), s = Math.sin(t.yaw);
    const lx = band.cx * c + band.cz * s, lz = -band.cx * s + band.cz * c;
    this.rel(d.x + lx, this.dy(d.z) - 1 + band.cy, d.z + lz, _p);
    _q.setFromAxisAngle(UP, this.f.yaw + t.yaw);
    if (band.quat) _q.multiply(band.quat);
    return out.compose(_p, _q, _s.set(1, 1, 1));
  }

  // ─────────────────────────────── deck ───────────────────────────────
  private *deckGeometry(g: SG): Generator<void, void, void> {
    const B = BLVD;
    const y = (z: number) => this.dy(z);
    // a flat quad on the deck plane (x0..x1, z0..z1) at height h above the deck
    const flat = (x0: number, z0: number, x1: number, z1: number, h: number, hex: number, cls: number = GL.plain): void => {
      g.quad([x0, y(z0) + h, z0], [x0, y(z1) + h, z1], [x1, y(z1) + h, z1], [x1, y(z0) + h, z0], hex, cls);
    };
    const R = ROUND;
    const zr0 = R.z - Math.sqrt(R.ring * R.ring - B.road * B.road) + 2, zr1 = R.z + Math.sqrt(R.ring * R.ring - B.road * B.road) - 2;
    // the plaza under everything (covers the terrain pad's gravel)
    flat(-450, -1800, 450, 1800, 0, 0xe9cfa6);
    // boulevard asphalt + median (split around the roundabout)
    for (const [z0, z1] of [[B.z0, zr0], [zr1, B.z1 + CROSS.hw]]) {
      flat(-B.road, z0, B.road, z1, 0.1, 0x3d3f48);
      flat(-B.median, z0 + 6, B.median, z1 - 6, 0.16, 0x8c7a5c);
      // median kerbs (neon pink at night)
      for (const sx of [-1, 1]) flat(sx * B.median - 0.25, z0 + 6, sx * B.median + 0.25, z1 - 6, 0.2, 0xff4fa3, GL.neon);
      // sidewalks (cream pavers) + a neon kerb line
      for (const sx of [-1, 1]) {
        flat(sx > 0 ? B.road : -B.walk, z0, sx > 0 ? B.walk : -B.road, z1, 0.14, 0xf4e6cc);
        flat(sx > 0 ? B.road : -B.road - 0.3, z0, sx > 0 ? B.road + 0.3 : -B.road, z1, 0.18, 0x7af2ff, GL.neon);
      }
      // lane dashes
      for (const lx of [B.median + B.lane, B.median + 2 * B.lane]) {
        for (let z = z0 + 4; z + 4 < z1; z += 12) for (const sx of [-1, 1]) flat(sx * lx - 0.08, z, sx * lx + 0.08, z + 4, 0.15, 0xf2f2ee);
      }
    }
    yield;
    // crosswalks in front of every porte-cochère
    for (const t of TOWERS) {
      for (let k = 0; k < 14; k++) {
        const x0 = -B.road + 1.2 + k * 2.4;
        if (Math.abs(x0 + 0.6) < B.median) continue;
        flat(x0, t.z - 3, x0 + 1.2, t.z + 3, 0.15, 0xf2f2ee);
      }
    }
    // roundabout: asphalt ring disc + a gold rim line
    const n = this.phone ? 32 : 56;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, b = ((i + 1) / n) * Math.PI * 2;
      const P = (r: number, t: number, h: number): number[] => {
        const z = R.z + Math.sin(t) * r;
        return [Math.cos(t) * r, y(z) + h, z];
      };
      g.quad(P(R.r, a, 0.1), P(R.r, b, 0.1), P(R.ring, b, 0.1), P(R.ring, a, 0.1), 0x3d3f48);
      g.quad(P(R.ring, a, 0.14), P(R.ring, b, 0.14), P(R.ring + 3, b, 0.14), P(R.ring + 3, a, 0.14), 0xf4e6cc);
      g.quad(P(R.ring - 0.5, a, 0.16), P(R.ring - 0.5, b, 0.16), P(R.ring, b, 0.16), P(R.ring, a, 0.16), 0xffc94a, GL.neon);
    }
    // cross road to the S gate + the promenade
    flat(-B.walk, CROSS.z - CROSS.hw, CROSS.x1 + 4, CROSS.z + CROSS.hw, 0.1, 0x3d3f48);
    for (let x = B.walk; x + 4 < CROSS.x1; x += 12) flat(x, CROSS.z - 0.08, x + 4, CROSS.z + 0.08, 0.15, 0xf2f2ee);
    flat(-LAKE.hx - 10, CROSS.z + CROSS.hw, LAKE.hx + 10, LAKE.z - LAKE.hz, 0.12, 0xf4e6cc);
    this.lakeGeometry(g);
    yield;
    // palms: the median and both sidewalks, every 24 m
    for (let z = B.z0 + 20; z < B.z1 - 10; z += 24) {
      if (z > zr0 - 8 && z < zr1 + 8) continue;
      this.palm(g, 0, y(z) + 0.16, z, z);
      if ((Math.round(z / 24) & 1) === 0) for (const sx of [-1, 1]) this.palm(g, sx * (B.walk - 1.5), y(z) + 0.14, z + 12, z * 1.7 + sx);
    }
    // the S gate: a neon arch over the cross road
    const gx = CROSS.x1 - 6;
    for (const sz of [-1, 1]) g.boxMM(gx - 0.8, y(CROSS.z), CROSS.z + sz * (CROSS.hw + 1.5) - 0.8, gx + 0.8, y(CROSS.z) + 11, CROSS.z + sz * (CROSS.hw + 1.5) + 0.8, 0xd9dee4, GL.chrome);
    g.boxMM(gx - 0.6, y(CROSS.z) + 10, CROSS.z - CROSS.hw - 2.3, gx + 0.6, y(CROSS.z) + 12, CROSS.z + CROSS.hw + 2.3, 0xff4fa3, GL.neon);
  }

  private palm(g: SG, x: number, y0: number, z: number, seed: number): void {
    const h = 9 + ((Math.sin(seed * 12.9898) * 43758.5453) % 1 + 1) % 1 * 5;
    const lean = 0.06;
    g.cyl(x, y0, z, 0.32, 0.22, y0 + h, 5, 0x8a6a48, GL.plain, false, undefined, undefined, 0);
    const tx = x + lean * h, ty = y0 + h;
    const n = this.phone ? 5 : 7;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + seed;
      const ex = tx + Math.cos(a) * 4.2, ez = z + Math.sin(a) * 4.2, ey = ty - 1.6;
      const px = -Math.sin(a) * 0.9, pz = Math.cos(a) * 0.9;
      g.tri(tx, ty + 0.3, z, ex + px, ey, ez + pz, ex - px, ey, ez - pz, 0x4f9a5a);
      g.tri(tx, ty + 0.3, z, ex - px, ey, ez - pz, ex + px, ey, ez + pz, 0x3f8a4a);
    }
  }

  /** Water level (strip frame, relative to the root). */
  get lakeLevel(): number {
    return this.dy(LAKE.z - LAKE.hz) + LAKE.level;
  }

  private lakeGeometry(g: SG): void {
    const L = LAKE;
    const x0 = L.x - L.hx, x1 = L.x + L.hx, z0 = L.z - L.hz, z1 = L.z + L.hz;
    const wl = this.lakeLevel;
    const top = wl + 0.35;
    // floor (dark aqua tiles) on the deck plane
    g.quad([x0, this.dy(z0) + 0.05, z0], [x0, this.dy(z1) + 0.05, z1], [x1, this.dy(z1) + 0.05, z1], [x1, this.dy(z0) + 0.05, z0], 0x1f6f8a);
    // water surface (level)
    g.quad([x0, wl, z0], [x0, wl, z1], [x1, wl, z1], [x1, wl, z0], 0x2aa3c4, GL.water);
    // rim walls: upstream = a bevelled kicker, the rest plain coping
    const rim = 0xf4e6cc;
    // upstream kicker (wedge from the promenade up to the coping)
    g.quad([x0 - 2, this.dy(z0 - 4) + 0.12, z0 - 4], [x0 - 2, top, z0], [x1 + 2, top, z0], [x1 + 2, this.dy(z0 - 4) + 0.12, z0 - 4], rim);
    g.boxMM(x0 - 2, this.dy(z0), z0, x1 + 2, top, z0 + 1.2, rim, GL.plain);
    g.boxMM(x0 - 2, this.dy(z1) - 0.5, z1, x1 + 2, top, z1 + 1.6, rim, GL.plain);
    g.boxMM(x0 - 2, this.dy(z0) - 0.5, z0, x0, top, z1, rim, GL.plain);
    g.boxMM(x1, this.dy(z0) - 0.5, z0, x1 + 2, top, z1, rim, GL.plain);
    // neon edge on the coping
    g.boxMM(x0, top, z0 + 0.4, x1, top + 0.08, z0 + 0.8, 0x7af2ff, GL.neon);
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  private collider(desc: RAPIER_T.ColliderDesc, kind: 'ground' | 'road' | 'building' | 'staticProp', material: 'concrete' | 'asphalt' | 'metal' = 'concrete'): number {
    try {
      const c = this.ctx.physics.world.createCollider(desc.setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9));
      this.ctx.physics.tag(c, { kind, material });
      this.statics.push(c.handle);
      return c.handle;
    } catch (err) {
      reportError('[strip] collider failed', err);
      return -1;
    }
  }

  /** A strip-frame box (pitch about strip X, yaw about Y) as a parentless cuboid. */
  boxCollider(x: number, y: number, z: number, hx: number, hy: number, hz: number, pitch = 0, yaw = 0, kind: 'ground' | 'road' | 'building' | 'staticProp' = 'building', material: 'concrete' | 'asphalt' | 'metal' = 'concrete'): number {
    const p = this.local(x, y, z, _p);
    _q.setFromAxisAngle(UP, this.f.yaw + yaw);
    if (pitch) _q.multiply(_q2.setFromAxisAngle(XAX, pitch));
    return this.collider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }), kind, material);
  }

  private staticColliders(): void {
    const th = Math.atan(GRADE);
    // the whole footprint: one graded slab, its top 10 cm over the deck plane (the road surface)
    this.boxCollider(0, 0.1 - 0.5 / Math.cos(th), 0, 450, 0.5, 1800, th, 0, 'road', 'asphalt');
    for (const t of TOWERS) {
      const P = t.podium;
      this.boxCollider(P.x, this.dy(P.z) + P.h / 2 - 0.75, P.z, P.hx, P.h / 2 + 0.75, P.hz, 0, 0, 'building');
    }
    const L = LAKE;
    const z0 = L.z - L.hz, z1 = L.z + L.hz;
    const top = this.lakeLevel + 0.35;
    // the kicker (a pitched slab up to the coping), the far wall and the side walls
    const ky = (this.dy(z0 - 4) + 0.12 + top) / 2;
    const kp = Math.atan2(top - (this.dy(z0 - 4) + 0.12), 4);
    this.boxCollider(L.x, ky - 0.3, z0 - 2, L.hx + 2, 0.3, 2.1, -kp, 0, 'staticProp');
    this.boxCollider(L.x, (this.dy(z1) - 0.5 + top) / 2, z1 + 0.8, L.hx + 2, (top - this.dy(z1) + 0.5) / 2, 0.8, 0, 0, 'staticProp');
    for (const sx of [-1, 1]) this.boxCollider(L.x + sx * (L.hx + 1), (this.dy(z0) - 0.5 + top) / 2, L.z, 1, (top - this.dy(z0) + 0.5) / 2, L.hz, 0, 0, 'staticProp');
  }

  // ─────────────────────────────── towers (D03) ───────────────────────────────
  private registerTower(t: TowerRt): void {
    const ctx = this.ctx;
    if (t.def.kind === 'dice') return; // dice.ts: five real dice bodies
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const root = this.root;
    for (let k = 0; k < t.bands.length; k++) {
      const band = t.bands[k];
      const r = t.rest[k];
      const c = new THREE.Vector3().setFromMatrixPosition(r).add(root.position);
      const q = new THREE.Quaternion().setFromRotationMatrix(r);
      // collider: the band box
      let col = -1;
      try {
        const cc = ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.cuboid(Math.max(0.5, band.hx), Math.max(0.5, band.hy), Math.max(0.5, band.hz)).setTranslation(c.x, c.y, c.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.8),
        );
        ctx.physics.tag(cc, { kind: 'building', material: 'glass' });
        col = cc.handle;
        this.statics.push(col);
      } catch (err) {
        reportError('[strip] band collider failed', err);
      }
      const id = t.ids[k];
      segs.push({
        center: c, half: new THREE.Vector3(band.hx, band.hy, band.hz), quat: q, mass: band.mass, hp: k === 0 ? STRIP.bandHp * 1.5 : STRIP.bandHp,
        material: 'glass',
        write: (_i: number, m: THREE.Matrix4 | null) => {
          // the Liner's ship slides off on its own (see slideShip) until D03 restores it
          if (this.ship && this.ship.t === t && this.ship.k === k && this.ship.on) return;
          this.writeBand(id, m);
        },
        colliders: col >= 0 ? [col] : undefined,
      });
      links.push({ a: k - 1, b: k, strength: 1 });
    }
    if (!ctx.collapse) return;
    try {
      t.h = ctx.collapse.register({
        name: `${this.name}: ${t.def.name}`, kind: 'building', segments: segs, links, stageDelay: [0.15, 0.6], debrisLook: 'glass', color: t.def.base,
        onFall: (s) => this.onBandsFall(t, s),
        onRestore: () => {
          if (this.ship && this.ship.t === t) {
            this.ship.on = false;
            this.batch?.setMatrixAt(t.ids[this.ship.k], t.rest[this.ship.k]);
            this.batch?.setVisibleAt(t.ids[this.ship.k], true);
          }
        },
        onLand: (p, e) => this.onBandsLand(t, p, e),
      });
    } catch (err) {
      reportError('[strip] D03 register failed', err);
    }
  }

  /** D03 write: LOCAL segment frame → root-relative instance (null = gone). */
  private writeBand(id: number, m: THREE.Matrix4 | null): void {
    const b = this.batch;
    if (!b) return;
    if (!m) {
      b.setVisibleAt(id, false);
      return;
    }
    _m2.copy(m);
    _m2.elements[12] -= this.root.position.x;
    _m2.elements[13] -= this.root.position.y;
    _m2.elements[14] -= this.root.position.z;
    b.setMatrixAt(id, _m2);
    b.setVisibleAt(id, true);
  }

  /** Listeners (parts) for band falls: (tower, first segment). */
  onBandFall: ((t: TowerRt, segs: number[]) => void) | null = null;

  /** The Liner's ship sliding off its tower, bow first (null until the Liner exists). */
  ship: { t: TowerRt; k: number; on: boolean; time: number; landed: boolean } | null = null;

  private onBandsFall(t: TowerRt, segs: number[]): void {
    if (t.def.kind === 'liner') {
      const k = t.bands.length - 1;
      if (!this.ship) this.ship = { t, k, on: false, time: 0, landed: false };
      if (segs.includes(k) && !this.ship.on) {
        this.ship.on = true;
        this.ship.time = 0;
        this.ship.landed = false;
      }
    }
    try {
      this.onBandFall?.(t, segs);
    } catch (err) {
      reportError('[strip] band fall hook failed', err);
    }
  }

  private onBandsLand(_t: TowerRt, p: THREE.Vector3, energy: number): void {
    const ctx = this.ctx;
    try {
      ctx.fx.dust(p, Math.min(3, 1 + energy / 400), 0xe9cfa6);
      if (energy > 200) ctx.glass?.shardBurst(p, Math.min(10, 3 + energy / 300), 0x8fd0ec);
    } catch {
      /* fx */
    }
  }

  /** Is tower i standing (no band down)? */
  standing(t: TowerRt): boolean {
    if (t.isDown) return !t.isDown();
    return !t.h || !t.h.broken;
  }

  // ─────────────────────────────── signs ───────────────────────────────
  /** Root-relative frame of a sign (its hinge angle applied). */
  signMatrix(s: SignRt, out: THREE.Matrix4): THREE.Matrix4 {
    const d = s.def;
    this.rel(d.x, this.dy(d.z), d.z, _p);
    _q.setFromAxisAngle(UP, this.f.yaw);
    if (s.ang) _q.multiply(_q2.setFromAxisAngle(_v.set(0, 0, 1), s.ang));
    return out.compose(_p, _q, _s.set(1, 1, 1));
  }

  private writeTubes(s: SignRt, all: boolean): void {
    const tm = this.tubes;
    if (!tm) return;
    this.signMatrix(s, _m);
    for (let k = 0; k < s.tubes.length; k++) {
      if (!all && s.state === 2) break;
      _m2.multiplyMatrices(_m, s.local[k]);
      tm.setMatrixAt(s.t0 + k, _m2);
    }
    tm.instanceMatrix.needsUpdate = true;
  }

  private tubeColor(s: SignRt, k: number, on: boolean): void {
    const tm = this.tubes;
    if (!tm) return;
    if (on) tm.setColorAt(s.t0 + k, this.tubeOn.setHex(s.tubes[k].c ? s.def.c2 : s.def.c1));
    else tm.setColorAt(s.t0 + k, this.tubeOffC);
    if (tm.instanceColor) tm.instanceColor.needsUpdate = true;
  }

  private registerSign(s: SignRt): void {
    const ctx = this.ctx;
    const d = s.def;
    const H = d.h + 2 * d.ph;
    // pylon + panel colliders (strip frame, standing pose)
    if (d.shape === 'welcome') for (const sx of [-1, 1]) s.col.push(this.boxCollider(d.x + sx * WELCOME_LEG, this.dy(d.z) + d.h / 2, d.z, 1.2, d.h / 2, 1.2, 0, 0, 'staticProp', 'metal'));
    else s.col.push(this.boxCollider(d.x, this.dy(d.z) + d.h / 2, d.z, 1.8, d.h / 2, 0.6, 0, 0, 'staticProp', 'metal'));
    s.col.push(this.boxCollider(d.x, this.dy(d.z) + d.h + d.ph, d.z, d.w, d.ph, 0.45, 0, 0, 'staticProp', 'metal'));
    if (!ctx.damage) return;
    try {
      const c = this.local(d.x, this.dy(d.z) + H / 2, d.z, new THREE.Vector3());
      s.dmg = ctx.damage.register({
        kind: 'structure', material: 'neon', center: c, half: new THREE.Vector3(d.w, H / 2, 1.2), yaw: this.f.yaw, hp: STRIP.signHp, owner: this, height: H,
        resist: { fire: 0.2, flood: 0 },
        onHit: () => undefined,
        onDestroyed: (_h, hit) => this.toppleSign(s, hit),
        onRestore: () => this.raiseSign(s),
      });
      for (const h of s.col) if (h >= 0) s.dmg.bindCollider(h);
    } catch (err) {
      reportError('[strip] sign D01 failed', err);
    }
  }

  /** Knock a sign over (hit: the push direction decides the side for the welcome sign). */
  toppleSign(s: SignRt, hit: DamageHit | null, from?: THREE.Vector3): void {
    if (s.state !== 0) return;
    s.state = 1;
    let dir = s.def.x > 0 ? 1 : s.def.x < 0 ? -1 : 0;
    if (dir === 0) {
      const hx = hit ? this.toStrip(_v.copy(hit.point).add(hit.dir), _p).x - this.toStrip(hit.point, _v).x : 1;
      dir = hx >= 0 ? -1 : 1;
    }
    s.dir = dir;
    s.ang = 0.03 * dir;
    s.vel = 0.25 * dir;
    // the short-out wave starts at the tube nearest the impact
    s.wave = 0;
    s.sparks = 0;
    s.waveFrom = 0;
    const p = hit?.point ?? from ?? null;
    if (p) {
      this.toStrip(p, _v);
      let best = Infinity;
      for (let k = 0; k < s.tubes.length; k++) {
        const t = s.tubes[k];
        const dx = s.def.x + t.x - _v.x, dy = this.dy(s.def.z) + t.y - _v.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) {
          best = d2;
          s.waveFrom = k;
        }
      }
    }
    for (const h of s.col) this.setCollider(h, false);
    this.ctx.events.emit('strip.signFall', { strip: this.key, sign: s.def.shape });
  }

  private raiseSign(s: SignRt): void {
    s.state = 0;
    s.ang = 0;
    s.vel = 0;
    s.off.fill(0);
    for (const h of s.col) this.setCollider(h, true);
    this.batch?.setMatrixAt(s.id, this.signMatrix(s, _m));
    this.writeTubes(s, true);
    for (let k = 0; k < s.tubes.length; k++) this.tubeColor(s, k, true);
  }

  setCollider(h: number, on: boolean): void {
    try {
      const c = this.ctx.physics.world.getCollider(h);
      if (c && c.isEnabled() !== on) c.setEnabled(on);
    } catch {
      /* removed */
    }
  }

  /** A fast car clipping a pylon knocks the sign over (D01 impact damage alone may not reach its hp). */
  private clipSigns(): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const st = ctx.vehicle.state;
    if (Math.abs(st.speed) < 13) return;
    this.toStrip(st.position, _v);
    for (const s of this.signs) {
      if (s.state !== 0) continue;
      const d = s.def;
      const dz = Math.abs(_v.z - d.z);
      if (dz > 3) continue;
      const hit = d.shape === 'welcome' ? Math.abs(Math.abs(_v.x - d.x) - WELCOME_LEG) < 2.6 : Math.abs(_v.x - d.x) < 3.4;
      if (!hit || _v.y > this.dy(d.z) + d.h) continue;
      this.toppleSign(s, null, st.position);
      if (s.dmg && !s.dmg.dead) s.dmg.kill(); // dead: D01 restore puts it back
      ctx.cameraRig.shake(0.5, 0.5);
    }
  }

  private updateSigns(dt: number): void {
    const ctx = this.ctx;
    this.clipSigns();
    for (const s of this.signs) {
      if (s.state === 0) continue;
      // tube short-out wave: 25 tubes / s spreading from the impact
      if (s.wave < s.tubes.length) {
        const prev = Math.floor(s.wave);
        s.wave = Math.min(s.tubes.length, s.wave + dt * STRIP.tubeWave);
        for (let q = prev; q < Math.floor(s.wave); q++) {
          const n = s.tubes.length;
          const k2 = (((s.waveFrom + (q & 1 ? (q + 1) >> 1 : -(q >> 1))) % n) + n) % n;
          if (s.off[k2]) continue;
          s.off[k2] = 1;
          this.tubeColor(s, k2, false);
          if (s.sparks < STRIP.sparksPerSign && (q & 1) === 0) {
            s.sparks++;
            _m.multiplyMatrices(this.signMatrix(s, _m2), s.local[k2]);
            _p.setFromMatrixPosition(_m).add(this.root.position);
            try {
              ctx.fx.sparks(_p, _v.set(0, 0, -1).applyQuaternion(_q.setFromAxisAngle(UP, this.f.yaw)), 0.8);
              if (q % 8 === 0) ctx.glass?.shardBurst(_p, 1.2, s.tubes[k2].c ? s.def.c2 : s.def.c1);
            } catch {
              /* fx */
            }
          }
        }
      }
      if (s.state === 1) {
        const L = s.def.h + s.def.ph * 2;
        // rod about its foot: θ'' = 3g / 2L · sin θ
        s.vel += ((3 * 9.81) / (2 * L)) * Math.sin(s.ang) * dt;
        s.ang += s.vel * dt;
        const lim = s.dir * 1.535;
        if ((s.dir > 0 && s.ang >= lim) || (s.dir < 0 && s.ang <= lim)) {
          s.ang = lim;
          s.state = 2;
          this.landSign(s, Math.abs(s.vel) * L);
        }
        this.batch?.setMatrixAt(s.id, this.signMatrix(s, _m));
        this.writeTubes(s, true);
      }
    }
  }

  private landSign(s: SignRt, speed: number): void {
    const ctx = this.ctx;
    const d = s.def;
    const L = d.h + d.ph * 2;
    const dirX = -s.dir; // falling toward −x for dir > 0
    // the panel's footprint centre on the deck
    const cxs = d.x + dirX * (d.h + d.ph);
    const c = this.local(cxs, this.dy(d.z) + 1, d.z, new THREE.Vector3());
    try {
      ctx.fx.dust(c, 2.6, 0xe9cfa6);
      ctx.fx.dust(this.local(d.x + dirX * L * 0.4, this.dy(d.z) + 1, d.z, _p), 1.8, 0xe9cfa6);
      ctx.glass?.shardBurst(c, 4, d.c1);
      ctx.damage?.apply({ position: c, radius: d.w + 4, impulse: 8, kind: 'crush', source: 'strip.sign', sourceRef: this, damage: 400 });
      ctx.cameraRig.shake(Math.min(0.6, speed / 60), 0.6);
    } catch {
      /* fx */
    }
    // R04 crush: traffic under the fallen panel
    this.crushBox(cxs, this.dy(d.z) + 1.5, d.z, d.ph + 1, 2.5, d.w + 1);
    ctx.events.emit('strip.signDown', { strip: this.key, sign: d.shape });
  }

  /** R04 crush on every traffic car whose collider touches a strip-frame box. */
  crushBox(x: number, y: number, z: number, hx: number, hy: number, hz: number): number {
    const ctx = this.ctx;
    const tr = ctx.features.traffic;
    if (!tr) return 0;
    let n = 0;
    try {
      const p = this.local(x, y, z, _p);
      _q.setFromAxisAngle(UP, this.f.yaw);
      const shape = new RAPIER.Cuboid(hx, hy, hz);
      ctx.physics.world.intersectionsWithShape(p, _q, shape, (c) => {
        if (tr.crush(c.handle)) n++;
        return true;
      });
    } catch {
      /* physics */
    }
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Focus (LOCAL) → distances, LOD, near build / drop. */
  track(focus: THREE.Vector3 | null): void {
    if (focus) {
      this.toStrip(focus, _v);
      this.fx = _v.x;
      this.fz = _v.z;
      const cz = Math.max(BLVD.z0, Math.min(LAKE.z + LAKE.hz, _v.z));
      const dx = Math.max(0, Math.abs(_v.x) - 120);
      this.dist = Math.sqrt(dx * dx + (_v.z - cz) * (_v.z - cz));
    }
    const R = STRIP.nearR * (this.phone ? 0.75 : 1);
    if (this.nearState === 0 && this.dist < R) this.startNear();
    const near = this.nearState === 2 && this.dist < STRIP.lodR && !this.hidden && (this.warmAt === 0 || performance.now() > this.warmAt);
    if (near !== this.nearVisible) {
      this.nearVisible = near;
      if (this.deck) this.deck.visible = near;
      if (this.batch) this.batch.visible = near;
      if (this.tubes) this.tubes.visible = near;
      for (const o of this.nearObjects) o.visible = near;
    }
    if (this.far) this.far.setNear(near, this.hidden);
  }

  /** Extra near-only objects the parts add (reels, coins, jets…). */
  readonly nearObjects: THREE.Object3D[] = [];

  get isNear(): boolean {
    return this.nearVisible;
  }

  fixed(dt: number): void {
    if (this.nearState !== 2) return;
    for (const p of this.parts) p.fixed?.(dt);
  }

  /** Bow-first slide of the Liner's ship down the tower's lake-side face (4.5 s), then the crash. */
  private slideShip(dt: number): void {
    const sh = this.ship;
    if (!sh || !sh.on || sh.landed || !this.batch) return;
    sh.time += dt;
    const T = 4.5;
    const u = Math.min(1, sh.time / T);
    const e = u * u * (3 - 2 * u) * 0.35 + u * u * 0.65;
    const t = sh.t;
    const band = t.bands[sh.k];
    const base = t.rest[sh.k];
    _p.setFromMatrixPosition(base);
    // pitch bow (+Z strip) down about the strip X axis, slide out past the tower's +Z face and down
    const pitch = 1.2 * e;
    const fwd = (t.def.hz + band.hz * 0.35) * e;
    const drop = Math.max(0, band.cy - band.hz * Math.sin(1.2) - 1) * e; // the bow ends on the deck
    this.rel(0, 0, fwd, _v);
    _p.add(_v);
    _p.y -= drop;
    _q.setFromAxisAngle(UP, this.f.yaw).multiply(_q2.setFromAxisAngle(XAX, pitch));
    this.batch.setMatrixAt(t.ids[sh.k], _m.compose(_p, _q, _s.set(1, 1, 1)));
    if (u >= 1) {
      sh.landed = true;
      const ctx = this.ctx;
      const c = this.local(t.def.x, this.dy(t.def.z + fwd + band.hz) + 2, t.def.z + fwd + band.hz * 0.8, new THREE.Vector3());
      try {
        ctx.fx.dust(c, 3, 0xe9cfa6);
        ctx.glass?.shardBurst(c, 9, 0x8fd0ec);
        ctx.damage?.apply({ position: c, radius: 40, impulse: 10, kind: 'crush', source: 'strip.liner', sourceRef: this, damage: 1500 });
        ctx.cameraRig.shake(0.8, 1.4);
        ctx.events.emit('bigMoment', { position: c, score: 1.5, kind: 'strip.liner', radius: 60 });
      } catch {
        /* fx */
      }
    }
  }

  update(dt: number): void {
    this.far?.update(dt);
    if (this.nearState !== 2) return;
    this.slideShip(dt);
    this.updateSigns(dt);
    for (const p of this.parts) p.update?.(dt);
  }

  shift(dx: number, dz: number): void {
    for (const p of this.parts) p.shift?.(dx, dz);
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    this.root.visible = !on;
    this.track(null);
  }

  /** Rebuild everything that broke (D01 restore puts the towers / signs back; the parts reset themselves). */
  reset(): void {
    for (const t of this.towers) t.h?.restore();
    for (const s of this.signs) {
      if (s.dmg?.dead) s.dmg.restore();
      else if (s.state !== 0) this.raiseSign(s);
    }
    for (const p of this.parts) p.reset?.();
  }

  dispose(): void {
    const ctx = this.ctx;
    this.nearJob = null;
    for (const p of this.parts) {
      try {
        p.dispose?.();
      } catch (err) {
        reportError('[strip] part dispose failed', err);
      }
    }
    for (const t of this.towers) {
      try {
        t.h?.unregister();
      } catch {
        /* D03 gone */
      }
    }
    for (const s of this.signs) {
      try {
        s.dmg?.unregister();
      } catch {
        /* D01 gone */
      }
    }
    const w = ctx.physics.world;
    for (const h of this.statics) {
      try {
        const c = w.getCollider(h);
        if (c) w.removeCollider(c, false);
      } catch {
        /* gone */
      }
    }
    this.statics.length = 0;
    this.deck?.geometry.dispose();
    this.batch?.dispose();
    this.tubes?.geometry.dispose();
    this.tubes?.dispose();
    this.far?.dispose();
    this.root.removeFromParent();
  }
}

export { HIDE };
