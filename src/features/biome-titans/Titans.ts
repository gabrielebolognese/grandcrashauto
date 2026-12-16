import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CommandTarget, ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { buildingGeo } from '../../terrain/titans/city';
import { TITAN, titanByKey, titanCell, titanLayout, titanMemoGen, titansPossibleInRect, trunkRadius, TRUNK_TOP, type TitanLayout, type TitanSite } from '../../terrain/titans/gen';
import { baseHeight } from '../../terrain/gen/height';
import { Geo, trunkGeo } from '../../terrain/titans/mesh';
import { titanRoadJob, titanRoadKnown } from '../../terrain/titans/road';
import { WonderDust } from '../wonders/Dust';
import { TitanBands, type BandTitan } from './bands';
import { TITANS } from './config';
import { createTitanMaterial } from './material';
import { LeafStorm } from './leaves';
import { TitanLandmarks } from './lmSystem';
import { KIND_BRIDGE, KIND_GATE, KIND_STUMP } from '../../terrain/titans/landmarks';
import { NearTitan, type NearHost, type TitanCut } from './near';
import { crownCap } from './scar';
import { fallMatrix } from './fall';
import { len2 } from '../../core/math';

/**
 * B16 · The titan system (feature `titans`, folder biome-titans): streams the pure lattice (src/terrain/titans/gen.ts)
 * around the camera in a sliced job, draws every titan in the far / mid instanced bands, builds a full NearTitan for
 * the 1–2 nearest (and any that falls), stages the big moments (landing shows, dust walls, shockwaves, dominoes:
 * a felled titan cracks the next one in its path) and keeps what was destroyed (fallen / snapped) until a world
 * restore. TODO(W04): hand the far band to `terrain.giants.registerFarModel` + its horizon haze when W04 lands.
 */

export interface TitanRec extends BandTitan {
  site: TitanSite;
  layout: TitanLayout;
  baseY: number;
  /** Horizontal distance from the camera (m). */
  d: number;
  band: number;
  near: NearTitan | null;
  building: boolean;
  /** Seconds it stays near whatever the distance (falling, dominoes, prepared for a teleport). */
  pin: number;
  fall: THREE.Matrix4 | null;
  snapped: Set<number>;
  tint: THREE.Color;
  leafTint: THREE.Color;
}

/** A ground wave on its way to a standing titan (ASK-T3-mxpzxcjx). */
interface Tremor {
  key: string;
  /** Seconds until it arrives. */
  t: number;
  /** Buildings to shed, unit vector from the blow toward the titan, strength 0..1. */
  n: number;
  ux: number;
  uz: number;
  k: number;
  /** Where it came from (toast). */
  what: string;
}

interface Domino {
  key: string;
  at: number;
  dirX: number;
  dirZ: number;
  /** Contact point (ABSOLUTE x/z, height). */
  ax: number;
  ay: number;
  az: number;
  done: boolean;
}

const BAND_NONE = 0;
const BAND_FAR = 1;
const BAND_MID = 2;
const BAND_NEAR = 3;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** Fallen pose about the trunk's edge (same as NearTitan.updatePose): ./fall.ts (shared with the B16-b landmarks). */
export { fallMatrix };

export class TitansSystem implements FeatureSystem, NearHost {
  readonly name = 'titans';
  material!: THREE.MeshStandardMaterial;
  recipes: THREE.BufferGeometry[] = [];
  readonly dust: WonderDust;
  readonly leaves: LeafStorm;
  bands: TitanBands | null = null;
  readonly recs = new Map<string, TitanRec>();
  /** Persistent destruction (until a world restore): fallen pose, snapped limbs, a D03 cut (the top lying in the forest). */
  readonly wrecked = new Map<string, { fallen: { dirX: number; dirZ: number; theta: number } | null; snapped: Set<number>; cut?: TitanCut | null; shed?: Set<number> }>();
  /** Tremors on their way (the ground wave from a big landing to each standing titan; ≤ 8, one per titan). */
  private readonly tremors: Tremor[] = [];
  private tremorToastT = 0;
  /** Buildings shaken off by tremors since boot (gca.json). */
  tremorShed = 0;
  private dominoes: Domino[] = [];
  private shakes: { t: number; a: number; d: number }[] = [];
  private scanX = NaN;
  private scanZ = NaN;
  private scanT = 0;
  private scanning = false;
  private scanGen = 0;
  private memoGen = -1;
  private bandsDirty = true;
  private nearT = 0;
  private time = 0;
  private offs: (() => void)[] = [];
  private warm: THREE.Object3D[] = [];
  /** Camera far-band reach of the last scan (m). */
  reach = 0;
  /** Titans known in reach (last scan). */
  count = 0;
  private readonly midList: TitanRec[] = [];
  private readonly farList: TitanRec[] = [];
  private readonly cells: { i: number; j: number; d: number }[] = [];
  private readonly snapTmp: number[] = [];

  /** B16-b: the fallen titan bridges, hollow stump arenas and Root Gates. */
  readonly landmarks: TitanLandmarks;

  constructor(readonly ctx: GameContext) {
    this.dust = new WonderDust(ctx);
    this.leaves = new LeafStorm(ctx);
    this.landmarks = new TitanLandmarks(ctx, {
      // (the owner only becomes the crush's sourceRef: D01 skips the landmark's own handle)
      landShow: (pos, size, k, owner) => this.landShow((owner ?? null) as NearTitan | null, pos, size, k),
      sfx: (kind, pos, size) => this.sfx(kind, pos, size),
      dustAt: (pos, size, up) => this.dustAt(pos, size, up),
      leafBurst: (pos, r, k) => this.leafBurst(pos, r, k),
    });
    this.leafStorm = (pos, r, k) => void this.leaves.burst(pos, r, k);
  }

  init(): void {
    const { ctx } = this;
    this.material = createTitanMaterial(ctx);
    for (let r = 0; r < 6; r++) this.recipes.push(buildingGeo(r, 0));
    this.bands = new TitanBands(ctx.engine.scene, this.material);
    this.landmarks.init(this.material);
    this.dust.init();
    this.leaves.init();
    // warm-up: a tiny hidden BatchedMesh (bands + near models share its program; shadow depth too)
    const g = new Geo();
    trunkGeo(g, 1, 0.045, [], 5, 3, 1);
    const geo = g.toGeometry();
    const bm = new THREE.BatchedMesh(1, geo.getAttribute('position').count, geo.getIndex()!.count, this.material);
    const id = bm.addInstance(bm.addGeometry(geo));
    bm.setColorAt(id, new THREE.Color(1, 1, 1));
    bm.visible = false;
    bm.castShadow = true;
    bm.frustumCulled = false;
    bm.userData.warmup = true;
    bm.userData.noOriginShift = true;
    bm.name = 'titans.warmup';
    ctx.engine.scene.add(bm);
    this.warm.push(bm);
    const restore = ctx.damage?.onRestore?.((o) => this.restoreAll(o?.near ?? null, o?.radius ?? Infinity));
    if (restore) this.offs.push(restore);
    this.offs.push(ctx.events.on('qualityChanged', () => (this.scanT = 0)));
    this.offs.push(ctx.events.on('originShift', () => (this.bandsDirty = true)));
    // tremors (ASK-T3-mxpzxcjx): W04 giants landing / shattering, other titans' crowns, big rocks (positions LOCAL)
    const T = TITANS.tremor;
    this.offs.push(ctx.events.on('giantImpact', (e) => this.tremor(e.position, THREE.MathUtils.clamp(e.length * T.reachK, T.reachMin, T.reachMax), Math.min(1, 0.25 + e.length / 1600), 'the giant\'s landing')));
    this.offs.push(ctx.events.on('titans.impact', (e) => this.tremor(e.position, THREE.MathUtils.clamp(e.length * T.reachK * 0.8, T.reachMin, T.reachMax), Math.min(1, 0.3 + e.length / 3000), `${e.name}'s fall`, e.key)));
    this.offs.push(ctx.events.on('meteorImpact', (e) => {
      const reach = T.meteor[e.size] ?? 0;
      if (reach > 0 && !e.fragment) this.tremor(e.position, reach, e.size === 'big' ? 0.55 : 1, 'the impact');
    }));
  }

