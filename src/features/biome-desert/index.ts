/**
 * B05 · Red desert & canyons (ring 1): the live module of the desert biome (src/terrain/biomes/defs/b05-desert.ts;
 * pure sites in src/terrain/gen/desertSites.ts, arches + Arch Gauntlets in src/terrain/overlays).
 *  - OPEN-PIT MINES (mine.ts): crusher, conveyor, explosives store, haul trucks on the spiral ramp; a blast line rips
 *    along one bench every 5 game minutes (12 staged F01 blasts); shoot the store and the whole bench goes + an E05
 *    rock slide onto the pit floor.
 *  - SALT HIGHWAY (saltstop.ts): road lines across the white basin, the S07 gas station + diner + motel with a buzzing
 *    neon sign halfway (a tanker into the pumps walks the fire through all of it).
 *  - HABOOB (haboob.ts): a 1.2 km wall of dust rolling in at 20 m/s; inside, the sky goes ochre and you see 80 m.
 *  - TUMBLEWEEDS (tumbleweed.ts), HAWKS circling overhead, HOODOOS collapsing into 3 blocks (scatter interceptor),
 *    the ARCH GAUNTLET run (gauntlet.ts: thread 3–5 arches in one canyon reach, timed, best kept).
 * Commands: desert, canyon, gauntlet, mine, haboob, salt, tumbleweeds · places: Canyon · Arch Gauntlet, Open-pit mine,
 * Salt basin, Meteor crater · Codex B05 · God → World → Desert.
 */
import * as THREE from 'three';
import { genFromInfo, newGen, newInfo, sampleTerrain } from '../../terrain/gen/height';
import { desertRef } from '../../terrain/biomes/defs/b05-desert'; // after height.ts (registry → defs first)
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { DESERT_SITES, basinStop as basinStopPos, basinsNear, cratersNear, minesNear, type CraterSite, type MineSite, type SaltBasin } from '../../terrain/gen/desertSites';
import { gauntletsNear, type Gauntlet } from '../../terrain/overlays/sites';
import { HOODOO } from '../../terrain/models/desertDims';
import type { ScatterBreak } from '../../terrain/Scatter';
import '../../terrain/api';
import '../../world/env/api';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CFG } from './config';
import { GauntletRun } from './gauntlet';
import { GeoKit } from './geo';
import { Haboob } from './haboob';
import { MineRt, mineGround } from './mine';
import { SaltRoad, SaltStop, basinName, mirageMaterial, neonMaterial } from './saltstop';
import { Tumbleweeds } from './tumbleweed';
import { DesertWind } from './sound';
import { GhostTown, ghostLampMaterial, ghostTownOf } from './ghosttown';
import { SaltNav } from './saltnav';

const NAME = 'desert';
const MIX = newBiomeMix();
const INFO = newInfo();
const GEN = newGen();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _h = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
let desertIdx = -2;

