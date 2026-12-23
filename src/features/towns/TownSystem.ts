import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import type { TaskHandle } from '../../core/Tasks';
import { len2 } from '../../core/math';
import type { GameContext, LampSink } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { peekRoute, routeGen, storeRoute, type EdgeRoute } from '../../highway/net/route';
import { countryCellKeys } from '../../highway/net/country';
import { parseIJ } from '../../highway/net/lattice';
import { earthHidden } from '../../world/flat';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { PooledBuildingRenderer, type PooledBox, type PooledRoof } from '../../world/render/PooledBuildings';
import type { LotSpec } from '../citydamage/types';
import type { DamageHit, DebrisSpawn, DestructibleHandle } from '../damage/types';
import { TOWNS } from './config';
import { layoutTown, rememberTown, townCellJob, type TownLayout, type TownSite } from './gen';
import { TownFlood, TownGround, TownKit, TownLabels, townGroundWarmGeo } from './render';
import { TownTower } from './Tower';
import { TownCars } from './Cars';
import { TownVoxels, type PopBox, type PopHit } from './Voxels';
import { pickTownCraneSite, type TownCraneSite } from './craneSite';
import { hash32 } from '../../core/rng';

/**
 * S05 · Towns system (feature `towns`, slot postVehicle): streams the towns and villages along the country roads around
 * the focus. ALL heavy work runs in ONE ctx.tasks job (owner 'towns', 1.6 ms per frame, 6 ms behind a fade): the
 * lattice scan (one country cell per step), routing a town's road when the highway streamer hasn't yet (sliced), the
 * layout (pure, ~1–2 ms), the build (renderers, D02 lots, S07 gas station, people). update() only plans (distances,
 * physics on / off, drops) and runs the live parts (water towers, parked cars, the flood).
 */

const JUMP = 1500;
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
let LOT_BASE = 7_000_000;

export class Town {
  readonly key: string;
  dist = 0;
  lotBase = 0;
  /** Kit instance ids parallel to L.kit (−1 = not added). */
  kitIds: number[] = [];
  cols: (RAPIER_T.Collider | null)[] = [];
  extraCols: RAPIER_T.Collider[] = [];
  physics = false;
  shown = true;
  gasKey: string | null = null;
  ambientIds: number[] = [];
  /** ASK-T8: C04 crowd area ids (empty = not registered; [-1] = tried, nothing added). */
  crowdIds: number[] = [];
  d02Off: (() => void) | null = null;
  tower: TownTower | null = null;
  /** Lots drawn (low quality caps a town's buildings). */
  drawn: Uint8Array;
  /** S05-b voxel towns: one D01 handle per lot (no D02: they pop into cubes), popped lots, last chip time. */
  vox: (DestructibleHandle | null)[] = [];
  popped: Uint8Array | null = null;
  chipT = 0;
  /** Blackout: power off (windows, shop neon, lamps), countdown to it (−1 = none), dark seconds left, flicker phase. */
  dark = false;
  pendingDark = -1;
  darkT = 0;
  flickT = 0;
  flickNext = 0;
  /** S11: the power line feeding the town is down: flicker, then the lamps die street by street from where the line
   *  came in (cutX / cutZ ABSOLUTE, cutT s since the cut, −1 = settled dark), windows last. Stays dark until restored. */
  cut = false;
  cutT = -1;
  cutX = 0;
  cutZ = 0;
  readonly stats = { lots: 0, hiddenLots: 0, cars: 0 };
  /** ASK-T6 (Y06): lots S04 claimed, the construction site spot (undefined = not picked yet, null = none fits),
   *  the cranes site id (−1 = none), a pick / add job in flight. */
  showLots: readonly number[] = [];
  /** T5-N02: lots under the town's parking deck (not built). */
  parkLots: readonly number[] = [];
  craneSpot: TownCraneSite | null | undefined = undefined;
  crane = -1;
  craneBusy = false;

  constructor(readonly site: TownSite, readonly L: TownLayout) {
    this.key = site.key;
    this.drawn = new Uint8Array(L.lots.length);
  }
}