  // ─────────────────────────────── tremors (ASK-T3-mxpzxcjx) ───────────────────────────────
  /**
   * A big landing at a LOCAL point: every built, standing titan within `reach` (trunk surface distance) gets a ground
   * wave d / waveSpeed s later (stepTremors): leaves, a groan, buildings shaken off the decks facing it, wounded limbs.
   * `except` = the titan that made it (its own landing). Returns the titans reached.
   */
  tremor(pos: THREE.Vector3, reach: number, k: number, what: string, except = ''): number {
    const T = TITANS.tremor;
    if (!T.on || !(reach > 0) || !this.recs.size) return 0;
    const o = this.ctx.origin.offset;
    let n = 0;
    for (const r of this.recs.values()) {
      const t = r.near;
      if (!t?.ready || r.site.key === except || t.state !== 'standing') continue;
      const dx = r.site.ax - o.x - pos.x;
      const dz = r.site.az - o.z - pos.z;
      const dc = len2(dx, dz);
      const d = Math.max(0, dc - r.site.R0);
      if (d > reach) continue;
      // one wave per titan at a time (a domino line lands trunk after trunk): the stronger one stays
      const f = 1 - d / reach;
      const kk = Math.min(1, k * (0.35 + 0.65 * f));
      let slot: Tremor | null = null;
      for (const q of this.tremors) if (q.key === r.site.key) slot = q;
      if (slot && slot.k >= kk) continue;
      if (!slot) {
        if (this.tremors.length >= 8) continue;
        slot = { key: '', t: 0, n: 0, ux: 0, uz: 0, k: 0, what: '' };
        this.tremors.push(slot);
      }
      slot.key = r.site.key;
      slot.t = d / T.waveSpeed;
      slot.n = r.site.city ? Math.round(T.maxShed * f * f * k + (f > 0.5 ? Math.random() : 0)) : 0;
      slot.ux = dc > 1 ? dx / dc : 1;
      slot.uz = dc > 1 ? dz / dc : 0;
      slot.k = kk;
      slot.what = what;
      r.pin = Math.max(r.pin, slot.t + 6);
      n++;
    }
    return n;
  }

  private stepTremors(dt: number): void {
    if (this.tremorToastT > 0) this.tremorToastT -= dt;
    const list = this.tremors;
    for (let i = list.length - 1; i >= 0; i--) {
      const q = list[i];
      q.t -= dt;
      if (q.t > 0) continue;
      list.splice(i, 1);
      const r = this.recs.get(q.key);
      const t = r?.near;
      if (!r || !t?.ready || t.state !== 'standing') continue;
      this.shake(r, t, q);
    }
  }

  /** The wave arrives at a titan: the crown sheds leaves, the trunk groans, the city sheds buildings. */
  private shake(r: TitanRec, t: NearTitan, q: Tremor): void {
    const { ctx } = this;
    const T = TITANS.tremor;
    const s = r.site;
    const b0 = t.base(_v2);
    // the crown shivers: leaves come down on the side facing the blow
    this.leafBurst(_v.set(b0.x - q.ux * s.R0 * 3, b0.y + TRUNK_TOP * s.H * 0.92, b0.z - q.uz * s.R0 * 3), s.H * (0.04 + 0.05 * q.k), q.k);
    this.sfx('groan', _v.set(b0.x, b0.y + s.H * 0.45, b0.z), s.H * 0.25 * (0.5 + q.k));
    const before = t.snappedLimbs(this.snapTmp).length;
    const went = t.shed(q.n, q.ux, q.uz, T.kick * (0.6 + 0.6 * q.k), T.weakLimb);
    const limbs = t.snappedLimbs(this.snapTmp).length - before;
    if (went > 0) {
      this.tremorShed += went;
      let w = this.wrecked.get(s.key);
      if (!w) this.wrecked.set(s.key, (w = { fallen: null, snapped: new Set() }));
      const set = w.shed ?? (w.shed = new Set());
      for (const i of t.shedIdx) set.add(i);
    }
    // the player on (or right under) this city feels it
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const df = len2(f.x - b0.x, f.z - b0.z);
    if (df < s.R0 + 1500) this.shakes.push({ t: 0, a: 0.25 + 0.5 * q.k, d: 1.2 + q.k });
    if ((went >= 2 || limbs > 0) && this.tremorToastT <= 0 && df < 9000) {
      this.tremorToastT = 4;
      const what = went ? `${went} building${went > 1 ? 's' : ''} off ${s.name}'s canopy city` : '';
      const lw = limbs ? `${what ? ' and ' : ''}a wounded limb off ${s.name}` : '';
      ctx.events.emit('toast', { text: `🏚 ${q.what[0].toUpperCase()}${q.what.slice(1)} shakes ${what}${lw}`, ms: 3200 });
    }
  }

  // ─────────────────────────────── scanning ───────────────────────────────
  /** Camera ABSOLUTE x/z. */
  camAbs(): { x: number; z: number } {
    const c = this.ctx.engine.camera.position;
    return { x: c.x + this.ctx.origin.offset.x, z: c.z + this.ctx.origin.offset.z };
  }