/** The desert dominates at an ABSOLUTE point (≥ ~0.8 of the mix). */
function desertAt(ax: number, az: number): boolean {
  if (desertIdx === -2) desertIdx = biomeIndexOf('desert');
  if (desertIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === desertIdx && m.t + m.u < 0.2;
}
const SITE_OK = new Map<string, boolean>();
function siteOk(kind: string, id: string, ax: number, az: number): boolean {
  const k = `${kind}:${id}`;
  let v = SITE_OK.get(k);
  if (v === undefined) {
    if (SITE_OK.size > 4000) SITE_OK.clear();
    v = desertAt(ax, az);
    SITE_OK.set(k, v);
  }
  return v;
}

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

class Desert implements FeatureSystem {
  readonly name = NAME;
  readonly mines = new Map<string, MineRt>();
  readonly roads = new Map<string, SaltRoad>();
  readonly stops = new Map<string, SaltStop>();
  /** B05-b ghost towns on the salt highways (key = basin id). */
  readonly towns = new Map<string, GhostTown>();
  readonly tumble: Tumbleweeds;
  readonly haboob: Haboob;
  readonly run: GauntletRun;
  readonly wind: DesertWind;
  /** B05-c: the salt highways as nav-graph edges between their spur gates */
  readonly saltNav: SaltNav;
  near = false;
  here01 = 0;
  private nearT = 0;
  private scanT = 0;
  private blastT = CFG.mine.every * 0.5;
  private haboobT = CFG.haboob.every;
  private sandT = 0;
  private task: { done: boolean; cancelled: boolean } | null = null;
  private offs: (() => void)[] = [];
  private hidden = false;
  private slowT = 0;
  private windFed = false;
  save: FeatureSave<{ gauntletBest: number; blasts: number }> | null = null;
  /** The anchor of the places menu (nearest desert) and the background gauntlet search there. */
  anchor: { x: number; z: number; t: number } | null = null;
  private anchorAt = { x: 0, z: 0 };
  gauntletShow: Gauntlet | null = null;
  private gJob: Generator<void, void, void> | null = null;
  private hawks: THREE.InstancedMesh | null = null;
  private hawkC = { x: NaN, z: NaN, y: 0 };
  hoodoos = 0;
  lastBlast = '';

  constructor(private ctx: GameContext) {
    this.tumble = new Tumbleweeds(ctx);
    this.haboob = new Haboob(ctx);
    this.wind = new DesertWind(ctx);
    this.saltNav = new SaltNav(ctx);
    this.run = new GauntletRun(
      ctx,
      () => this.save?.data.gauntletBest ?? 0,
      (s) => this.save?.update((d) => void (d.gauntletBest = Math.round(s * 10) / 10)),
    );
  }

  init(): void {
    try {
      this.save = this.ctx.save.feature(NAME, { gauntletBest: 0, blasts: 0 });
    } catch {
      this.save = null;
    }
    this.tumble.build();
    this.haboob.build();
    this.buildHawks();
    // hoodoos collapse in 3 blocks (the scatter hands them over)
    this.ctx.terrain?.scatterIntercept?.('desert.hoodoo', (b) => this.hoodoo(b));
    this.offs.push(
      this.ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        for (const [k, m] of this.mines) {
          if (!m.damaged) continue;
          m.dispose();
          this.mines.delete(k);
        }
        for (const [k, s] of this.stops) {
          if (!s.damaged) continue;
          s.dispose();
          this.stops.delete(k);
        }
        for (const [k, t] of this.towns) {
          if (!t.damaged) continue;
          t.dispose();
          this.towns.delete(k);
        }
        this.scanT = 0;
      }),
    );
  }

  warmup(): void {
    const ctx = this.ctx;
    const vc = libMaterial('vc.flat', ctx);
    const items: Parameters<typeof warmMaterials>[1] = [
      { material: vc, instanced: 'color', shadow: true },
      { material: vc, instanced: true, shadow: true },
      { material: neonMaterial() },
      { material: mirageMaterial() },
      { material: ghostLampMaterial() },
    ];
    const hm = this.haboob.material;
    if (hm) items.push({ material: hm });
    warmMaterials(ctx, items);
  }

  private readonly hereOut = { x: 0, y: 0, z: 0 };
  /** Focus (ABSOLUTE x/z, LOCAL y): the controllable, else the camera. REUSED object. */
  here(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.hereOut.x = f.x + this.ctx.origin.offset.x;
    this.hereOut.y = f.y;
    this.hereOut.z = f.z + this.ctx.origin.offset.z;
    return this.hereOut;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const susp = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      if (susp) this.dropAll();
    }
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = CFG.on && !susp && (ctx.terrain?.biomeWeightNear?.('desert', CFG.reach) ?? 0) > 0;
      this.here01 = this.near ? (ctx.terrain?.biomeWeightNear?.('desert', 150) ?? 0) : 0;
    }
    const f = this.here();
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1.5;
      this.scan(f.x, f.z);
    }
    if (this.building() || this.gJob) this.ensureTask();
    for (const m of this.mines.values()) m.update(dt, f.x, f.z);
    for (const s of this.stops.values()) s.update(dt);
    for (const t of this.towns.values()) if (t.built) t.update(dt);
    for (const r of this.roads.values()) r.update();
    // the 5-minute blast lines of the nearest built mine
    this.blastT -= dt;
    if (this.blastT <= 0) {
      this.blastT = Math.max(20, CFG.mine.every);
      const m = this.nearestBuilt(f.x, f.z);
      if (m && m.dist < CFG.mine.view) {
        this.lastBlast = m.blastLine();
        if (m.dist < 3000) ctx.events.emit('toast', { text: '💥 Mine blast: the bench line goes', ms: 2000 });
        this.save?.update((d) => void d.blasts++);
      }
    }
    // the haboob: G10's sandstorm weather (when it exists) or now and then on desert afternoons
    if (!this.haboob.active && this.near && !susp) {
      const kind = (ctx.env.weather as { kind?: string } | undefined)?.kind;
      this.sandT -= dt;
      if (kind === 'sandstorm' && this.here01 > 0.5 && this.sandT <= 0) {
        this.sandT = 240;
        this.haboob.start(CFG.haboob.start);
      }
      this.haboobT -= dt;
      if (this.haboobT <= 0) {
        this.haboobT = Math.max(60, CFG.haboob.every);
        const night = ctx.env.nightFactor ?? 0;
        if (this.here01 > 0.6 && night < 0.3 && Math.random() < CFG.haboob.chance) this.haboob.start(CFG.haboob.start);
      }
    }
    this.haboob.update(dt, this.tumble.gust);
    // B05-b: the wind's voice (haboob roar, sand hiss, howl; the sandstorm weather anywhere)
    const ws = ctx.env.weather as { dust?: number; windSpeed?: number; gust?: number } | undefined;
    const dust = susp ? 0 : (ws?.dust ?? 0);
    const gst = Math.min(1, (ws?.gust ?? 0) / Math.max(4, ws?.windSpeed ?? 4));
    this.wind.update(ctx.engine.realDt, this.haboob.wall, this.haboob.inside, dust, gst);
    this.windFed = true;
    this.tumble.update(dt, this.near && !susp && this.here01 > 0.5);
    this.updateHawks(dt);
  }

  uiUpdate(realDt: number): void {
    // the world is not simulating (pause, garage): the wind fades out instead of hissing on
    if (!this.windFed) this.wind.update(realDt, 0, 0, 0, 0);
    this.windFed = false;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('desert', null);
    }
    if (this.hidden || this.ctx.game.state !== 'driving') return;
    const f = this.here();
    this.run.update(realDt, f.x, f.y, f.z, this.near);
  }

  // ─────────────────────────────── sites near the focus ───────────────────────────────

  private scan(fx: number, fz: number): void {
    if (this.hidden) return;
    const seed = CONFIG.game.seed;
    this.saltNav.refresh(fx, fz, CFG.on);
    // mines within view (desert-dominant centres only)
    if (this.near) {
      for (const M of minesNear(fx, fz, CFG.mine.view + 400, seed)) {
        if (this.mines.has(M.id) || !siteOk('mine', M.id, M.cx, M.cz)) continue;
        this.addMine(M);
      }
    }
    for (const [k, m] of this.mines) {
      m.dist = len2(m.site.cx - fx, m.site.cz - fz);
      if (m.dist > CFG.mine.drop || !this.near) {
        m.dispose();
        this.mines.delete(k);
      }
    }
    // salt basins: the road lines (within view of the road segment) and the stop
    const C = CFG.salt;
    const seen = new Set<string>();
    if (this.near) {
      for (const B of basinsNear(fx, fz, C.view + DESERT_SITES.basin.aMax, seed)) {
        if (!siteOk('basin', B.id, B.cx, B.cz)) continue;
        const d = segDist(fx, fz, B);
        if (d > C.view) continue;
        seen.add(B.id);
        if (!this.roads.has(B.id)) this.roads.set(B.id, new SaltRoad(this.ctx, B));
        const st = this.stops.get(B.id);
        const sd = st ? len2(st.ax - fx, st.az - fz) : stopDist(B, fx, fz);
        if (!st && sd < C.stop) this.stops.set(B.id, new SaltStop(this.ctx, B));
        else if (st && sd > C.stopDrop) {
          st.dispose();
          this.stops.delete(B.id);
        }
        // B05-b: the ghost town on the road (built sliced through the desert's task)
        const gs = ghostTownOf(B, seed);
        if (gs) {
          const t = this.towns.get(B.id);
          const td = len2(gs.ax - fx, gs.az - fz);
          if (t) t.dist = td;
          if (!t && td < CFG.ghost.view) this.addTown(B);
          else if (t && td > CFG.ghost.drop) {
            t.dispose();
            this.towns.delete(B.id);
          }
        }
      }
    }
    for (const [k, r] of this.roads) {
      if (seen.has(k)) continue;
      r.dispose();
      this.roads.delete(k);
    }
    for (const [k, s] of this.stops) {
      if (seen.has(k)) continue;
      s.dispose();
      this.stops.delete(k);
    }
    for (const [k, t] of this.towns) {
      if (seen.has(k)) continue;
      t.dispose();
      this.towns.delete(k);
    }
  }

  /** The ghost town of a basin (created now, built sliced; `flush()` it for a command). */
  addTown(B: SaltBasin): GhostTown | null {
    let t = this.towns.get(B.id);
    if (t) return t;
    const gs = ghostTownOf(B, CONFIG.game.seed);
    if (!gs) return null;
    t = new GhostTown(this.ctx, B, gs, (text, abs, slow) => this.townMoment(text, abs, slow));
    const f = this.here();
    t.dist = len2(gs.ax - f.x, gs.az - f.z);
    this.towns.set(B.id, t);
    this.ensureTask();
    return t;
  }

  private townMoment(text: string, abs: { x: number; z: number }, slow: boolean): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    if (len2(cam.x + o.x - abs.x, cam.z + o.z - abs.z) > 1500) return;
    if (slow) {
      this.ctx.game.holdTimeScale('desert', CFG.mine.slowMo);
      this.slowT = CFG.mine.slowMoS;
    }
    this.ctx.events.emit('toast', { text, ms: 2400 });
  }

  /** The nearest basin with a ghost town on flat floor (ABSOLUTE search like pickBasin). */
  pickGhost(): { B: SaltBasin; ax: number; az: number; name: string } | null {
    const f = this.here();
    for (const p of [f, this.desertAnchor()]) {
      if (!p) continue;
      for (const B of basinsNear(p.x, p.z, 60000, CONFIG.game.seed)) {
        if (!siteOk('basin', B.id, B.cx, B.cz)) continue;
        const g = ghostTownOf(B, CONFIG.game.seed);
        if (!g) continue;
        if (Math.abs(sampleTerrain(g.ax, g.az, INFO) - B.floorY) > 0.6) continue;
        return { B, ax: g.ax, az: g.az, name: g.name };
      }
    }
    return null;
  }

  addMine(M: MineSite): MineRt {
    let m = this.mines.get(M.id);
    if (m) return m;
    m = new MineRt(this.ctx, M, this.ctx.quality.level === 'low', (kind, abs) => this.moment(kind, abs));
    const f = this.here();
    m.dist = len2(M.cx - f.x, M.cz - f.z);
    this.mines.set(M.id, m);
    this.ensureTask();
    return m;
  }

  nearestBuilt(x: number, z: number): MineRt | null {
    let best: MineRt | null = null;
    for (const m of this.mines.values()) {
      if (!m.built) continue;
      const d = len2(m.site.cx - x, m.site.cz - z);
      if (!best || d < len2(best.site.cx - x, best.site.cz - z)) best = m;
    }
    return best;
  }

  private building(): boolean {
    for (const m of this.mines.values()) if (!m.built && !m.failed) return true;
    for (const t of this.towns.values()) if (t.ok && !t.built && !t.failed) return true;
    return false;
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue(NAME, this.step);
  }

  private readonly step = (): boolean => {
    const covered = this.ctx.tasks.covered();
    const end = performance.now() + Math.max(0.5, covered ? CONFIG.perf.taskBudgetFadeMs : CONFIG.perf.taskBudgetMs);
    try {
      let best: MineRt | null = null;
      for (const m of this.mines.values()) if (!m.built && !m.failed && (!best || m.dist < best.dist)) best = m;
      while (best && performance.now() < end) if (best.step()) break;
      // B05-b: ghost towns, nearest first (one building per slice)
      let tb: GhostTown | null = null;
      for (const t of this.towns.values()) if (t.ok && !t.built && !t.failed && (!tb || t.dist < tb.dist)) tb = t;
      while (tb && performance.now() < end) if (tb.step()) break;
      while (this.gJob && performance.now() < end) {
        if (this.gJob.next().done) this.gJob = null;
      }
    } catch (err) {
      reportError('[desert] job', err);
      this.gJob = null;
    }
    return !(this.building() || this.gJob);
  };

  private dropAll(): void {
    for (const m of this.mines.values()) m.dispose();
    this.mines.clear();
    for (const r of this.roads.values()) r.dispose();
    this.roads.clear();
    for (const s of this.stops.values()) s.dispose();
    this.stops.clear();
    for (const t of this.towns.values()) t.dispose();
    this.towns.clear();
    this.tumble.clear();
    this.haboob.stop();
    this.saltNav.refresh(0, 0, false);
  }

  /** Slow-mo + a toast for the big moments within 2 km of the camera. */
  private moment(kind: 'bench' | 'crusher', abs: { x: number; z: number }): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    if (len2(cam.x + o.x - abs.x, cam.z + o.z - abs.z) > 2000) return;
    this.ctx.game.holdTimeScale('desert', CFG.mine.slowMo);
    this.slowT = CFG.mine.slowMoS;
    this.ctx.events.emit('toast', { text: kind === 'bench' ? '💥 The explosives store goes up — and takes the whole bench!' : '🏗️ The crusher tower comes down', ms: 2600 });
  }

  // ─────────────────────────────── hoodoos ───────────────────────────────

  /** A hoodoo breaks: three stacked blocks (pedestal, column, caprock) tumble apart, dust + a rubble skirt. */
  private hoodoo(b: ScatterBreak): boolean {
    const ctx = this.ctx;
    const D = ctx.damage;
    if (!D) return false;
    try {
      const s = b.scale;
      const sy = b.sy || 1;
      const k = b.kind === 'impact' ? Math.min(1.5, b.energy / 30) : 1 - Math.min(1, b.d / Math.max(1, b.R)) * 0.6;
      for (let i = 0; i < 3; i++) {
        const [y0, y1, r] = HOODOO.blocks[i];
        const h = (y1 - y0) * s * sy;
        _p.set(b.x, b.y + (y0 + (y1 - y0) / 2) * s * sy, b.z);
        _q.setFromEuler(_e.set((Math.random() - 0.5) * 0.2, b.yaw, (Math.random() - 0.5) * 0.2));
        _h.set(r * s * 0.75, h / 2, r * s * 0.75);
        // higher blocks get more of the push (they topple outward), a little spin
        _v.set(b.pushX * (2 + i * 3) * k, 0.5 + i * 0.8, b.pushZ * (2 + i * 3) * k);
        _w.set((Math.random() - 0.5) * 0.8, (Math.random() - 0.5) * 0.4, (Math.random() - 0.5) * 0.8).multiplyScalar(1 + i);
        D.debris.spawn({ position: _p, quaternion: _q, half: _h, shape: i === 2 ? 'box' : 'cylinder', look: 'stone', color: HOODOO.colors[i], velocity: _v, angular: _w, life: 28, collide: 'full', settle: 'rubble' });
      }
      _p.set(b.x, b.y + 4 * s, b.z);
      ctx.fx.dust(_p, 2.6 * Math.min(2, s), 0xd9a07a);
      D.debris.burst(_p, { count: 10, size: 0.8 * s, look: 'stone', color: 0xc8693c, velocity: _v.set(b.pushX * 3, 4, b.pushZ * 3), speed: 8 });
      D.rubble.addPile({ center: _p.set(b.x, b.y, b.z), halfX: 3 * s, halfZ: 3 * s, height: 1.4 * s, look: 'stone', color: 0xd9a07a });
      this.hoodoos++;
      return true;
    } catch (err) {
      reportError('[desert] hoodoo', err);
      return false;
    }
  }

  // ─────────────────────────────── hawks ───────────────────────────────

  private buildHawks(): void {
    const k = new GeoKit();
    k.box(0, 0, 0, 0.22, 0.2, 0.9, 0x4a3426);
    k.box(0.75, 0.08, -0.05, 1.3, 0.04, 0.42, 0x5a4030, 0, 0, 0.16);
    k.box(-0.75, 0.08, -0.05, 1.3, 0.04, 0.42, 0x5a4030, 0, 0, -0.16);
    k.box(0, 0.02, -0.6, 0.45, 0.03, 0.4, 0x6a4a34);
    const n = Math.max(1, Math.min(6, CFG.hawks.count | 0));
    const m = new THREE.InstancedMesh(k.build(), libMaterial('vc.flat', this.ctx), n);
    m.name = 'desert.hawks';
    m.userData.owner = 'desert';
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.visible = false;
    this.ctx.engine.scene.add(m);
    this.hawks = m;
  }

  private updateHawks(dt: number): void {
    const m = this.hawks;
    if (!m) return;
    const ctx = this.ctx;
    const night = ctx.env.nightFactor ?? 0;
    const cam = ctx.engine.camera.position;
    const on = this.near && this.here01 > 0.5 && night < 0.5 && !this.haboob.active;
    m.visible = on;
    if (!on) {
      this.hawkC.x = NaN;
      return;
    }
    const o = ctx.origin.offset;
    const ax = cam.x + o.x;
    const az = cam.z + o.z;
    const C = this.hawkC;
    // a thermal 250–500 m away, re-anchored when you leave it behind
    if (!(Math.abs(ax - C.x) < 1500 && Math.abs(az - C.z) < 1500)) {
      const a = Math.random() * Math.PI * 2;
      C.x = ax + Math.cos(a) * 350;
      C.z = az + Math.sin(a) * 350;
      C.y = sampleTerrain(C.x, C.z, INFO);
    }
    const n = ctx.quality.level === 'low' ? Math.max(1, CFG.hawks.low | 0) : m.count;
    const t = GLOBAL_UNIFORMS.uTime.value;
    void dt;
    for (let i = 0; i < m.count; i++) {
      if (i >= n) {
        _m.makeScale(0, 0, 0);
        m.setMatrixAt(i, _m);
        continue;
      }
      const R = 90 + i * 45;
      const w = (0.16 - i * 0.025) * (i % 2 ? -1 : 1);
      const a = t * w + i * 2.1;
      const x = C.x + Math.cos(a) * R;
      const z = C.z + Math.sin(a) * R;
      const y = C.y + 160 + i * 55 + Math.sin(t * 0.3 + i) * 12;
      // heading along the circle, banked into it, a slow wing flex
      const yaw = Math.atan2(-Math.sin(a) * Math.sign(w), Math.cos(a) * Math.sign(w));
      _q.setFromEuler(_e.set(0, yaw, -0.4 * Math.sign(w), 'YXZ'));
      _s.set(1.6, 1 + 0.15 * Math.sin(t * 2.2 + i), 1.6);
      _m.compose(_p.set(x - o.x, y, z - o.z), _q, _s);
      m.setMatrixAt(i, _m);
    }
    m.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── finding things ───────────────────────────────

  /** The nearest desert (ABSOLUTE): you when you are in it, else the desert's nearest site (cached per 20 km). */
  desertAnchor(): { x: number; z: number } | null {
    const f = this.here();
    if ((this.ctx.terrain?.biomeWeightNear?.('desert', 3000) ?? 0) > 0.3) return { x: f.x, z: f.z };
    const A = this.anchor;
    // cached while you stay within 20 km of where it was asked (Terrain caches findBiome itself too)
    if (A && len2(A.t === 1 ? f.x - this.anchorAt.x : 0, A.t === 1 ? f.z - this.anchorAt.z : 0) < 20000) return { x: A.x, z: A.z };
    const b = this.ctx.terrain?.findBiome?.('desert', f.x, f.z) ?? null;
    if (!b) return null;
    this.anchor = { x: b.ax, z: b.az, t: 1 };
    this.anchorAt.x = f.x;
    this.anchorAt.z = f.z;
    return { x: b.ax, z: b.az };
  }

  /** A mine for a command: the nearest built, else the nearest valid site within 40 km of the desert anchor. */
  pickMine(): MineSite | null {
    const f = this.here();
    const b = this.nearestBuilt(f.x, f.z);
    if (b && b.dist < 8000) return b.site;
    for (const p of [f, this.desertAnchor()]) {
      if (!p) continue;
      for (const M of minesNear(p.x, p.z, 40000, CONFIG.game.seed)) if (siteOk('mine', M.id, M.cx, M.cz)) return M;
    }
    return null;
  }

  pickBasin(): SaltBasin | null {
    const f = this.here();
    for (const p of [f, this.desertAnchor()]) {
      if (!p) continue;
      for (const B of basinsNear(p.x, p.z, 60000, CONFIG.game.seed)) if (siteOk('basin', B.id, B.cx, B.cz)) return B;
    }
    return null;
  }

  pickCrater(): CraterSite | null {
    const f = this.here();
    for (const p of [f, this.desertAnchor()]) {
      if (!p) continue;
      for (const C of cratersNear(p.x, p.z, 72000, CONFIG.game.seed)) if (siteOk('crater', C.id, C.cx, C.cz)) return C;
    }
    return null;
  }

  /** The nearest Arch Gauntlet (computes cells: ≤ ~80 ms on a command far from the desert). */
  pickGauntlet(): Gauntlet | null {
    const f = this.here();
    const near = gauntletsNear(f.x, f.z, 9000);
    if (near[0]) return near[0];
    if (this.gauntletShow) return this.gauntletShow;
    const a = this.desertAnchor();
    if (!a) return null;
    const g = gauntletsNear(a.x, a.z, 15000)[0] ?? gauntletsNear(a.x, a.z, 26000)[0] ?? null;
    if (g) this.gauntletShow = g;
    return g;
  }

  /** Background search for the places menu (once per anchor). */
  wantGauntlet(): void {
    if (this.gJob || this.gauntletShow) return;
    const self = this;
    this.gJob = (function* (): Generator<void, void, void> {
      const a = self.desertAnchor();
      if (!a) return;
      const C = 9000;
      const cells: [number, number, number][] = [];
      for (let j = Math.floor((a.z - 15000) / C); j <= Math.floor((a.z + 15000) / C); j++) for (let i = Math.floor((a.x - 15000) / C); i <= Math.floor((a.x + 15000) / C); i++) cells.push([i, j, len2((i + 0.5) * C - a.x, (j + 0.5) * C - a.z)]);
      cells.sort((p, q) => p[2] - q[2]);
      for (const c of cells) {
        yield;
        const g = gauntletsNear((c[0] + 0.5) * C, (c[1] + 0.5) * C, C * 0.75)[0];
        if (g) {
          self.gauntletShow = g;
          return;
        }
      }
    })();
    this.ensureTask();
  }

  /** The deepest canyon floor within `r` m of an ABSOLUTE point (desert depth below the table land). */
  deepestCanyon(ax: number, az: number, r: number): { x: number; z: number; depth: number; heading: number } | null {
    const g = GEN;
    const score = (x: number, z: number) => {
      const h = sampleTerrain(x, z, INFO);
      genFromInfo(g, x, z, INFO, g.seed);
      return desertRef(g) - h;
    };
    let best = -1e9;
    let bx = ax;
    let bz = az;
    const step = Math.max(150, r / 22);
    for (let z = az - r; z <= az + r; z += step) {
      for (let x = ax - r; x <= ax + r; x += step) {
        const s = score(x, z);
        if (s > best) {
          best = s;
          bx = x;
          bz = z;
        }
      }
    }
    if (best < 200) return null;
    const cx = bx;
    const cz = bz;
    for (let z = cz - step; z <= cz + step; z += step / 6) {
      for (let x = cx - step; x <= cx + step; x += step / 6) {
        const s = score(x, z);
        if (s > best) {
          best = s;
          bx = x;
          bz = z;
        }
      }
    }
    // along the canyon: the direction whose ground stays lowest for 2 steps
    let lo = Infinity;
    let yaw = 0;
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      const sx = Math.sin(a);
      const sz = Math.cos(a);
      const v = sampleTerrain(bx + sx * 300, bz + sz * 300, INFO) + sampleTerrain(bx + sx * 600, bz + sz * 600, INFO);
      if (v < lo) {
        lo = v;
        yaw = a;
      }
    }
    return { x: bx, z: bz, depth: best, heading: headingOf(Math.sin(yaw), Math.cos(yaw)) };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.ctx.tasks.cancel(NAME);
    this.dropAll();
    this.ctx.terrain?.scatterIntercept?.('desert.hoodoo', null);
    this.tumble.dispose();
    this.haboob.dispose();
    this.wind.dispose();
    this.run.dispose();
    this.saltNav.dispose();
    if (this.hawks) {
      this.hawks.removeFromParent();
      this.hawks.geometry.dispose();
      this.hawks.dispose();
      this.hawks = null;
    }
    if (this.slowT > 0) this.ctx.game.holdTimeScale('desert', null);
  }
}

