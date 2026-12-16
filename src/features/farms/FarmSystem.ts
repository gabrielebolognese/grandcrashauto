import * as THREE from 'three';
import { CONFIG } from '../../config';
import { leakWatch } from '../../core/leakWatch';
import { reportError } from '../../core/debugOverlay';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { LiveMarks } from '../../world/liveMarks';
import { FARMS } from './config';
import { Farm, type FarmHost, type SiloRt } from './Farm';
import { FARM_CELL, farmAtCellCached, farmCellJob, farmJobWaiting, fieldFuelAt, guaranteedFarmSite, layoutFarm, type FarmSite } from './gen';
import { FarmGlows } from './Glows';
import { FarmRender } from './render';
import { Bales } from './Bales';
import { Fences } from './Fences';
import { len2 } from '../../core/math';
import { earthHidden } from '../../world/flat';

/**
 * S03 · Big farms system (feature `farms`, slot postVehicle): streams the farm lattice around the focus. ALL heavy
 * work (settling lattice cells, laying out + building farms) runs in ONE ctx.tasks job (owner 'farms', 1.5 ms per
 * frame, 6 ms behind a fade); update() only times scans, switches detail / physics by distance and runs the live
 * farms (fuses, flying roofs, the windmills). Farms beyond 1.3 × the view distance are disposed (wreckage with them:
 * the next visit finds them whole).
 */

interface FireLike {
  ignite?(pos: THREE.Vector3, radius: number, intensity?: number): void;
}

const JUMP = 1500;