  private farReach(): number {
    const { ctx } = this;
    const T = TITANS;
    const q = ctx.quality.level ?? 'medium';
    const cam = ctx.engine.camera.position;
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(cam.x, cam.z);
    } catch {
      /* streaming */
    }
    const agl = Math.max(0, cam.y - g);
    return Math.min(T.farCap, (T.far[q] ?? T.far.medium) * (1 + agl / T.aglK));
  }

  /** Can any titan be within `reach` of this ABSOLUTE point? (ring 3 only, unless the titans biome is forced) */
  private possible(x: number, z: number, reach: number): boolean {
    return titansPossibleInRect(x - reach, z - reach, x + reach, z + reach);
  }

  private startScan(): void {
    if (this.scanning) return;
    const p = this.camAbs();
    this.scanX = p.x;
    this.scanZ = p.z;
    this.scanT = TITANS.rescanEvery;
    const reach = this.farReach();
    this.reach = reach;
    if (!this.possible(p.x, p.z, reach)) {
      if (this.recs.size) {
        for (const r of this.recs.values()) r.near?.dispose();
        this.recs.clear();
        this.bandsDirty = true;
      }
      if (this.landmarks.recs.size) this.landmarks.clear();
      this.count = 0;
      return;
    }
    this.scanning = true;
    const gen = ++this.scanGen;
    const job = this.scanJob(p.x, p.z, reach, gen);
    this.ctx.tasks.enqueue('titans', () => {
      if (gen !== this.scanGen) return true;
      const t0 = performance.now();
      for (;;) {
        const r = job.next();
        if (r.done) {
          this.scanning = false;
          return true;
        }
        if (performance.now() - t0 > 1.6) return false;
      }
    }, 1);
  }

  private *scanJob(x: number, z: number, reach: number, gen: number): Generator<void, void, void> {
    const seed = CONFIG.game.seed;
    const C = TITAN.cell;
    const cells = this.cells;
    cells.length = 0;
    const i0 = Math.floor((x - reach) / C), i1 = Math.floor((x + reach) / C);
    const j0 = Math.floor((z - reach) / C), j1 = Math.floor((z + reach) / C);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const d = len2((i + 0.5) * C - x, (j + 0.5) * C - z);
        if (d < reach + C) cells.push({ i, j, d });
      }
    cells.sort((a, b) => a.d - b.d);
    const seen = new Set<string>();
    let k = 0;
    for (const c of cells) {
      if (gen !== this.scanGen) return;
      const s = titanCell(c.i, c.j, seed);
      if (++k % 24 === 0) yield;
      if (!s) {
        // B16-b: a titan-less cell may hold a landmark (a fresh biome / water test = its own slice)
        if (this.landmarks.scanCell(c.i, c.j, x, z, reach, gen)) yield;
        continue;
      }
      const d = len2(s.ax - x, s.az - z);
      if (d > reach) continue;
      seen.add(s.key);
      let rec = this.recs.get(s.key);
      if (!rec || rec.site !== s) {
        rec?.near?.dispose();
        rec = this.makeRec(s);
        yield; // a cold record = one terrain probe + a layout
      }
      rec.d = d;
    }
    // drop what left the reach (unless pinned)
    for (const [key, r] of this.recs) {
      if (seen.has(key) || r.pin > 0) continue;
      r.near?.dispose();
      this.recs.delete(key);
    }
    this.landmarks.endScan(gen);
    this.count = this.recs.size;
    this.bandsDirty = true;
  }

  private makeRec(s: TitanSite): TitanRec {
    const seed = CONFIG.game.seed;
    let baseY = 200;
    try {
      baseY = baseHeight(s.ax, s.az, seed);
    } catch {
      /* gen not ready */
    }
    const layout = titanLayout(s);
    const h = (s.seed % 1000) / 1000;
    const w = this.wrecked.get(s.key);
    const rec: TitanRec = {
      site: s, layout, baseY, d: Infinity, band: BAND_NONE, near: null, building: false, pin: 0,
      fall: w?.fallen ? fallMatrix(s, w.fallen.dirX, w.fallen.dirZ, w.fallen.theta, new THREE.Matrix4()) : null,
      snapped: w ? new Set(w.snapped) : new Set(),
      cutY: w?.cut ? w.cut.y : Infinity,
      top: w?.cut ? topOf(w.cut) : null,
      tint: new THREE.Color().setHSL(0.07 + 0.03 * h, 0.12, 0.92 + 0.08 * h),
      leafTint: new THREE.Color().setHSL(0.22 + 0.1 * ((s.seed >> 10) % 100) / 100, 0.35, 0.82 + 0.12 * h),
    };
    this.recs.set(s.key, rec);
    return rec;
  }

  /** The record of a site, created now when missing (commands; may probe the terrain once). */
  recOf(s: TitanSite): TitanRec {
    const r = this.recs.get(s.key);
    if (r && r.site === s) return r;
    r?.near?.dispose();
    const rec = this.makeRec(s);
    const p = this.camAbs();
    rec.d = len2(s.ax - p.x, s.az - p.z);
    this.bandsDirty = true;
    return rec;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    this.time += dt;
    if (!this.wrapped) this.wrapAgent();
    this.stepLmTest(dt);
    if (this.testRun && this.time > 1.5 && ctx.game.state === 'driving') {
      this.testRun = false;
      console.info('[titans] titantest:', ctx.commands.run('canopy go air; wait 4; titans 4; leafstorm; limb snap nearest; titans fell nearest e; wait 2; spiral go'));
    }
    // forced-biome / seed changes: everything is new
    const mg = titanMemoGen();
    if (mg !== this.memoGen) {
      this.memoGen = mg;
      for (const r of this.recs.values()) r.near?.dispose();
      this.recs.clear();
      this.landmarks.clear();
      this.scanT = 0;
      this.bandsDirty = true;
    }
    if ((ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended) {
      this.setVisible(false);
      this.landmarks.hide(true);
      return;
    }
    this.setVisible(true);
    const p = this.camAbs();
    this.scanT -= dt;
    const moved = len2(p.x - this.scanX, p.z - this.scanZ);
    if (this.scanning && moved > 5000) {
      // a teleport: the running scan is for the old place
      this.scanGen++;
      this.scanning = false;
    }
    if (!this.scanning && (this.scanT <= 0 || moved > TITANS.rescanMove)) this.startScan();
    // distances (cheap) + near selection 4×/s
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 0.25;
      this.chooseNear(p.x, p.z);
    }
    this.stepRoads(dt);
    // near models
    const focus = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    for (const r of this.recs.values()) {
      if (r.pin > 0) r.pin -= dt;
      const n = r.near;
      if (!n || !n.ready) continue;
      const wasDown = n.down;
      const snapsBefore = r.snapped.size;
      n.update(dt, focus);
      if (n.falling) r.pin = Math.max(r.pin, 25);
      if (!wasDown && n.down) this.onDown(r);
      n.snappedLimbs(this.snapTmp);
      if (this.snapTmp.length !== snapsBefore) {
        for (const i of this.snapTmp) r.snapped.add(i);
        this.persist(r);
        this.bandsDirty = true;
      }
    }
    this.landmarks.update(dt);
    this.stepDominoes();
    if (this.tremors.length || this.tremorToastT > 0) this.stepTremors(dt);
    this.stepShakes(dt);
    this.dust.update(dt);
    this.leaves.update(ctx.engine.realDt ?? dt);
    this.crownFlyThrough(dt);
    if (this.bandsDirty && this.bands) {
      this.bandsDirty = false;
      this.writeBands();
    }
  }

  /** ?lmtest (B16-b's one smoke run): each landmark in turn, built, driven onto and broken; results to the console. */
  private lmTest = typeof location !== 'undefined' && new URLSearchParams(location.search).has('lmtest') ? 0 : -1;
  private lmT = 0;
  private stepLmTest(dt: number): void {
    if (this.lmTest < 0 || this.time < 1.5 || this.ctx.game.state !== 'driving') return;
    this.lmT -= dt;
    if (this.lmT > 0) return;
    const steps: [string, number][] = [
      ['titans bridge go', 5], ['titans landmarks', 0.2], ['titans bridge break', 9],
      ['titans gate go', 4], ['titans gate break', 7],
      ['titans arena inside', 3], ['titans arena break 4', 6],
    ];
    const s = steps[this.lmTest++];
    if (!s) {
      this.lmTest = -1;
      console.warn('[titans] lmtest done', JSON.stringify(this.state()));
      return;
    }
    let rep = '';
    try {
      rep = this.ctx.commands.exec(s[0]);
    } catch (err) {
      rep = 'threw ' + String(err);
    }
    console.warn(`[titans] lmtest ${s[0]} → ${rep}`.slice(0, 580));
    this.lmT = s[1];
  }

  /** ?titantest: the whole chain right after autostart (the one smoke run of B16 draws every titan shader). */
  private testRun = typeof location !== 'undefined' && new URLSearchParams(location.search).has('titantest');
  private crownT = 0;
  /** A plane flying through a crown cluster: leaves burst around it (and plaster the windscreen). */
  private crownFlyThrough(dt: number): void {
    this.crownT -= dt;
    const { ctx } = this;
    if (this.crownT > 0 || ctx.game.mode !== 'plane' || !ctx.planes.active) return;
    this.crownT = 0.25;
    const f = ctx.control?.active?.focus;
    if (!f) return;
    for (const r of this.recs.values()) {
      const n = r.near;
      if (!n?.ready || r.d > r.site.H * 1.2) continue;
      if (n.inCrown(f)) {
        this.leaves.burst(f, 70, 0.18);
        this.crownT = 1.2;
        return;
      }
    }
  }

  private visible = true;
  private setVisible(on: boolean): void {
    if (on === this.visible || !this.bands) return;
    this.visible = on;
    for (const b of [this.bands.mid, this.bands.far]) b.mesh.visible = on && b.shown > 0;
    for (const r of this.recs.values()) if (r.near?.mesh) r.near.mesh.visible = on;
  }

  private chooseNear(x: number, z: number): void {
    const T = TITANS;
    const want: TitanRec[] = [];
    for (const r of this.recs.values()) {
      r.d = len2(r.site.ax - x, r.site.az - z);
      if (r.d < T.near || r.pin > 0) want.push(r);
    }
    want.sort((a, b) => (b.pin > 0 ? 1 : 0) - (a.pin > 0 ? 1 : 0) || a.d - b.d);
    let budget = T.maxNear;
    for (const r of want) {
      if (r.pin <= 0 && budget <= 0) break;
      if (r.pin <= 0) budget--;
      if (!r.near && !r.building) this.buildNear(r, false);
    }
    // drop far ones
    for (const r of this.recs.values()) {
      if (!r.near || r.pin > 0 || r.d < T.nearKeep || r.near.falling) continue;
      r.near.dispose();
      r.near = null;
      this.bandsDirty = true;
    }
    // band membership
    for (const r of this.recs.values()) {
      const b = r.near?.ready ? BAND_NEAR : r.d < T.mid && this.ctx.quality.level !== 'low' ? BAND_MID : BAND_FAR;
      if (b !== r.band) {
        r.band = b;
        this.bandsDirty = true;
      }
    }
  }

  // ─────────────────────────────── B16-b: spiral-road paths for the R01 spurs ───────────────────────────────
  private roadJob = false;
  private roadT = 0;
  private readonly roadWant: TitanRec[] = [];

  /**
   * Once a second: the city titans within `roadReach` whose spiral-road path is not known on this thread yet get it
   * computed in a sliced job (nearest first, ≤ 4 per job, ~150 terrain probes each). The R01 spur source
   * (src/terrain/titans/spurs.ts) reads the feet from that memo on the main thread, so the network's spur to each
   * foot appears within a refresh, and no frame ever runs a whole path.
   */
  private stepRoads(dt: number): void {
    this.roadT -= dt;
    if (this.roadJob || this.roadT > 0) return;
    this.roadT = 1;
    const want = this.roadWant;
    want.length = 0;
    const reach = TITANS.roadReach;
    for (const r of this.recs.values()) if (r.site.city && r.d < reach && !titanRoadKnown(r.site)) want.push(r);
    if (!want.length) return;
    want.sort((a, b) => a.d - b.d);
    if (want.length > 4) want.length = 4;
    const list = want.slice();
    const job = (function* () {
      for (const r of list) yield* titanRoadJob(r.site, r.layout, 16);
    })();
    this.roadJob = true;
    this.ctx.tasks.enqueue('titans.roads', () => {
      const t0 = performance.now();
      try {
        for (;;) {
          if (job.next().done) break;
          if (performance.now() - t0 > 1.2) return false;
        }
      } catch {
        /* a broken path: the next round retries the others */
      }
      this.roadJob = false;
      return true;
    }, 2);
  }

  /** Build a titan's near model (sliced; `now` = drain it this frame: teleports / commands). */
  buildNear(r: TitanRec, now: boolean): NearTitan | null {
    if (r.near) {
      if (now && !r.near.ready) this.ctx.tasks.flush('titans.near');
      return r.near;
    }
    const n = new NearTitan(this, r.site, r.layout, r.baseY, r.tint, r.leafTint);
    r.near = n;
    r.building = true;
    const w = this.wrecked.get(r.site.key);
    const job = n.build(w?.fallen ?? null, r.snapped, w?.cut ?? null, w?.shed ?? null);
    const step = (): boolean => {
      if (r.near !== n) return true;
      const t0 = performance.now();
      for (;;) {
        const res = job.next();
        if (res.done) {
          r.building = false;
          r.band = BAND_NEAR;
          this.bandsDirty = true;
          return true;
        }
        if (!now && performance.now() - t0 > 1.5) return false;
      }
    };
    if (now) step();
    else this.ctx.tasks.enqueue('titans.near', step, 0);
    return n;
  }

  private writeBands(): void {
    const mid = this.midList;
    const far = this.farList;
    mid.length = 0;
    far.length = 0;
    for (const r of this.recs.values()) {
      if (r.band === BAND_NEAR && r.near?.ready) continue;
      if (r.band === BAND_MID || r.band === BAND_NEAR) mid.push(r);
      else far.push(r);
    }
    far.sort((a, b) => a.d - b.d);
    const cap = TITANS.farMax[this.ctx.quality.level ?? 'medium'] ?? 150;
    if (far.length > cap) far.length = cap;
    const o = this.ctx.origin.offset;
    this.bands!.write(mid, far, o.x, o.z);
  }

  // ─────────────────────────────── the big moments (NearHost) ───────────────────────────────
  landShow(t: NearTitan | null, pos0: THREE.Vector3, size: number, k: number): void {
    const { ctx } = this;
    const pos = pos0.clone();
    const ps = ctx.quality.current.particleScale ?? 1;
    this.dust.impact(pos.x, pos.y, pos.z, size, k, Math.max(3, Math.round(TITANS.land.puffs * 0.12 * Math.max(0.35, ps) * (0.4 + 0.6 * k))));
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(pos);
    try {
      ctx.damage?.apply({
        position: pos, radius: Math.max(25, size * 0.6), impulse: 20 + 60 * k, kind: 'crush', source: 'titans.fall', sourceRef: t,
        legacyEvent: d < 2500, falloff: 'smooth',
      });
    } catch {
      /* D01 off */
    }
    ctx.terrain.blastTrees?.(pos, size * (0.5 + 0.6 * k));
    if (Math.random() < 0.5 + 0.5 * k) this.sfx('land', pos, size * (0.5 + k));
    const reach = TITANS.land.shakeReach * Math.min(1, 0.25 + size / 600);
    if (d < reach) {
      const f = 1 - d / reach;
      this.shakes.push({ t: d / 343, a: Math.min(1.3, f * f * (0.4 + k) * Math.min(1.6, size / 200)), d: 1 + 1.6 * k });
    }
    if (d < 600 && ctx.quality.level !== 'low') {
      try {
        ctx.damage?.debris.burst(pos, { count: Math.min(14, 4 + Math.round(size * 0.04)), size: Math.min(6, 1 + size * 0.015), look: 'wood', speed: 10 + 20 * k });
      } catch {
        /* pool full */
      }
    }
  }

  trunkDown(t: NearTitan, crown: THREE.Vector3, along: THREE.Vector3, length: number): void {
    const { ctx } = this;
    const sw = ctx.features.shockwave;
    try {
      sw?.spawn({ position: crown.clone(), tier: 'huge', source: 'titans.fall', strength: 1.2 });
      const mid = crown.clone().addScaledVector(along, -length * 0.45);
      try {
        mid.y = ctx.world.groundHeightAt(mid.x, mid.z) + 10;
      } catch {
        /* streaming */
      }
      sw?.spawn({ position: mid, tier: 'huge', source: 'titans.fall', strength: 0.8 });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('bigMoment', { position: crown.clone(), score: 3, kind: 'titans.impact', radius: length * 0.5 });
    ctx.events.emit('titans.impact', { key: t.site.key, name: t.site.name, position: crown.clone(), length, detached: t.detached });
    ctx.events.emit('vibrate', { pattern: [60, 40, 160, 60, 90] });
    this.leafBurst(crown, length * 0.12, 1);
  }

  crackStart(t: NearTitan): void {
    const { ctx } = this;
    const r = this.recs.get(t.site.key);
    if (r) r.pin = 60;
    const b0 = t.base(new THREE.Vector3());
    this.sfx('crack', b0.clone().add(_v.set(0, t.site.H * 0.03, 0)), t.site.H * 0.35);
    this.sfx('groan', b0.clone().add(_v.set(0, t.site.H * 0.4, 0)), t.site.H * 0.4);
    const land = t.timeToTilt(1.4);
    const crown = b0.clone().add(_v.set(t.dirX * t.site.H * 0.8, 0, t.dirZ * t.site.H * 0.8));
    try {
      crown.y = ctx.world.groundHeightAt(crown.x, crown.z);
    } catch {
      /* streaming */
    }
    ctx.director?.request({ position: b0.clone().add(_v.set(0, t.site.H * 0.5, 0)), kind: 'titans.fall', prefer: 'wide', score: 2.6, radius: t.site.H * 0.6, predictedAt: Math.max(2, land), duration: 6 });
    ctx.events.emit('titans.fall', { key: t.site.key, name: t.site.name, position: b0.clone(), dirX: t.dirX, dirZ: t.dirZ, height: t.site.H, eta: land });
    ctx.features.chaos?.news?.(`${t.site.name}, a ${(t.site.H / 1000).toFixed(1)} km titan, is coming down`, 'BREAKING');
    this.persist(r ?? null, { dirX: t.dirX, dirZ: t.dirZ, theta: 0 });
    this.planDominoes(t);
  }

  limbSnapped(t: NearTitan, limb: number, pos: THREE.Vector3): void {
    const { ctx } = this;
    this.sfx('crack', pos, t.layout.limbs[limb].len * 0.5);
    this.dustAt(pos, t.layout.limbs[limb].r0 * 3, 6);
    this.leafBurst(t.limbPointLocal(limb, 0.9, new THREE.Vector3()), t.layout.limbs[limb].len * 0.15, 0.7);
    ctx.director?.request({ position: pos.clone(), kind: 'titans.snap', prefer: 'wide', score: 1.8, radius: t.layout.limbs[limb].len * 0.6, predictedAt: 1.5, duration: 5 });
    ctx.events.emit('titans.snap', { key: t.site.key, limb, position: pos.clone() });
  }

  // ─────────────────────────────── D03 cuts (NearHost) ───────────────────────────────
  /** A cut band was blown out at `y` (m above the base): the wound bursts, the top starts down. */
  cutStart(t: NearTitan, y: number): void {
    const { ctx } = this;
    const s = t.site;
    const r = this.recs.get(s.key);
    if (r) {
      r.pin = Math.max(r.pin, 90);
      r.cutY = y;
    }
    const b0 = t.base(new THREE.Vector3());
    const at = b0.clone().add(_v.set(0, y, 0));
    const R = trunkRadius(s.R0, s.H, y);
    // a ring of dust bursting out of the wound, splinters, the crack, the top groaning as it goes
    const ps = ctx.quality.current.particleScale ?? 1;
    const n = Math.max(6, Math.round(16 * Math.max(0.4, ps)));
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + Math.random() * 0.3;
      const c = Math.cos(a), sn = Math.sin(a);
      const sp = 30 + Math.random() * 40;
      this.dust.puff(at.x + sn * R, at.y + (Math.random() - 0.3) * R * 0.8, at.z + c * R, sn * sp, (Math.random() - 0.2) * 12, c * sp, R * (0.8 + Math.random() * 0.6), R * 0.05, 14 + Math.random() * 8, 0.6, 0.2, 0.35);
    }
    for (let k = 0; k < 3; k++) {
      try {
        ctx.damage?.debris.burst(_v.copy(at).add(_v2.set((Math.random() - 0.5) * R, (Math.random() - 0.5) * R * 0.5, (Math.random() - 0.5) * R)), { count: 14, size: Math.min(8, 2 + R * 0.04), look: 'wood', speed: 35 });
      } catch {
        /* pool full */
      }
    }
    this.sfx('crack', at, s.H * 0.5);
    this.sfx('groan', at.clone().setY(at.y + (s.H - y) * 0.4), s.H * 0.4);
    // the crown shivers: leaves come down
    this.leafBurst(b0.clone().add(_v.set(0, TRUNK_TOP * s.H, 0)), s.H * 0.08, 0.7);
    const topLen = Math.max(0, TRUNK_TOP * s.H - y);
    ctx.events.emit('titans.cut', { key: s.key, name: s.name, position: at, height: y, top: topLen });
    ctx.features.chaos?.news?.(`${s.name}'s trunk is blown through ${(y / 1000).toFixed(1)} km up: ${(topLen / 1000).toFixed(1)} km of tree comes down`, 'BREAKING');
    this.persistCut(t);
  }

  /** A D03 block of a cut titan landed: the crown's crater (W06) + leaves + dust, persistence, the far bands. */
  cutDown(t: NearTitan, crown: THREE.Vector3 | null, _energy: number): void {
    const { ctx } = this;
    const s = t.site;
    if (crown) {
      let g = crown.y;
      try {
        g = ctx.world.groundHeightAt(crown.x, crown.z);
      } catch {
        /* streaming */
      }
      const S = TITANS.scar;
      const cap = crownCap(t.layout);
      if (S.on && ctx.terrain.addModifier && crown.y - g < cap * 1.2) {
        const o = ctx.origin.offset;
        const depth = Math.min(S.crownDepthMax, cap * S.crownDepthK * 0.8);
        ctx.terrain.addModifier({ kind: 'crater', ax: crown.x + o.x, az: crown.z + o.z, r: cap * S.crownK * 0.8, depth, rim: depth * S.rimK, source: `titan ${s.name} crown` });
      }
      this.leafBurst(crown, cap * 1.1, 1);
      this.landShow(t, crown.clone().setY(Math.min(crown.y, g + 20)), cap * 1.6, 1);
      ctx.events.emit('titans.impact', { key: s.key, name: s.name, position: crown.clone(), length: Math.max(0, TRUNK_TOP * s.H - t.stumpY()), detached: t.detached });
    }
    this.persistCut(t);
    const r = this.recs.get(s.key);
    if (r) {
      r.pin = Math.max(r.pin, 20);
      r.cutY = t.stumpY();
      r.top = t.topPose()?.clone() ?? null;
    }
    this.bandsDirty = true;
  }

  /** D03 restored a cut titan (D01 restore): it stands whole again. */
  cutRestored(t: NearTitan): void {
    const w = this.wrecked.get(t.site.key);
    if (w) {
      w.cut = null;
      w.snapped.clear();
      if (!w.fallen) this.wrecked.delete(t.site.key);
    }
    const r = this.recs.get(t.site.key);
    if (r) {
      r.cutY = Infinity;
      r.top = null;
      r.snapped.clear();
    }
    this.bandsDirty = true;
  }

  /** The base fell's crown broke the sound barrier: vapour cone, an air shock (F02), D03's boom event (F11). */
  boom(t: NearTitan, pos: THREE.Vector3, vel: THREE.Vector3): void {
    const { ctx } = this;
    const sp = vel.length();
    const dir = vel.clone().multiplyScalar(1 / Math.max(1e-3, sp));
    const mv = dir.clone().multiplyScalar(-Math.min(60, sp * 0.15));
    for (let k = 0; k < 6; k++) {
      try {
        ctx.fx.mist?.(_v.copy(pos).addScaledVector(dir, -k * 30), mv, 40 + k * 14);
      } catch {
        /* fx */
      }
    }
    try {
      ctx.features.shockwave?.spawn({ position: pos.clone(), tier: 'medium', airOnly: true, damage: false, source: 'titans.boom' });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('collapse.boom', { position: pos.clone(), speed: sp });
    ctx.events.emit('toast', { text: `💥 SONIC BOOM · ${t.site.name}'s crown at ${Math.round(sp * 3.6)} km/h`, ms: 2600 });
  }

  private persistCut(t: NearTitan): void {
    const key = t.site.key;
    let w = this.wrecked.get(key);
    if (!w) this.wrecked.set(key, (w = { fallen: null, snapped: new Set() }));
    w.cut = t.cutSave();
    const r = this.recs.get(key);
    if (r) for (const i of r.snapped) w.snapped.add(i);
  }

  canopyHit(_t: NearTitan, pos: THREE.Vector3, amount: number): void {
    this.leafBurst(pos, Math.min(400, 60 + amount * 0.01), Math.min(1, amount / 20000));
  }

  /** Leaves shaken loose from the canopy (the leaf storm pool when present). */
  leafBurst(pos: THREE.Vector3, radius: number, k: number): void {
    const storm = this.leafStorm;
    if (storm) storm(pos, radius, k);
    else this.dust.puff(pos.x, pos.y, pos.z, 0, -3, 0, radius * 0.6, radius * 0.02, 14, 0.35, 0, 0.3);
  }

  /** Set by the leaf-storm module (slice B). */
  leafStorm: ((pos: THREE.Vector3, radius: number, k: number) => void) | null = null;

  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void {
    this.ctx.events.emit('wonders.sfx', { kind, position: pos.clone(), size });
  }

  dustAt(pos: THREE.Vector3, size: number, up: number): void {
    this.dust.puff(pos.x, pos.y, pos.z, (Math.random() - 0.5) * 6, up, (Math.random() - 0.5) * 6, size, size * 0.06, 12 + Math.random() * 8, 0.55, 0.15, 0.3);
  }

  private stepShakes(dt: number): void {
    const s = this.shakes;
    for (let i = s.length - 1; i >= 0; i--) {
      s[i].t -= dt;
      if (s[i].t > 0) continue;
      this.ctx.cameraRig.shake(s[i].a, s[i].d);
      s.splice(i, 1);
    }
  }

  private onDown(r: TitanRec): void {
    const n = r.near!;
    r.fall = fallMatrix(r.site, n.dirX, n.dirZ, n.theta, r.fall ?? new THREE.Matrix4());
    this.persist(r, { dirX: n.dirX, dirZ: n.dirZ, theta: n.theta });
    r.pin = 20;
    this.bandsDirty = true;
  }

  private persist(r: TitanRec | null, fallen?: { dirX: number; dirZ: number; theta: number }): void {
    if (!r) return;
    let w = this.wrecked.get(r.site.key);
    if (!w) this.wrecked.set(r.site.key, (w = { fallen: null, snapped: new Set() }));
    if (fallen) w.fallen = fallen;
    for (const i of r.snapped) w.snapped.add(i);
  }

  // ─────────────────────────────── dominoes ───────────────────────────────
  private planDominoes(t: NearTitan): void {
    const s = t.site;
    const dx = t.dirX, dz = t.dirZ;
    const px = s.ax + dx * s.R0 * 0.75, pz = s.az + dz * s.R0 * 0.75;
    for (const o of this.recs.values()) {
      if (o.site === s || this.wrecked.get(o.site.key)?.fallen) continue;
      const rx = o.site.ax - px, rz = o.site.az - pz;
      const along = rx * dx + rz * dz;
      const side = Math.abs(-rx * dz + rz * dx);
      if (along <= o.site.R0 || along > s.H * 0.93) continue;
      if (side > o.site.R0 * 1.3 + s.R0 * 0.5) continue;
      const thC = Math.max(Math.atan(along / (0.85 * o.site.H)), Math.asin(Math.min(1, along / (TRUNK_TOP * s.H))));
      const eta = t.timeToTilt(thC);
      if (eta < 0) continue;
      const a = Math.atan2(dx, dz) + (Math.random() - 0.5) * 0.5;
      const hy = o.baseY + Math.min(o.site.H * 0.85, along / Math.tan(Math.max(0.05, thC)));
      this.dominoes.push({ key: o.site.key, at: this.time + eta, dirX: Math.sin(a), dirZ: Math.cos(a), ax: o.site.ax - dx * o.site.R0, ay: hy, az: o.site.az - dz * o.site.R0, done: false });
      o.pin = Math.max(o.pin, eta + 40);
    }
  }

  private stepDominoes(): void {
    const D = this.dominoes;
    if (!D.length) return;
    let falling = 0;
    for (const r of this.recs.values()) if (r.near?.falling) falling++;
    for (let i = D.length - 1; i >= 0; i--) {
      const d = D[i];
      if (this.time < d.at) continue;
      const r = this.recs.get(d.key);
      if (!r) {
        D.splice(i, 1);
        continue;
      }
      if (!d.done) {
        // the strike: splinters and dust where the falling trunk hits
        d.done = true;
        const o = this.ctx.origin.offset;
        _v2.set(d.ax - o.x, d.ay, d.az - o.z);
        this.landShow(r.near, _v2, r.site.R0 * 2.5, 0.8);
        this.sfx('crack', _v2, r.site.H * 0.4);
        this.leafBurst(_v2.clone().setY(r.baseY + r.site.H * 0.8), r.site.H * 0.1, 0.8);
      }
      if (falling >= TITANS.fall.maxFalling) continue; // waits for a slot (it already cracked)
      const n = this.buildNear(r, false);
      if (!n?.ready) {
        if (this.time - d.at > 8) D.splice(i, 1);
        continue;
      }
      if (n.fell(d.dirX, d.dirZ)) falling++;
      D.splice(i, 1);
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  /** Titans known around the camera, nearest first. */
  list(n = 8): TitanRec[] {
    const p = this.camAbs();
    const out = [...this.recs.values()];
    for (const r of out) r.d = len2(r.site.ax - p.x, r.site.az - p.z);
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, n);
  }

  /**
   * The nearest titan site to an ABSOLUTE point (scanned records first, else a lattice search around it, else via
   * the nearest titans biome): `filter` picks cities / the Eldest.
   */
  nearestSite(x: number, z: number, filter?: (s: TitanSite) => boolean, maxKm = 60): TitanSite | null {
    let best: TitanSite | null = null;
    let bd = Infinity;
    for (const r of this.recs.values()) {
      if (filter && !filter(r.site)) continue;
      const d = len2(r.site.ax - x, r.site.az - z);
      if (d < bd) {
        bd = d;
        best = r.site;
      }
    }
    if (best && bd < 15000) return best;
    const search = (cx: number, cz: number, km: number): TitanSite | null => {
      const C = TITAN.cell;
      const seed = CONFIG.game.seed;
      const R = Math.ceil((km * 1000) / C);
      const ci = Math.floor(cx / C), cj = Math.floor(cz / C);
      let b: TitanSite | null = null;
      let bdd = Infinity;
      for (let ring = 0; ring <= R; ring++) {
        for (let i = ci - ring; i <= ci + ring; i++)
          for (let j = cj - ring; j <= cj + ring; j++) {
            if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
            const s = titanCell(i, j, seed);
            if (!s || (filter && !filter(s))) continue;
            const d = len2(s.ax - cx, s.az - cz);
            if (d < bdd) {
              bdd = d;
              b = s;
            }
          }
        if (b && bdd < (ring - 1) * C) break;
      }
      return b;
    };
    if (this.possible(x, z, 2000)) {
      const s = search(x, z, Math.min(maxKm, 40));
      if (s) return s;
    }
    const site = this.ctx.terrain.findBiome?.('titans', x, z);
    if (!site) return best;
    return search(site.ax, site.az, maxKm) ?? best;
  }

  /** The branch airstrip of this titan went down (the tree fell or its strip limb snapped). */
  stripDown(key: string): boolean {
    const w = this.wrecked.get(key);
    if (!w) return false;
    if (w.fallen || w.cut?.strip) return true;
    const r = this.recs.get(key);
    const si = r?.layout.strip?.limb ?? -1;
    return si >= 0 && w.snapped.has(si);
  }

  siteByKey(key: string): TitanSite | null {
    return titanByKey(key, CONFIG.game.seed);
  }

  /** Make sure a titan's full model exists now (teleports onto decks, commands). */
  prepare(s: TitanSite, pin = 30): NearTitan | null {
    const r = this.recOf(s);
    r.pin = Math.max(r.pin, pin);
    return this.buildNear(r, true);
  }

  /**
   * `titans tremor`: a huge blast (or a giant rock: `meteor`) `dist` m out from a titan's trunk on the camera's side;
   * its ground wave shakes the canopy city (buildings off the decks facing you, leaves, wounded limbs).
   */
  tremorAt(s: TitanSite, dist: number, how: 'blast' | 'meteor'): string {
    const { ctx } = this;
    const n = this.prepare(s, 40);
    if (!n?.ready) return 'error: the titan is still loading, try again in a second';
    if (n.state !== 'standing') return `error: ${s.name} is ${n.state}: nothing left up there to shake`;
    const b0 = n.base(new THREE.Vector3());
    const cam = ctx.engine.camera.position;
    let dx = cam.x - b0.x, dz = cam.z - b0.z;
    const l = len2(dx, dz);
    if (l > 1) {
      dx /= l;
      dz /= l;
    } else {
      dx = 1;
      dz = 0;
    }
    const pos = new THREE.Vector3(b0.x + dx * (s.R0 + dist), b0.y, b0.z + dz * (s.R0 + dist));
    try {
      pos.y = ctx.world.groundHeightAt(pos.x, pos.z);
    } catch {
      /* streaming */
    }
    const city = s.city ? `${n.buildings - n.detached} buildings in its canopy city` : 'no city (only leaves and limbs to shake)';
    if (how === 'meteor') {
      const m = ctx.features.meteors;
      if (!m) return 'error: meteors are off';
      const id = m.drop({ target: pos, size: 'giant', breakup: false, source: 'command' });
      if (!id) return 'error: the sky is full of rocks already (meteor pool), try again in a few seconds';
      return `a giant meteor (#${id}) is coming down ${Math.round(dist)} m from ${s.name}'s trunk: its ground wave will shake the titan (${city})`;
    }
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: pos, tier: 'huge', normal: UP, source: 'titans.tremor' });
    } else {
      this.landShow(null, pos, 300, 1);
    }
    const T = TITANS.tremor;
    // a test blow: strong whatever the distance (≈ 6 buildings)
    this.tremor(pos, dist * 4 + 600, 1, 'the blast');
    return `a huge blast ${Math.round(dist)} m from ${s.name}'s trunk: the ground wave reaches it in ${(dist / T.waveSpeed).toFixed(1)} s (${city})`;
  }

  /** Fell a titan (by site) toward (dx, dz). Builds its full model first. */
  fell(s: TitanSite, dx: number, dz: number): string {
    const n = this.prepare(s, 70);
    if (!n?.ready) return 'error: the titan is still loading, try again in a second';
    if (n.down) return `error: ${s.name} is already down`;
    if (n.falling) return `error: ${s.name} is already falling`;
    const cut = n.cut >= 0;
    const stump = n.stumpY();
    if (!n.fell(dx, dz)) return cut ? `error: nothing left of ${s.name}'s stump to topple` : 'error: it would not budge';
    if (cut) return `${s.name}'s ${Math.round(stump)} m stump: the band above its foot is blown out and the rest topples toward ${compass(Math.atan2(dx, -dz))}`;
    const t = n.timeToTilt(1.4);
    return `${s.name} (${(s.H / 1000).toFixed(1)} km${s.city ? ', with its canopy city' : ''}) cracks and falls toward ${compass(Math.atan2(dx, -dz))}: the crown lands in ~${Math.round(t)} s`;
  }

  /**
   * D03 cut: blow the trunk out at `share` × H (clamped to the cut zone, else the highest band still up below an
   * earlier cut): the top drops onto the stump and topples toward (dx, dz).
   */
  cut(s: TitanSite, share: number, dx: number, dz: number): string {
    if (!this.ctx.collapse || !TITANS.cut.on) return 'error: structural collapse (D03) is off: "titans fell" brings the whole tree down';
    const n = this.prepare(s, 90);
    if (!n?.ready) return 'error: the titan is still loading, try again in a second';
    if (n.down || n.falling) return `error: ${s.name} is ${n.state}`;
    const band = n.cutAt(share, dx, dz);
    if (band < 0) return `error: nothing left to cut on ${s.name} (${n.state})`;
    const [y0, y1] = n.bandRange(band);
    const top = Math.max(0, TRUNK_TOP * s.H - y1);
    return `${s.name}'s trunk is blown through ${Math.round(y0)}–${Math.round(y1)} m up: the top ${(top / 1000).toFixed(1)} km of tree drops onto the stump, then topples toward ${compass(Math.atan2(dx, -dz))} and lands leaning on it`;
  }

  /** Every titan standing again (D01 world restore / `titans restore`). */
  restoreAll(near: THREE.Vector3 | null = null, radius = Infinity): number {
    let n = 0;
    const o = this.ctx.origin.offset;
    for (const [key, r] of this.recs) {
      if (near && len2(r.site.ax - o.x - near.x, r.site.az - o.z - near.z) > radius + r.site.H) continue;
      if (!this.wrecked.has(key) && !r.near?.falling) continue;
      this.wrecked.delete(key);
      r.fall = null;
      r.snapped.clear();
      r.cutY = Infinity;
      r.top = null;
      r.near?.restore();
      n++;
    }
    if (!near) this.wrecked.clear();
    this.dominoes.length = 0;
    this.tremors.length = 0;
    this.bandsDirty = true;
    n += this.landmarks.restoreAll(near, radius);
    return n;
  }

  // ─────────────────────────────── targets (fly … target canopy) ───────────────────────────────
  private wrapped = false;
  private lastAim: { x: number; y: number; z: number } | null = null;

  /**
   * `target canopy` / `fly jumbo target titan`: canopy / canopy city (the nearest city's deck level on its trunk),
   * titan / trunk (half way up), crown, eldest, airstrip (the branch runway's far end), or a titan's name.
   */
  findTarget(words: readonly string[]): CommandTarget | null {
    const q = words.join(' ').trim().toLowerCase().replace(/^the /, '');
    if (!q) return null;
    const p = this.camAbs();
    let site: TitanSite | null = null;
    let h = 0.5;
    let x = NaN, z = NaN, y = NaN;
    if (q === 'canopy' || q === 'canopy city' || q === 'treetop city' || q === 'tree city') {
      site = this.nearestSite(p.x, p.z, (s) => s.city);
      const d = site ? this.recOf(site).layout.decks.find((k) => k.kind === 'ring') : null;
      if (site && d) {
        x = site.ax;
        z = site.az;
        y = this.recOf(site).baseY + d.y + 30;
      }
    } else if (q === 'titan' || q === 'titans' || q === 'trunk' || q === 'titan tree' || q === 'nearest titan') {
      site = this.nearestSite(p.x, p.z);
    } else if (q === 'crown' || q === 'titan crown') {
      site = this.nearestSite(p.x, p.z);
      h = 0.86;
    } else if (q === 'eldest') {
      site = this.nearestSite(p.x, p.z, (s) => s.eldest, 120);
      h = 0.62;
    } else if (q === 'airstrip' || q === 'branch airstrip' || q === 'branch runway') {
      site = this.nearestSite(p.x, p.z, (s) => s.city);
      const st = site ? this.recOf(site).layout.strip : null;
      if (site && st) {
        x = st.ax + Math.sin(st.yaw) * 650;
        z = st.az + Math.cos(st.yaw) * 650;
        y = this.recOf(site).baseY + st.y;
      }
    } else {
      // B16-b landmarks: the span's middle, the arena over its wall, the arch's crown
      const kind = q === 'fallen bridge' || q === 'titan bridge' || q === 'fallen titan' || q === 'log bridge' ? KIND_BRIDGE
        : q === 'stump' || q === 'stump arena' || q === 'hollow stump' || q === 'arena' ? KIND_STUMP
        : q === 'root gate' || q === 'rootgate' || q === 'root arch' ? KIND_GATE : -1;
      if (kind !== -1) {
        const L = this.landmarks.nearest(kind, p.x, p.z);
        if (!L) return null;
        const a = this.landmarks.aim(L);
        this.lastAim = { x: a.x, y: a.y, z: a.z };
        return { x: a.x, z: a.z, name: L.name };
      }
      if (q.length >= 4 && /^[a-z]+$/.test(q)) {
        for (const r of this.recs.values()) if (r.site.name.toLowerCase() === q) site = r.site;
      }
    }
    if (!site) return null;
    if (!(y === y)) {
      x = site.ax;
      z = site.az;
      y = this.recOf(site).baseY + site.H * h;
    }
    this.lastAim = { x, y, z };
    return { x, z, name: site.name };
  }

  /** Aim height (scene Y) when (ax, az) is a titan aim point we handed out (ABSOLUTE), else null. */
  aimAt(ax: number, az: number): number | null {
    const l = this.lastAim;
    if (l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40) return l.y;
    return null;
  }

  /**
   * TODO(Z00): replace with registerAimProvider / a target provider once T1 adds them. Until then the S01 adapter
   * pattern: the Agent's findTarget asks us first for titan words; the towers' aimAt falls back to our aim heights.
   */
  private wrapAgent(): void {
    this.wrapped = true;
    const cmds = this.ctx.commands as (ICommands & { __b16?: boolean }) | undefined;
    if (cmds && !cmds.__b16 && typeof cmds.findTarget === 'function') {
      const orig = cmds.findTarget.bind(cmds);
      cmds.findTarget = (words: readonly string[]) => {
        try {
          const t = this.findTarget(words);
          if (t) return t;
        } catch {
          /* fall through */
        }
        return orig(words);
      };
      cmds.__b16 = true;
    }
    const tw = this.ctx.towers as (NonNullable<GameContext['towers']> & { __b16?: boolean }) | undefined;
    if (tw && !tw.__b16) {
      const oa = tw.aimAt.bind(tw);
      tw.aimAt = (ax: number, az: number) => oa(ax, az) ?? this.aimAt(ax, az);
      tw.__b16 = true;
    }
  }

  /** gca.json().features.titans */
  state(): Record<string, unknown> {
    const near = [...this.recs.values()].filter((r) => r.near?.ready);
    const nearest = this.list(1)[0];
    return {
      known: this.recs.size,
      reach: Math.round(this.reach),
      near: near.map((r) => ({ key: r.site.key, name: r.site.name, state: r.near!.state, detached: r.near!.detached, buildings: r.near!.buildings })),
      nearest: nearest ? { key: nearest.site.key, name: nearest.site.name, km: +(nearest.d / 1000).toFixed(2), height: Math.round(nearest.site.H), city: nearest.site.city } : null,
      fallen: [...this.wrecked.values()].filter((w) => w.fallen).length,
      cut: [...this.wrecked.values()].filter((w) => w.cut).length,
      dominoes: this.dominoes.length,
      tremors: { pending: this.tremors.length, shed: this.tremorShed },
      landmarks: this.landmarks.counts,
    };
  }

  dispose(): void {
    this.ctx.tasks.cancel('titans');
    this.ctx.tasks.cancel('titans.near');
    this.ctx.tasks.cancel('titans.roads');
    this.roadJob = false;
    this.landmarks.dispose();
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const r of this.recs.values()) r.near?.dispose();
    this.recs.clear();
    this.bands?.dispose();
    this.bands = null;
    this.dust.dispose();
    this.leaves.dispose();
    for (const g of this.recipes) g.dispose();
    this.recipes.length = 0;
    for (const o of this.warm) {
      o.removeFromParent();
      (o as THREE.BatchedMesh).dispose?.();
    }
    this.warm.length = 0;
    this.material?.dispose();
  }
}