/** Distance from a point to a basin's road segment (ABSOLUTE). */
/** Length (m) of a nav route polyline. */
function routeLen(r: readonly THREE.Vector3[]): number {
  let L = 0;
  for (let i = 1; i < r.length; i++) L += r[i].distanceTo(r[i - 1]);
  return L;
}
function segDist(x: number, z: number, B: SaltBasin): number {
  const L = B.a * 0.7;
  const dx = x - B.cx;
  const dz = z - B.cz;
  const u = Math.max(-L, Math.min(L, dx * B.ux + dz * B.uz));
  return len2(dx - B.ux * u, dz - B.uz * u);
}
function stopDist(B: SaltBasin, x: number, z: number): number {
  const s = basinStopPos(B);
  return len2(s.x - x, s.z - z);
}

let sys: Desert | null = null;
let ctxRef: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['B05'],
  slot: 'postVehicle',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new Desert(ctx));
  },
});

// ─────────────────────────────── commands ───────────────────────────────

/** Viper at `agl` m over an ABSOLUTE point, heading `h`, flying `speed` m/s. */
function viperAt(ctx: GameContext, x: number, z: number, agl: number, h: number, speed: number): string {
  if (ctx.control?.active?.mode !== 'plane') ctx.commands.exec('become viper');
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${agl} heading ${Math.round(h)} speed ${speed}`);
}

function groundAt(ctx: GameContext, id: string, name: string, icon: string, x: number, z: number, heading: number, then?: () => void): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off';
  return tp.go(
    { id, name, icon, ax: x, az: z, heading },
    {
      alt: 'ground',
      heading,
      exact: true,
      beforeReveal: () => {
        try {
          then?.();
        } catch (err) {
          reportError('[desert] arrival', err);
        }
      },
    },
  );
}

registerAgentCommand(
  'desert',
  (_args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.('desert', 3000) ?? 0;
    const M = S.pickMine();
    const B = S.pickBasin();
    const C = S.pickCrater();
    const m = M ? S.mines.get(M.id) : null;
    const g = S.run.g;
    const best = S.save?.data.gauntletBest ?? 0;
    const tc = m?.truckCount();
    return [
      `🏜️ desert weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go desert)'} · mines built ${S.mines.size} · salt roads ${S.roads.size} · stops ${S.stops.size}`,
      M ? `mine ${km(len2(M.cx - p.x, M.cz - p.z))} ${compass(M.cx - p.x, M.cz - p.z)} · 1.4 km, 7 benches, 301 m deep${m?.built ? ` · built: ${tc?.alive}/${tc?.total} trucks, ${m.blasts} blasts${m.storeGone ? ', store BLOWN' : ''}${m.crusherGone ? ', crusher DOWN' : ''}` : ''}` : 'no mine known (biome go desert)',
      B ? `salt basin "${basinName(B)}" ${km(len2(B.cx - p.x, B.cz - p.z))} ${compass(B.cx - p.x, B.cz - p.z)} · ${km(B.a * 2)} × ${km(B.b * 2)}, a ${km(B.a * 1.4)} straight road` : 'no salt basin known',
      C ? `meteor crater ${km(len2(C.cx - p.x, C.cz - p.z))} ${compass(C.cx - p.x, C.cz - p.z)} · ${km(C.R * 2)} across, ${Math.round(C.depth)} m deep` : '',
      g ? `Arch Gauntlet nearby: ${g.arches.length} arches · run ${S.run.progress?.threaded ?? 0}/${g.arches.length} · best ${best ? best.toFixed(1) + ' s' : '—'}` : `Arch Gauntlet best ${best ? best.toFixed(1) + ' s' : '—'} (gauntlet fly)`,
      `haboob: ${S.haboob.active ? `rolling, ${Math.round(S.haboob.inside * 100)} % inside` : 'none'} · tumbleweeds ${S.tumble.live} · hoodoos felled ${S.hoodoos}`,
      `ghost towns built ${S.towns.size} · ghosttown go | wreck`,
      'commands: canyon go · gauntlet fly · mine [go|blast|store] · haboob · salt [go|fly] · ghosttown [go|wreck] · tumbleweeds [n]',
    ]
      .filter(Boolean)
      .join('\n');
  },
  'desert · the B05 status: desert weight here, the nearest open-pit mine (trucks, blasts, store), salt basin and its highway, meteor crater, the Arch Gauntlet run and your best time, haboob, tumbleweeds',
  { feature: NAME },
);

