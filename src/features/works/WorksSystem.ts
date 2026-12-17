import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { HudButtonHandle } from '../../game/contracts';
import type { FeatureSave } from '../../core/Save';
import { homingAccel } from '../stunts/gen';
import { CONFIG } from '../../config';
import type { Highways } from '../../highway/Highways';
import { isMinor } from '../../highway/net/lattice';
import type { EdgeRoute } from '../../highway/net/route';
import { WORKS, frontOf, pierKind, spanBuilt, spansLeft, worksRoll, worksSiteOf, type WorksSite } from '../../highway/net/works';
import { earthHidden } from '../../world/flat';
import { blankHandoff } from '../../game/control/carPlayable';
import { LiveMarks } from '../../world/liveMarks';
import { CAP, GeoB, SPAN } from './geo';
import { worksKit, type WorksKit } from './kit';
import { LAY_AT, Launcher, PHASE_NAMES } from './Launcher';
import { SEG_BEAR, SEG_COL, SEG_SPAN, Site } from './Site';
import { WORKSCFG } from './config';
import { CARRIER_DEF } from './carrier';
import { WorksSound } from './sound';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

declare module '../../core/events' {
  interface GameEvents {
    /** T5-N06: the player outran the unzip to the end of the deck (ABSOLUTE site id, seconds of margin). */
    'works.outran': { site: string; margin: number };
    /** T5-N06: a span was laid by the Launcher (site id, spans laid this session). */
    'works.spanLaid': { site: string; built: number };
    /** T5-N06: the 900 t girder hit the ground (LOCAL point). */
    'works.girderDown': { site: string; position: THREE.Vector3 };
  }
}

const NAME = 'works';

export interface WorksRec {
  w: WorksSite;
  dist: number;
  site: Site | null;
  launcher: Launcher | null;
  busy: boolean;
  near: boolean;
  /** session state (kept when the site unloads) */
  built: number;
  cycleT: number;
  launcherDown: boolean;
  far: { pos: Float32Array; col: Float32Array } | null;
  farBuilt: number;
}

interface Unzip {
  rec: WorksRec;
  k: number;
  /** last span index to drop (inclusive) */
  kEnd: number;
  t: number;
  /** time each span's first bearing snaps (s since start) */
  next: number;
  speed: number;
  front: number;
  slowDone: boolean;
  outran: boolean;
  pend: { seg: number; t: number }[];
  dustT: number;
  /** along (m) where the unzip started (the deck length outran) */
  from: number;
}

/** N06-b: the gap jump in flight. Target = `tgtA` m along the axis (on the far deck); everything else re-derived. */
interface GapFlight {
  rec: WorksRec;
  t: number;
  lipA: number;
  farA: number;
  tgtA: number;
  slow: boolean;
}

const _f = { x: 0, z: 0 };
const _pr = { along: 0, lat: 0, k: 0, y: 0 };
/** fixed-step temps (the gap jump) */
const _pf = { along: 0, lat: 0, k: 0, y: 0 };
const _fp = { x: 0, y: 0, z: 0 };
const _fv = { x: 0, y: 0, z: 0 };
const _lvel = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _hom = { x: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0, dx: 0, dz: 1 };
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _lv = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _sc = new THREE.Vector3();
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

