import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { clamp, len2 } from '../../core/math';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import { CELL, RAMP } from '../../fx/textures';
import type { FxKit } from '../../fx/kit';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput, DestructibleHandle, DestructibleKind } from '../damage/types';
import { CRATERS } from './config';
import { createMarkMaterial, createPondMaterial, createRimMaterial, MARK_KIND, MARK_UNIFORMS } from './materials';
import { PatchBuffer, PatchTemplate } from './PatchBuffer';
import type { CraterAdd, CratersStats, ICraters, MarkKind } from './types';
import { runCraterCommand } from './agent';
import { earthHidden } from '../../world/flat';

/**
 * D04 · Craters & scorch marks (see types.ts). One top-level root (shifted by core's floating origin) holds three
 * meshes: the mark decals (scorch stars, burn scars, glitter, lightning figures), the crater decals (floor, wall-foot
 * AO, soil blanket, ejecta rays, molten cracks, glass) and the rims (lit soil ring = the drivable kicker on streets /
 * highways / small craters), + one instanced mesh of rain ponds. Records keep ABSOLUTE centres; vertex data is
 * root-relative and written once per crater (ground sampled in ≤ buildMs slices per frame).
 * Big craters on open terrain are REAL: W06 `terrain.addModifier` cuts the heightfield + colliders; the decal then
 * hugs the cut. Rim colliders: convex hulls (one per ring segment) on one fixed body per crater, near the focus only.
 */

const K = MARK_KIND;
const KIND_NAMES: MarkKind[] = ['scorch', 'crater', 'molten', 'glass', 'burnscar', 'glitter', 'lightning', 'dirt'];
/** Crater rank for merges (a stronger kind wins). */
const RANK = [0, 2, 3, 4, 0, 0, 0, 1];

/** Crater rings (units of rc): the rim bends at 0.82 (inner foot), 0.97 / 1.03 (crest), 1.6 (outer foot). */
const CRATER_RINGS = [0.12, 0.3, 0.5, 0.65, 0.76, 0.82, 0.9, 0.97, 1.03, 1.12, 1.25, 1.4, 1.6, 1.85, 2.2];
const RIM_FROM = 5;
const RIM_RINGS = CRATER_RINGS.slice(RIM_FROM, RIM_FROM + 8);
const CREST_RING = 8; // 1.03
const FLOOR_RINGS = 4; // rings 0..3 (ρ ≤ 0.65) = the floor
const SEGS = 24;
const MARK_RINGS = [0.19, 0.44, 0.69, 0.975, 1.25];
const MARK_SEGS = 16;
const CRATER_EXT = 2.2;
const MARK_EXT = 1.25;