registerAgentCommand(
  'canyon',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const p = S.here();
    const inDesert = (ctx.terrain?.biomeWeightNear?.('desert', 3000) ?? 0) > 0.3;
    let spot = inDesert ? S.deepestCanyon(p.x, p.z, 5000) : null;
    if (!spot) {
      const r = ctx.features.relief?.canyon();
      if (r) spot = { x: r.ax, z: r.az, depth: r.depth, heading: headingOf(Math.sin(r.yaw), Math.cos(r.yaw)) };
    }
    if (!spot) {
      const a = S.desertAnchor();
      if (a) spot = S.deepestCanyon(a.x, a.z, 8000);
    }
    if (!spot) return 'error: no desert canyon found (the red desert is ring 1, east: biome go desert first)';
    if (sub === 'info') return `🏜️ deepest canyon floor near you: ${Math.round(spot.depth)} m below the table land · ${km(len2(spot.x - p.x, spot.z - p.z))} ${compass(spot.x - p.x, spot.z - p.z)} · runs ${spot.heading}° · canyon go = a Viper 40 m over its floor`;
    if (sub === 'drive' || sub === 'car') {
      const r = groundAt(ctx, 'desert.canyonfloor', 'Canyon floor', '🏜️', spot.x, spot.z, spot.heading);
      return r.startsWith('error') ? r : `🏜️ on the canyon floor, ${Math.round(spot.depth)} m below the rims, facing along it (${spot.heading}°)`;
    }
    const agl = Math.max(15, Math.min(400, Number(args[1]) || 40));
    const r = viperAt(ctx, spot.x, spot.z, agl, spot.heading, 150);
    return `${r}\n🏜️ a Viper ${agl} m over the deepest canyon floor near you (${Math.round(spot.depth)} m deep), flying along it at ${spot.heading}° · walls on both sides · gauntlet fly = the arch slalom`;
  },
  'canyon [go [agl]|drive|info] · the deepest desert canyon floor near you (or near the red desert): go = a Viper 40 m over the floor flying along it (1 km walls both sides) · drive = a car on the floor facing along it · info = where and how deep',
  { feature: NAME },
);