export class FarmSystem implements FeatureSystem, FarmHost {
  readonly name = 'farms';
  readonly render: FarmRender;
  readonly glows: FarmGlows;
  readonly bales: Bales;
  readonly fences: Fences;
  readonly farms = new Map<string, Farm>();
  /** Every farm site settled so far near the player or by a search (ABSOLUTE), for places / commands. */
  readonly known = new Map<string, FarmSite>();
  readonly stats = { loaded: 0, detailed: 0, physics: 0, colliders: 0, cells: 0, settled: 0, builds: 0, silosBlown: 0, chains: 0, maxSliceMs: 0, instances: 0, triangles: 0 };
  private list: Farm[] = [];
  private task: TaskHandle | null = null;
  private scanT = 0;
  private scanX = NaN;
  private scanZ = NaN;
  private cellI: number[] = [];
  private cellJ: number[] = [];
  private cellD: number[] = [];
  private order: number[] = [];
  private cellK = 0;
  private job: Generator<void, FarmSite | null, void> | null = null;
  private pending: FarmSite[] = [];
  private offs: (() => void)[] = [];
  private marks: LiveMarks;
  private slowT = 0;
  private chainN = 0;
  private chainT = -1e9;
  private chainFarm = '';
  private hidden = false;
  private readonly f = { x: 0, z: 0 };
  private readonly ringPos = new THREE.Vector3();
  private readonly evPos = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    this.render = new FarmRender(ctx);
    this.glows = new FarmGlows(ctx);
    this.bales = new Bales(ctx);
    this.fences = new Fences(ctx);
    this.marks = new LiveMarks(ctx, 2, 6);
  }

  init(): void {
    this.render.init();
    this.glows.init(FARMS.embers.pool);
    this.bales.init();
    if (this.bales.mesh) this.fences.init(this.bales.mesh.material as THREE.Material);
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => {
        for (const f of this.list) f.shift(e.delta.x, e.delta.z);
      }),
      ev.on('qualityChanged', () => this.poke()),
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
    const v = FARMS.view;
    const q = this.ctx.quality.level;
    return q === 'low' ? v.low : q === 'high' ? v.high : v.medium;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    // G07 flat worlds: nothing stands in the void
    const susp = earthHidden(this.ctx);
    if (susp !== this.hidden) {
      this.hidden = susp;
      if (susp) this.clear();
      this.poke();
    }
    this.render.update();
    this.glows.update();
    this.marks.update();
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('farms', null);
    }
    if (this.hidden) return;
    const f = this.focusAbs();
    this.scanT -= dt;
    if (this.scanT <= 0 || !(Math.abs(f.x - this.scanX) < JUMP && Math.abs(f.z - this.scanZ) < JUMP)) {
      this.scanT = 0.5;
      this.plan(f.x, f.z);
    }
    for (let k = 0; k < this.list.length; k++) this.list[k].update(dt);
    this.bales.update(dt);
    this.fences.update(dt);
    if (this.job || this.pending.length || this.cellK < this.order.length || this.prepping()) this.ensureTask();
  }

  /** Distances, detail / physics switches, drops, and the cell list for the sliced scan. */
  private plan(fx: number, fz: number): void {
    const view = this.viewDistance();
    const moved = !(Math.abs(fx - this.scanX) < 200 && Math.abs(fz - this.scanZ) < 200);
    for (let k = this.list.length - 1; k >= 0; k--) {
      const farm = this.list[k];
      const d = len2(farm.site.ax - fx, farm.site.az - fz);
      farm.dist = d;
      if (d > view * 1.3) {
        this.drop(farm);
        continue;
      }
      const det = FARMS.detail;
      if (d < det) farm.setDetail(true);
      else if (d > det * 1.2) farm.setDetail(false);
      const ph = FARMS.physics;
      if (d < ph) farm.setPhysics(true);
      else if (d > ph + 90) farm.setPhysics(false);
    }
    // pending builds: refresh distances, drop the ones out of range
    for (let k = this.pending.length - 1; k >= 0; k--) {
      const s = this.pending[k];
      if (len2(s.ax - fx, s.az - fz) > view * 1.1 || this.farms.has(s.key)) this.pending.splice(k, 1);
    }
    if (moved || this.cellK >= this.order.length) {
      this.scanX = fx;
      this.scanZ = fz;
      this.collectCells(fx, fz, view);
    }
    this.countStats();
  }

  private collectCells(fx: number, fz: number, R: number): void {
    const C = FARM_CELL;
    this.cellI.length = 0;
    this.cellJ.length = 0;
    this.cellD.length = 0;
    const i0 = Math.floor((fx - R) / C), i1 = Math.floor((fx + R) / C);
    const j0 = Math.floor((fz - R) / C), j1 = Math.floor((fz + R) / C);
    const slack = 0.3 * C * Math.SQRT2;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const d = len2((i + 0.5) * C - fx, (j + 0.5) * C - fz);
        if (d - slack > R) continue;
        this.cellI.push(i);
        this.cellJ.push(j);
        this.cellD.push(d);
      }
    }
    const n = this.cellI.length;
    this.order.length = n;
    for (let k = 0; k < n; k++) this.order[k] = k;
    this.order.sort((a, b) => this.cellD[a] - this.cellD[b]);
    this.cellK = 0;
    this.job = null;
    this.stats.cells = n;
    // the guaranteed farm (3–6 km from the centre) is considered every scan (the first cell job settles it)
    const g = guaranteedFarmSite(undefined, true);
    if (g) this.consider(g, fx, fz, R);
  }

  private consider(s: FarmSite, fx: number, fz: number, R: number): void {
    this.known.set(s.key, s);
    if (this.known.size > 400) {
      // forget the farthest half
      const arr = [...this.known.values()].sort((a, b) => len2(a.ax - fx, a.az - fz) - len2(b.ax - fx, b.az - fz));
      this.known.clear();
      for (const x of arr.slice(0, 200)) this.known.set(x.key, x);
    }
    if (this.farms.has(s.key) || this.pending.includes(s)) return;
    if (len2(s.ax - fx, s.az - fz) < R) this.pending.push(s);
  }

  private prepping(): boolean {
    for (let k = 0; k < this.list.length; k++) if (this.list[k].needsPrep) return true;
    return false;
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('farms', this.step);
  }

  /** The ctx.tasks slice: builds first (nearest), then the lattice scan, within the budget. True = nothing left. */
  private readonly step = (): boolean => {
    if (this.hidden) return true;
    const covered = this.ctx.tasks.covered();
    const budget = Math.max(0.4, covered ? FARMS.budgetFadeMs : FARMS.budgetMs);
    const t0 = performance.now();
    const end = t0 + budget;
    const f = this.focusAbs();
    const R = this.viewDistance();
    try {
      // bale / fence ground heights of farms in full detail (nearest first)
      let pf: Farm | null = null;
      for (const farm of this.list) if (farm.needsPrep && (!pf || farm.dist < pf.dist)) pf = farm;
      if (pf) pf.prepStep(t0 + budget * 0.5);
      // builds: one farm per pass (layout + instances + D03 registration ≈ 1 ms)
      while (this.pending.length && performance.now() < end) {
        let bi = 0;
        let bd = Infinity;
        for (let k = 0; k < this.pending.length; k++) {
          const s = this.pending[k];
          const d = (s.ax - f.x) ** 2 + (s.az - f.z) ** 2;
          if (d < bd) {
            bd = d;
            bi = k;
          }
        }
        const s = this.pending.splice(bi, 1)[0];
        if (!this.farms.has(s.key) && Math.sqrt(bd) < R * 1.1) this.buildFarm(s);
        if (!covered) break;
      }
      // the lattice scan, nearest cell first
      while (this.cellK < this.order.length && performance.now() < end) {
        const c = this.order[this.cellK];
        const i = this.cellI[c], j = this.cellJ[c];
        if (!this.job) {
          const cached = farmAtCellCached(i, j);
          if (cached !== undefined) {
            if (cached) this.consider(cached, f.x, f.z, R);
            this.cellK++;
            continue;
          }
          this.job = farmCellJob(i, j);
        }
        const r = this.job.next();
        if (r.done) {
          this.job = null;
          this.stats.settled++;
          if (r.value) this.consider(r.value, f.x, f.z, R);
          this.cellK++;
        } else if (farmJobWaiting()) break; // airport cells on their way from the worker: next frame
      }
    } catch (err) {
      reportError('[farms] scan / build failed', err);
      this.job = null;
      this.cellK++;
    }
    const ms = performance.now() - t0;
    this.stats.maxSliceMs = Math.max(this.stats.maxSliceMs * 0.995, ms);
    return !(this.job || this.pending.length || this.cellK < this.order.length || this.prepping());
  };

  private buildFarm(s: FarmSite): void {
    try {
      const L = layoutFarm(s, CONFIG.game.seed);
      const farm = leakWatch.track(new Farm(this, s, L), 'farms.farm');
      farm.build();
      this.farms.set(s.key, farm);
      this.list.push(farm);
      this.stats.builds++;
      const f = this.focusAbs();
      farm.dist = len2(s.ax - f.x, s.az - f.z);
      if (farm.dist < FARMS.detail) farm.setDetail(true);
      if (farm.dist < FARMS.physics) farm.setPhysics(true);
    } catch (err) {
      reportError(`[farms] build ${s.key} failed`, err);
    }
  }

  private drop(farm: Farm): void {
    try {
      farm.dispose();
    } catch (err) {
      reportError('[farms] dispose failed', err);
    }
    this.farms.delete(farm.key);
    leakWatch.released(farm);
    const k = this.list.indexOf(farm);
    if (k >= 0) this.list.splice(k, 1);
    this.marks.clear(`farm:${farm.key}`);
  }

  /** Dispose every farm (flat worlds, feature dispose). */
  clear(): void {
    for (const f of [...this.list]) this.drop(f);
    this.pending.length = 0;
    this.job = null;
  }

  private countStats(): void {
    let det = 0, ph = 0, cols = 0;
    for (const f of this.list) {
      if (f.detailed) det++;
      if (f.physics) ph++;
      cols += f.colliders;
    }
    this.stats.loaded = this.list.length;
    this.stats.detailed = det;
    this.stats.physics = ph;
    this.stats.colliders = cols;
    this.stats.instances = this.render.count;
    this.stats.triangles = Math.round(this.render.triangles);
  }

  // ─────────────────────────────── host callbacks ───────────────────────────────
  onSiloBlast(f: Farm, s: SiloRt): void {
    this.stats.silosBlown++;
    const now = performance.now();
    const o = this.ctx.origin.offset;
    if (now - this.chainT > 6000 || this.chainFarm !== f.key) {
      this.chainN = 0;
      this.chainFarm = f.key;
      // the first blast of a chain near the player: a breath of slow motion
      const p = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      const d = len2(s.ax - o.x - p.x, s.az - o.z - p.z);
      if (d < FARMS.silo.slowRange && this.slowT <= 0) {
        this.ctx.game.holdTimeScale('farms', FARMS.silo.slow);
        this.slowT = FARMS.silo.slowS;
      }
    }
    this.chainN++;
    this.chainT = now;
    if (this.chainN === 2) this.stats.chains++;
    if (this.chainN >= 2) this.ctx.events.emit('toast', { text: `🌾💥 SILO CHAIN ×${this.chainN} · ${f.site.name}`, ms: 2200 });
    this.marks.set(`farm:${f.key}`, 'chain', f.site.ax, f.site.az, 120, `${f.site.name} · 🏭 ${f.stats.silosBlown}/${f.silos.length}`);
    this.evPos.set(s.ax - o.x, f.gy + 20, s.az - o.z);
    this.ctx.events.emit('farms.silo', { farm: f.key, silo: s.k, position: this.evPos, chain: this.chainN });
  }

  /**
   * The embers of a blown silo come down on the field around it: fires in a ring where the crops burn (field fuel:
   * wheat / fallow most, ploughed never), plus D01 'fire' pulses that light bales, trees and animals. D05's
   * `ctx.fire.ignite` when it exists, else pooled fuel fires.
   */
  fieldRing(x: number, z: number, y: number): void {
    const R = FARMS.ring;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const fire = (ctx as unknown as { fire?: FireLike }).fire;
    const n = Math.max(3, Math.round(R.fires * (ctx.quality.level === 'low' ? 0.5 : 1)));
    const a0 = Math.random() * Math.PI * 2;
    let lit = 0;
    for (let k = 0; k < n; k++) {
      const a = a0 + (k / n) * Math.PI * 2 + (Math.random() - 0.5) * 0.3;
      const r = R.radius[0] + (R.radius[1] - R.radius[0]) * Math.random();
      const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
      let fuel = fieldFuelAt(px + o.x, pz + o.z);
      if (fuel < 0) fuel = 0.45; // meadow / pasture outside the patchwork
      if (fuel < 0.12) continue;
      let gy = y;
      try {
        gy = ctx.terrain?.heightAt(px, pz) ?? y;
      } catch {
        /* keep the yard level */
      }
      if (ctx.terrain?.waterAt?.(px, pz) != null) continue;
      const p = this.ringPos.set(px, gy, pz);
      try {
        if (fire?.ignite) fire.ignite(p, 6 + 6 * fuel, fuel);
        else ctx.fx.fuelFire?.({ position: p, size: R.size * (0.55 + 0.6 * fuel), duration: R.seconds * (0.5 + 0.7 * fuel), onWater: false });
        ctx.damage?.schedule({ position: new THREE.Vector3(px, gy + 0.6, pz), radius: 7, impulse: 0, damage: 60 * fuel, kind: 'fire', source: 'farms.fieldFire' }, 0.3 + Math.random());
        this.bales.igniteNear(p, 9);
      } catch {
        /* fx */
      }
      lit++;
    }
    if (lit) this.marks.ring('fire', x + o.x, z + o.z, R.radius[1] + 10, '🔥 field fire');
  }

  // ─────────────────────────────── API ───────────────────────────────
  /** Loaded farms nearest first (with their distance to the focus). */
  nearest(): Farm[] {
    const f = this.focusAbs();
    for (const farm of this.list) farm.dist = len2(farm.site.ax - f.x, farm.site.az - f.z);
    return [...this.list].sort((a, b) => a.dist - b.dist);
  }

  /** Known sites (loaded or settled), nearest first. */
  knownNearest(limit = 12): { site: FarmSite; dist: number }[] {
    const f = this.focusAbs();
    const out: { site: FarmSite; dist: number }[] = [];
    for (const s of this.known.values()) out.push({ site: s, dist: len2(s.ax - f.x, s.az - f.z) });
    out.sort((a, b) => a.dist - b.dist);
    return out.slice(0, limit);
  }

  /** Restore every loaded farm (or one). */
  restore(farm?: Farm): number {
    const list = farm ? [farm] : this.list;
    for (const f of list) {
      f.restore();
      this.marks.clear(`farm:${f.key}`);
    }
    if (!farm) this.glows.clearEmbers();
    return list.length;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('farms');
    this.task = null;
    this.clear();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('farms', null);
    this.marks.clearAll();
    this.fences.dispose();
    this.bales.dispose();
    this.glows.dispose();
    this.render.dispose();
  }
}