export class TownSystem implements FeatureSystem {
  readonly name = 'towns';
  readonly pool = new PooledBuildingRenderer({ boxes: 1024, roofs: 512, tanks: 8 });
  readonly kit: TownKit;
  readonly labels: TownLabels;
  readonly ground: TownGround;
  readonly cars: TownCars;
  readonly flood: TownFlood;
  readonly voxels: TownVoxels;
  readonly towns = new Map<string, Town>();
  /** Every town site the scan has seen (ABSOLUTE), for places / commands / the map. */
  readonly known = new Map<string, TownSite>();
  readonly stats = { loaded: 0, physics: 0, colliders: 0, cells: 0, scanned: 0, builds: 0, drops: 0, routed: 0, maxSliceMs: 0, noFit: 0, buildings: 0, kit: 0, labels: 0, floods: 0, towersDown: 0, craneSites: 0 };
  private list: Town[] = [];
  private task: TaskHandle | null = null;
  private scanT = 0;
  private scanX = NaN;
  private scanZ = NaN;
  private cells: { i: number; j: number; d: number }[] = [];
  private cellK = 0;
  private job: Generator<void, TownSite[], void> | null = null;
  private pending: TownSite[] = [];
  /** Sites whose route we wait for (key → seconds waited). */
  private waitRoute = new Map<string, number>();
  private routeJob: { key: string; it: Generator<void, EdgeRoute | null> } | null = null;
  /** Sites that have no fit (no layout): never retried this session. */
  private noFit = new Set<string>();
  private offs: (() => void)[] = [];
  private hidden = false;
  private readonly f = { x: 0, z: 0 };
  private readonly tmpV = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    this.kit = new TownKit(ctx);
    this.labels = new TownLabels(ctx);
    this.ground = new TownGround(ctx);
    this.cars = new TownCars(ctx);
    this.flood = new TownFlood(ctx);
    this.voxels = new TownVoxels(ctx);
  }

  init(): void {
    const ctx = this.ctx;
    this.pool.group.userData.perfOwner = 'towns';
    ctx.engine.scene.add(this.pool.group);
    this.kit.init();
    this.labels.init();
    this.ground.init();
    this.cars.init();
    this.flood.init();
    this.voxels.init();
    // Z02: every program a town needs exists before the first one loads (the facade / roof ones are the city's)
    const warm: Parameters<typeof warmMaterials>[1] = [
      { material: this.pool.facade, instanced: 'color', shadow: true, geometry: this.pool.boxMesh.geometry },
      { material: this.pool.roofMat, instanced: 'color', shadow: true, geometry: this.pool.roofMesh.geometry },
    ];
    // ASK-T1-mxr54ygk: the merged town ground (world ground shader + aMat) compiled 1.7 s on a first town arrival
    warm.push({ material: this.ground.material, geometry: townGroundWarmGeo() });
    if (this.labels.material && this.labels.mesh) warm.push({ material: this.labels.material, instanced: 'color', geometry: this.labels.mesh.geometry });
    if (this.flood.material && this.flood.mesh) warm.push({ material: this.flood.material, instanced: true, geometry: this.flood.mesh.geometry });
    if (this.voxels.material && this.voxels.mesh) warm.push({ material: this.voxels.material, instanced: 'color', shadow: true, geometry: this.voxels.mesh.geometry });
    try {
      warmMaterials(ctx, warm);
    } catch (err) {
      reportError('[towns] warm-up failed', err);
    }
    // street lamps: glow sprites, light pools and the pooled real lights of the props night pass (no new lights)
    const unLamps = ctx.props?.addLampSource?.((lamp, cx, cy, cz) => this.feedLamps(lamp, cx, cy, cz));
    if (unLamps) this.offs.push(unLamps);
    this.offs.push(
      // the gas station goes up → the town's power goes out (a flood shorts it too)
      ctx.events.on('chain.started', (e) => {
        for (const t of this.list) if (t.gasKey === e.site) this.blackout(t, 1.4);
      }),
      ctx.events.on('towns.flood', (e) => {
        const t = this.towns.get(e.key);
        if (t) this.blackout(t, 2.2);
      }),
      ctx.events.on('qualityChanged', () => this.poke()),
      // S05-b: a shop goes live (D02) → its storefront glass bursts out onto the sidewalk
      ctx.events.on('citydamage.activated', (e) => this.storefront(e.set, e.lot)),
      ctx.events.on('carReset', () => this.cars.onReset()),
    );
  }

  /** Rescan now (teleports, quality, seed). */
  poke(): void {
    this.scanT = 0;
  }

  focusAbs(out = this.f): { x: number; z: number } {
    const p = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    out.x = p.x + this.ctx.origin.offset.x;
    out.z = p.z + this.ctx.origin.offset.z;
    return out;
  }

  viewDistance(): number {
    const v = TOWNS.view;
    const q = this.ctx.quality.level;
    const base = q === 'low' ? v.low : q === 'high' ? v.high : v.medium;
    const far = this.ctx.engine.camera.far;
    return Math.max(900, Math.min(base, far > 100 ? far * 0.55 : base));
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    // G07 flat worlds: nothing stands in the void
    const susp = earthHidden(ctx);
    if (susp !== this.hidden) {
      this.hidden = susp;
      if (susp) this.clear();
      this.poke();
    }
    const o = ctx.origin.offset;
    this.kit.update();
    this.pool.update(o.x, o.z);
    this.labels.update(o.x, o.z);
    this.ground.update(o.x, o.z);
    this.voxels.update(dt, o.x, o.z);
    if (this.hidden) return;
    const f = this.focusAbs();
    this.scanT -= dt;
    if (this.scanT <= 0 || !(Math.abs(f.x - this.scanX) < JUMP && Math.abs(f.z - this.scanZ) < JUMP)) {
      this.scanT = 0.6;
      this.plan(f.x, f.z);
    }
    for (const [k, t] of this.waitRoute) this.waitRoute.set(k, t + ctx.engine.realDt);
    for (let k = 0; k < this.list.length; k++) {
      const t = this.list[k];
      t.tower?.update(dt);
      if (t.cut) this.cutStep(t, dt);
      else if (t.pendingDark >= 0 || t.dark || t.flickT > 0) this.powerStep(t, dt);
    }
    this.cars.update(dt);
    if (this.job || this.pending.length || this.cellK < this.cells.length || this.routeJob) this.ensureTask();
  }

  /** Distances, physics switches, drops, ambient people, and the cell list for the sliced scan. */
  private plan(fx: number, fz: number): void {
    const view = this.viewDistance();
    const low = this.ctx.quality.level === 'low';
    const moved = !(Math.abs(fx - this.scanX) < 250 && Math.abs(fz - this.scanZ) < 250);
    for (let k = this.list.length - 1; k >= 0; k--) {
      const t = this.list[k];
      const d = Math.max(0, len2(t.L.cx - fx, t.L.cz - fz) - t.L.radius * 0.5);
      t.dist = d;
      const lim = low && t.site.size === 'village' ? Math.min(view, TOWNS.lowVillages) : low ? view * 0.8 : view;
      if (d > lim * 1.3) {
        this.drop(t);
        continue;
      }
      const ph = TOWNS.physics;
      if (d < ph) this.setPhysics(t, true);
      else if (d > ph + 60) this.setPhysics(t, false);
      const amb = low ? 300 : TOWNS.ambient;
      this.setAmbient(t, d < amb);
      const cr = TOWNS.crowds.radius * (low ? 0.5 : 1);
      if (d < cr) this.setCrowds(t, true);
      else if (d > cr + 150) this.setCrowds(t, false);
      this.cars.setNear(t, d < 260);
      const cs = low ? TOWNS.cranes.low : TOWNS.cranes.radius;
      if (d < cs) this.setCrane(t, true);
      else if (d > cs + 300) this.setCrane(t, false);
    }
    // pending builds: drop the ones out of range
    for (let k = this.pending.length - 1; k >= 0; k--) {
      const s = this.pending[k];
      if (len2(s.ax - fx, s.az - fz) > view * 1.15 || this.towns.has(s.key)) this.pending.splice(k, 1);
    }
    if (moved || this.cellK >= this.cells.length) {
      this.scanX = fx;
      this.scanZ = fz;
      this.collectCells(fx, fz);
    }
    // known sites in range become pending (incl. ones found by a search)
    for (const s of this.known.values()) this.consider(s, fx, fz, view);
    this.countStats();
  }

  private collectCells(fx: number, fz: number): void {
    const R = TOWNS.scan;
    this.cells.length = 0;
    for (const key of countryCellKeys(fx - R, fz - R, fx + R, fz + R)) {
      const p = parseIJ(key.slice(1));
      if (!p) continue;
      const C = 1600;
      const d = len2((p[0] + 0.5) * C - fx, (p[1] + 0.5) * C - fz);
      if (d > R + 1200) continue;
      this.cells.push({ i: p[0], j: p[1], d });
    }
    this.cells.sort((a, b) => a.d - b.d);
    this.cellK = 0;
    this.job = null;
    this.stats.cells = this.cells.length;
  }

  private consider(s: TownSite, fx: number, fz: number, view: number): void {
    if (!this.known.has(s.key)) {
      this.known.set(s.key, s);
      rememberTown(s);
      if (this.known.size > 600) {
        const arr = [...this.known.values()].sort((a, b) => len2(a.ax - fx, a.az - fz) - len2(b.ax - fx, b.az - fz));
        this.known.clear();
        for (const x of arr.slice(0, 400)) this.known.set(x.key, x);
      }
    }
    if (this.towns.has(s.key) || this.noFit.has(s.key) || this.pending.includes(s)) return;
    const low = this.ctx.quality.level === 'low';
    const lim = low && s.size === 'village' ? Math.min(view, TOWNS.lowVillages) : low ? view * 0.8 : view;
    if (len2(s.ax - fx, s.az - fz) < lim) this.pending.push(s);
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('towns', this.step);
  }

  /** The ctx.tasks slice: builds first (nearest), then the lattice scan, within the budget. True = nothing left. */
  private readonly step = (): boolean => {
    if (this.hidden) return true;
    const covered = this.ctx.tasks.covered();
    const budget = Math.max(0.4, covered ? TOWNS.budgetFadeMs : TOWNS.budgetMs);
    const t0 = performance.now();
    const end = t0 + budget;
    const f = this.focusAbs();
    try {
      // a road we route ourselves (the highway streamer didn't get to it)
      if (this.routeJob) {
        while (performance.now() < end) {
          const r = this.routeJob.it.next();
          if (r.done) {
            storeRoute(this.routeJob.key, r.value);
            this.stats.routed++;
            this.routeJob = null;
            break;
          }
        }
      }
      // builds: nearest first, one per pass unless covered
      while (this.pending.length && performance.now() < end) {
        let bi = 0, bd = Infinity;
        for (let k = 0; k < this.pending.length; k++) {
          const s = this.pending[k];
          const d = (s.ax - f.x) ** 2 + (s.az - f.z) ** 2;
          if (d < bd) {
            bd = d;
            bi = k;
          }
        }
        const s = this.pending[bi];
        const r = peekRoute(s.edge);
        if (r === undefined) {
          // wait for Highways; past routeWait route it ourselves (one at a time)
          const w = this.waitRoute.get(s.key) ?? 0;
          if (!this.waitRoute.has(s.key)) this.waitRoute.set(s.key, 0);
          if (w > TOWNS.routeWait && !this.routeJob) this.routeJob = { key: s.edge, it: routeGen(s.edge) };
          // try another pending town meanwhile (rotate)
          this.pending.splice(bi, 1);
          this.pending.push(s);
          if (this.pending.every((p) => peekRoute(p.edge) === undefined)) break;
          continue;
        }
        this.pending.splice(bi, 1);
        this.waitRoute.delete(s.key);
        if (!r) {
          this.noFit.add(s.key);
          continue;
        }
        if (!this.towns.has(s.key)) this.build(s, r);
        if (!covered) break;
      }
      // the lattice scan, nearest cell first
      while (this.cellK < this.cells.length && performance.now() < end) {
        const c = this.cells[this.cellK];
        if (!this.job) this.job = townCellJob(c.i, c.j);
        const r = this.job.next();
        if (r.done) {
          this.job = null;
          this.stats.scanned++;
          const view = this.viewDistance();
          for (const s of r.value) this.consider(s, f.x, f.z, view);
          this.cellK++;
        }
      }
    } catch (err) {
      reportError('[towns] scan / build failed', err);
      this.job = null;
      this.routeJob = null;
      this.cellK++;
    }
    const ms = performance.now() - t0;
    this.stats.maxSliceMs = Math.max(this.stats.maxSliceMs * 0.995, ms);
    return !(this.job || this.pending.length || this.cellK < this.cells.length || this.routeJob);
  };

  // ─────────────────────────────── build / drop ───────────────────────────────
  private build(s: TownSite, r: EdgeRoute): void {
    const ctx = this.ctx;
    let L: TownLayout | null = null;
    try {
      L = layoutTown(s, r);
    } catch (err) {
      reportError(`[towns] layout ${s.key} failed`, err);
    }
    if (!L) {
      this.noFit.add(s.key);
      this.stats.noFit++;
      return;
    }
    const t = new Town(s, L);
    t.lotBase = LOT_BASE;
    LOT_BASE += L.lots.length + 4;
    const o = ctx.origin.offset;
    try {
      // low quality: the 40 buildings nearest the centre
      const low = ctx.quality.level === 'low';
      const order = L.lots.map((_, i) => i);
      if (low && order.length > TOWNS.lowMaxBuildings) {
        order.sort((a, b) => len2(L.lots[a].box.x - L.square.x, L.lots[a].box.z - L.square.z) - len2(L.lots[b].box.x - L.square.x, L.lots[b].box.z - L.square.z));
        order.length = TOWNS.lowMaxBuildings;
      }
      for (const i of order) t.drawn[i] = 1;
      // T6 hook (S04-b): a town's car showroom stands on these lots (S04 builds the hall on towns.loaded)
      t.showLots = ctx.showrooms?.claimTown?.(L) ?? [];
      for (const i of t.showLots) t.drawn[i] = 0;
      // T5-N02: a parking deck stands on these lots (towns of ≥ 12 lots; built on towns.loaded)
      t.parkLots = ctx.features.parking?.claimTown?.(L, t.showLots) ?? [];
      for (const i of t.parkLots) t.drawn[i] = 0;
      const boxes: PooledBox[] = [];
      const roofs: PooledRoof[] = [];
      L.lots.forEach((lot, i) => {
        if (!t.drawn[i]) return;
        const id = t.lotBase + i;
        boxes.push({ ...lot.box, lot: id });
        for (const e of lot.extra) boxes.push({ ...e, lot: id });
        if (lot.roof) roofs.push({ ...lot.roof, lot: id });
      });
      this.pool.add(s.key, boxes, roofs);
      // kit parts (the tower's are owned by its D03 structure)
      t.kitIds = new Array(L.kit.length).fill(-1);
      for (let k = 0; k < L.kit.length; k++) {
        const p = L.kit[k];
        if (p.lot >= 0 && !t.drawn[p.lot]) continue;
        t.kitIds[k] = this.kit.add(p, o.x, o.z);
      }
      this.labels.add(s.key, L.labels.filter((l) => l.lot < 0 || t.drawn[l.lot]), t.lotBase);
      this.ground.add(s.key, L.ground);
      // S07: the gas station is a chain site (canopy, pumps, buried tank: one hit and it walks)
      const chain = ctx.features.chain;
      if (chain && L.gas) {
        try {
          const gk = `${s.key}-gas`;
          chain.addGasStation(gk, L.gas);
          t.gasKey = gk;
        } catch (err) {
          reportError('[towns] gas station failed', err);
        }
      }
      // D02: every building is a destructible lot (floor-by-floor fracture)
      this.registerLots(t);
      // the water tower (D03 topple → flood)
      if (L.tower) t.tower = new TownTower(this, t);
      leakWatch.track(t, 'towns.town');
      this.towns.set(s.key, t);
      this.list.push(t);
      this.stats.builds++;
      const f = this.focusAbs();
      t.dist = Math.max(0, len2(L.cx - f.x, L.cz - f.z) - L.radius * 0.5);
      if (t.dist < TOWNS.physics) this.setPhysics(t, true);
      this.setAmbient(t, t.dist < (ctx.quality.level === 'low' ? 300 : TOWNS.ambient));
      this.setCrowds(t, t.dist < TOWNS.crowds.radius * (ctx.quality.level === 'low' ? 0.5 : 1));
      this.cars.add(t);
      if (t.dist < (ctx.quality.level === 'low' ? TOWNS.cranes.low : TOWNS.cranes.radius)) this.setCrane(t, true);
      const cut = this.cuts.get(s.key);
      if (cut) {
        // S11: rebuilt while its line is still down: dark at once
        t.cut = true;
        t.cutX = cut.x;
        t.cutZ = cut.z;
        t.cutT = -1;
        this.setPower(t, false);
      }
      ctx.events.emit('towns.loaded', { key: s.key, name: s.name });
    } catch (err) {
      reportError(`[towns] build ${s.key} failed`, err);
      this.towns.set(s.key, t);
      this.list.push(t);
      this.drop(t);
      this.noFit.add(s.key);
    }
  }

  private registerLots(t: Town): void {
    // S05-b: voxel towns pop into cubes (own D01 handles) instead of D02's floor-by-floor fracture
    if (t.L.style.id === 'voxel' && this.ctx.damage) {
      this.registerVoxels(t);
      return;
    }
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    const o = this.ctx.origin.offset;
    const lots: LotSpec[] = [];
    t.L.lots.forEach((lot, i) => {
      if (!t.drawn[i]) return;
      const b = lot.box;
      lots.push({
        id: t.lotBase + i, x: b.x - o.x, z: b.z - o.z, w: b.w, d: b.d, h: b.h, yaw: b.yaw, y: b.y,
        sections: [{ cx: b.x - o.x, cz: b.z - o.z, y: b.y, w: b.w, h: b.h, d: b.d, yaw: b.yaw, style: b.style, color: b.color, accent: b.accent, seed: b.seed, floorH: b.floorH, baseOff: b.baseOff, groundH: b.groundH, lit: b.lit }],
        roofs: lot.roof ? [{ cx: lot.roof.x - o.x, cz: lot.roof.z - o.z, y: lot.roof.y, w: lot.roof.w, d: lot.roof.d, h: lot.roof.h, yaw: lot.roof.yaw, color: lot.roof.color }] : undefined,
        material: b.style === 1 ? 'glass' : lot.kind === 'house' && (t.L.style.id === 'alpine' || t.L.style.id === 'stilt') ? 'wood' : 'concrete',
      });
    });
    try {
      t.d02Off = cd.registerSet({
        name: t.key,
        lots,
        hide: (id, hidden) => this.hideLot(t, id, hidden),
        collider: (id) => t.cols[id - t.lotBase] ?? null,
      });
    } catch (err) {
      reportError('[towns] D02 register failed', err);
    }
  }

  /** D02 swaps a lot for its live fracture set (or brings it back): our instances, kit parts and labels follow. */
  private hideLot(t: Town, id: number, hidden: boolean): void {
    this.pool.setLotHidden(id, hidden);
    this.labels.setLotHidden(id, hidden);
    const li = id - t.lotBase;
    for (let k = 0; k < t.L.kit.length; k++) if (t.L.kit[k].lot === li) this.kit.visible(t.kitIds[k], !hidden);
    t.stats.hiddenLots += hidden ? 1 : -1;
  }

  // ─────────────────────────────── S05-b: storefront glass, voxel pops ───────────────────────────────
  /** D02 swapped a town lot for its fracture set: the shop window line bursts outward (glass on the sidewalk). */
  private storefront(set: string, id: number): void {
    if (!set.startsWith('town-')) return;
    const t = this.towns.get(set);
    if (!t) return;
    const lot = t.L.lots[id - t.lotBase];
    if (!lot) return;
    const k = lot.kind;
    const shopLike = k === 'shop' || k === 'diner' || k === 'gasShop';
    if (!shopLike && k !== 'motel' && k !== 'house' && k !== 'hall') return;
    const fx = this.ctx.fx;
    const b = lot.box;
    const o = this.ctx.origin.offset;
    const c = Math.cos(b.yaw), sn = Math.sin(b.yaw);
    // the front face (toward the street) at storefront height; houses: one front window
    const y0 = b.y - b.baseOff + (shopLike ? 1.7 : 1.4);
    const fxp = b.x + sn * (b.d / 2 + 0.2) - o.x, fzp = b.z + c * (b.d / 2 + 0.2) - o.z;
    const n = shopLike ? Math.max(2, Math.min(5, Math.round(b.w / 4))) : k === 'motel' ? 3 : 1;
    const v = this.glassV;
    try {
      for (let i = 0; i < n; i++) {
        const u = n === 1 ? 0 : (i / (n - 1) - 0.5) * (b.w - 2);
        v.set(fxp + c * u, y0 + (shopLike ? 0 : Math.random() * 2), fzp - sn * u);
        // one burst per window bay; the middle one rings (glassBreak: audio + its own spray)
        if (i === n >> 1) this.ctx.events.emit('glassBreak', { position: v, shattered: true });
        else fx.glassShards(v, shopLike ? 16 : 10);
      }
    } catch {
      /* fx not ready */
    }
  }

  private readonly glassV = new THREE.Vector3();

  /** Voxel towns: every drawn lot = one D01 destructible (brick, hp by volume); dying = popping into cubes. */
  private registerVoxels(t: Town): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const o = this.ctx.origin.offset;
    t.vox = new Array(t.L.lots.length).fill(null);
    t.popped = new Uint8Array(t.L.lots.length);
    t.L.lots.forEach((lot, i) => {
      if (!t.drawn[i]) return;
      const b = lot.box;
      const y0 = b.y - b.baseOff, h0 = b.h + b.baseOff;
      try {
        t.vox[i] = dmg.register({
          kind: 'building',
          material: 'brick',
          center: this.tmpV.set(b.x - o.x, y0 + h0 / 2, b.z - o.z),
          half: new THREE.Vector3(b.w / 2, h0 / 2, b.d / 2),
          yaw: b.yaw,
          hp: Math.max(40, Math.min(160, 30 + (b.w * h0 * b.d) / 40)),
          height: h0,
          owner: t,
          onHit: (_h, hit) => this.voxelHit(t, i, hit),
          onDestroyed: (_h, hit) => this.popLot(t, i, hit),
          onRestore: () => this.unpopLot(t, i),
        });
      } catch (err) {
        reportError('[towns] voxel lot register failed', err);
      }
    });
  }

  private unregisterVoxels(t: Town): void {
    if (!t.vox.length) return;
    const rubble = this.ctx.damage?.rubble;
    const o = this.ctx.origin.offset;
    for (let i = 0; i < t.vox.length; i++) {
      const h = t.vox[i];
      if (t.popped?.[i] && rubble) {
        const b = t.L.lots[i].box;
        try {
          rubble.removeNear(this.tmpV.set(b.x - o.x, b.y - b.baseOff, b.z - o.z), Math.min(b.w, b.d) / 2);
        } catch {
          /* gone */
        }
      }
      try {
        h?.unregister();
      } catch {
        /* gone */
      }
    }
    t.vox = [];
    t.popped = null;
  }

  /** A hit that doesn't pop it yet knocks a few cubes off the wall (bullets, bumps). */
  private voxelHit(t: Town, i: number, hit: DamageHit): void {
    if (!t.popped || t.popped[i] || !(hit.amount >= 3)) return;
    const now = performance.now();
    if (now - t.chipT < 110) return;
    t.chipT = now;
    const lot = t.L.lots[i];
    const b = lot.box;
    const o = this.ctx.origin.offset;
    const ax = hit.point.x + o.x, az = hit.point.z + o.z;
    let nx = ax - b.x, nz = az - b.z;
    const l = Math.sqrt(nx * nx + nz * nz) || 1;
    nx /= l;
    nz /= l;
    this.voxels.chip(ax + nx * 0.3, hit.point.y, az + nz * 0.3, nx, nz, b.color, hit.amount > 20 ? 6 : 3, lot.gy + 0.24);
  }

  /** The lot dies: hide it (instances, kit, labels, collider) and burst it into cubes off the hit, + a voxel heap. */
  private popLot(t: Town, i: number, hit: DamageHit | null): void {
    if (!t.popped || t.popped[i]) return;
    t.popped[i] = 1;
    const ctx = this.ctx;
    const lot = t.L.lots[i];
    const b = lot.box;
    const o = ctx.origin.offset;
    this.hideLot(t, t.lotBase + i, true);
    t.cols[i]?.setEnabled(false);
    const y0 = b.y - b.baseOff, h0 = b.h + b.baseOff;
    // what comes apart: the building, its cube roof / awnings (kit boxes + extras of this lot)
    const boxes: PopBox[] = [{ x: b.x, z: b.z, y: y0, w: b.w, h: h0, d: b.d, yaw: b.yaw, color: b.color, top: -1, accent: 0x3d5a78 }];
    for (const p of t.L.kit) if (p.lot === i && p.shape === 'box' && p.sx * p.sy * p.sz > 0.5) boxes.push({ x: p.x, z: p.z, y: p.y, w: p.sx, h: p.sy, d: p.sz, yaw: p.yaw, color: p.color, top: -1, accent: -1 });
    for (const e of lot.extra) boxes.push({ x: e.x, z: e.z, y: e.y, w: e.w, h: e.h, d: e.d, yaw: e.yaw, color: e.accent, top: -1, accent: -1 });
    const ph = this.popHit;
    if (hit) {
      ph.x = hit.point.x + o.x;
      ph.y = hit.point.y;
      ph.z = hit.point.z + o.z;
      const d = hit.dir;
      const dl = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
      ph.dx = dl > 1e-6 ? d.x / dl : 0;
      ph.dy = dl > 1e-6 ? d.y / dl : 0;
      ph.dz = dl > 1e-6 ? d.z / dl : 0;
      const hp = t.vox[i]?.spec.hp ?? 60;
      ph.power = Math.max(hit.input.kind === 'explosion' ? 0.75 : 0.3, Math.min(1, hit.amount / (hp * 1.6)));
    } else {
      ph.x = b.x;
      ph.y = y0 + h0 * 0.4;
      ph.z = b.z;
      ph.dx = ph.dy = ph.dz = 0;
      ph.power = 0.5;
    }
    this.voxels.pop(boxes, ph, lot.gy + 0.24);
    const dmg = ctx.damage;
    const cx = b.x - o.x, cz = b.z - o.z;
    try {
      // a few REAL cubes the car can bat around + the heap where it stood
      if (dmg) {
        const ds = this.debrisSpec;
        for (let k = 0; k < 3; k++) {
          const a = Math.random() * Math.PI * 2;
          ds.position.set(cx + Math.cos(a) * b.w * 0.3, y0 + h0 * (0.3 + Math.random() * 0.5), cz + Math.sin(a) * b.d * 0.3);
          ds.velocity!.set(Math.cos(a) * 5 + ph.dx * 6 * ph.power, 3 + Math.random() * 4, Math.sin(a) * 5 + ph.dz * 6 * ph.power);
          ds.color = k === 2 ? 0x3d5a78 : b.color;
          dmg.debris.spawn(ds);
        }
        dmg.rubble.addPile({ center: this.tmpV.set(cx, y0, cz), halfX: b.w * 0.42, halfZ: b.d * 0.42, height: Math.min(2.6, 0.7 + h0 * 0.12), yaw: b.yaw, look: 'voxel', color: b.color });
      }
      ctx.fx.dust(this.tmpV.set(cx, y0 + 1, cz), Math.min(2, 0.8 + h0 * 0.08));
    } catch (err) {
      reportError('[towns] voxel pop fx failed', err);
    }
    // the car rammed it: it keeps most of its speed and drives on through the cloud of cubes
    if (hit && hit.input.source === 'vehicle' && hit.input.kind === 'impact') {
      const pv = (ctx.vehicle as unknown as { preVelocity?: THREE.Vector3 }).preVelocity;
      const ch = ctx.vehicle?.chassis;
      if (pv && ch && ctx.vehicle.active) {
        try {
          const lv = ch.linvel();
          const tx = pv.x * 0.7, tz = pv.z * 0.7;
          if (lv.x * lv.x + lv.z * lv.z < tx * tx + tz * tz) ch.setLinvel({ x: tx, y: lv.y, z: tz }, true);
        } catch {
          /* body gone */
        }
      }
    }
  }

  private readonly popHit: PopHit = { x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 0, power: 0 };
  private readonly debrisSpec: DebrisSpawn = {
    position: new THREE.Vector3(), half: new THREE.Vector3(0.45, 0.45, 0.45), shape: 'box', look: 'voxel', velocity: new THREE.Vector3(),
    angular: new THREE.Vector3(3, 5, 2),
  };

  /**
   * `towns pop [n]` (video maker): break the n buildings of the nearest town nearest to the focus: a voxel town pops
   * them into cubes (D01 kill), any other town swaps them for their D02 fracture sets (shops first: the storefront
   * glass bursts). Returns what happened, or null when no town is loaded.
   */
  popNearest(n: number): { town: Town; popped: number; voxel: boolean } | null {
    const t = this.nearest()[0];
    if (!t) return null;
    const f = this.focusAbs({ x: 0, z: 0 });
    const voxel = t.vox.length > 0;
    const order: number[] = [];
    for (let i = 0; i < t.L.lots.length; i++) {
      if (!t.drawn[i] || this.pool.isLotHidden(t.lotBase + i)) continue;
      if (voxel ? !t.vox[i] || t.vox[i]!.dead : false) continue;
      order.push(i);
    }
    const shopFirst = (i: number) => (voxel ? 0 : t.L.lots[i].kind === 'shop' || t.L.lots[i].kind === 'diner' ? 0 : 1);
    const d2 = (i: number) => (t.L.lots[i].box.x - f.x) ** 2 + (t.L.lots[i].box.z - f.z) ** 2;
    order.sort((a, b) => shopFirst(a) - shopFirst(b) || d2(a) - d2(b));
    let popped = 0;
    for (const i of order) {
      if (popped >= n) break;
      if (voxel) {
        try {
          t.vox[i]!.kill();
          popped++;
        } catch {
          /* gone */
        }
      } else if (this.ctx.cityDamage?.activate(t.key, t.lotBase + i)) popped++;
    }
    return { town: t, popped, voxel };
  }

  /** D01 restore (R, restoreAll, auto-restore): the building stands again. */
  private unpopLot(t: Town, i: number): void {
    if (!t.popped || !t.popped[i]) return;
    t.popped[i] = 0;
    this.hideLot(t, t.lotBase + i, false);
    t.cols[i]?.setEnabled(true);
  }

  setPhysics(t: Town, on: boolean): void {
    if (on === t.physics) return;
    const w = this.ctx.physics?.world;
    if (!w) return;
    if (!on) {
      for (const c of t.cols) this.removeCollider(c);
      for (const c of t.extraCols) this.removeCollider(c);
      t.cols = [];
      t.extraCols = [];
      t.physics = false;
      t.tower?.setPhysics(false);
      return;
    }
    t.physics = true;
    const o = this.ctx.origin.offset;
    t.cols = new Array(t.L.lots.length).fill(null);
    t.L.lots.forEach((lot, i) => {
      if (!t.drawn[i]) return;
      const b = lot.box;
      _q.setFromAxisAngle(_up, b.yaw);
      const desc = RAPIER.ColliderDesc.cuboid(b.w / 2, b.h / 2, b.d / 2)
        .setTranslation(b.x - o.x, b.y + b.h / 2, b.z - o.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setFriction(0.7)
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      try {
        const c = w.createCollider(desc);
        this.ctx.physics.tag(c, { kind: 'building', material: 'concrete', id: t.lotBase + i });
        t.cols[i] = c;
      } catch (err) {
        reportError('[towns] collider failed', err);
      }
    });
    // solid little things: the fountain basin
    for (const p of t.L.kit) {
      if (p.shape !== 'cyl' || p.sx < 3 || p.sy > 1 || p.lot !== -1) continue;
      const desc = RAPIER.ColliderDesc.cylinder(p.sy / 2, p.sx).setTranslation(p.x - o.x, p.y + p.sy / 2, p.z - o.z).setCollisionGroups(groups(G.WORLD, G.ALL));
      try {
        const c = w.createCollider(desc);
        this.ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete' });
        t.extraCols.push(c);
      } catch {
        /* world gone */
      }
    }
    // D02 lots whose building is already live / ruined keep their collider off
    if (t.stats.hiddenLots > 0) for (let i = 0; i < t.cols.length; i++) if (this.pool.isLotHidden(t.lotBase + i)) t.cols[i]?.setEnabled(false);
    t.tower?.setPhysics(true);
  }

  private removeCollider(c: RAPIER_T.Collider | null): void {
    if (!c) return;
    const w = this.ctx.physics?.world;
    try {
      if (w && w.colliders.contains(c.handle)) w.removeCollider(c, false);
    } catch {
      /* gone */
    }
  }

  private setAmbient(t: Town, on: boolean): void {
    const npcs = this.ctx.npcs;
    if (on === t.ambientIds.length > 0) return;
    if (!on) {
      for (const id of t.ambientIds) npcs?.removeAmbientSpot?.(id);
      t.ambientIds = [];
      return;
    }
    if (!npcs?.addAmbientSpot) return;
    const o = this.ctx.origin.offset;
    for (const a of t.L.ambient) {
      try {
        const id = npcs.addAmbientSpot({
          position: new THREE.Vector3(a.x - o.x, a.y, a.z - o.z),
          radius: a.r,
          count: a.count,
          benches: a.benches.map((b) => ({ p: new THREE.Vector3(b.x - o.x, b.y, b.z - o.z), yaw: b.yaw })),
        });
        if (typeof id === 'number' && id >= 0) t.ambientIds.push(id);
      } catch (err) {
        reportError('[towns] ambient spot failed', err);
      }
    }
    if (!t.ambientIds.length) t.ambientIds.push(-1); // nothing to add: remember we tried
  }

  /** ASK-T8: C04 static crowds on the square and in front of the busy shops (LOCAL shapes; C04 shifts them). */
  private setCrowds(t: Town, on: boolean): void {
    const npcs = this.ctx.npcs;
    if (on === t.crowdIds.length > 0) return;
    if (!on) {
      for (const id of t.crowdIds) if (id >= 0) npcs?.removeCrowdArea?.(id);
      t.crowdIds = [];
      return;
    }
    const C = TOWNS.crowds;
    const o = this.ctx.origin.offset;
    if (npcs?.addCrowdArea && t.L.crowd)
      for (const a of t.L.crowd) {
        const density = a.kind === 'plaza' ? C.plaza : C.street;
        if (!(density > 0)) continue;
        const points: number[] = new Array(a.pts.length);
        for (let i = 0; i + 1 < a.pts.length; i += 2) {
          points[i] = a.pts[i] - o.x;
          points[i + 1] = a.pts[i + 1] - o.z;
        }
        try {
          const id = npcs.addCrowdArea({ shape: { kind: 'polygon', points }, density, kind: a.kind, y: a.y, facing: a.facing });
          if (id >= 0) t.crowdIds.push(id);
        } catch (err) {
          reportError('[towns] crowd area failed', err);
        }
      }
    if (!t.crowdIds.length) t.crowdIds.push(-1); // nothing to add: remember we tried
  }

  /**
   * ASK-T6 (Y06 cranes): a town's construction site (2 cranes, ~45 static colliders, 6 draws) exists within
   * `TOWNS.cranes.radius` (+300 m hysteresis). The spot is picked once per town in a sliced ctx.tasks job
   * (craneSite.ts, ABSOLUTE) and converted to LOCAL at the moment the site is added (cranes shift it after that).
   */
  private setCrane(t: Town, on: boolean): void {
    const ctx = this.ctx;
    const cranes = ctx.cranes;
    if (!on) {
      if (t.crane >= 0) {
        try {
          cranes?.removeSite(t.crane);
        } catch (err) {
          reportError('[towns] crane site remove failed', err);
        }
        t.crane = -1;
      }
      return;
    }
    if (!cranes || !TOWNS.cranes.on || t.crane >= 0 || t.craneBusy || t.craneSpot === null || t.site.size !== 'town') return;
    t.craneBusy = true;
    const W = ctx.world;
    const hw = ctx.highways as unknown as { nearestRoad?(ax: number, az: number, maxD: number): { r: { key: string }; d: number } | null } | undefined;
    let it: Generator<void, TownCraneSite | null, void> | null = null;
    ctx.tasks.enqueue('towns.cranes', () => {
      if (this.towns.get(t.key) !== t) {
        t.craneBusy = false;
        return true;
      }
      try {
        if (t.craneSpot === undefined) {
          if (!it) {
            const o = ctx.origin;
            it = pickTownCraneSite(t.L, {
              ground: (ax, az) => W.groundHeightAt(ax - o.offset.x, az - o.offset.z),
              water: (ax, az) => W.isDeepWater(ax - o.offset.x, az - o.offset.z),
              road: (ax, az, r) => {
                const q = hw?.nearestRoad?.(ax, az, r);
                return !!q && q.r.key !== t.site.edge;
              },
              claimed: t.parkLots.length ? [...t.showLots, ...t.parkLots] : t.showLots,
            });
          }
          const r = it.next();
          if (!r.done) return false;
          t.craneSpot = r.value;
        }
        const sp = t.craneSpot;
        if (sp && t.crane < 0 && this.ctx.cranes) {
          const o = ctx.origin.offset;
          const p = new THREE.Vector3(sp.ax - o.x, 0, sp.az - o.z);
          p.y = W.groundHeightAt(p.x, p.z);
          t.crane = this.ctx.cranes.addSite({ position: p, yaw: sp.yaw, w: sp.w, d: sp.d, seed: hash32(t.site.seed, 0x7a06), name: `${t.site.name} Heights` });
          if (t.crane >= 0) this.stats.craneSites++;
        }
      } catch (err) {
        reportError(`[towns] crane site ${t.key} failed`, err);
        t.craneSpot = null;
      }
      t.craneBusy = false;
      return true;
    });
  }

  drop(t: Town): void {
    const ctx = this.ctx;
    const down: number[] = []; // T1 hook (TODO-Z04): ruins, for the far silhouette
    if (t.stats.hiddenLots > 0) for (let i = 0; i < t.L.lots.length; i++) if (this.pool.isLotHidden(t.lotBase + i)) down.push(i);
    try {
      t.tower?.dispose();
      t.tower = null;
      this.cars.remove(t);
      this.setPhysics(t, false);
      this.setAmbient(t, false);
      this.setCrowds(t, false);
      this.setCrane(t, false);
      t.d02Off?.();
      t.d02Off = null;
      this.unregisterVoxels(t);
      for (let k = 0; k < t.kitIds.length; k++) if (t.kitIds[k] >= 0) this.kit.remove(t.kitIds[k], t.L.kit[k].shape);
      t.kitIds = [];
      for (let i = 0; i < t.L.lots.length; i++) {
        this.pool.setLotHidden(t.lotBase + i, false);
        this.labels.setLotHidden(t.lotBase + i, false);
      }
      this.pool.remove(t.key);
      this.labels.setTowerHidden(t.key, false);
      this.labels.remove(t.key);
      this.ground.remove(t.key);
      if (t.gasKey) ctx.features.chain?.removeGasStation(t.gasKey);
      t.gasKey = null;
    } catch (err) {
      reportError('[towns] drop failed', err);
    }
    this.towns.delete(t.key);
    leakWatch.released(t);
    const k = this.list.indexOf(t);
    if (k >= 0) this.list.splice(k, 1);
    this.stats.drops++;
    ctx.events.emit('towns.unloaded', { key: t.key, down });
  }

  /** Dispose every town (flat worlds, feature dispose). */
  clear(): void {
    for (const t of [...this.list]) this.drop(t);
    this.voxels.clear();
    this.pending.length = 0;
    this.job = null;
    this.routeJob = null;
  }

  /** `towns reset`: rebuild one town (or every loaded one) from scratch: buildings, tower, gas station, cars. */
  reset(t?: Town): number {
    const list = t ? [t] : [...this.list];
    for (const x of list) {
      const s = x.site;
      if (x.gasKey) {
        const chain = this.ctx.features.chain;
        const site = chain?.sites.get(x.gasKey);
        if (site) chain?.restore(site);
      }
      this.drop(x);
      this.noFit.delete(s.key);
      const r = peekRoute(s.edge);
      if (r) this.build(s, r);
      else this.pending.push(s);
    }
    return list.length;
  }

  // ─────────────────────────────── blackout ───────────────────────────────
  /** Cut a town's power in `delay` s for ~30 s (then it flickers back on). */
  blackout(t: Town, delay: number): void {
    if (t.cut || t.pendingDark >= 0 || t.dark || t.flickT > 0) return;
    t.pendingDark = delay;
  }

  private powerStep(t: Town, dt: number): void {
    if (t.pendingDark >= 0) {
      t.pendingDark -= dt;
      if (t.pendingDark >= 0) return;
      t.pendingDark = -1;
      this.setPower(t, false);
      t.darkT = 26 + Math.random() * 8;
      if (GLOBAL_UNIFORMS.uNight.value > 0.2) this.ctx.events.emit('toast', { text: `⚡ BLACKOUT · ${t.site.name} goes dark`, ms: 2400 });
      return;
    }
    if (t.darkT > 0) {
      t.darkT -= dt;
      if (t.darkT <= 0) {
        t.flickT = 2.4;
        t.flickNext = 0;
      }
      return;
    }
    if (t.flickT > 0) {
      t.flickT -= dt;
      t.flickNext -= dt;
      if (t.flickT <= 0) {
        this.setPower(t, true);
        return;
      }
      if (t.flickNext <= 0) {
        t.flickNext = 0.08 + Math.random() * 0.3;
        this.setPower(t, t.dark);
      }
    }
  }

  /** S11 · towns whose feeding line is down (key → ABSOLUTE point where the line comes in). */
  private cuts = new Map<string, { x: number; z: number }>();

  /** S11 · cut (on = true) / restore a town's mains. `ax / az` ABSOLUTE: the lamps die outward from there. */
  cutPower(key: string, on: boolean, ax = 0, az = 0): boolean {
    if (on) this.cuts.set(key, { x: ax, z: az });
    else this.cuts.delete(key);
    const t = this.towns.get(key);
    if (!t) return on;
    if (on) {
      if (t.cut) return false;
      t.cut = true;
      t.cutX = ax;
      t.cutZ = az;
      t.cutT = 0;
      t.pendingDark = -1;
      t.darkT = 0;
      t.flickT = 0;
      if (GLOBAL_UNIFORMS.uNight.value > 0.2) this.ctx.events.emit('toast', { text: `⚡ The power line is down · ${t.site.name} goes dark`, ms: 2600 });
      return true;
    }
    if (!t.cut) return false;
    t.cut = false;
    t.cutT = -1;
    this.setPower(t, true);
    return true;
  }

  /** Towns cut off right now (keys). */
  cutKeys(): string[] {
    return [...this.cuts.keys()];
  }

  /** S11 · 1.6 s of flicker, then a dark front (90 m/s) runs from the cut point; windows go when it has passed. */
  private cutStep(t: Town, dt: number): void {
    if (t.cutT < 0) return;
    t.cutT += dt;
    if (t.cutT < 1.6) {
      t.flickNext -= dt;
      if (t.flickNext <= 0) {
        t.flickNext = 0.05 + Math.random() * 0.22;
        this.setPower(t, t.dark);
      }
      return;
    }
    if (t.dark) this.setPower(t, true); // lamps back for the wave; windows go dark at its end
    const reach = len2(t.L.cx - t.cutX, t.L.cz - t.cutZ) + t.L.radius * 1.3;
    if ((t.cutT - 1.6) * 90 > reach) {
      t.cutT = -1;
      this.setPower(t, false);
    }
  }

  private setPower(t: Town, on: boolean): void {
    if (t.dark === !on) return;
    t.dark = !on;
    this.pool.setPower(t.key, on ? 0 : 1);
    this.labels.setPower(t.key, on);
    for (let k = 0; k < t.L.kit.length; k++) {
      const p = t.L.kit[k];
      if (p.glow > 0 && p.glow < 10) this.kit.setGlow(t.kitIds[k], p, on);
    }
  }

  /** Props night pass: every loaded town's lamp heads within 650 m of the camera (LOCAL). */
  private feedLamps(lamp: LampSink, cx: number, cy: number, cz: number): void {
    if (this.hidden) return;
    const o = this.ctx.origin.offset;
    for (let k = 0; k < this.list.length; k++) {
      const t = this.list[k];
      if (!t.shown || t.dark) continue;
      const tx = t.L.cx - o.x - cx, tz = t.L.cz - o.z - cz;
      // S11: the dark front of a cut line (lamps inside it are off)
      const front = t.cut && t.cutT >= 1.6 ? (t.cutT - 1.6) * 90 : -1;
      if (tx * tx + tz * tz > (650 + t.L.radius) ** 2) continue;
      const size = t.L.style.lamp === 'neon' ? 1.25 : t.L.style.lamp === 'lollipop' ? 1.1 : 0.9;
      const lamps = t.L.lamps;
      for (let i = 0; i < lamps.length; i++) {
        const l = lamps[i];
        const x = l.x - o.x, z = l.z - o.z;
        const dx = x - cx, dy = l.y - cy, dz = z - cz;
        const d2 = dx * dx + dy * dy * 0.25 + dz * dz;
        if (d2 > 650 * 650) continue;
        if (front >= 0 && (l.x - t.cutX) * (l.x - t.cutX) + (l.z - t.cutZ) * (l.z - t.cutZ) < front * front) continue;
        lamp(x, l.y, z, size, 6.5, l.gy, d2 < 260 * 260, d2, l.c ?? -1); // S05-b: neon / candy colours
      }
    }
  }

  private countStats(): void {
    let ph = 0, cols = 0, b = 0;
    for (const t of this.list) {
      if (t.physics) ph++;
      for (const c of t.cols) if (c) cols++;
      cols += t.extraCols.length;
      b += t.L.lots.length;
    }
    this.stats.loaded = this.list.length;
    this.stats.physics = ph;
    this.stats.colliders = cols;
    this.stats.buildings = b;
    this.stats.kit = this.kit.count;
  }

  // ─────────────────────────────── API ───────────────────────────────
  /** Loaded towns nearest first (with their distance to the focus). */
  nearest(): Town[] {
    const f = this.focusAbs();
    for (const t of this.list) t.dist = Math.max(0, len2(t.L.cx - f.x, t.L.cz - f.z) - t.L.radius * 0.5);
    return [...this.list].sort((a, b) => a.dist - b.dist);
  }

  /** Known sites nearest first. */
  knownNearest(limit = 12): { site: TownSite; dist: number }[] {
    const f = this.focusAbs();
    const out: { site: TownSite; dist: number }[] = [];
    for (const s of this.known.values()) out.push({ site: s, dist: len2(s.ax - f.x, s.az - f.z) });
    out.sort((a, b) => a.dist - b.dist);
    return out.slice(0, limit);
  }

  /** LOCAL position helper. */
  local(ax: number, y: number, az: number, out = this.tmpV): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(ax - o.x, y, az - o.z);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('towns');
    this.ctx.tasks.cancel('towns.cranes');
    this.task = null;
    this.clear();
    this.cars.dispose();
    this.flood.dispose();
    this.voxels.dispose();
    this.kit.dispose();
    this.labels.dispose();
    this.ground.dispose();
    this.pool.dispose();
  }
}