registerAgentCommand(
  'gauntlet',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? 'fly').toLowerCase();
    const g = S.pickGauntlet();
    if (!g) return 'error: no Arch Gauntlet found (they are chains of 3–5 arches in the red desert\'s canyons: biome go desert first)';
    const p = S.here();
    const a0 = g.arches[0];
    const h = headingOf(g.dx, g.dz);
    const best = S.save?.data.gauntletBest ?? 0;
    if (sub === 'list' || sub === 'info') {
      return [
        `🌉 Arch Gauntlet ${g.id}: ${g.arches.length} arches over ${km(g.length)} of canyon · starts ${km(len2(g.sx - p.x, g.sz - p.z))} ${compass(g.sx - p.x, g.sz - p.z)} · runs ${h}° · best ${best ? best.toFixed(1) + ' s' : '—'}`,
        ...g.arches.map((a, i) => `  ${i + 1}. ${Math.round(a.span)} m span, ${Math.round(a.rise)} m high, ${Math.round(a.depth)} m deep canyon · ${km(len2(a.ax - p.x, a.az - p.z))} away`),
        'gauntlet fly = a Viper at the start, 35 m up · gauntlet go = a car on the floor',
      ].join('\n');
    }
    if (sub === 'go' || sub === 'drive') {
      const r = groundAt(ctx, 'desert.gauntlet', 'Arch Gauntlet', '🌉', g.sx, g.sz, h);
      return r.startsWith('error') ? r : `🌉 on the canyon floor at the start of the Arch Gauntlet: ${g.arches.length} arches ahead, the first ${km(len2(a0.ax - g.sx, a0.az - g.sz))} away`;
    }
    const agl = Math.max(15, Math.min(200, Number(args[1]) || 35));
    const r = viperAt(ctx, g.sx, g.sz, agl, h, 150);
    return `${r}\n🌉 ARCH GAUNTLET: ${g.arches.length} stone arches in one canyon reach, the first ${km(len2(a0.ax - g.sx, a0.az - g.sz))} ahead (${Math.round(a0.span)} m wide, ${Math.round(a0.rise)} m high) · thread them all: the time is judged (best ${best ? best.toFixed(1) + ' s' : '—'}) · every arch breaks`;
  },
  'gauntlet [fly [agl]|go|list] · the Arch Gauntlet: 3–5 natural stone arches in one desert canyon reach (the nearest, or near the red desert) · fly (default) = a Viper 35 m over the floor at its start, heading along it · go = a car on the floor at the start · list = the arches · thread every arch: each pops a counter, the last one drops into slow-mo, the run is timed and the best kept',
  { feature: NAME, aliases: ['archgauntlet'] },
);