/** Rim height fraction at ρ = d / rc: a straight inner wall (a kicker), a flat crest, a long straight outer ramp. */
function rimProfile(rho: number): number {
  if (rho <= 0.82 || rho >= 1.6) return 0;
  if (rho < 0.97) return (rho - 0.82) / 0.15;
  if (rho <= 1.03) return 1;
  return (1.6 - rho) / 0.57;
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** Hot floors bite (heatTick): D01 'lava' on what sits in a glowing bowl, never the buildings round it. */
const HEAT_SRC = 'craters.heat';
const HEAT_KINDS: readonly DestructibleKind[] = ['vehicle', 'trailer', 'tree', 'prop', 'creature', 'misc', 'plane', 'train', 'pipe'];
const skipHeat = (h: DestructibleHandle): boolean => {
  const k = h.spec.kind;
  return k === 'building' || k === 'structure' || k === 'wonder' || k === 'glass' || k === 'ship';
};

class Rec {
  id = 0;
  big = false;
  kind = 0;
  /** ABSOLUTE centre; LOCAL ground y there (and the deck height decks are sampled near). */
  ax = 0;
  az = 0;
  y = 0;
  refY = 0;
  /** Unit radius: rc (craters) / the mark radius. */
  r = 1;
  /** The biggest single blast merged into it: growth stops at 2× that (X spam at one respawn point). */
  base = 1;
  rim = 0;
  depth = 0;
  cut = false;
  cutR = 0;
  deck = false;
  hasRim = false;
  /** Surface under the centre is a road (city street, highway): greyer rim. */
  paved = false;
  slot = -1;
  rimSlot = -1;
  birth = 0;
  life = 0;
  heat = 0;
  seed = 0;
  touched = 0;
  /** 0 free · 1 building (ground being sampled) · 2 live · 3 sinking. */
  state = 0;
  sinkAt = 0;
  fire = false;
  firesDone = false;
  built = false;
  source = '';
  // rain ponds (LOCAL y)
  floorY = 0;
  spillY = 0;
  fill = 0;
  pondOn = false;
  pondLevel = NaN;
  pondR = 0;
  /** The bowl or its rim hangs over an edge (a quay, an abutment): no rain pond. */
  holed = false;
  body: RAPIER.RigidBody | null = null;
  wisp = 0;
  steam = 0;
  /** Sampled ground per template vertex (NaN = off the deck); ring minima (rim included) for the ponds. */
  readonly h: Float32Array;
  readonly ringMin: Float32Array;
  constructor(vps: number, rings: number) {
    this.h = new Float32Array(vps);
    this.ringMin = new Float32Array(rings);
  }
}

interface PlaceOpts {
  rim?: number;
  depth?: number;
  fire: boolean;
  source: string;
  cut?: boolean;
  heat: number;
  markOnly: boolean;
  life?: number;
}

const _v = new THREE.Vector3();
const _e = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _hull = new Float32Array(10 * 3);
const _added = { id: 0, kind: 'scorch' as MarkKind, position: new THREE.Vector3(), radius: 0, rim: 0, cut: false };

export class CraterSystem implements FeatureSystem, ICraters {
  readonly name = 'craters';
  readonly stats: CratersStats = { marks: 0, craters: 0, colliders: 0, ponds: 0, cuts: 0, pending: 0, merged: 0, sunk: 0 };

  readonly TM = new PatchTemplate({ rings: MARK_RINGS, segs: MARK_SEGS, centre: true });
  readonly TC = new PatchTemplate({ rings: CRATER_RINGS, segs: SEGS, centre: true });
  readonly TR = new PatchTemplate({ rings: RIM_RINGS, segs: SEGS, centre: false });
  private root = new THREE.Group();
  private markMat: THREE.ShaderMaterial | null = null;
  private rimMat: THREE.MeshStandardMaterial | null = null;
  private pondMat: THREE.ShaderMaterial | null = null;
  markBuf!: PatchBuffer;
  craterBuf!: PatchBuffer;
  rimBuf!: PatchBuffer;
  private ponds: THREE.InstancedMesh | null = null;
  private discGeo: THREE.BufferGeometry | null = null;

  readonly marks: Rec[] = [];
  readonly craters: Rec[] = [];
  private poolM: Rec[] = [];
  private poolC: Rec[] = [];
  private jobs: Rec[] = [];
  private jobI = 0;
  private nextId = 0;
  clock = 0;
  private ready = false;
  private tick = 0;
  private colTick = 0;
  private dustT = 0;
  private sprayT = 0;
  private tokens = 0;
  private tokT = 0;
  private sinkingN = 0;
  private cutting = false;
  private offs: (() => void)[] = [];
  private perfBuild = -1;
  private perfFx = -1;
  private heatPhase = false;
  private smokeT = 0;
  private readonly near: DestructibleHandle[] = [];
  private readonly heatIn: DamageInput = {
    position: new THREE.Vector3(), radius: 0, impulse: 0, kind: 'lava', damage: 0, source: HEAT_SRC,
    falloff: 'none', push: false, noDedupe: true, skip: skipHeat,
  };

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    const cap = (c: { low: number; medium: number; high: number }) => Math.max(c.low, c.medium, c.high);
    this.markMat = createMarkMaterial();
    this.rimMat = createRimMaterial();
    this.pondMat = createPondMaterial();
    ctx.env.patchMaterial?.(this.rimMat, 'ground');
    this.markBuf = new PatchBuffer(this.TM, cap(CRATERS.capMarks) + 8, this.markMat, true);
    this.craterBuf = new PatchBuffer(this.TC, cap(CRATERS.capCraters) + 4, this.markMat, true);
    this.rimBuf = new PatchBuffer(this.TR, cap(CRATERS.capCraters) + 4, this.rimMat, false);
    this.root.name = 'craters';
    this.root.userData.owner = 'craters';
    const meshes = [this.rimBuf.mesh, this.craterBuf.mesh, this.markBuf.mesh];
    for (const m of meshes) {
      m.receiveShadow = true;
      m.raycast = noRaycast; // bounds change all the time: physics rays see the rim hulls instead
      this.root.add(m);
    }
    // the raised soil ring throws its shadow (1 draw in the shadow pass while a rim exists; the bowl's own shadow is
    // solved in the decal shader)
    this.rimBuf.mesh.castShadow = CRATERS.rimShadows;
    // ground decals and ponds open the transparent pass: smoke, fire and glass drawn later blend OVER them
    this.craterBuf.mesh.renderOrder = -30;
    this.markBuf.mesh.renderOrder = -29;
    const disc = new THREE.CircleGeometry(1, 40);
    disc.rotateX(-Math.PI / 2);
    this.discGeo = disc;
    const n = this.craterBuf.slots;
    const ponds = new THREE.InstancedMesh(disc, this.pondMat, n);
    ponds.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    _m4.makeScale(0, 0, 0);
    for (let i = 0; i < n; i++) {
      ponds.setMatrixAt(i, _m4);
      ponds.setColorAt(i, _c.setRGB(0, 0, 0));
    }
    ponds.frustumCulled = false;
    ponds.receiveShadow = true;
    ponds.renderOrder = -28;
    ponds.visible = false;
    ponds.raycast = noRaycast;
    this.ponds = ponds;
    this.root.add(ponds);
    ctx.engine.scene.add(this.root);
    warmMaterials(ctx, [
      { material: this.markMat, geometry: this.markBuf.geo },
      { material: this.rimMat, geometry: this.rimBuf.geo, shadow: true },
      { material: this.pondMat, instanced: 'color', geometry: disc },
    ]);
    this.tokens = CRATERS.cutBurst;
    this.applyQuality();
    this.offs.push(
      ctx.events.on('damage.hit', (e) => this.onHit(e.input, e.surface)),
      ctx.events.on('damage.restored', (e) => {
        // a PARTIAL restore (S07 chains reset…) leaves the world's scars alone
        if (!e.near) this.clear();
      }),
      ctx.events.on('qualityChanged', () => this.applyQuality()),
      ctx.events.on('bridges.deck', (e) => {
        try {
          this.onDeck(e);
        } catch (err) {
          reportError('[craters] marks of a fallen deck failed', err);
        }
      }),
    );
    this.perfBuild = ctx.perf.id('craters.build');
    this.perfFx = ctx.perf.id('craters.fx');
    this.ready = true;
  }

  private applyQuality(): void {
    const l = this.ctx.quality.level;
    MARK_UNIFORMS.uQ.value = l === 'low' ? 0 : l === 'medium' ? 1 : 2;
    // over the (new) caps: the extra ones sink (evict)
    this.enforceCap(false);
    this.enforceCap(true);
  }

  /** FR-0017 `crater cap N`: craters kept whatever the quality (0 = by quality). The buffers always hold the high cap. */
  private capOverride = 0;

  /** `crater cap <n>` (null = by quality again). Returns the cap now in force. */
  setCap(n: number | null): number {
    this.capOverride = n === null ? 0 : clamp(Math.round(n), 2, this.craterBuf.slots - 4);
    this.enforceCap(true);
    return this.cap(true);
  }

  get capNow(): number {
    return this.cap(true);
  }

  private cap(big: boolean): number {
    if (big && this.capOverride > 0) return this.capOverride;
    const l = this.ctx.quality.level;
    const c = big ? CRATERS.capCraters : CRATERS.capMarks;
    return Math.max(1, l === 'low' ? c.low : l === 'medium' ? c.medium : c.high);
  }

  // ─────────────────────────────── public API ───────────────────────────────

  add(o: CraterAdd): number {
    const p = o?.position;
    if (!p || !(o.radius > 0)) return -1;
    let k: number = K.crater;
    let markOnly = false;
    let life: number | undefined;
    switch (o.kind) {
      case 'scorch':
        k = K.scorch;
        markOnly = true;
        break;
      case 'burnscar':
        k = K.burnscar;
        markOnly = true;
        break;
      case 'glitter':
        k = K.glitter;
        markOnly = true;
        life = 60;
        break;
      case 'lightning':
        k = K.lightning;
        markOnly = true;
        life = 240;
        break;
      case 'molten':
      case 'lava':
        k = K.molten;
        break;
      case 'glass':
        k = K.glass;
        break;
      case 'dirt':
        k = K.dirt;
        break;
      default:
        k = K.crater;
    }
    const src = o.source ?? '';
    const heat = clamp(o.heat ?? (k === K.molten || k === K.glass ? 1 : src.includes('meteor') ? 0.9 : 0), 0, 1);
    if (heat > 0 && k === K.crater) k = K.molten;
    const g = this.groundNear(p.x, p.y, p.z);
    const rec = this.place(p.x, g, p.z, clamp(o.radius, 0.5, CRATERS.rcMax), k, { rim: o.rim, depth: o.depth, fire: !!o.fire, source: src, cut: o.cut, heat, markOnly, life });
    return rec ? rec.id : -1;
  }

  mark(position: THREE.Vector3, radius: number, kind: MarkKind, life?: number): void {
    if (!position || !(radius > 0)) return;
    const k = Math.max(0, KIND_NAMES.indexOf(kind));
    const g = this.groundNear(position.x, position.y, position.z);
    this.place(position.x, g, position.z, clamp(radius, 0.3, CRATERS.rcMax), k, { fire: false, source: 'mark', heat: 0, markOnly: true, life });
  }

  clear(): void {
    for (let i = this.marks.length - 1; i >= 0; i--) this.free(this.marks[i]);
    for (let i = this.craters.length - 1; i >= 0; i--) this.free(this.craters[i]);
    this.jobs.length = 0;
    this.jobI = 0;
    this.markBuf.releaseAll();
    this.craterBuf.releaseAll();
    this.rimBuf.releaseAll();
    this.sinkingN = 0;
    this.refreshStats();
  }

  /** T5 hook (FR-0006): live craters within r m of an ABSOLUTE point. */
  cratersNear(ax: number, az: number, r: number): number {
    let n = 0;
    for (const c of this.craters) if (c.state === 2 && len2(c.ax - ax, c.az - az) <= r + c.r) n++;
    return n;
  }

  remove(id: number): boolean {
    if (!(id > 0)) return false;
    for (let k = 0; k < 2; k++) {
      const list = k ? this.craters : this.marks;
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        if (r.id !== id || r.state === 0) continue;
        this.free(r);
        this.refreshStats();
        return true;
      }
    }
    return false;
  }

  fill(f: number): number {
    const v = clamp(f, 0, 1) * CRATERS.maxFill;
    let n = 0;
    for (const c of this.craters) {
      if (c.state !== 2) continue;
      c.fill = v;
      n++;
    }
    this.updatePonds(true);
    return n;
  }

  command(args: string[]): string {
    return runCraterCommand(this.ctx, this, args);
  }

  // ─────────────────────────────── D01 listener ───────────────────────────────

  private onHit(i: Readonly<DamageInput>, surface: 'ground' | 'water' | 'air'): void {
    if (!this.ready || !CRATERS.enabled || surface !== 'ground' || i.source === HEAT_SRC) return;
    const kind = i.kind;
    if (kind !== 'explosion' && kind !== 'crush' && kind !== 'lava') return;
    const r = i.radius;
    if (!(r >= CRATERS.minBlast) || (i.innerRadius ?? 0) > 0) return; // shock fronts (annuli) are not blasts
    if (kind === 'crush' && r < CRATERS.crushMin) return;
    const p = i.position;
    const g = this.groundNear(p.x, p.y, p.z);
    if (p.y - g > 0.8 * r) return;
    const rc = clamp(CRATERS.rcK * r, CRATERS.rcMin, CRATERS.rcMax);
    if (kind === 'crush' && rc < CRATERS.scorchBelow) return; // a dusty dent too small to see
    const src = i.source ?? '';
    let k: number = kind === 'lava' ? K.molten : kind === 'crush' ? K.dirt : r >= CRATERS.glassBlast ? K.glass : K.crater;
    const heat = kind === 'lava' || k === K.glass ? 1 : src.includes('meteor') && rc >= 4 ? 0.85 : 0;
    if (heat > 0 && k === K.crater) k = K.molten;
    try {
      this.place(p.x, g, p.z, rc, k, { fire: kind === 'explosion' && r >= 20, source: src, heat, markOnly: false });
    } catch (err) {
      reportError('[craters] damage.hit → crater failed', err);
    }
  }

  // ─────────────────────────────── placing ───────────────────────────────

  /** Ground (or deck) height under (x, z) near y. */
  groundNear(x: number, y: number, z: number): number {
    try {
      const w = this.ctx.world;
      const g = w.groundHeightNear ? w.groundHeightNear(x, y, z) : w.groundHeightAt(x, z);
      if (!Number.isFinite(g)) return y;
      if (y < g - 3) {
        // under a bridge (outside the city the world answers the deck above): the land or the sea floor down there
        const u = this.landUnder(x, z);
        if (u < g - 2) return u;
      }
      return g;
    } catch {
      return y;
    }
  }

  /**
   * FR-0012: the terrain itself under a LOCAL point, roads and bridge decks left out (`world.groundHeightAt` answers the
   * deck on a bridge). NaN in the city / airport (their own rasters are right) and in flat worlds.
   */
  private landUnder(x: number, z: number): number {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (!ctx.terrain || this.inFlat(x + off.x, z + off.z) || earthHidden(ctx)) return NaN;
    return ctx.terrain.heightAt(x, z);
  }

  /**
   * FR-0012: deck pieces fell (or came back) somewhere inside these ABSOLUTE bounds. Marks whose deck is gone go with it,
   * the others are fitted again to what is left; the black fx scorch discs hanging over the gap go too.
   */
  private onDeck(b: { minX: number; maxX: number; minZ: number; maxZ: number }): void {
    if (!this.ready) return;
    const w = this.ctx.world;
    const off = this.ctx.origin.offset;
    for (let q = 0; q < 2; q++) {
      const list = q ? this.craters : this.marks;
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        const pad = r.r * CRATER_EXT;
        if (r.state === 0 || r.ax < b.minX - pad || r.ax > b.maxX + pad || r.az < b.minZ - pad || r.az > b.maxZ + pad) continue;
        const x = r.ax - off.x, z = r.az - off.z;
        if (r.deck) {
          const h = this.sampleH(x, z, r);
          if (h !== h) {
            this.free(r);
            continue;
          }
        } else if (this.inFlat(r.ax, r.az) || !w.isOnHighway?.(x, z)) continue;
        if (r.state !== 3) this.enqueue(r);
      }
    }
    this.refreshStats();
    this.wantSweep(b.minX, b.maxX, b.minZ, b.maxZ);
  }

  /** FR-0012: ABSOLUTE bounds whose fx scorch discs are checked on the next update (sweepOn). */
  private readonly sweep = { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
  private sweepOn = false;

  private wantSweep(x0: number, x1: number, z0: number, z1: number): void {
    const b = this.sweep;
    const on = this.sweepOn;
    b.minX = on ? Math.min(b.minX, x0) : x0;
    b.maxX = on ? Math.max(b.maxX, x1) : x1;
    b.minZ = on ? Math.min(b.minZ, z0) : z0;
    b.maxZ = on ? Math.max(b.maxZ, z1) : z1;
    this.sweepOn = true;
  }

  /** The flat black scorch discs of the explosions (fx, 45 s) that hang past the edge of a bridge deck or over its gap. */
  private sweepDiscs(): void {
    this.sweepOn = false;
    const k = fxKit(this.ctx);
    if (!k) return;
    const b = this.sweep;
    const off = this.ctx.origin.offset;
    k.decals.dropWhere(k.time, (x, y, z, size) => {
      const ax = x + off.x, az = z + off.z;
      if (ax < b.minX - 30 || ax > b.maxX + 30 || az < b.minZ - 30 || az > b.maxZ + 30) return false;
      if (!(y - this.landUnder(x, z) > 2)) return false; // on the land
      const wl = this.ctx.terrain?.waterAt?.(x, z);
      if (wl !== null && wl !== undefined && y < wl + 1) return false; // a slick on the water
      const e = size * 0.35;
      for (let q = 0; q < 5; q++) {
        const h = this.groundNear(x + (q === 1 ? e : q === 2 ? -e : 0), y, z + (q === 3 ? e : q === 4 ? -e : 0));
        if (h < y - 1.5) return true;
      }
      return false;
    });
  }

  private wet(x: number, z: number, g: number): boolean {
    try {
      const wa = this.ctx.terrain?.waterAt?.(x, z);
      if (wa !== null && wa !== undefined && Number.isFinite(wa) && wa > g + 0.25) return true;
      return this.ctx.world.isDeepWater(x, z);
    } catch {
      return false;
    }
  }

  private inFlat(ax: number, az: number): boolean {
    const cb = CONFIG.world.cityBounds;
    if (ax >= cb.minX && ax <= cb.maxX && az >= cb.minZ && az <= cb.maxZ) return true;
    const ab = CONFIG.world.airportBounds;
    return ax >= ab.minX && ax <= ab.maxX && az >= ab.minZ && az <= ab.maxZ;
  }

  private rimFor(rc: number): number {
    return clamp(CRATERS.rimK * rc, CRATERS.rimMin, CRATERS.rimMax);
  }

  private place(x: number, g: number, z: number, rc: number, k: number, o: PlaceOpts): Rec | null {
    if (!this.ready || !CRATERS.enabled) return null;
    if (this.wet(x, z, g)) return null; // E04 / F09 own the water
    const w = this.ctx.world;
    let lowest = g;
    try {
      const l = w.groundHeightAt(x, z);
      if (Number.isFinite(l)) lowest = l;
    } catch {
      /* keep g */
    }
    const land = this.landUnder(x, z); // FR-0012: a highway / country bridge (groundHeightAt = its deck)
    if (land < lowest) lowest = land;
    const deck = g - lowest > 2;
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    const now = this.clock;
    if (deck) this.wantSweep(ax - rc, ax + rc, az - rc, az + rc);
    if (o.markOnly || deck || rc < CRATERS.scorchBelow) {
      if (k === K.dirt) return null;
      if (k === K.crater || k === K.molten || k === K.glass) k = K.scorch;
      // inside a crater's floor: already dark there
      for (const c of this.craters) if (c.state !== 3 && rc < c.r && len2(c.ax - ax, c.az - az) < 0.75 * c.r) return c;
      // the same spot scorched again: refresh it instead of stacking
      for (const m of this.marks) {
        if (m.state === 3 || m.kind !== k || len2(m.ax - ax, m.az - az) > 0.5 * m.r || rc > m.r * 1.3) continue;
        this.refresh(m, o.life);
        return m;
      }
      const rec = this.newRec(false);
      if (!rec) return null;
      this.setup(rec, ax, az, g, rc, k, o, now);
      rec.deck = deck;
      rec.life = o.life ?? (k === K.scorch ? CRATERS.scorchLife : k === K.burnscar ? 600 : k === K.glitter ? 60 : k === K.lightning ? 240 : 0);
      this.enqueue(rec);
      return rec;
    }
    // an older crater here grows (a fresh one from the same blast is upgraded)
    for (const c of this.craters) {
      if (c.state === 3 || len2(c.ax - ax, c.az - az) >= c.r) continue;
      this.mergeInto(c, rc, k, o, now);
      return c;
    }
    const rec = this.newRec(true);
    if (!rec) return null;
    this.setup(rec, ax, az, g, rc, k, o, now);
    rec.rim = o.rim !== undefined && o.rim >= 0 ? Math.min(o.rim, CRATERS.rimMax * 2) : this.rimFor(rc);
    rec.depth = o.depth !== undefined && o.depth > 0 ? o.depth : CRATERS.cutDepthK * rc;
    rec.paved = this.paved(x, z);
    // a dusty dent (falling towers, slides) throws up no rim and never cuts the ground
    rec.hasRim = k !== K.dirt;
    if (k !== K.dirt && this.cuttable(rec, x, z, o.cut)) this.cutTerrain(rec);
    if (!rec.hasRim || rec.cut) this.dropRim(rec);
    this.swallow(rec);
    this.enqueue(rec);
    return rec;
  }

  private setup(rec: Rec, ax: number, az: number, g: number, rc: number, k: number, o: PlaceOpts, now: number): void {
    rec.kind = k;
    rec.ax = ax;
    rec.az = az;
    rec.y = g;
    rec.refY = g;
    rec.r = rc;
    rec.base = rc;
    rec.birth = now;
    rec.touched = now;
    rec.heat = o.heat;
    rec.seed = Math.random();
    rec.fire = o.fire;
    rec.source = o.source;
    rec.state = 1;
  }

  private paved(x: number, z: number): boolean {
    try {
      const s = this.ctx.world.surfaceAt(x, z);
      return s === 'asphalt' || s === 'concrete';
    } catch {
      return false;
    }
  }

  /** Open terrain, not a road, big enough (or asked), terrain cuts available, a token left. */
  private cuttable(rec: Rec, x: number, z: number, want: boolean | undefined): boolean {
    if (want === false || rec.deck || this.cutting || !this.ctx.terrain?.addModifier) return false;
    if (want !== true && rec.r < CRATERS.cutMin) return false;
    if (this.inFlat(rec.ax, rec.az)) return false;
    try {
      if (this.ctx.world.isOnHighway?.(x, z)) return false;
    } catch {
      /* no highways */
    }
    // the token bucket (the terrain has 96 modifiers for everyone: giants' trenches, calderas, meteors)
    const t = this.clock;
    this.tokens = Math.min(CRATERS.cutBurst, this.tokens + (t - this.tokT) / Math.max(0.1, CRATERS.cutRefillS));
    this.tokT = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private cutTerrain(rec: Rec): void {
    // flagged first: the cut knocks scatter down, which may come back here through D01 (no second cut)
    rec.cut = true;
    this.cutting = true;
    try {
      this.ctx.terrain.addModifier!({
        kind: 'crater', ax: rec.ax, az: rec.az, r: rec.r, depth: rec.depth, rim: rec.rim,
        glass: rec.kind === K.glass, source: rec.source ? `D04 ${rec.source}` : 'D04',
      });
      rec.cutR = rec.r;
      this.stats.cuts++;
    } catch (err) {
      reportError('[craters] terrain cut failed', err);
      rec.cut = false;
    } finally {
      this.cutting = false;
    }
  }

  private mergeInto(c: Rec, rc: number, k: number, o: PlaceOpts, now: number): void {
    const fresh = now - c.touched < CRATERS.freshMergeS;
    const r0 = c.r;
    // fresh (same blast, D01 + the direct call): the bigger wins; later blasts grow it by 30 % of the smaller one
    c.base = Math.max(c.base, rc);
    c.r = fresh ? Math.max(c.r, rc) : Math.min(CRATERS.rcMax, 2 * c.base, Math.max(c.r, rc) + (CRATERS.mergeGrow - 1) * Math.min(c.r, rc));
    c.r = Math.max(c.r, r0);
    c.rim = Math.max(o.rim ?? 0, c.r === r0 ? c.rim : Math.max(c.rim, this.rimFor(c.r)));
    c.depth = Math.max(c.depth, o.depth ?? CRATERS.cutDepthK * c.r);
    if (RANK[k] > RANK[c.kind]) {
      c.kind = k;
      // a dusty dent blasted for real now: it gets its rim
      if (!c.hasRim && !c.cut && k !== K.dirt) {
        c.rimSlot = this.rimBuf.alloc();
        c.hasRim = c.rimSlot >= 0;
      }
    }
    if (o.heat > 0) {
      // re-heat: heat0 · e^(−age/τ) = max(now, new)
      const age = now - c.birth;
      const cur = c.heat * Math.exp(-age / Math.max(1, CRATERS.coolS));
      if (o.heat > cur) c.heat = Math.min(1e6, o.heat * Math.exp(age / Math.max(1, CRATERS.coolS)));
    }
    if (o.fire && !c.fire) {
      c.fire = true;
      c.firesDone = false;
    }
    if (o.source && !c.source) c.source = o.source;
    c.touched = now;
    this.stats.merged++;
    const off = this.ctx.origin.offset;
    const x = c.ax - off.x, z = c.az - off.z;
    if (!c.cut && c.kind !== K.dirt && this.cuttable(c, x, z, o.cut)) {
      this.cutTerrain(c);
      if (c.cut) this.dropRim(c);
    } else if (c.cut && c.r > c.cutR * 1.4) {
      // grown a lot: deepen / widen the real bowl once more (half depth: modifiers add up)
      try {
        this.ctx.terrain.addModifier?.({ kind: 'crater', ax: c.ax, az: c.az, r: c.r, depth: c.depth * 0.5, rim: c.rim * 0.5, source: 'D04 grow' });
        c.cutR = c.r;
      } catch (err) {
        reportError('[craters] terrain re-cut failed', err);
      }
    }
    this.swallow(c);
    this.enqueue(c);
  }

  /** Marks swallowed by a crater floor sink away (they would only darken it twice). */
  private swallow(c: Rec): void {
    for (const m of this.marks) {
      if (m.state === 3) continue;
      if (len2(m.ax - c.ax, m.az - c.az) + m.r < 0.85 * c.r) this.startSink(m);
    }
  }

  private refresh(m: Rec, life: number | undefined): void {
    const base = life ?? (m.kind === K.scorch ? CRATERS.scorchLife : m.life);
    if (!(base > 0)) return;
    m.life = this.clock - m.birth + base;
    if (m.state !== 2) return;
    const buf = this.markBuf;
    const a = buf.mk!.array as Float32Array;
    const o = m.slot * buf.T.vps * 4;
    for (let k = 0; k < buf.T.vps; k++) a[o + k * 4 + 2] = m.life;
    buf.touch(m.slot, { mk: true });
  }

  private newRec(big: boolean): Rec | null {
    const list = big ? this.craters : this.marks;
    const buf = big ? this.craterBuf : this.markBuf;
    let live = 0;
    for (const r of list) if (r.state !== 3) live++;
    if (live >= this.cap(big)) this.evict(list);
    let slot = buf.alloc();
    if (slot < 0) {
      // every spare slot is still sinking: the oldest sinking one goes now (else the oldest)
      let victim: Rec | null = null;
      for (const r of list)
        if (r.state === 3) {
          victim = r;
          break;
        }
      if (!victim) victim = big ? this.smallest() : (list[0] ?? null);
      if (victim) this.free(victim);
      slot = buf.alloc();
      if (slot < 0) return null;
    }
    let rimSlot = -1;
    if (big) {
      rimSlot = this.rimBuf.alloc();
      if (rimSlot < 0) {
        buf.release(slot);
        return null;
      }
    }
    const pool = big ? this.poolC : this.poolM;
    const rec = pool.pop() ?? new Rec(big ? this.TC.vps : this.TM.vps, big ? CRATER_RINGS.length : MARK_RINGS.length);
    rec.id = ++this.nextId;
    rec.big = big;
    rec.slot = slot;
    rec.rimSlot = rimSlot;
    rec.state = 1;
    rec.sinkAt = 0;
    rec.cut = false;
    rec.cutR = 0;
    rec.deck = false;
    rec.hasRim = false;
    rec.paved = false;
    rec.rim = 0;
    rec.depth = 0;
    rec.life = 0;
    rec.fire = false;
    rec.firesDone = false;
    rec.built = false;
    rec.fill = 0;
    rec.pondOn = false;
    rec.pondLevel = NaN;
    rec.pondR = 0;
    rec.body = null;
    rec.wisp = 0;
    rec.steam = 0;
    list.push(rec);
    return rec;
  }

  biggest(): Rec | null {
    let b: Rec | null = null;
    for (const r of this.craters) if ((r.state === 1 || r.state === 2) && (!b || r.r > b.r)) b = r;
    return b;
  }

  /**
   * FR-0017: the crater the cap drops: the smallest one, never the biggest (the payoff of a meteor / bomb / nuke shot
   * outlives its own ejecta). Leftovers out of sight of both the player and the camera go first, or big old craters far
   * away would hold every slot. Among equals (5 %): the oldest one that is not around the player.
   */
  private smallest(): Rec | null {
    const top = this.biggest();
    const f = this.focus(_e);
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const farM = Math.max(500, CRATERS.outOfSight);
    let rNear = Infinity, rFar = Infinity;
    for (const r of this.craters) {
      if (r.state === 3 || r === top) continue;
      const x = r.ax - off.x, z = r.az - off.z;
      if (Math.min(len2(x - f.x, z - f.z), len2(x - cam.x, z - cam.z)) > farM + r.r) rFar = Math.min(rFar, r.r);
      else rNear = Math.min(rNear, r.r);
    }
    const gone = rFar < Infinity;
    const max = (gone ? rFar : rNear) * 1.05;
    let first: Rec | null = null;
    for (const r of this.craters) {
      if (r.state === 3 || r === top || r.r > max) continue;
      const x = r.ax - off.x, z = r.az - off.z;
      const d = len2(x - f.x, z - f.z);
      if (gone && Math.min(d, len2(x - cam.x, z - cam.z)) <= farM + r.r) continue;
      if (d > 80 + r.r * 1.6) return r;
      if (!first) first = r;
    }
    return first ?? top; // only the biggest is left (a cap of 1)
  }

  /** Over the cap: a crater → the smallest; a mark → the oldest far from the focus (else the oldest). It sinks away. */
  private evict(list: Rec[]): void {
    if (list === this.craters) {
      const c = this.smallest();
      if (c) this.startSink(c);
      return;
    }
    const f = this.focus(_e);
    const off = this.ctx.origin.offset;
    let pick: Rec | null = null;
    let oldest: Rec | null = null;
    for (const r of list) {
      if (r.state === 3) continue;
      if (!oldest) oldest = r;
      const d = len2(r.ax - off.x - f.x, r.az - off.z - f.z);
      if (d > 80 + r.r * 1.6) {
        pick = r;
        break;
      }
    }
    const v = pick ?? oldest;
    if (v) this.startSink(v);
  }

  private enforceCap(big: boolean): void {
    if (!this.ready) return;
    const list = big ? this.craters : this.marks;
    let live = 0;
    for (const r of list) if (r.state !== 3) live++;
    for (let n = live - this.cap(big); n > 0; n--) this.evict(list);
  }

  private startSink(r: Rec): void {
    if (r.state === 3 || r.state === 0) return;
    const queued = this.jobs.indexOf(r);
    if (queued >= 0 || !r.built) {
      // never shown: gone at once
      this.free(r);
      return;
    }
    r.state = 3;
    r.sinkAt = this.clock;
    this.sinkingN++;
    this.stats.sunk++;
    this.dropBody(r);
    this.hidePond(r);
    const buf = r.big ? this.craterBuf : this.markBuf;
    const a = buf.mk2!.array as Float32Array;
    const o = r.slot * buf.T.vps * 4;
    for (let k = 0; k < buf.T.vps; k++) a[o + k * 4 + 3] = r.sinkAt;
    buf.touch(r.slot, { mk2: true });
  }

  private free(r: Rec): void {
    if (r.state === 0) return;
    if (r.state === 3) this.sinkingN = Math.max(0, this.sinkingN - 1);
    const qi = this.jobs.indexOf(r);
    if (qi >= 0) {
      this.jobs.splice(qi, 1);
      if (qi === 0) this.jobI = 0;
    }
    this.dropBody(r);
    this.hidePond(r);
    if (r.big) {
      this.craterBuf.release(r.slot);
      this.rimBuf.release(r.rimSlot);
    } else this.markBuf.release(r.slot);
    r.slot = r.rimSlot = -1;
    r.state = 0;
    const list = r.big ? this.craters : this.marks;
    const i = list.indexOf(r);
    if (i >= 0) list.splice(i, 1);
    (r.big ? this.poolC : this.poolM).push(r);
  }

  /** A crater that became a real terrain cut: its rim mesh / colliders go. */
  private dropRim(r: Rec): void {
    r.hasRim = false;
    this.dropBody(r);
    if (r.rimSlot >= 0) {
      this.rimBuf.release(r.rimSlot);
      r.rimSlot = -1;
    }
  }

  // ─────────────────────────────── building (sliced ground sampling) ───────────────────────────────

  private enqueue(r: Rec): void {
    const i = this.jobs.indexOf(r);
    if (i === 0) this.jobI = 0; // re-sample from the start (it grew)
    else if (i < 0) this.jobs.push(r);
    this.stats.pending = this.jobs.length;
  }

  private sampleH(x: number, z: number, r: Rec): number {
    const w = this.ctx.world;
    try {
      if (r.deck && w.groundHeightNear) {
        const h = w.groundHeightNear(x, r.refY + 0.5, z);
        return Number.isFinite(h) && Math.abs(h - r.refY) < 1.2 ? h : NaN;
      }
      let h = w.groundHeightAt(x, z);
      if (h > r.refY + 2) {
        // the ground beside / under a bridge, not its deck above
        const u = this.landUnder(x, z);
        if (u < h - 2) h = u;
      }
      return Number.isFinite(h) ? h : r.y;
    } catch {
      return r.y;
    }
  }

  private runJobs(): void {
    const t0 = performance.now();
    const budget = Math.max(0.2, CRATERS.buildMs);
    const off = this.ctx.origin.offset;
    while (this.jobs.length) {
      const r = this.jobs[0];
      const T = r.big ? this.TC : this.TM;
      const cx = r.ax - off.x, cz = r.az - off.z;
      while (this.jobI < T.vps) {
        const k = this.jobI++;
        r.h[k] = this.sampleH(cx + T.ox[k] * r.r, cz + T.oz[k] * r.r, r);
        if ((k & 15) === 15 && performance.now() - t0 > budget) return;
      }
      this.jobs.shift();
      this.jobI = 0;
      this.stats.pending = this.jobs.length;
      try {
        this.finalize(r);
      } catch (err) {
        reportError('[craters] building a crater failed', err);
      }
      if (performance.now() - t0 > budget) return;
    }
  }

  /**
   * FR-0012: a mark never drapes over an edge. Going outward along each spoke, a jump steeper than ~55° (the end of a
   * deck, a quay, a cliff) ends the pattern there (NaN = draws nothing) instead of stretching it into a black wall.
   */
  private breakAtSteps(r: Rec): void {
    const T = r.big ? this.TC : this.TM;
    const h = r.h;
    const h0 = h[0] === h[0] ? h[0] : r.refY;
    for (let j = 0; j < T.segs; j++) {
      let last = h0, rho = 0, off = false;
      for (let i = 0; i < T.nRings; i++) {
        const k = T.at(i, j);
        const v = h[k];
        // past an edge only the same level counts again (the far side of a hole)
        if (!(Math.abs(v - last) <= (off ? 1.5 : 1.2 + 1.4 * (T.rho[k] - rho) * r.r))) {
          h[k] = NaN;
          off = true;
          continue;
        }
        off = false;
        last = v;
        rho = T.rho[k];
      }
    }
  }

  private finalize(r: Rec): void {
    if (r.deck && r.h[0] !== r.h[0]) {
      this.free(r); // its deck fell while it was being built
      return;
    }
    if (!r.cut) this.breakAtSteps(r);
    const first = !r.built;
    r.built = true;
    if (r.state === 1) r.state = 2;
    const h0 = r.h[0];
    if (h0 === h0) r.y = h0;
    if (r.big) this.writeCrater(r);
    else this.writeMark(r);
    if (r.big) {
      this.levels(r);
      if (r.hasRim) this.writeRim(r, 0);
      if (first || (r.fire && !r.firesDone)) this.dress(r, first);
      // (re)built at its current size: hulls follow
      if (r.body) this.dropBody(r);
      if (r.hasRim && this.nearFocus(r, CRATERS.colliderNear)) this.buildBody(r);
      r.wisp = 0.2;
    }
    if (first) {
      const off = this.ctx.origin.offset;
      _added.id = r.id;
      _added.kind = KIND_NAMES[r.kind] ?? 'crater';
      _added.position.set(r.ax - off.x, r.y, r.az - off.z);
      _added.radius = r.r;
      _added.rim = r.hasRim ? r.rim : r.cut ? r.rim : 0;
      _added.cut = r.cut;
      this.ctx.events.emit('craters.added', _added);
    }
    this.refreshStats();
  }

  private writeMark(r: Rec): void {
    this.writeDecal(r, this.markBuf, 0.035 + 0.004 * r.r * MARK_EXT, 0);
  }

  private writeCrater(r: Rec): void {
    this.writeDecal(r, this.craterBuf, 0.06 + 0.0016 * r.r * CRATER_EXT, r.hasRim ? r.rim : 0);
  }

  private writeDecal(r: Rec, buf: PatchBuffer, lift: number, rim: number): void {
    const T = buf.T;
    const off = this.ctx.origin.offset;
    const root = this.root.position;
    const cx = r.ax - off.x - root.x, cz = r.az - off.z - root.z;
    const pos = buf.pos.array as Float32Array;
    const uv = buf.uv!.array as Float32Array;
    const mk = buf.mk!.array as Float32Array;
    const mk2 = buf.mk2!.array as Float32Array;
    const mk3 = buf.mk3!.array as Float32Array;
    const base = r.slot * T.vps;
    const flags = (r.cut ? 1 : 0) + (r.hasRim ? 2 : 0) + (r.paved ? 4 : 0);
    // the bowl the shader fakes (rim meshes on flat ground) or shades (real cuts): depth, rim, lip (units of rc)
    let bD = 0, bRim = 0, bLip = 0.82;
    if (r.big) {
      const u = 1 / Math.max(0.5, r.r);
      if (r.cut) {
        bD = Math.min(1.5, r.depth * u);
        bRim = r.rim * u;
        bLip = 1;
      } else if (r.hasRim) {
        bD = CRATERS.bowlK;
        bRim = rim * u;
      } else {
        bD = CRATERS.bowlK * 0.4;
        bLip = 0.9;
      }
    }
    for (let k = 0; k < T.vps; k++) {
      let h = r.h[k];
      let u = T.ox[k], v = T.oz[k];
      if (h !== h) {
        // off the deck: outside the pattern (draws nothing)
        h = r.refY;
        u = 9;
        v = 9;
      }
      const i = base + k;
      pos[i * 3] = cx + T.ox[k] * r.r;
      pos[i * 3 + 1] = h + rim * rimProfile(T.rho[k]) + lift;
      pos[i * 3 + 2] = cz + T.oz[k] * r.r;
      uv[i * 2] = u;
      uv[i * 2 + 1] = v;
      mk[i * 4] = r.kind;
      mk[i * 4 + 1] = r.birth;
      mk[i * 4 + 2] = r.life;
      mk[i * 4 + 3] = r.seed;
      mk2[i * 4] = r.r;
      mk2[i * 4 + 1] = r.heat;
      mk2[i * 4 + 2] = flags;
      mk2[i * 4 + 3] = r.state === 3 ? r.sinkAt : 0;
      mk3[i * 4] = bD;
      mk3[i * 4 + 1] = bRim;
      mk3[i * 4 + 2] = bLip;
    }
    buf.normals(r.slot);
    buf.touch(r.slot, { pos: true, nrm: true, uv: true, mk: true, mk2: true, mk3: true });
  }

  /** The rim ring (lit soil), `sink` 0..1 lowers it into the ground. */
  private writeRim(r: Rec, sink: number): void {
    if (r.rimSlot < 0) return;
    const buf = this.rimBuf;
    const RT = buf.T;
    const off = this.ctx.origin.offset;
    const root = this.root.position;
    const cx = r.ax - off.x - root.x, cz = r.az - off.z - root.z;
    const pos = buf.pos.array as Float32Array;
    const col = buf.col!.array as Float32Array;
    const base = r.rimSlot * RT.vps;
    const hk = r.rim * (1 - sink);
    const dirt = r.kind === K.dirt;
    for (let ri = 0; ri < RT.nRings; ri++) {
      for (let j = 0; j < RT.segs; j++) {
        const kR = RT.at(ri, j);
        const h = r.h[this.TC.at(ri + RIM_FROM, j)];
        const pr = rimProfile(RT.rho[kR]);
        const i = base + kR;
        if (h !== h) this.rimEdge(r, pos, i, ri > 0 ? base + RT.at(ri - 1, j) : -1, j, cx, cz);
        else {
          pos[i * 3] = cx + RT.ox[kR] * r.r;
          pos[i * 3 + 1] = h + hk * pr - (pr === 0 ? 0.05 : 0) - sink * 0.3;
          pos[i * 3 + 2] = cz + RT.oz[kR] * r.r;
        }
        if (sink > 0) continue;
        // fresh soil, broken asphalt on streets, a scorched crest; seeded per vertex
        const n = fract(Math.sin((j * 12.9898 + ri * 78.233 + r.seed * 437.58) * 1.7) * 43758.5453);
        if (dirt) _c.setRGB(0.24, 0.2, 0.15);
        else if (r.paved) _c.setRGB(0.075, 0.072, 0.075).lerp(_SOIL, 0.35 + 0.4 * n);
        else _c.copy(_SOIL).lerp(_SOIL_DARK, n * 0.6);
        if (!dirt && pr > 0.75) _c.multiplyScalar(0.62 + 0.2 * n);
        const v = 0.88 + 0.24 * n;
        col[i * 3] = _c.r * v;
        col[i * 3 + 1] = _c.g * v;
        col[i * 3 + 2] = _c.b * v;
      }
    }
    buf.normals(r.rimSlot);
    buf.touch(r.rimSlot, { pos: true, nrm: true, col: sink === 0 });
  }

  /** A rim vertex past an edge folds onto its spoke's last one on the ground (nothing hangs in the air). */
  private rimEdge(r: Rec, pos: Float32Array, i: number, inner: number, j: number, cx: number, cz: number): void {
    if (inner >= 0) {
      pos[i * 3] = pos[inner * 3];
      pos[i * 3 + 1] = pos[inner * 3 + 1];
      pos[i * 3 + 2] = pos[inner * 3 + 2];
      return;
    }
    const T = this.TC;
    let k = 0;
    for (let q = RIM_FROM - 1; q >= 0; q--) {
      const c = T.at(q, j);
      if (r.h[c] === r.h[c]) {
        k = c;
        break;
      }
    }
    const h = r.h[k];
    pos[i * 3] = cx + T.ox[k] * r.r;
    pos[i * 3 + 1] = (h === h ? h : r.y) - 0.1;
    pos[i * 3 + 2] = cz + T.oz[k] * r.r;
  }

  /** Floor / spill levels and ring minima for the rain ponds (LOCAL y). */
  private levels(r: Rec): void {
    const T = this.TC;
    const rimK = r.hasRim ? r.rim : 0;
    let floor = r.h[0] === r.h[0] ? r.h[0] : r.y;
    r.holed = false;
    for (let i = 0; i < T.nRings; i++) {
      let mn = Infinity;
      const pr = rimK * rimProfile(CRATER_RINGS[i]);
      for (let j = 0; j < T.segs; j++) {
        const h = r.h[T.at(i, j)];
        if (h !== h) r.holed = r.holed || i <= CREST_RING;
        else if (h + pr < mn) mn = h + pr;
      }
      r.ringMin[i] = mn === Infinity ? r.y : mn;
      if (i < 2 && r.ringMin[i] < floor) floor = r.ringMin[i];
    }
    r.floorY = floor;
    r.spillY = Math.max(floor + 0.05, Math.min(r.ringMin[CREST_RING - 1], r.ringMin[CREST_RING]));
  }

  /** First build of a crater: burning debris in the bowl, D05 fire on fuel, rubble heaps on big rims. */
  private dress(r: Rec, first: boolean): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cx = r.ax - off.x, cz = r.az - off.z;
    const T = this.TC;
    if (r.fire && !r.firesDone && r.r >= CRATERS.fireMinRc) {
      r.firesDone = true;
      const n = clamp(Math.round(r.r / 8), 3, 8);
      for (let i = 0; i < n; i++) {
        const k = 1 + ((Math.random() * FLOOR_RINGS * SEGS) | 0);
        const h = r.h[k];
        if (h !== h) continue; // past an edge
        try {
          ctx.fx.fuelFire?.({ position: new THREE.Vector3(cx + T.ox[k] * r.r, h + 0.1, cz + T.oz[k] * r.r), size: rnd(2, 4), duration: rnd(12, 30), onWater: false });
        } catch {
          break;
        }
      }
      try {
        const fuel = ctx.terrain?.fieldFuel?.(cx, cz) ?? -1;
        const surf = ctx.world.surfaceAt(cx, cz);
        const fire = ctx.fire; // D05
        if (fire?.ignite && (fuel > 0.2 || surf === 'grass' || surf === 'foliage')) fire.ignite(_v.set(cx, r.y, cz), 1.2 * r.r, 0.8);
      } catch (err) {
        reportError('[craters] ignite failed', err);
      }
    }
    if (first && r.r >= CRATERS.rubbleMinRc && ctx.damage?.rubble && r.kind !== K.dirt) {
      const n = r.r >= 60 ? 6 : 4;
      const rim = r.hasRim ? r.rim : 0;
      try {
        for (let i = 0; i < n; i++) {
          const a = (i / n + r.seed * 0.5) * Math.PI * 2 + rnd(-0.2, 0.2);
          const j = Math.round((a / (Math.PI * 2)) * SEGS);
          const h = r.h[T.at(CREST_RING, j)];
          if (h !== h) continue; // past an edge
          _v.set(cx + Math.cos(a) * r.r * 1.06, h + rim * 0.9 - 0.3, cz + Math.sin(a) * r.r * 1.06);
          ctx.damage.rubble.addPile({
            center: _v, halfX: Math.min(26, 0.2 * r.r), halfZ: Math.min(12, 0.09 * r.r), height: Math.min(10, 0.06 * r.r + 0.8),
            yaw: -a + Math.PI / 2, look: 'dirt', smoke: i === 0 && r.fire ? 20 : 0,
          });
        }
      } catch (err) {
        reportError('[craters] rim rubble failed', err);
      }
    }
  }

  // ─────────────────────────────── rim colliders ───────────────────────────────

  private nearFocus(r: Rec, d: number): boolean {
    const f = this.focus(_e);
    const off = this.ctx.origin.offset;
    return len2(r.ax - off.x - f.x, r.az - off.z - f.z) < d + r.r * 1.6;
  }

  /** The thing the player controls, else the camera (LOCAL). */
  private focus(out: THREE.Vector3): THREE.Vector3 {
    const v = this.ctx.vehicle;
    if (this.ctx.game.mode === 'car' && v?.active) return out.copy(v.state.position);
    return out.copy(this.ctx.engine.camera.position);
  }

  private buildBody(r: Rec): void {
    if (r.body || !r.hasRim || r.state !== 2) return;
    const world = this.ctx.physics.world;
    if (!world) return;
    const off = this.ctx.origin.offset;
    const cx = r.ax - off.x, cz = r.az - off.z;
    const T = this.TC;
    const n = r.r < 20 ? 16 : 24;
    // profile (ρ, height fraction, metres below the ground): inner foot, crest in / out, outer foot, buried keel
    const PR = [0.8, 0.97, 1.03, 1.62, 1.2];
    const PF = [0, 1, 1, 0, 0];
    const PD = [0.06, 0, 0, 0.06, 0.6];
    try {
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(cx, r.y, cz));
      for (let s = 0; s < n; s++) {
        let p = 0;
        let edge = false;
        for (let e = 0; e < 2; e++) {
          const a = ((s + e) / n) * Math.PI * 2;
          const ca = Math.cos(a), sa = Math.sin(a);
          const j = Math.round((a / (Math.PI * 2)) * SEGS);
          for (let q = 0; q < PR.length; q++) {
            const ring = T.ringNear(Math.min(PR[q], 1.6));
            let h = r.h[T.at(ring, j)];
            if (h !== h) {
              edge = true;
              h = r.y;
            }
            _hull[p++] = ca * PR[q] * r.r;
            _hull[p++] = h - r.y + r.rim * PF[q] - PD[q];
            _hull[p++] = sa * PR[q] * r.r;
          }
        }
        if (edge) continue; // no solid rim past an edge
        const desc = RAPIER.ColliderDesc.convexHull(_hull);
        if (!desc) continue;
        const col = world.createCollider(desc.setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        this.ctx.physics.tag(col, { kind: 'ground', material: 'dirt' });
      }
      r.body = body;
      this.stats.colliders++;
    } catch (err) {
      reportError('[craters] rim collider failed', err);
    }
  }

  private dropBody(r: Rec): void {
    if (!r.body) return;
    try {
      this.ctx.physics.removeBody(r.body);
    } catch {
      /* world gone */
    }
    r.body = null;
    this.stats.colliders = Math.max(0, this.stats.colliders - 1);
  }

  // ─────────────────────────────── rain ponds ───────────────────────────────

  private hidePond(r: Rec): void {
    if (!r.pondOn || !this.ponds || r.slot < 0) return;
    r.pondOn = false;
    r.pondLevel = NaN;
    _m4.makeScale(0, 0, 0);
    this.ponds.setMatrixAt(r.slot, _m4);
    this.ponds.instanceMatrix.needsUpdate = true;
  }

  private updatePonds(force: boolean): void {
    const ponds = this.ponds;
    if (!ponds) return;
    const low = this.ctx.quality.level === 'low';
    const w = this.ctx.env.weather;
    const rain = low || !w || w.snow > 0.3 ? 0 : w.rain;
    const dt = 0.25;
    const off = this.ctx.origin.offset;
    const root = this.root.position;
    let on = 0;
    let dirty = false;
    let colDirty = false;
    for (const r of this.craters) {
      if (r.state !== 2) continue;
      const heat = r.heat * Math.exp(-(this.clock - r.birth) / Math.max(1, CRATERS.coolS));
      // hot floors boil the rain off (steam), cold ones fill; dry weather evaporates it 4× slower
      if (!force) {
        if (rain > 0.02 && heat < 0.3) r.fill = Math.min(CRATERS.maxFill, r.fill + (dt * rain * CRATERS.maxFill) / Math.max(1, CRATERS.fillS));
        else if (rain <= 0.02) r.fill = Math.max(0, r.fill - (dt * CRATERS.maxFill) / Math.max(1, CRATERS.fillS * 4));
      }
      if (low || r.fill < 0.004 || r.kind === K.dirt || r.holed) {
        if (r.pondOn) this.hidePond(r);
        continue;
      }
      let level = r.floorY + r.fill * (r.spillY - r.floorY);
      // the disc reaches the first ring that stands above the water everywhere (its edge buried in the wall)
      let rad = CRATER_RINGS[CREST_RING];
      for (let i = 0; i <= CREST_RING; i++) {
        if (r.ringMin[i] >= level) {
          rad = CRATER_RINGS[i];
          break;
        }
        if (i === CREST_RING) level = Math.min(level, r.ringMin[i] - 0.05);
      }
      rad *= r.r;
      on++;
      if (r.pondOn && Math.abs(level - r.pondLevel) < 0.01 && Math.abs(rad - r.pondR) < 0.05 && !force) {
        if (heat > 0.004) {
          ponds.setColorAt(r.slot, _c.setRGB(Math.min(1, heat * 3), 0, 0));
          colDirty = true;
        }
        continue;
      }
      r.pondOn = true;
      r.pondLevel = level;
      r.pondR = rad;
      _v.set(r.ax - off.x - root.x, level, r.az - off.z - root.z);
      _s.set(rad, 1, rad);
      _m4.compose(_v, _q.identity(), _s);
      ponds.setMatrixAt(r.slot, _m4);
      ponds.setColorAt(r.slot, _c.setRGB(Math.min(1, heat * 3), 0, 0));
      dirty = true;
      colDirty = true;
    }
    if (dirty) ponds.instanceMatrix.needsUpdate = true;
    if (colDirty && ponds.instanceColor) ponds.instanceColor.needsUpdate = true;
    ponds.visible = on > 0;
    this.stats.ponds = on;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (!this.ready) return;
    this.clock += dt;
    MARK_UNIFORMS.uT.value = this.clock;
    MARK_UNIFORMS.uCool.value = CRATERS.coolS;
    const perf = this.ctx.perf;
    if (this.jobs.length) {
      perf.begin(this.perfBuild);
      this.runJobs();
      perf.end(this.perfBuild);
    }
    if (this.sinkingN > 0) this.stepSinking();
    if (this.sweepOn) this.sweepDiscs();
    this.tick -= dt;
    if (this.tick <= 0) {
      this.tick = 0.25;
      this.updatePonds(false);
      this.rebaseIfFar();
      if (--this.colTick <= 0) {
        this.colTick = 2;
        this.manageBodies();
      }
      this.heatPhase = !this.heatPhase;
      if (this.heatPhase && this.craters.length) {
        try {
          this.heatTick();
        } catch (err) {
          reportError('[craters] hot floor tick failed', err);
        }
      }
    }
    if (this.craters.length) {
      perf.begin(this.perfFx);
      this.fxTick(dt);
      perf.end(this.perfFx);
    }
  }

  /** Molten heat now (0..1+, cools e^(−age/coolS)). */
  private heatOf(r: Rec): number {
    return r.heat > 0 ? r.heat * Math.exp(-(this.clock - r.birth) / Math.max(1, CRATERS.coolS)) : 0;
  }

  /**
   * Hot floors bite (every 0.5 s): a glowing bowl cooks what sits in it through D01 'lava' (fleet cars smoke, burn
   * and blow, the player's engine heats up to a fire, a leaking car lights its fuel trail). One small DIRECTED hit
   * per thing found in the bowl (D01 query, ≤ 8 per crater): no big-radius event for the other listeners (rivers
   * would take a nuke crater's tick for a dam-buster), never the buildings round it; our own listener ignores the
   * source, and the ticks stay out of D01's dedupe ring (a car blowing up in the bowl is not taken for an echo).
   */
  private heatTick(): void {
    const dmg = this.ctx.damage;
    if (!dmg || !(CRATERS.hotDp > 0)) return;
    const off = this.ctx.origin.offset;
    const f = this.focus(_e);
    const inp = this.heatIn;
    const near = this.near;
    for (const r of this.craters) {
      if (r.state !== 2 || r.kind === K.dirt) continue;
      const heat = this.heatOf(r);
      if (heat < CRATERS.hotMin) continue;
      const cx = r.ax - off.x, cz = r.az - off.z;
      if (len2(cx - f.x, cz - f.z) > 600 + r.r) continue;
      _v.set(cx, r.y + 0.6, cz);
      const n = Math.min(8, dmg.query(_v, 0.75 * r.r, near, HEAT_KINDS));
      inp.radius = 1.5;
      inp.damage = CRATERS.hotDp * Math.min(1, heat);
      for (let i = 0; i < n; i++) {
        const h = near[i];
        if (h.dead || skipHeat(h)) continue;
        inp.position.copy(h.spec.center);
        inp.target = h;
        dmg.apply(inp);
      }
      inp.target = undefined;
    }
    near.length = 0;
  }

  private stepSinking(): void {
    const S = Math.max(0.1, CRATERS.sinkS);
    for (let li = 0; li < 2; li++) {
      const list = li ? this.craters : this.marks;
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i];
        if (r.state !== 3) continue;
        const k = (this.clock - r.sinkAt) / S;
        if (k >= 1) {
          this.free(r);
          continue;
        }
        if (r.big && r.hasRim) this.writeRim(r, k);
      }
    }
    this.refreshStats();
  }

  private manageBodies(): void {
    const near = CRATERS.colliderNear, far = Math.max(near + 50, CRATERS.colliderFar);
    const f = this.focus(_e);
    const off = this.ctx.origin.offset;
    let builds = 2; // back into a crater field after a teleport: a few per tick, not all in one frame
    for (const r of this.craters) {
      if (!r.hasRim || r.state !== 2) continue;
      const d = len2(r.ax - off.x - f.x, r.az - off.z - f.z);
      if (!r.body && builds > 0 && d < near + r.r * 1.6) {
        this.buildBody(r);
        builds--;
      } else if (r.body && d > far + r.r * 1.6) this.dropBody(r);
    }
  }

  /** The root drifted far from the scene origin (core shifts it): fold its offset back into the vertex data. */
  private rebaseIfFar(): void {
    const p = this.root.position;
    if (Math.abs(p.x) < 4096 && Math.abs(p.z) < 4096) return;
    const dx = p.x, dz = p.z;
    this.markBuf.rebase(dx, dz);
    this.craterBuf.rebase(dx, dz);
    this.rimBuf.rebase(dx, dz);
    p.x = 0;
    p.z = 0;
    for (const r of this.craters) r.pondLevel = NaN;
    this.updatePonds(true);
  }

  private fxTick(dt: number): void {
    const ctx = this.ctx;
    const k = fxKit(ctx);
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const q = ctx.quality.level === 'low' ? 0.5 : ctx.quality.level === 'medium' ? 0.8 : 1;
    const w = ctx.env.weather;
    const rain = w ? w.rain : 0;
    const car = ctx.game.mode === 'car' && ctx.vehicle?.active ? ctx.vehicle.state : null;
    this.dustT -= dt;
    this.sprayT -= dt;
    this.smokeT -= dt;
    for (const r of this.craters) {
      if (r.state !== 2) continue;
      const cx = r.ax - off.x, cz = r.az - off.z;
      const age = this.clock - r.birth;
      const heat = r.heat * Math.exp(-age / Math.max(1, CRATERS.coolS));
      // smoke wisps / embers / steam from fresh or hot bowls near the camera
      if (k && (age < CRATERS.smoulderS * (r.r >= 10 ? 2 : 1) || heat > 0.05) && len2(cx - cam.x, cz - cam.z) < 1200 + r.r) {
        r.wisp -= dt;
        if (r.wisp <= 0) {
          r.wisp = clamp(1.6 / Math.sqrt(Math.max(1, r.r / 4)), 0.12, 1.6) / q;
          this.wisp(k, r, cx, cz, heat, age);
        }
        if (heat > 0.08 && rain > 0.3) {
          r.steam -= dt;
          if (r.steam <= 0) {
            r.steam = 0.6 / q;
            const i = 1 + ((Math.random() * FLOOR_RINGS * SEGS) | 0);
            const h = r.h[i];
            _v.set(cx + this.TC.ox[i] * r.r, (h === h ? h : r.y) + 0.5, cz + this.TC.oz[i] * r.r);
            ctx.fx.steam?.(_v, clamp(0.3 * r.r, 2, 40));
          }
        }
      }
      if (!car) continue;
      const p = car.position;
      const dx = p.x - cx, dz = p.z - cz;
      const d = len2(dx, dz);
      if (d > r.r * 1.7) continue;
      const speed = car.speedKmh / 3.6;
      // splashing through a pond
      if (r.pondOn && d < r.pondR && p.y < r.pondLevel + 0.9 && speed > 3 && ctx.fx.spraySheet) {
        _v.set(p.x, r.pondLevel + 0.05, p.z);
        _vel.copy(car.velocity);
        ctx.fx.spraySheet(_v, _vel, clamp(speed / 14, 0.2, 1));
        if (this.sprayT <= 0 && heat > 0.08) {
          this.sprayT = 0.3;
          ctx.fx.steam?.(_v, 3);
        }
      }
      // a glowing floor under the tyres: they smoke and spit embers (heatTick cooks the car meanwhile)
      if (k && heat > CRATERS.hotMin * 0.6 && d < 0.8 * r.r && this.smokeT <= 0) {
        this.smokeT = 0.07 / q;
        const ws = car.wheels;
        const wh = ws.length ? ws[(Math.random() * ws.length) | 0] : null;
        if (wh && wh.contact && Math.abs(wh.position.y - r.y) < 4 + r.depth) this.tyreSmoke(k, wh.position, heat);
      }
      // dirt kicked up driving over the rim
      if (r.hasRim && this.dustT <= 0 && speed > 5) {
        const rho = d / r.r;
        const pr = rimProfile(rho);
        if (pr > 0.05) {
          const j = Math.round(((Math.atan2(dz, dx) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * SEGS);
          const h = r.h[this.TC.at(this.TC.ringNear(rho), j)];
          const top = (h === h ? h : r.y) + r.rim * pr;
          if (Math.abs(p.y - top) < 1.6) {
            this.dustT = 0.09;
            _v.set(p.x, top + 0.2, p.z);
            ctx.fx.dust(_v, clamp(0.35 + speed / 40, 0.35, 1.1));
          }
        }
      }
    }
  }

  private wisp(k: FxKit, r: Rec, cx: number, cz: number, heat: number, age: number): void {
    const T = this.TC;
    const i = 1 + ((Math.random() * FLOOR_RINGS * SEGS) | 0);
    const h = r.h[i];
    const s = k.s.reset();
    const j = 0.35;
    s.x = cx + T.ox[i] * r.r * j * 2 * Math.random();
    s.z = cz + T.oz[i] * r.r * j * 2 * Math.random();
    s.y = (h === h ? h : r.y) + 0.4;
    s.vx = rnd(-0.4, 0.4);
    s.vy = rnd(1.2, 2.6);
    s.vz = rnd(-0.4, 0.4);
    s.air(0.35, k.wind, 0.5);
    s.size0 = clamp(0.1 * r.r, 0.8, 16);
    s.size1 = s.size0 * rnd(2.6, 3.6);
    s.life = rnd(6, 11);
    s.rot = rnd(0, 6.28);
    s.spin = rnd(-0.3, 0.3);
    s.turb = 0.3;
    s.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.SMOKE_B;
    const fresh = age < 20;
    s.ramp = fresh || heat > 0.2 ? RAMP.SMOKE_DARK : RAMP.SMOKE_LIGHT;
    const g = fresh ? 0.3 : 0.45;
    s.tint(g, g * 0.96, g * 0.92, fresh ? 0.6 : 0.42);
    k.main.emit(s, k.time);
    if (heat > 0.1) {
      // embers popping out of the molten cracks
      const e = k.s.reset();
      e.x = cx + T.ox[i] * r.r * Math.random() * 0.8;
      e.z = cz + T.oz[i] * r.r * Math.random() * 0.8;
      e.y = (h === h ? h : r.y) + 0.2;
      e.vx = rnd(-1.5, 1.5);
      e.vy = rnd(2, 6) * (0.5 + heat);
      e.vz = rnd(-1.5, 1.5);
      e.air(0.6, k.wind, -2);
      e.size0 = rnd(0.15, 0.35);
      e.size1 = 0.05;
      e.life = rnd(1.2, 2.6);
      e.stretch = 0.04;
      e.cell = CELL.SPARK;
      e.ramp = RAMP.EMBER;
      e.heat = 2.2;
      e.tint(1, 0.45, 0.12, 1);
      k.glow.emit(e, k.time);
    }
  }

  /** Tyres on a molten floor: grey-white smoke rolling off the wheel, now and then an ember. */
  private tyreSmoke(k: FxKit, p: THREE.Vector3, heat: number): void {
    const s = k.s.reset();
    s.x = p.x + rnd(-0.25, 0.25);
    s.y = p.y + 0.15;
    s.z = p.z + rnd(-0.25, 0.25);
    s.vx = rnd(-0.7, 0.7);
    s.vy = rnd(1.4, 3);
    s.vz = rnd(-0.7, 0.7);
    s.air(0.45, k.wind, 0.6);
    s.size0 = rnd(0.45, 0.85);
    s.size1 = s.size0 * rnd(3, 4.5);
    s.life = rnd(1.5, 2.8);
    s.rot = rnd(0, 6.28);
    s.spin = rnd(-0.7, 0.7);
    s.turb = 0.4;
    s.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.SMOKE_B;
    s.ramp = RAMP.SMOKE_LIGHT;
    s.tint(0.8, 0.78, 0.76, 0.55);
    k.main.emit(s, k.time);
    if (Math.random() < 0.3 * Math.min(1, heat * 2)) {
      const e = k.s.reset();
      e.x = p.x;
      e.y = p.y + 0.1;
      e.z = p.z;
      e.vx = rnd(-2, 2);
      e.vy = rnd(2, 5);
      e.vz = rnd(-2, 2);
      e.air(0.6, k.wind, -2);
      e.size0 = rnd(0.1, 0.25);
      e.size1 = 0.04;
      e.life = rnd(0.6, 1.4);
      e.stretch = 0.04;
      e.cell = CELL.SPARK;
      e.ramp = RAMP.EMBER;
      e.heat = 2;
      e.tint(1, 0.5, 0.15, 1);
      k.glow.emit(e, k.time);
    }
  }

  private refreshStats(): void {
    let m = 0, c = 0;
    for (const r of this.marks) if (r.state === 2) m++;
    for (const r of this.craters) if (r.state === 2) c++;
    this.stats.marks = m;
    this.stats.craters = c;
    this.stats.pending = this.jobs.length;
  }

  /** For the agent / god menu: the live crater nearest to a LOCAL point (or null). */
  nearest(x: number, z: number): { id: number; kind: MarkKind; r: number; rim: number; cut: boolean; d: number; fill: number } | null {
    const off = this.ctx.origin.offset;
    let best: Rec | null = null;
    let bd = Infinity;
    for (const r of this.craters) {
      if (r.state !== 1 && r.state !== 2) continue;
      const d = len2(r.ax - off.x - x, r.az - off.z - z);
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    return best ? { id: best.id, kind: KIND_NAMES[best.kind], r: best.r, rim: best.hasRim || best.cut ? best.rim : 0, cut: best.cut, d: bd, fill: best.fill / CRATERS.maxFill } : null;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clear();
    this.root.removeFromParent();
    this.markBuf?.dispose();
    this.craterBuf?.dispose();
    this.rimBuf?.dispose();
    this.discGeo?.dispose();
    this.ponds?.dispose();
    // the warmed materials stay alive (warm.ts: disposing would delete their programs)
    this.ready = false;
  }
}

const _SOIL = new THREE.Color().setRGB(0.13, 0.085, 0.05);
const _SOIL_DARK = new THREE.Color().setRGB(0.07, 0.05, 0.035);

function noRaycast(): void {
  /* not pickable */
}

function fract(v: number): number {
  return v - Math.floor(v);
}

/** The fx particle kit (GPU pools, 0 extra draw calls) or null. */
function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && k.decals && typeof k.time === 'number' ? (k as FxKit) : null;
}