/** The far bands' pose of a saved cut's top (its lowest band still drawn). */
function topOf(c: TitanCut): THREE.Matrix4 | null {
  for (let k = c.band; k <= c.nb; k++) {
    const a = c.poses[k];
    if (a && a.length === 16) return new THREE.Matrix4().fromArray(a);
  }
  return null;
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
/** Compass word of a bearing (rad, 0 = north = −Z, clockwise). */
export function compass(b: number): string {
  const d = ((b * 180) / Math.PI + 360 + 22.5) % 360;
  return COMPASS[Math.floor(d / 45)];
}

declare module '../../core/events' {
  interface GameEvents {
    /** B16: a titan cracks and starts to fall (LOCAL base, unit direction, eta = s until the crown lands). */
    'titans.fall': { key: string; name: string; position: THREE.Vector3; dirX: number; dirZ: number; height: number; eta: number };
    /** B16: a titan's crown hits the ground (LOCAL crown point). */
    'titans.impact': { key: string; name: string; position: THREE.Vector3; length: number; detached: number };
    /** B16: a limb snapped at the trunk (LOCAL socket point). */
    'titans.snap': { key: string; limb: number; position: THREE.Vector3 };
    /** B16 × D03: a trunk band was blown out (LOCAL wound point, its height and the length of the top coming down, m). */
    'titans.cut': { key: string; name: string; position: THREE.Vector3; height: number; top: number };
  }
}