registerAgentCommand(
  'mine',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? 'info').toLowerCase();
    const M = S.pickMine();
    if (!M) return 'error: no open-pit mine found (the red desert is ring 1, east: biome go desert first)';
    const p = S.here();
    const d = len2(M.cx - p.x, M.cz - p.z);
    const built = () => {
      const m = S.addMine(M);
      m.flush();
      return m;
    };
    if (sub === 'go' || sub === 'view') {
      const m = built();
      const G = m.gateAbs;
      const r = groundAt(ctx, 'desert.mine', 'Open-pit mine', '⛏️', G.x, G.z, G.heading);
      return r.startsWith('error') ? r : `⛏️ on the mine's pad at the top of the haul road, looking into the pit: 1.4 km across, 7 benches, 301 m deep · mine blast = a blast line now · mine store = blow the explosives store (the whole bench goes)`;
    }
    if (sub === 'blast' || sub === 'store' || sub === 'bench') {
      if (d > 12000) return `error: the nearest mine is ${km(d)} away (mine go / teleport mine first)`;
      const m = built();
      if (sub === 'store') {
        S.lastBlast = m.blowStore();
        return S.lastBlast;
      }
      const b = Number(args[1]);
      S.lastBlast = m.blastLine(Number.isFinite(b) ? b : 0, NaN, false);
      S.save?.update((q) => void q.blasts++);
      return S.lastBlast;
    }
    const m = S.mines.get(M.id);
    const tc = m?.truckCount();
    return `⛏️ open-pit mine ${km(d)} ${compass(M.cx - p.x, M.cz - p.z)}: 1.4 km wide, 7 benches of 43 m (301 m deep), a spiral haul road · ${m?.built ? `built: ${tc?.alive}/${tc?.total} haul trucks running, ${m.blasts} blasts so far${m.storeGone ? ', the explosives store is GONE' : ''}${m.crusherGone ? ', the crusher is DOWN' : ''}` : 'not built (get within 4.5 km)'} · a blast line every ${Math.round(CFG.mine.every / 60)} game minutes\nmine go · mine blast [bench 1–6] · mine store`;
  },
  'mine [info|go|blast [bench]|store] · the nearest open-pit mine of the red desert (1.4 km, 7 benches × 43 m, spiral haul road, crusher tower + conveyor, haul trucks, explosives store) · go = on the pad at the top of the haul road looking into the pit · blast = a blast line now (12 staged blasts along one bench in ~6 s, 200 m of rock dust; every 5 game minutes by itself) · store = the explosives store goes up and takes the whole bench (34 holes in 3 s) + a rock slide onto the pit floor (shooting the store does the same)',
  { feature: NAME },
);

registerAgentCommand(
  'haboob',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'stop' || sub === 'off') {
      S.haboob.stop();
      return '🌪️ the haboob dissolves (the dust settles over a few seconds)';
    }
    if (sub === 'status') return S.haboob.active ? `🌪️ rolling: ${(S.haboob.travelled / 1000).toFixed(1)} km travelled, ${Math.round(S.haboob.inside * 100)} % of the dust around you` : 'no haboob';
    const dist = sub === 'now' ? 450 : Math.max(0.3, Math.min(8, Number(sub) || 1.5)) * 1000;
    const hd = Number(args[1]);
    void ctx;
    return S.haboob.start(dist, Number.isFinite(hd) ? hd : undefined);
  },
  'haboob [km|now|stop|status] [heading] · a HABOOB: a 1.2 km high wall of ochre dust rolls toward you at 20 m/s (from upwind, or toward a heading), swallowing cars and planes; inside, the sky goes ochre, the sun dims and you see ~80 m, tumbleweeds race · km = how far away it starts (default 1.5) · now = 450 m away · it also comes with sandstorm weather and now and then on desert afternoons',
  { feature: NAME, aliases: ['sandwall'] },
);