export class WorksSystem implements FeatureSystem {
  readonly name = NAME;
  readonly recs = new Map<string, WorksRec>();
  private list: WorksRec[] = [];
  private checked = new WeakSet<EdgeRoute>();
  private jobs: { rec: WorksRec | null; gen: Generator<void, void> }[] = [];
  private task: TaskHandle | null = null;
  private kit: WorksKit | null = null;
  private scanT = 0;
  private clock = 0;
  private hidden = false;
  private farMesh: THREE.Mesh | null = null;
  private farDirty = false;
  private marks: LiveMarks;
  private offs: (() => void)[] = [];
  /** session memory per site id */
  private mem = new Map<string, { built: number; cycleT: number; down: boolean }>();
  unzip: Unzip | null = null;
  private chip: HudButtonHandle | null = null;
  private chipT = 0;
  private slowT = 0;
  private nearRamp: WorksRec | null = null;
  private onDeck: WorksRec | null = null;
  private deckSpeed = 0;
  private assistToast = false;
  /** N06-b: the gap jump in flight (R05 aim assist onto the far deck), the lip-crossing tracker */
  gapFlight: GapFlight | null = null;
  private lipRec: WorksRec | null = null;
  private lipAlong = NaN;
  private save: FeatureSave<{ bestMargin: number; outran: number; gaps: number; longestGap: number }> | null = null;
  pendingGo: { id: string; what: string; until: number } | null = null;
  readonly stats = { sites: 0, near: 0, built: 0, fallen: 0, laid: 0, girders: 0, unzips: 0, outran: 0, gaps: 0, bestMargin: 0, longestGap: 0 };
  readonly sound: WorksSound;
  private sparkT = 0;
  /** girders drawn on girder carriers (fleet `girdercarrier`: spawned ones + the one you drive) */
  private carrierMesh: THREE.InstancedMesh | null = null;
  private carriers: { body: { translation(t?: never): { x: number; y: number; z: number }; rotation(t?: never): { x: number; y: number; z: number; w: number } } }[] = [];
  private carrierT = 0;
  private fleetTmp: unknown[] = [];

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 6);
    this.sound = new WorksSound(ctx);
    ctx.ui.addButton({
      id: 'works.deck', slot: 'context', label: 'DECK', icon: '⬆', modes: ['car', 'foot'], priority: 4,
      visible: () => !!this.nearRamp,
      onPress: () => {
        const r = this.nearRamp;
        if (r) ctx.events.emit('toast', { text: this.go(r, 'start'), ms: 2000 });
      },
    });
    ctx.ui.addButton({
      id: 'works.unzip', slot: 'context', label: 'UNZIP', icon: '⚡', modes: ['car'], priority: 5,
      visible: () => !!this.onDeck && this.deckSpeed > 15 && !this.unzip,
      onPress: () => {
        const r = this.onDeck;
        if (r) ctx.events.emit('toast', { text: this.startUnzip(r, WORKSCFG.unzipSpeed, 250), ms: 2000 });
      },
    });
    this.chip = ctx.ui.addButton({
      id: 'works.collapse', slot: 'chip', label: 'COLLAPSE', icon: '⚡', modes: 'all', priority: 5,
      visible: () => !!this.unzip && !this.unzip.outran && this.unzip.front > 0,
    });
  }

  private hw(): Highways | null {
    return (this.ctx.highways as unknown as Highways | undefined) ?? null;
  }

  init(): void {
    this.kit = worksKit(this.ctx);
    try {
      this.save = this.ctx.save.feature(NAME, { bestMargin: 0, outran: 0, gaps: 0, longestGap: 0 });
      const d = this.save.data;
      this.stats.bestMargin = d.bestMargin;
      this.stats.longestGap = d.longestGap;
    } catch (err) {
      reportError('[works] save failed', err);
    }
    // the girder carrier joins V01's fleet: Spawn ▸ Girder carrier, Become fleet.girdercarrier
    try {
      this.ctx.fleet?.registerDef(CARRIER_DEF);
    } catch (err) {
      reportError('[works] carrier def failed', err);
    }
    const cm = new THREE.InstancedMesh(this.kit.span, this.kit.mat, 8);
    cm.count = 0;
    cm.frustumCulled = false;
    cm.castShadow = !!this.ctx.quality.current.shadows;
    cm.receiveShadow = true;
    cm.userData.owner = NAME;
    cm.userData.noOriginShift = true; // LOCAL matrices rewritten every frame from the bodies
    cm.name = 'works.carrierGirders';
    this.ctx.engine.scene.add(cm);
    this.carrierMesh = cm;
    this.offs.push(
      this.ctx.events.on('physicsBudget.cleanup', () => {
        /* the fallen Launcher / girders are budget-tracked: the budget removes them itself */
      }),
    );
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.clock += rdt;
    if (earthHidden(ctx)) {
      if (!this.hidden) this.setHidden(true);
      return;
    }
    if (this.hidden) this.setHidden(false);
    this.scanT -= rdt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      try {
        this.scan();
      } catch (err) {
        reportError('[works] scan failed', err);
      }
    }
    // Launcher clocks (every known site, near or not: the deck grows while you play)
    const T = WORKSCFG.cycleS;
    const L = this.list;
    for (let i = 0; i < L.length; i++) {
      const r = L[i];
      if (T > 0 && !r.launcherDown && spansLeft(r.w, r.built) > 0 && !r.site?.h?.broken) {
        const a = r.cycleT / T;
        r.cycleT += dt;
        const b = r.cycleT / T;
        const lays = Math.floor(b - LAY_AT) - Math.floor(a - LAY_AT);
        if (lays > 0) this.lay(r, Math.min(lays, spansLeft(r.w, r.built)));
      }
      if (r.site?.ready && r.launcher) {
        try {
          r.launcher.update(dt, r.cycleT, T > 0 ? T : 120, spansLeft(r.w, r.built) === 0);
        } catch (err) {
          reportError('[works] launcher failed', err);
        }
      }
    }
    if (this.farDirty) this.rebuildFar();
    this.player(dt, rdt);
    this.siteLife(rdt);
    this.carrierGirders(rdt);
    if (this.unzip) this.stepUnzip(dt, rdt);
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(NAME, null);
    }
    this.marks.update();
  }

  private setHidden(on: boolean): void {
    this.hidden = on;
    for (const r of this.recs.values()) if (r.site) r.site.root.visible = !on;
    if (this.farMesh) this.farMesh.visible = !on;
  }

  private focusAbs(out: { x: number; z: number }): void {
    const c = this.ctx.engine.camera.position, o = this.ctx.origin.offset;
    out.x = c.x + o.x;
    out.z = c.z + o.z;
  }

  private scan(): void {
    const hw = this.hw();
    if (!hw || !WORKS.on) return;
    this.focusAbs(_f);
    // new routed highways that roll a works site: compute the site in a job (≈ 300 terrain samples)
    for (const r of hw.trafficRoutes()) {
      if (isMinor(r.cls) || this.checked.has(r)) continue;
      this.checked.add(r);
      if (!worksRoll(r.desc.ref)) continue;
      const route = r;
      this.queue(null, (function* (sys: WorksSystem) {
        yield;
        const w = worksSiteOf(route);
        if (w && !sys.recs.has(w.id)) sys.addRec(w);
      })(this));
    }
    let near = 0, built = 0, fallen = 0;
    for (const r of [...this.list]) {
      const w = r.w;
      const dx = Math.max(w.minX - _f.x, 0, _f.x - w.maxX), dz = Math.max(w.minZ - _f.z, 0, _f.z - w.maxZ);
      r.dist = len2(dx, dz);
      if (r.dist > WORKSCFG.farRadius + 1500) {
        this.dropRec(r);
        continue;
      }
      if (!r.near && !r.busy && r.dist < WORKSCFG.nearRadius) this.buildSite(r);
      else if (r.near && !r.busy && r.dist > WORKSCFG.dropRadius) this.unloadSite(r);
      if (r.site?.ready) {
        near++;
        fallen += r.site.fallen;
      }
      built += r.built;
      if (r.farBuilt !== r.built && !r.site?.ready && r.dist <= WORKSCFG.farRadius) this.farDirty = true;
    }
    Object.assign(this.stats, { sites: this.recs.size, near, built, fallen });
    // works go: placed once the near build is done
    const pg = this.pendingGo;
    if (pg) {
      const r = this.recs.get(pg.id) ?? this.nearestRec();
      if (r?.site?.ready) {
        this.pendingGo = null;
        this.go(r, pg.what);
      } else if (this.clock > pg.until) this.pendingGo = null;
    }
  }

  private addRec(w: WorksSite): void {
    const m = this.mem.get(w.id);
    const rec: WorksRec = {
      w, dist: Infinity, site: null, launcher: null, busy: false, near: false,
      built: m?.built ?? 0, cycleT: m?.cycleT ?? (w.x[0] * 0.37 + w.z[0] * 0.11) % 90, launcherDown: m?.down ?? false,
      far: null, farBuilt: -1,
    };
    this.recs.set(w.id, rec);
    this.list = [...this.recs.values()];
    this.farDirty = true;
  }

  private dropRec(r: WorksRec): void {
    if (r.busy) return;
    if (r.site) this.unloadSite(r);
    this.mem.set(r.w.id, { built: r.built, cycleT: r.cycleT, down: r.launcherDown });
    this.recs.delete(r.w.id);
    this.list = [...this.recs.values()];
    this.farDirty = true;
  }

  // ───────────────────────────── jobs ─────────────────────────────
  private queue(rec: WorksRec | null, gen: Generator<void, void>): void {
    if (rec) rec.busy = true;
    this.jobs.push({ rec, gen });
    if (!this.task || this.task.done || this.task.cancelled) this.task = this.ctx.tasks.enqueue(NAME, this.runJobs);
  }

  private readonly runJobs = (): boolean => {
    const t0 = performance.now();
    while (this.jobs.length) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError('[works] job failed', err);
      }
      if (done) {
        this.jobs.shift();
        if (j.rec) j.rec.busy = false;
      }
      if (performance.now() - t0 > WORKSCFG.budgetMs) return false;
    }
    this.task = null;
    return true;
  };

  /** Finish queued jobs now (commands behind the fade). */
  flushJobs(maxMs = 1500): void {
    const t0 = performance.now();
    while (this.jobs.length && performance.now() - t0 < maxMs) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError('[works] job failed', err);
      }
      if (done) {
        this.jobs.shift();
        if (j.rec) j.rec.busy = false;
      }
    }
  }

  private buildSite(r: WorksRec): void {
    if (!this.kit) return;
    r.near = true;
    const kit = this.kit;
    const site = new Site(this.ctx, r.w, r.built, kit, {
      onFall: (s, segs) => this.onFall(r, s, segs),
      onLand: (s, p, e) => this.onLand(r, s, p, e),
      onRestore: () => {
        /* the unzip state is cleared by `works reset` */
      },
    });
    r.site = site;
    this.ctx.events.emit('perf.prewarm', { key: 'works' });
    const sys = this;
    this.queue(r, (function* () {
      const g = site.buildJob();
      let st = g.next();
      while (!st.done) {
        yield;
        if (!r.near) {
          site.dispose();
          r.site = null;
          return;
        }
        st = g.next();
      }
      site.root.visible = !sys.hidden;
      if (!r.launcherDown) r.launcher = sys.makeLauncher(r, site);
      sys.farDirty = true;
    })());
  }

  private makeLauncher(r: WorksRec, site: Site): Launcher {
    return new Launcher(this.ctx, site, this.kit!, {
      onGirderLand: (_l, p, v) => this.girderLand(r, p, v),
      onTrussLand: (_l, p) => this.trussLand(r, p),
      onSnap: (_l, p) => this.sound.crack(p, 1.2),
      onTopple: () => {
        r.launcherDown = true;
        this.ctx.events.emit('toast', { text: `🏗️ ${r.w.name.toUpperCase()} · THE LAUNCHER IS GOING OVER`, ms: 2600 });
        const p = _v.copy(r.launcher!.tc).add(site.root.position);
        this.ctx.events.emit('bigMoment', { position: p.clone(), score: 2.2, kind: 'collapse', radius: 80, predictedAt: 2 });
        this.ctx.cameraRig.shake(0.5, 1);
        this.sound.groan(p);
      },
    });
  }

  private unloadSite(r: WorksRec): void {
    r.near = false;
    if (this.unzip?.rec === r) this.endUnzip(false);
    r.launcher?.dispose();
    r.launcher = null;
    if (r.site) {
      r.site.dispose();
      r.site = null;
    }
    this.farDirty = true;
  }

  /** The Launcher seated n girders: the deck grows. */
  private lay(r: WorksRec, n: number): void {
    if (n <= 0) return;
    r.built += n;
    this.stats.laid += n;
    this.mem.set(r.w.id, { built: r.built, cycleT: r.cycleT, down: r.launcherDown });
    this.ctx.events.emit('works.spanLaid', { site: r.w.id, built: r.built });
    const s = r.site;
    if (s?.ready) {
      s.setBuilt(r.built);
      // thud + dust where it seated
      const f = frontOf(r.w, r.built);
      s.pointAt(s.alongOf(f) - 20, _pt);
      _v.set(_pt.x, _pt.y - SPAN.thick, _pt.z).add(s.root.position);
      try {
        this.ctx.fx.dust(_v, 1.2);
      } catch {
        /* */
      }
      this.sound.thud(_v, 0.8);
      const cam = this.ctx.engine.camera.position;
      const d = len2(cam.x - _v.x, cam.z - _v.z);
      if (d < 400) this.ctx.cameraRig.shake(0.25 * (1 - d / 400), 0.4);
      if (d < 900) this.ctx.events.emit('toast', { text: `🏗️ ${r.w.name}: span ${f} seated · the deck grows`, ms: 1800 });
    } else this.farDirty = true;
  }

  // ───────────────────────────── collapse callbacks ─────────────────────────────
  private onFall(r: WorksRec, s: Site, segs: number[]): void {
    const ctx = this.ctx;
    let n = 0;
    _v.set(0, 0, 0);
    let firstPier = false;
    for (const i of segs) {
      const t = s.segType[i];
      if (t === SEG_SPAN || t === SEG_COL) {
        if (s.h?.segment?.(i, _seg)) _v.add(_seg.center);
        n++;
      }
      if (t === SEG_COL && s.segK[i] <= r.w.r0 + 1) firstPier = true;
    }
    if (!n) return;
    _v.multiplyScalar(1 / n);
    try {
      ctx.fx.dust(_v, 2);
    } catch {
      /* */
    }
    const o = ctx.origin.offset;
    this.marks.ring('collapse', _v.x + o.x, _v.z + o.z, 80, `🏗️ ${r.w.name}`);
    // the first tall pier gone while you are on the deck: the whole deck unzips behind you
    if (firstPier && !this.unzip && this.onDeck === r) this.startUnzip(r, WORKSCFG.unzipSpeed, 0, true);
    // a Launcher standing on a falling span / its cap goes too
    const l = r.launcher;
    if (l?.alive) {
      const f = frontOf(r.w, r.built);
      for (const i of segs) {
        const k = s.segK[i], t = s.segType[i];
        if ((t === SEG_SPAN && k >= f - 2) || (t !== SEG_SPAN && t !== SEG_BEAR && k >= f - 2 && k <= f + 1)) {
          l.startTilt(k > f ? 1 : -1);
          break;
        }
      }
    }
  }

  private onLand(r: WorksRec, s: Site, p: THREE.Vector3, e: number): void {
    const ctx = this.ctx;
    try {
      ctx.fx.dust(p, Math.min(3, 1 + e / 50));
    } catch {
      /* */
    }
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - p.x, cam.z - p.z);
    if (d < 900 && e > 20) ctx.cameraRig.shake(Math.min(0.8, e / 300) * (1 - d / 900), 0.6);
    // the old road under a falling span: traffic drops / closes
    try {
      ctx.features.traffic?.blast?.(p, 18, 0.4);
    } catch {
      /* */
    }
    void r;
    void s;
  }

  private girderLand(r: WorksRec, p: THREE.Vector3, v: number): void {
    const ctx = this.ctx;
    this.stats.girders++;
    const pos = p.clone();
    try {
      ctx.fx.blast?.({ position: pos, tier: 'huge', radius: WORKSCFG.girderBlast, fireball: WORKSCFG.girderBlast * 0.35, impulse: 30 * WORKSCFG.girderPower, source: 'works.girder', style: 'auto' });
    } catch (err) {
      reportError('[works] girder blast failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: pos.clone(), tier: 'huge', reach: WORKSCFG.girderRing, strength: 0.8, source: 'works' });
    } catch {
      /* F02 off */
    }
    try {
      ctx.craters?.add({ position: pos.clone(), radius: 13, kind: 'crater', source: 'works.girder' });
    } catch {
      /* D04 off */
    }
    try {
      ctx.damage?.apply({ position: pos.clone(), radius: 24, impulse: 30, kind: 'crush', source: 'works.girder', falloff: 'smooth' });
      ctx.features.traffic?.blast?.(pos, 45, 1);
      ctx.features.traffic?.dropCars?.(pos, 30, 0.2);
    } catch {
      /* */
    }
    for (let i = 0; i < 3; i++) {
      _v.set(pos.x + (i - 1) * 14, pos.y + 1, pos.z);
      try {
        ctx.fx.dust(_v, 3);
      } catch {
        /* */
      }
    }
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - pos.x, cam.z - pos.z);
    if (d < 1500) ctx.cameraRig.shake(Math.max(0.2, 1.2 - d / 1200), 1.2);
    ctx.events.emit('bigMoment', { position: pos.clone(), score: 2.4, kind: 'impact', radius: 70 });
    this.sound.thud(pos, 2);
    ctx.events.emit('vibrate', { pattern: [120, 40, 220] });
    ctx.events.emit('toast', { text: `💥 900 t GIRDER DOWN · ${Math.round(v)} m/s`, ms: 2400 });
    ctx.events.emit('works.girderDown', { site: r.w.id, position: pos });
    const o = ctx.origin.offset;
    this.marks.ring('blast', pos.x + o.x, pos.z + o.z, 70, '💥 girder');
  }

  private trussLand(r: WorksRec, p: THREE.Vector3): void {
    const ctx = this.ctx;
    try {
      for (let i = -1; i <= 1; i++) {
        _v.set(p.x + i * 20, p.y, p.z);
        ctx.fx.dust(_v, 2.5);
      }
      ctx.damage?.apply({ position: p.clone(), radius: 40, impulse: 18, kind: 'crush', source: 'works.launcher', falloff: 'smooth' });
      ctx.features.shockwave?.spawn({ position: p.clone(), tier: 'medium', reach: 60, strength: 0.6, source: 'works' });
    } catch {
      /* */
    }
    const cam = ctx.engine.camera.position;
    const d = len2(cam.x - p.x, cam.z - p.z);
    if (d < 1200) ctx.cameraRig.shake(Math.max(0.15, 1 - d / 1200), 1);
    ctx.events.emit('toast', { text: `🏗️ ${r.w.name}: the Launcher folds over the pier cap`, ms: 2400 });
    this.sound.thud(p, 1.5);
  }

  // ───────────────────────────── the player on / near the works ─────────────────────────────
  private player(dt: number, rdt: number): void {
    const ctx = this.ctx;
    this.nearRamp = null;
    this.onDeck = null;
    this.deckSpeed = 0;
    const f = ctx.control?.active?.focus;
    if (!f || ctx.game.state !== 'driving') return;
    const ch = ctx.game.mode === 'car' ? ctx.vehicle?.chassis : null;
    let vx = 0, vy = 0, vz = 0;
    if (ch) {
      const lv = ch.linvel(_rv as never) as unknown as { x: number; y: number; z: number };
      vx = lv.x;
      vy = lv.y;
      vz = lv.z;
    }
    const speed = len2(vx, vz);
    const L = this.list;
    for (let i = 0; i < L.length; i++) {
      const r = L[i];
      const s = r.site;
      if (!s?.ready || r.dist > 900) continue;
      const rp = s.root.position;
      // ramp foot (⬆ DECK)
      const fx = r.w.x[0] - s.ax + rp.x, fz = r.w.z[0] - s.az + rp.z;
      if (len2(f.x - fx, f.z - fz) < 120) this.nearRamp = r;
      // barriers: driven through / walked into
      for (const g of s.barrierGroups) {
        if (g.down) continue;
        const gx = g.x + rp.x, gz = g.z + rp.z;
        if (len2(f.x - gx, f.z - gz) < 6.5 && Math.abs(f.y - g.y) < 3.5 && (speed > 3 || ctx.game.mode !== 'car')) {
          _lv.set(vx * 0.8, Math.max(4, speed * 0.25), vz * 0.8);
          s.burstBarriers(g, _lv);
          if (g.kind === 'foot') ctx.events.emit('toast', { text: '🚧 ROAD CLOSED · not for you', ms: 1500 });
          else ctx.events.emit('toast', { text: '🚧 END OF DECK · it ends in mid-air', ms: 1500 });
        }
      }
      // on the deck?
      if (!s.project(f.x, f.z, _pr) || Math.abs(_pr.lat) > SPAN.width / 2 + 1) continue;
      if (f.y < _pr.y - 4 || f.y > _pr.y + 12) continue;
      if (!spanBuilt(r.w, _pr.k, r.built) && !this.inGap(r, _pr.k)) continue;
      this.onDeck = r;
      this.deckSpeed = speed;
      // the gap assist
      if (ch && r.w.gap) this.gapAssist(r, s, ch, vx, vy, vz, speed, dt);
    }
    void rdt;
  }

  /** A 34 m girder on every girder carrier near you (and on the one you drive). */
  private carrierGirders(rdt: number): void {
    const cm = this.carrierMesh, ctx = this.ctx;
    if (!cm) return;
    this.carrierT -= rdt;
    if (this.carrierT <= 0) {
      this.carrierT = 0.5;
      this.carriers.length = 0;
      const fl = ctx.fleet;
      if (fl) {
        const out = this.fleetTmp as Parameters<typeof fl.near>[2];
        out.length = 0;
        const n = fl.near(ctx.engine.camera.position, 1500, out);
        for (let i = 0; i < n && this.carriers.length < 7; i++) {
          const h = out[i];
          if (h.alive && h.def.id === CARRIER_DEF.id && h.body) this.carriers.push({ body: h.body as never });
        }
      }
    }
    let k = 0;
    const put = (b: { translation(t?: never): { x: number; y: number; z: number }; rotation(t?: never): { x: number; y: number; z: number; w: number } }) => {
      const t = b.translation(_rv as never), r = b.rotation(_rq as never);
      _q.set(r.x, r.y, r.z, r.w);
      _v.set(0, 1.8, -1.5).applyQuaternion(_q);
      _m.compose(_lv.set(t.x + _v.x, t.y + _v.y, t.z + _v.z), _q, _sc.set(0.55, 1, 34));
      cm.setMatrixAt(k++, _m);
    };
    for (const c of this.carriers) {
      try {
        put(c.body);
      } catch {
        /* removed body */
      }
    }
    const driven = (ctx.vehicle as unknown as { defId?: string | null }).defId;
    if (ctx.game.mode === 'car' && driven === CARRIER_DEF.id && ctx.vehicle?.chassis && k < 8) put(ctx.vehicle.chassis as never);
    cm.count = k;
    if (k) cm.instanceMatrix.needsUpdate = true;
  }

  /** Yard girders wake near the player; welding sparks at the deck front at night. */
  private siteLife(rdt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    this.sparkT -= rdt;
    const night = GLOBAL_UNIFORMS.uNight.value > 0.35;
    const L = this.list;
    for (let i = 0; i < L.length; i++) {
      const s = L[i].site;
      if (!s?.ready) continue;
      const r = L[i];
      const rp = s.root.position;
      const y = r.w.yard;
      if (!s.yardAwake && len2(y.x - s.ax + rp.x - cam.x, y.z - s.az + rp.z - cam.z) < WORKSCFG.yardWakeR) s.wakeYard();
      s.syncYard();
      if (night && this.sparkT <= 0) {
        const f = frontOf(r.w, r.built);
        if (f >= r.w.n - 1 || spansLeft(r.w, r.built) === 0) continue;
        const fx = r.w.x[f] - s.ax + rp.x, fz = r.w.z[f] - s.az + rp.z;
        if (len2(fx - cam.x, fz - cam.z) > 420) continue;
        const sd = Math.random() < 0.5 ? -1 : 1;
        const yaw = Math.atan2(r.w.dx[f], r.w.dz[f]);
        _v.set(fx - Math.cos(yaw) * sd * 5.5, r.w.y[f] + 0.3, fz + Math.sin(yaw) * sd * 5.5);
        try {
          ctx.fx.sparks(_v, _n, 0.6 + Math.random() * 0.6);
        } catch {
          /* */
        }
      }
    }
    if (this.sparkT <= 0) this.sparkT = 0.11 + Math.random() * 0.08;
  }

  private inGap(r: WorksRec, k: number): boolean {
    const g = r.w.gap;
    if (!g) return false;
    const f = frontOf(r.w, r.built);
    return k >= f && k < g.k1;
  }

  /** Run-up to the gap (per frame): lines the car up with the axis over the last `approachM` before the lip. */
  private gapAssist(r: WorksRec, s: Site, ch: NonNullable<GameContext['vehicle']>['chassis'], vx: number, vy: number, vz: number, speed: number, dt: number): void {
    if (this.gapFlight || !ch) return;
    const g = r.w.gap!;
    const f = frontOf(r.w, r.built);
    if (f >= g.k1) return; // closed
    const a0 = s.alongOf(f);
    const along = _pr.along;
    if (along < a0 - WORKSCFG.approachM || along > a0) return;
    if (speed < WORKSCFG.assistV) return;
    // heading within the cone of the axis
    s.pointAt(along, _pt);
    const c = (vx * _pt.dx + vz * _pt.dz) / (speed || 1);
    if (c < Math.cos((WORKSCFG.assistCone * Math.PI) / 180)) return;
    // pull toward the axis (lateral velocity only: the throttle stays yours)
    const k = Math.min(1, WORKSCFG.alignRate * dt);
    const latV = -_pr.lat / Math.max(0.6, (a0 - along) / speed);
    const rx = -_pt.dz, rz = _pt.dx;
    const dl = (latV - (vx * rx + vz * rz)) * k;
    _lvel.x = vx + rx * dl;
    _lvel.y = vy;
    _lvel.z = vz + rz * dl;
    ch.setLinvel(_lvel, true);
    if (!this.assistToast) {
      this.assistToast = true;
      this.ctx.events.emit('toast', { text: `🛬 THE GAP · ${Math.round(g.len)} m · hold it straight`, ms: 1600 });
      window.setTimeout(() => (this.assistToast = false), 6000);
    }
  }

  // ───────────────────────────── the gap jump (fixed step) ─────────────────────────────
  /** N06-b: the lip launch (one ballistic kick) and the flight: R05's aim assist (stunts/gen `homingAccel`) onto
   *  the far deck, upward help only when the arc falls short, slow-mo over the middle of the gap, then the verdict. */
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    const ch = ctx.game.state === 'driving' && ctx.game.mode === 'car' && ctx.vehicle?.active && !ctx.vehicle.state.exploded ? ctx.vehicle.chassis : null;
    if (!ch) {
      this.gapFlight = null;
      this.lipRec = null;
      return;
    }
    const p = ch.translation(_fp as never) as unknown as { x: number; y: number; z: number };
    const px = p.x, py = p.y, pz = p.z;
    const v = ch.linvel(_fv as never) as unknown as { x: number; y: number; z: number };
    const vx = v.x, vy = v.y, vz = v.z;
    if (this.gapFlight) {
      this.stepGap(ch, px, py, pz, vx, vy, vz, dt);
      return;
    }
    const r = this.onDeck, s = r?.site;
    if (!r || !s?.ready || !r.w.gap || frontOf(r.w, r.built) >= r.w.gap.k1 || !s.project(px, pz, _pf)) {
      this.lipRec = null;
      return;
    }
    const a0 = s.alongOf(frontOf(r.w, r.built));
    const prev = this.lipRec === r ? this.lipAlong : NaN;
    this.lipRec = r;
    this.lipAlong = _pf.along;
    if (!(prev < a0 && _pf.along >= a0)) return;
    if (Math.abs(_pf.lat) > SPAN.width / 2 + 1.5 || py < _pf.y - 3) return;
    const speed = len2(vx, vz);
    if (speed < WORKSCFG.assistV) return;
    s.pointAt(_pf.along, _pt);
    const vh = vx * _pt.dx + vz * _pt.dz;
    if (vh < speed * Math.cos((WORKSCFG.assistCone * Math.PI) / 180)) return;
    // launch: one kick so the ballistic arc reaches the target height (capped: a slow car still falls short)
    const farA = s.alongOf(r.w.gap.k1), tgtA = farA + WORKSCFG.gapLand;
    s.pointAt(tgtA, _pt);
    const ty = _pt.y + s.root.position.y + 0.6;
    const t = (tgtA - _pf.along) / vh;
    const G = Math.abs(CONFIG.physics.gravity);
    const need = (ty - py + 0.5 * G * t * t) / t;
    _lvel.x = vx;
    _lvel.y = Math.min(Math.max(vy, need), vy + WORKSCFG.gapKick);
    _lvel.z = vz;
    ch.setLinvel(_lvel, true);
    this.gapFlight = { rec: r, t: 0, lipA: a0, farA, tgtA, slow: false };
    this.lipRec = null;
    ctx.events.emit('vibrate', { pattern: [25] });
  }

  private stepGap(ch: NonNullable<GameContext['vehicle']['chassis']>, px: number, py: number, pz: number, vx: number, vy: number, vz: number, dt: number): void {
    const ctx = this.ctx;
    const f = this.gapFlight!;
    const s = f.rec.site;
    f.t += dt;
    const on = !!s?.ready && s.project(px, pz, _pf);
    if (!on || (f.t > 0.4 && !ctx.vehicle.state.airborne) || f.t > 10) {
      this.judgeGap(f, px, py, pz, on);
      this.gapFlight = null;
      return;
    }
    const rp = s!.root.position;
    const G = Math.abs(CONFIG.physics.gravity);
    s!.pointAt(_pf.along, _pt);
    const vh = Math.max(3, vx * _pt.dx + vz * _pt.dz);
    if (!f.slow && _pf.along >= (f.lipA + f.farA) * 0.5) {
      // the hang time over the middle of the gap
      f.slow = true;
      this.slowT = WORKSCFG.gapSlowS;
      ctx.game.holdTimeScale(NAME, Math.max(0.05, WORKSCFG.gapSlow));
    }
    if (_pf.along >= f.farA + 2) return; // over the far deck: let it land
    s!.pointAt(f.tgtA, _pt);
    const ty = _pt.y + rp.y + 0.6;
    // R05 aim assist onto the axis at the predicted landing station (never brakes a long jump: aim = max(target, landing))
    const tF = (vy + Math.sqrt(Math.max(0, vy * vy + 2 * G * Math.max(0, py - ty)))) / G;
    const aimA = Math.max(f.tgtA, _pf.along + vh * Math.max(0, tF));
    s!.pointAt(aimA, _pt);
    homingAccel(px, py, pz, vx, vy, vz, _pt.x + rp.x, ty, _pt.z + rp.z, G, WORKSCFG.gapHoming, _hom);
    // upward help only while the arc would fall short of the far deck's height
    const tRem = Math.max(0.3, (f.tgtA - _pf.along) / vh);
    const needVy = (ty - py + 0.5 * G * tRem * tRem) / tRem;
    const ay = Math.max(0, Math.min(WORKSCFG.gapLift, (needVy - vy) / tRem));
    const m = ch.mass();
    _imp.x = _hom.x * m * dt;
    _imp.y = ay * m * dt;
    _imp.z = _hom.z * m * dt;
    ch.applyImpulse(_imp, true);
  }

  private judgeGap(f: GapFlight, px: number, py: number, pz: number, on: boolean): void {
    const ctx = this.ctx;
    const r = f.rec, s = r.site;
    if (!s?.ready) return;
    if (!on && !s.project(px, pz, _pf)) return;
    const len = f.farA - f.lipA;
    const ok = _pf.along >= f.farA - 1 && Math.abs(_pf.lat) < SPAN.width / 2 + 1.5 && Math.abs(py - _pf.y) < 4 && spanBuilt(r.w, _pf.k, r.built);
    if (ok) {
      this.stats.gaps++;
      const best = len > this.stats.longestGap + 0.5;
      if (best) this.stats.longestGap = Math.round(len);
      this.save?.update((d) => {
        d.gaps++;
        if (best) d.longestGap = Math.round(len);
      });
      ctx.events.emit('stunt', { kind: 'gapJump', airTime: f.t, distance: len });
      ctx.events.emit('toast', { text: `🛬 CLEARED THE GAP · ${Math.round(len)} m · ${f.t.toFixed(1)} s${best ? ' · NEW LONGEST' : ''}`, ms: 2600 });
      ctx.events.emit('vibrate', { pattern: [30, 40, 90] });
    } else if (py < _pf.y - 6 && _pf.along < f.farA) ctx.events.emit('toast', { text: `📉 THE GAP WINS · ${Math.round(_pf.y - py)} m down`, ms: 2000 });
  }

  // ───────────────────────────── the unzip ─────────────────────────────
  /** Snap the deck's tendons span after span at `speed` m/s, starting `behind` m behind the player (or span 0). */
  startUnzip(r: WorksRec, speed: number, behind: number, fromPier = false): string {
    const s = r.site;
    if (!s?.ready || !s.h) return `error: ${r.w.name} is not built near you`;
    if (this.unzip) this.endUnzip(false);
    const f = frontOf(r.w, r.built);
    let k0 = 0;
    const fo = this.ctx.control?.active?.focus;
    if (behind > 0 && fo && s.project(fo.x, fo.z, _pr)) {
      const a = Math.max(0, _pr.along - behind);
      while (k0 < f - 1 && s.alongOf(k0 + 1) < a) k0++;
    } else k0 = Math.max(0, r.w.r0 - 2);
    if (fromPier) k0 = Math.max(0, r.w.r0 - 1);
    if (k0 >= f) return 'error: no deck left to unzip';
    this.unzip = { rec: r, k: k0, kEnd: f - 1, t: 0, next: 0, speed: Math.max(5, speed), front: s.alongOf(k0), slowDone: false, outran: false, pend: [], dustT: 0, from: s.alongOf(k0) };
    this.stats.unzips++;
    const ctx = this.ctx;
    _v.copy(fo ?? ctx.engine.camera.position);
    ctx.events.emit('bigMoment', { position: _v.clone(), score: 2.5, kind: 'chase', radius: 60, predictedAt: 1 });
    try {
      if (ctx.commands.has('director')) ctx.commands.run('director on');
    } catch {
      /* no director */
    }
    ctx.events.emit('vibrate', { pattern: [60, 30, 60, 30, 160] });
    return `⚡ ${r.w.name}: the tendons are snapping · ${Math.round(speed)} m/s behind you · FLOOR IT`;
  }

  private stepUnzip(dt: number, rdt: number): void {
    const u = this.unzip!;
    const r = u.rec, s = r.site;
    if (!s?.ready || !s.h) {
      this.endUnzip(false);
      return;
    }
    const ctx = this.ctx;
    u.t += dt;
    u.dustT -= rdt;
    // schedule the next span: its back bearing, then its front one a beat later
    while (u.k <= u.kEnd && u.t >= u.next) {
      const k = u.k;
      const L = s.alongOf(k + 1) - s.alongOf(k);
      const b0 = s.bearSeg[k * 2], b1 = s.bearSeg[k * 2 + 1];
      if (b0 >= 0) u.pend.push({ seg: b0, t: u.next });
      if (b1 >= 0) u.pend.push({ seg: b1, t: u.next + Math.min(0.45, (L / u.speed) * 0.4) });
      u.next += L / u.speed;
      u.k++;
    }
    for (let i = u.pend.length - 1; i >= 0; i--) {
      const p = u.pend[i];
      if (p.t > u.t) continue;
      u.pend.splice(i, 1);
      if (!s.h.alive(p.seg)) continue;
      try {
        s.h.breakSegment(p.seg);
      } catch (err) {
        reportError('[works] unzip break failed', err);
      }
      // tendon snap: sparks along the span edge (+ cheap dust ≤ 2/s)
      if (s.h.segment?.(p.seg, _seg)) {
        _v.copy(_seg.center);
        this.sound.crack(_v, 1);
        try {
          ctx.fx.sparks(_v, _n, 1.4);
          const cam = ctx.engine.camera.position;
          if (u.dustT <= 0) {
            u.dustT = 0.5;
            ctx.fx.dust(_v, len2(cam.x - _v.x, cam.z - _v.z) > 600 ? 0.8 : 2.2);
          }
          if (len2(cam.x - _v.x, cam.z - _v.z) < 300) ctx.cameraRig.shake(0.18, 0.25);
        } catch {
          /* */
        }
      }
    }
    // the front (m along the axis)
    const kk = Math.min(u.k, u.kEnd + 1);
    u.front = Math.min(s.alongOf(u.kEnd + 1), s.alongOf(kk) - Math.max(0, u.next - u.t) * u.speed);
    // the player vs the front
    const fo = ctx.control?.active?.focus;
    if (fo && s.project(fo.x, fo.z, _pr) && Math.abs(_pr.lat) < 12) {
      const gap = (_pr.along - u.front) / u.speed;
      this.chipT -= rdt;
      if (this.chipT <= 0 && this.chip) {
        this.chipT = 0.2;
        this.chip.setLabel(gap > 0 ? `COLLAPSE ${gap.toFixed(1)} s behind` : 'COLLAPSE · UNDER YOU');
      }
      if (!u.slowDone && gap > 0 && _pr.along - u.front < 40) {
        u.slowDone = true;
        this.slowT = WORKSCFG.slowmoS;
        ctx.game.holdTimeScale(NAME, Math.max(0.05, WORKSCFG.slowmo));
      }
      const endA = s.alongOf(frontOf(r.w, r.built));
      if (!u.outran && _pr.along > endA - 6 && gap > 0) {
        u.outran = true;
        ctx.events.emit('works.outran', { site: r.w.id, margin: gap });
        // N06-b: a scored stunt (HUD pop-up "Outran the collapse!", director / replay / audio listeners)
        const dist = Math.max(0, endA - u.from);
        const best = gap > this.stats.bestMargin + 0.05;
        this.stats.outran++;
        if (best) this.stats.bestMargin = Math.round(gap * 10) / 10;
        this.save?.update((d) => {
          d.outran++;
          if (best) d.bestMargin = Math.round(gap * 10) / 10;
        });
        ctx.events.emit('stunt', { kind: 'outran', airTime: gap, distance: dist });
        ctx.events.emit('toast', { text: `🏁 OUTRAN THE COLLAPSE · ${gap.toFixed(1)} s to spare · ${Math.round(dist)} m${best ? ' · NEW BEST' : ''}`, ms: 2600 });
        // the end of a mid-air deck: hang there a beat (a gap site's flight has its own slow-mo)
        if (!r.w.gap) {
          this.slowT = WORKSCFG.outranSlowS;
          ctx.game.holdTimeScale(NAME, Math.max(0.05, WORKSCFG.outranSlow));
        }
        ctx.events.emit('bigMoment', { position: new THREE.Vector3(fo.x, fo.y, fo.z), score: 2.8, kind: 'jump', radius: 40, predictedAt: 0.5 });
      }
    }
    if (u.k > u.kEnd && !u.pend.length) this.endUnzip(true);
  }

  private endUnzip(done: boolean): void {
    this.unzip = null;
    void done;
  }

  // ───────────────────────────── far LOD ─────────────────────────────
  private farOf(r: WorksRec): { pos: Float32Array; col: Float32Array } {
    const w = r.w, b = new GeoB();
    const ax = Math.round(w.x[0]), az = Math.round(w.z[0]);
    for (let k = 0; k < w.n; k++) {
      const kind = pierKind(w, k, r.built);
      if (kind < 2) continue;
      const top = w.y[k] - SPAN.thick - 0.24 - CAP.hy * 2;
      if (top - w.g[k] < WORKS.minClear) continue;
      const yaw = Math.atan2(w.dx[k], w.dz[k]);
      const cx = w.x[k] - ax, cz = w.z[k] - az;
      const rx = -Math.cos(yaw) * 2.2, rz = Math.sin(yaw) * 2.2;
      b.quad([cx - rx, w.g[k] - 3, cz - rz], [cx + rx, w.g[k] - 3, cz + rz], [cx + rx, top, cz + rz], [cx - rx, top, cz - rz], [0.7, 0.68, 0.64]);
    }
    for (let k = 0; k < w.n - 1; k++) {
      if (!spanBuilt(w, k, r.built)) continue;
      const yaw = Math.atan2(w.x[k + 1] - w.x[k], w.z[k + 1] - w.z[k]);
      const rx = -Math.cos(yaw) * 6.5, rz = Math.sin(yaw) * 6.5;
      const x0 = w.x[k] - ax, z0 = w.z[k] - az, x1 = w.x[k + 1] - ax, z1 = w.z[k + 1] - az;
      b.quad([x0 - rx, w.y[k], z0 - rz], [x1 - rx, w.y[k + 1], z1 - rz], [x1 + rx, w.y[k + 1], z1 + rz], [x0 + rx, w.y[k], z0 + rz], [0.2, 0.2, 0.22]);
      b.quad([x0, w.y[k] - SPAN.thick, z0], [x1, w.y[k + 1] - SPAN.thick, z1], [x1, w.y[k + 1], z1], [x0, w.y[k], z0], [0.66, 0.64, 0.6]);
    }
    return { pos: new Float32Array(b.pos), col: new Float32Array(b.col) };
  }

  private rebuildFar(): void {
    this.farDirty = false;
    if (this.farMesh) {
      this.farMesh.removeFromParent();
      this.farMesh.geometry.dispose();
      this.farMesh = null;
    }
    const parts: { pos: Float32Array; col: Float32Array; ax: number; az: number }[] = [];
    for (const r of this.list) {
      if (r.site?.ready || r.dist > WORKSCFG.farRadius) continue;
      if (!r.far || r.farBuilt !== r.built) {
        r.far = this.farOf(r);
        r.farBuilt = r.built;
      }
      parts.push({ pos: r.far.pos, col: r.far.col, ax: Math.round(r.w.x[0]), az: Math.round(r.w.z[0]) });
    }
    if (!parts.length || !this.kit) return;
    const ax = parts[0].ax, az = parts[0].az;
    let nv = 0;
    for (const p of parts) nv += p.pos.length;
    const pos = new Float32Array(nv), col = new Float32Array(nv);
    let off = 0;
    for (const p of parts) {
      const dx = p.ax - ax, dz = p.az - az;
      for (let i = 0; i < p.pos.length; i += 3) {
        pos[off + i] = p.pos[i] + dx;
        pos[off + i + 1] = p.pos[i + 1];
        pos[off + i + 2] = p.pos[i + 2] + dz;
      }
      col.set(p.col, off);
      off += p.pos.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, this.kit.far);
    const o = this.ctx.origin.offset;
    m.position.set(ax - o.x, 0, az - o.z);
    m.frustumCulled = false;
    m.userData.owner = NAME;
    m.name = 'works.far';
    m.visible = !this.hidden;
    this.ctx.engine.scene.add(m);
    this.farMesh = m;
  }

  // ───────────────────────────── commands API ─────────────────────────────
  nearestRec(): WorksRec | null {
    let best: WorksRec | null = null;
    for (const r of this.list) if (!best || r.dist < best.dist) best = r;
    return best;
  }

  armGo(id: string, what: string): void {
    this.pendingGo = { id, what, until: this.clock + 60 };
  }

  /** Place the player (car) on a spot of a built site: start (ramp top) | gap | launcher | yard | end. */
  go(r: WorksRec, what: string): string {
    const ctx = this.ctx, s = r.site;
    if (!s?.ready) return 'error: that works site is not built yet';
    const w = r.w;
    const f = frontOf(w, r.built);
    let along: number;
    let ground = false;
    let label: string;
    if (what === 'gap' && w.gap && f < w.gap.k1) {
      along = Math.max(s.alongOf(w.r0), s.alongOf(f) - 330);
      label = `330 m before the gap (${Math.round(w.gap.len)} m)`;
    } else if (what === 'launcher') {
      along = Math.max(s.alongOf(w.r0), s.alongOf(f) - 160);
      label = 'on the deck behind the Launcher';
    } else if (what === 'end') {
      along = Math.max(0, s.alongOf(f) - 200);
      label = '200 m before the mid-air end';
    } else if (what === 'yard') {
      along = s.alongOf(Math.min(w.n - 1, 4));
      ground = true;
      label = 'the girder yard';
    } else {
      along = s.alongOf(Math.max(0, Math.min(f - 1, w.r0)));
      label = `the deck start (${Math.round(w.y[w.r0] - w.g[w.r0])} m up, ${Math.round(s.alongOf(f) - s.alongOf(w.r0))} m of deck ahead)`;
    }
    s.pointAt(along, _pt);
    const rp = s.root.position;
    const pos = new THREE.Vector3(_pt.x + rp.x, _pt.y + 1, _pt.z + rp.z);
    let yaw = Math.atan2(_pt.dx, _pt.dz);
    if (ground) {
      const y = w.yard;
      pos.set(y.x - s.ax + rp.x - Math.sin(y.yaw) * 30, 0, y.z - s.az + rp.z - Math.cos(y.yaw) * 30);
      pos.y = ctx.world.groundHeightAt(pos.x, pos.z) + 1;
      yaw = y.yaw;
    }
    const place = () => {
      const hd = blankHandoff();
      hd.position.copy(pos);
      hd.yaw = yaw;
      hd.grounded = ground;
      hd.agl = 0;
      hd.velocity.set(0, 0, 0);
      ctx.control.place(hd);
      ctx.fx.clearAll();
    };
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.mode === 'plane') ctx.planes.backToCar();
    else if (ctx.game.mode !== 'car') void ctx.control.become('car');
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      try {
        place();
      } catch (err) {
        reportError('[works] go failed', err);
      }
    };
    ctx.ui.fade(once);
    window.setTimeout(once, 1500);
    return `🏗️ ${w.name}: ${label}`;
  }

  /** `works topple`: the front leg buckles. */
  topple(r: WorksRec): boolean {
    const l = r.launcher;
    if (!l?.alive) return false;
    l.startTilt(1);
    return true;
  }

  dropGirder(r: WorksRec): string {
    const l = r.launcher;
    if (!l?.alive) return 'error: the Launcher is down';
    if (l.cutSlings()) return '⛓️ slings cut: the girder falls';
    // not hanging yet: jump the cycle to mid-run, then cut
    r.cycleT = Math.floor(r.cycleT / WORKSCFG.cycleS) * WORKSCFG.cycleS + WORKSCFG.cycleS * (20 + 12) / 120;
    l.update(0, r.cycleT, WORKSCFG.cycleS, false);
    return l.cutSlings() ? '⛓️ the girder was swung out over the void, then the slings went' : 'error: no girder on the Launcher';
  }

  /** `works build n`: n Launcher cycles at once. */
  buildN(r: WorksRec, n: number): number {
    const k = Math.min(n, spansLeft(r.w, r.built));
    if (k > 0) this.lay(r, k);
    return k;
  }

  /** `works reset`: the site restored (deck, piers, Launcher, barriers). */
  reset(r: WorksRec): void {
    if (this.unzip?.rec === r) this.endUnzip(false);
    r.launcherDown = false;
    this.mem.set(r.w.id, { built: r.built, cycleT: r.cycleT, down: false });
    const s = r.site;
    if (!s?.ready) return;
    r.launcher?.dispose();
    r.launcher = null;
    s.h?.restore();
    s.restoreCranes();
    for (const g of s.barrierGroups) g.down = false;
    s.layout();
    s.register();
    s.removeColliders();
    s.addColliders();
    r.launcher = this.makeLauncher(r, s);
  }

  phaseName(r: WorksRec): string {
    if (r.launcherDown) return 'down';
    if (spansLeft(r.w, r.built) === 0) return 'idle';
    if (WORKSCFG.cycleS <= 0) return 'paused';
    const T = WORKSCFG.cycleS;
    const u = ((r.cycleT % T) + T) % T / T * 120;
    let acc = 0, i = 0;
    for (const p of [20, 25, 25, 40, 10]) {
      if (u < acc + p) break;
      acc += p;
      i++;
    }
    return PHASE_NAMES[Math.min(4, i)];
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel(NAME);
    for (const r of this.list) this.unloadSite(r);
    this.recs.clear();
    this.list = [];
    if (this.farMesh) {
      this.farMesh.removeFromParent();
      this.farMesh.geometry.dispose();
      this.farMesh = null;
    }
    this.marks.clearAll();
    this.ctx.game.holdTimeScale(NAME, null);
    if (this.carrierMesh) {
      this.carrierMesh.removeFromParent();
      this.carrierMesh.dispose();
      this.carrierMesh = null;
    }
  }
}