registerAgentCommand(
  'salt',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const B = S.pickBasin();
    if (!B) return 'error: no salt basin found (the red desert is ring 1, east: biome go desert first)';
    const p = S.here();
    const st = basinStopPos(B);
    const name = basinName(B);
    const h = headingOf(B.ux, B.uz);
    if (sub === 'list' || sub === 'info') return `🧂 ${name} salt basin ${km(len2(B.cx - p.x, B.cz - p.z))} ${compass(B.cx - p.x, B.cz - p.z)} · ${km(B.a * 2)} × ${km(B.b * 2)} of white crust, a dead-straight road ${km(B.a * 1.4)} long (${h}°) · the ${name} stop: gas station, diner, motel`;
    if (sub === 'route' || sub === 'nav') {
      // B05-c: directions to the far end of the nearest salt highway (A* runs down the basin road, a nav edge)
      const fe = S.saltNav.farEnd(p.x, p.z);
      const nav = ctx.nav as unknown as { setPin?(ax: number, az: number): { id: string } };
      if (!fe) return `error: no salt highway within ${km(CFG.salt.navRadius)} (salt go first)`;
      if (!nav.setPin) return 'error: the nav has no pins';
      ctx.nav.setDestination(nav.setPin(fe.x, fe.z).id);
      const L = ctx.nav.route ? routeLen(ctx.nav.route) : 0;
      return `🧭 directions to the far end of the ${basinName(fe.B)} salt highway ${km(len2(fe.x - p.x, fe.z - p.z))} ${compass(fe.x - p.x, fe.z - p.z)}${L > 0 ? ` · route ${km(L)}` : ' · no road route yet (drive toward it)'} · the road across the basin is a real nav edge between its two gates`;
    }
    if (sub === 'fly') {
      const r = ctx.commands.exec(`fly jumbo at ${Math.round(B.cx)} ${Math.round(B.cz)} agl 300 heading ${h}`);
      return `${r}\n🧂 a jumbo 300 m over the ${name} salt basin, along its road`;
    }
    // on the road 1.2 km before the stop, facing it
    const along = (st.x - B.cx) * B.ux + (st.z - B.cz) * B.uz;
    const x = B.cx + B.ux * (along - 1200);
    const z = B.cz + B.uz * (along - 1200);
    const r = groundAt(ctx, 'desert.salt', `${name} salt flat`, '🧂', x, z, h);
    return r.startsWith('error') ? r : `🧂 on the salt highway across the ${name} basin, the stop (gas station, diner, motel) 1.2 km ahead · floor it`;
  },
  'salt [go|fly|route|info] · the salt basin of the red desert: blinding white crust 6–25 km across, a dead-straight road down the middle and a lonely stop halfway (S07 gas station: a tanker into the pumps walks the fire into the diner and the motel; the neon sign buzzes at night) · go = on the road 1.2 km before the stop · fly = a jumbo 300 m over the basin · route = GPS directions to the far end of the nearest salt highway (the road between its two gates is a nav edge: every A* route across a desert can take it)',
  { feature: NAME, aliases: ['saltflat'] },
);

registerAgentCommand(
  'ghosttown',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const G = S.pickGhost();
    if (!G) return 'error: no ghost town found (they stand on the salt highways of the red desert: biome go desert first)';
    const p = S.here();
    const B = G.B;
    const d = len2(G.ax - p.x, G.az - p.z);
    // drive in from the end of the street that faces the basin centre (the long run-up on the salt)
    const along = (G.ax - B.cx) * B.ux + (G.az - B.cz) * B.uz;
    const dirS = along >= 0 ? 1 : -1;
    const h = headingOf(B.ux * dirS, B.uz * dirS);
    if (sub === 'info' || sub === 'list') {
      const t = S.towns.get(B.id);
      return `🏚️ ${G.name}, a ghost town on the ${basinName(B)} salt highway ${km(d)} ${compass(G.ax - p.x, G.az - p.z)} · ${t?.built ? t.status() : 'not built (get within 2.6 km)'} · ghosttown go = drive in · ghosttown wreck = bring the street down`;
    }
    if (sub === 'wreck' || sub === 'blow' || sub === 'down') {
      if (d > 6000) return `error: ${G.name} is ${km(d)} away (ghosttown go first)`;
      const t = S.addTown(B);
      if (!t || !t.ok) return 'error: no flat ground for the town there';
      return t.wreck();
    }
    if (sub === 'fly') {
      const x = G.ax - B.ux * dirS * 2500;
      const z = G.az - B.uz * dirS * 2500;
      const r = viperAt(ctx, x, z, 25, h, 120);
      return `${r}\n🏚️ a Viper 25 m over the salt highway, ${G.name}'s main street 2.5 km ahead: thread it between the false fronts`;
    }
    const x = G.ax - B.ux * dirS * 700;
    const z = G.az - B.uz * dirS * 700;
    const r = groundAt(ctx, 'desert.ghost', G.name, '🏚️', x, z, h);
    return r.startsWith('error') ? r : `🏚️ on the salt highway 700 m before ${G.name}: the road IS its main street (saloon, hotel, bank, false fronts on both sides, a water tower, the chapel at the end) · floor it — every building breaks`;
  },
  'ghosttown [go|fly|wreck|info] · a GHOST TOWN of the red desert: the salt highway runs down the main street of an abandoned boom town (two rows of sun-bleached false fronts on boardwalks: saloon with a balcony, hotel, bank, assay office, sheriff…, a wooden water tower, the livery barn, a white chapel, a wagon, car wrecks) · everything breaks: rammed or blasted, a false front slams flat onto the street and the planks fly · go = a car on the highway 700 m before town, facing it · fly = a Viper 25 m up 2.5 km out · wreck = the whole street goes down like dominoes, the chapel last (slow-mo) · at night the saloon windows glow',
  { feature: NAME },
);

registerAgentCommand(
  'tumbleweeds',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the desert module is not running';
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'off') {
      S.tumble.enabled = false;
      S.tumble.clear();
      return 'tumbleweeds off';
    }
    if (sub === 'on') {
      S.tumble.enabled = true;
      return 'tumbleweeds on';
    }
    if (sub === 'clear') {
      S.tumble.clear();
      return 'tumbleweeds cleared';
    }
    const n = Math.max(1, Math.min(20, Number(sub) || 8));
    const k = S.tumble.storm(n);
    void ctx;
    return k ? `🌾 ${k} tumbleweeds released upwind of you (${S.tumble.live + k} rolling): a fast car bursts them` : 'no room or no open sand here (tumbleweeds roll on the desert\'s sand: biome go desert)';
  },
  'tumbleweeds [n|on|off|clear] · release n tumbleweeds upwind of you (≤ 20, 6 on low quality): they roll and hop with the wind, bounce off rocks, a fast car bursts them into twigs',
  { feature: NAME, aliases: ['tumbleweed'] },
);

registerAgentState(NAME, (ctx) => {
  const S = sys;
  if (!S) return { on: false };
  const p = S.here();
  const M = [...S.mines.values()][0];
  return {
    near: S.near,
    weight: Math.round((ctx.terrain?.biomeWeightNear?.('desert', 3000) ?? 0) * 100) / 100,
    mines: S.mines.size,
    mineKm: M ? Math.round(len2(M.site.cx - p.x, M.site.cz - p.z) / 100) / 10 : null,
    blasts: M?.blasts ?? 0,
    storeGone: M?.storeGone ?? false,
    roads: S.roads.size,
    saltNavEdges: S.saltNav.edges,
    saltSpursKept: S.saltNav.ensured,
    stops: S.stops.size,
    ghostTowns: [...S.towns.values()].filter((t) => t.built).length,
    ghostWrecked: [...S.towns.values()].reduce((a, t) => a + t.wrecked, 0),
    haboob: S.haboob.active,
    haboobInside: Math.round(S.haboob.inside * 100) / 100,
    tumbleweeds: S.tumble.live,
    hoodoos: S.hoodoos,
    gauntlet: S.run.progress,
    gauntletBest: S.save?.data.gauntletBest ?? 0,
    lastRun: S.run.last,
  };
});

// ─────────────────────────────── Teleport → places ───────────────────────────────

let placeCache: { x: number; z: number; t: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const S = sys;
      if (!S || !ctx.origin) return [];
      const p = S.here();
      const now = performance.now();
      if (placeCache && placeCache.list.length && len2(placeCache.x - p.x, placeCache.z - p.z) < 3000 && now - placeCache.t < 20000) return placeCache.list;
      const out: PlaceDef[] = [];
      const g = S.gauntletShow ?? S.run.g;
      if (!g) S.wantGauntlet();
      if (g) out.push({ id: 'desert.canyon', name: 'Canyon · Arch Gauntlet', icon: '🌉', category: 'biome', feature: NAME, ax: g.sx, az: g.sz, ring: 1, blurb: `${g.arches.length} stone arches in one canyon reach (gauntlet fly)`, arrive: { agl: 2, heading: headingOf(g.dx, g.dz) } });
      const M = S.pickMine();
      if (M) {
        const a = M.rampA[0] - 0.3;
        const r = M.R + 230;
        const x = M.cx + Math.cos(a) * r;
        const z = M.cz + Math.sin(a) * r;
        out.push({ id: 'desert.mine', name: 'Open-pit mine', icon: '⛏️', category: 'biome', feature: NAME, ax: x, az: z, ring: 1, blurb: '1.4 km, 7 benches, haul trucks, blast lines (mine blast)', arrive: { agl: 2, heading: headingOf(M.cx - x, M.cz - z) } });
      }
      const B = S.pickBasin();
      if (B) {
        const st = basinStopPos(B);
        const along = (st.x - B.cx) * B.ux + (st.z - B.cz) * B.uz;
        out.push({ id: 'desert.salt', name: 'Salt basin', icon: '🧂', category: 'biome', feature: NAME, ax: B.cx + B.ux * (along - 1200), az: B.cz + B.uz * (along - 1200), ring: 1, blurb: `${basinName(B)}: white crust, a straight road, gas station + motel`, arrive: { agl: 2, heading: headingOf(B.ux, B.uz) } });
      }
      const GT = S.pickGhost();
      if (GT) {
        const B2 = GT.B;
        const s = (GT.ax - B2.cx) * B2.ux + (GT.az - B2.cz) * B2.uz >= 0 ? 1 : -1;
        out.push({ id: 'desert.ghost', name: `Ghost town · ${GT.name}`, icon: '🏚️', category: 'biome', feature: NAME, ax: GT.ax - B2.ux * s * 700, az: GT.az - B2.uz * s * 700, ring: 1, blurb: 'a dead boom town on the salt highway: saloon, false fronts, water tower (all breakable)', arrive: { agl: 2, heading: headingOf(B2.ux * s, B2.uz * s) } });
      }
      const C = S.pickCrater();
      if (C) out.push({ id: 'desert.crater', name: 'Meteor crater', icon: '☄️', category: 'biome', feature: NAME, ax: C.cx + C.R * 1.35, az: C.cz, ring: 1, blurb: `${km(C.R * 2)} across, ${Math.round(C.depth)} m deep`, arrive: { agl: 2, heading: 270 } });
      placeCache = { x: p.x, z: p.z, t: now, list: out };
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── targets (fly … target mine) ───────────────────────────────

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w0 = words[0] ?? '';
  if (w0 === 'mine' || w0 === 'pit') {
    const M = S.pickMine();
    return M ? { x: M.cx, z: M.cz, name: 'the open-pit mine' } : null;
  }
  if (w0 === 'gauntlet' || (w0 === 'arch' && words[1] === 'gauntlet')) {
    const g = S.pickGauntlet();
    return g ? { x: g.arches[0].ax, z: g.arches[0].az, name: 'the Arch Gauntlet' } : null;
  }
  if (w0 === 'ghost' || w0 === 'ghosttown' || w0 === 'saloon') {
    const G = S.pickGhost();
    return G ? { x: G.ax, z: G.az, name: `the ghost town of ${G.name}` } : null;
  }
  if (w0 === 'salt' || w0 === 'motel' || w0 === 'diner') {
    const B = S.pickBasin();
    if (!B) return null;
    const st = basinStopPos(B);
    return { x: st.x, z: st.z, name: `the ${basinName(B)} stop` };
  }
  return null;
}, NAME);

// ─────────────────────────────── God → World → Desert ───────────────────────────────

for (const it of [
  { id: 'gauntlet', label: 'Fly the Arch Gauntlet (Viper)', icon: '🌉', cmd: 'gauntlet fly' },
  { id: 'canyon', label: 'Viper down the deepest canyon', icon: '🏜️', cmd: 'canyon go' },
  { id: 'mine', label: 'Mine: blast the bench', icon: '💥', cmd: 'mine blast' },
  { id: 'store', label: 'Mine: blow the explosives store', icon: '🧨', cmd: 'mine store' },
  { id: 'haboob', label: 'Haboob! (wall of dust)', icon: '🌪️', cmd: 'haboob' },
  { id: 'salt', label: 'Salt highway & motel', icon: '🧂', cmd: 'salt go' },
  { id: 'saltRoute', label: 'GPS route down the salt highway', icon: '🧭', cmd: 'salt route' },
  { id: 'ghost', label: 'Ghost town: drive main street', icon: '🏚️', cmd: 'ghosttown go' },
  { id: 'ghostWreck', label: 'Ghost town: bring it down', icon: '💥', cmd: 'ghosttown wreck' },
  { id: 'tumble', label: 'Tumbleweed storm', icon: '🌾', cmd: 'tumbleweeds 12' },
]) {
  registerGodItem({
    id: `desert.${it.id}`,
    tab: 'world',
    section: 'Desert',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n').pop()!.slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B05',
  title: 'Red desert & canyons',
  pitch: 'Fly 1 km deep canyons, slalom stone arches, blow up a mine. Mesas and buttes over orange sand, canyons with banded walls, Arch Gauntlets (3–5 arches in one canyon reach, timed), blinding salt basins crossed by a dead-straight highway with a lonely gas station and motel, open-pit mines that blast a bench every 5 minutes, hoodoos, cacti and tumbleweeds, a radio telescope, Balanced Rock — and the haboob, a 1.2 km wall of dust.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Red desert, or Places → Canyon · Arch Gauntlet / Open-pit mine / Salt basin / Meteor crater. Tab → World → Desert: fly the gauntlet, blast the mine, call a haboob. Shoot the mine\'s explosives store: the whole bench goes.',
    pad: 'No new buttons: GOD → Teleport → Places → Canyon · Arch Gauntlet, or GOD → World → Desert (gauntlet, mine blast, haboob, salt highway).',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Canyon · Arch Gauntlet, or ☰ GOD → World → Desert (gauntlet, mine blast, haboob, salt highway).',
  },
  tryIt: 'time 18:30; weather clear; gauntlet fly',
});

registerCodex({
  id: 'B05-ghost',
  title: 'Ghost towns of the salt highway',
  pitch: 'The salt highway runs straight down the main street of a dead boom town: two rows of sun-bleached false fronts on boardwalks, a saloon with a balcony, hotel, bank, sheriff, a wooden water tower, the livery barn and a white chapel. Everything breaks — ram a building and its false front slams flat onto the street while the planks fly; knock the water tower over onto the roofs; or bring the whole street down like dominoes. At night the saloon windows glow… nobody lives here.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Places → Ghost town, or Tab → World → Desert → Ghost town (drive main street / bring it down). Drive (W) through the buildings, shoot or blast them.',
    pad: 'No new buttons: GOD → Teleport → Places → Ghost town, or GOD → World → Desert → Ghost town.',
    phone: 'No new buttons: ☰ GOD → Teleport → Places → Ghost town, or ☰ GOD → World → Desert → Ghost town.',
  },
  tryIt: 'time 17:30; weather clear; ghosttown go',
});
