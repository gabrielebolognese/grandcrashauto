import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Highways } from '../../highway/Highways';
import { isMinor } from '../../highway/net/lattice';
import { getRoute, type EdgeRoute } from '../../highway/net/route';
import { TOLL, TOLL_GUARANTEE, tollFan, tollOf, tollPointAt, tollRoll, type TollGate, type TollPt } from '../../highway/net/tollgate';
import { laneStart, laneWOf } from '../../highway/net/route';
import { earthHidden } from '../../world/flat';
import { blankHandoff } from '../../game/control/carPlayable';
import { LiveMarks } from '../../world/liveMarks';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { F_ALIVE, F_SCRIPTED, F_WRECK } from '../traffic/TrafficSim';
import { kindOf } from '../traffic/kinds';
import { TOLLCFG } from './config';
import { JAM_U, tollKit, type TollKit } from './kit';
import { Plaza } from './Plaza';
import { Jam } from './Jam';
import { ReceiptCard, receiptTotal, short, type ReceiptKind } from './Receipt';
import { TOW_DEF } from './tow';

const NAME = 'tollgate';

export interface TollRec {
  g: TollGate;
  r: EdgeRoute;
  dist: number;
  plaza: Plaza | null;
  jam: Jam | null;
  busy: boolean;
  near: boolean;
  counts: Partial<Record<ReceiptKind, number>>;
  /** items counted on the current receipt */
  items: number;
  inside: boolean;
  stopT: number;
  /** car seeds already counted on this receipt */
  carSeen: Set<number>;
}

const _f = { x: 0, z: 0 };
const _pt: TollPt = { x: 0, y: 0, z: 0, tx: 0, tz: 1, bank: 0 };
const _v = new THREE.Vector3();
const _pl = { x: 0, z: 0, speed: 0, ok: false };
const _hitP = new THREE.Vector3();

export class TollSystem implements FeatureSystem {
  readonly name = NAME;
  readonly recs = new Map<string, TollRec>();
  private list: TollRec[] = [];
  private checked = new WeakSet<EdgeRoute>();
  private jobs: { rec: TollRec | null; gen: Generator<void, void> }[] = [];
  private task: TaskHandle | null = null;
  private kit: TollKit | null = null;
  private scanT = 0;
  private countT = 0;
  private clock = 0;
  private hidden = false;
  private offs: (() => void)[] = [];
  private marks: LiveMarks;
  // T1 hook (HEALTH-1121): was `receipt`, which index.ts Object.assign overwrote with the API function
  slip: ReceiptCard;
  private save: FeatureSave<{ best: Record<string, number>; receipts: number; arms: number; bestRun: number }> | null = null;
  pendingGo: { what: string; until: number } | null = null;
  pendingCmds: string[] = [];
  private chip: ReturnType<GameContext['ui']['addButton']> | null = null;
  private chipArms = 0;
  private chipT = 0;
  private runRec: TollRec | null = null;
  /** gate crasher: R04 cars sent through the booths at speed */
  private crashers: { i: number; seed: number; b: number; rec: TollRec; t: number; hit: boolean }[] = [];
  private slowT = 0;
  readonly stats = { gates: 0, near: 0, built: 0, receipts: 0, lastTotal: 0, best: 0 };

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 6);
    this.slip = new ReceiptCard(ctx);
    ctx.ui.addButton({
      id: 'tollgate.run', slot: 'context', label: 'GATE RUN', icon: '🚧', modes: ['car'], priority: 3,
      visible: () => !!this.runRec,
      onPress: () => {
        const r = this.runRec;
        if (r) ctx.events.emit('toast', { text: this.go(r, 'shoulder'), ms: 2200 });
      },
    });
    this.chip = ctx.ui.addButton({
      id: 'tollgate.arms', slot: 'chip', label: 'ARMS 0', icon: '🚧', modes: 'all', priority: 4,
      visible: () => this.chipT > 0,
    });
  }

  private hw(): Highways | null {
    return (this.ctx.highways as unknown as Highways | undefined) ?? null;
  }

  private traffic(): TrafficSystem | null {
    const t = this.ctx.features.traffic as unknown as TrafficSystem | undefined;
    return t?.net && t.sim ? t : null;
  }

  init(): void {
    this.kit = tollKit(this.ctx);
    try {
      this.save = this.ctx.save.feature(NAME, { best: {} as Record<string, number>, receipts: 0, arms: 0, bestRun: 0 });
    } catch (err) {
      reportError('[tollgate] save failed', err);
    }
    try {
      this.ctx.fleet?.registerDef(TOW_DEF);
    } catch (err) {
      reportError('[tollgate] tow def failed', err);
    }
    const D = this.ctx.damage;
    if (D) this.offs.push(D.onRestore((o) => {
      if (o?.near) return;
      for (const r of this.list) this.resetRec(r);
    }));
    this.offs.push(
      this.ctx.events.on('npcHit', (e) => this.countAt('person', 1, e.position)),
      this.ctx.events.on('carReset', () => {
        for (const r of this.list) {
          r.inside = false;
          r.stopT = 0;
        }
      }),
    );
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = ctx.engine.realDt;
    this.clock += rdt;
    JAM_U.uJam.value.x += dt;
    JAM_U.uJam.value.set(JAM_U.uJam.value.x, 1 / Math.max(1, TOLLCFG.jamCycle), 1 / Math.max(5, TOLLCFG.jamWave), TOLLCFG.jamSpacing);
    JAM_U.uTollT.value += rdt;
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
        reportError('[tollgate] scan failed', err);
      }
    }
    // player (ABSOLUTE)
    const veh = ctx.vehicle, o = ctx.origin.offset;
    _pl.ok = !!(veh?.active && veh.object && ctx.game.mode === 'car');
    if (_pl.ok) {
      _pl.x = veh.object!.position.x + o.x;
      _pl.z = veh.object!.position.z + o.z;
      const v = veh.state.velocity;
      _pl.speed = len2(v.x, v.z);
    }
    for (let i = 0; i < this.list.length; i++) {
      const r = this.list[i];
      if (!r.plaza?.ready) continue;
      const nearGate = len2(this.focusX() - r.g.cx, this.focusZ() - r.g.cz);
      try {
        r.plaza.update(dt, rdt);
        r.jam?.update(dt, rdt, _pl, nearGate);
        const tk = r.jam?.tankers;
        if (tk) for (let k = 0; k < tk.length; k++) if (tk[k].cooking && !tk[k].counted) r.plaza.smoke = 20;
      } catch (err) {
        reportError('[tollgate] plaza update failed', err);
      }
      this.track(r, rdt);
    }
    this.countT -= rdt;
    if (this.countT <= 0) {
      this.countT = 0.5;
      this.countCars();
    }
    this.stepCrashers(dt);
    this.slip.update(rdt);
    if (this.chipT > 0) this.chipT -= rdt;
    if (this.runT > 0) {
      this.runT -= rdt;
      if (this.runT <= 0) this.endRun();
    }
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(NAME, null);
    }
    this.marks.update();
  }

  private focusX(): number {
    return this.ctx.engine.camera.position.x + this.ctx.origin.offset.x;
  }
  private focusZ(): number {
    return this.ctx.engine.camera.position.z + this.ctx.origin.offset.z;
  }

  private setHidden(on: boolean): void {
    this.hidden = on;
    for (const r of this.list) {
      r.plaza?.setVisible(!on);
      if (r.jam) r.jam.root.visible = !on;
    }
  }

  private scan(): void {
    const hw = this.hw();
    if (!hw || !TOLL.on) return;
    _f.x = this.focusX();
    _f.z = this.focusZ();
    for (const r of hw.trafficRoutes()) {
      if (isMinor(r.cls) || this.checked.has(r)) continue;
      this.checked.add(r);
      if (!tollRoll(r.desc.ref)) continue;
      const route = r;
      this.queue(null, (function* (sys: TollSystem) {
        yield;
        const g = tollOf(route);
        if (g && !sys.recs.has(g.id)) sys.addRec(g, route);
      })(this));
    }
    let near = 0, built = 0;
    let run: TollRec | null = null, runD = Infinity;
    const C = TOLLCFG;
    for (const r of [...this.list]) {
      const g = r.g;
      const dx = Math.max(g.minX - _f.x, 0, _f.x - g.maxX), dz = Math.max(g.minZ - _f.z, 0, _f.z - g.maxZ);
      r.dist = len2(dx, dz);
      if (r.dist > C.dropRadius + 6000) {
        this.dropRec(r);
        continue;
      }
      if (!r.near && !r.busy && r.dist < C.nearRadius) this.buildRec(r);
      else if (r.near && !r.busy && r.dist > C.dropRadius) this.unloadRec(r);
      if (r.plaza?.ready) built++;
      if (r.dist < C.nearRadius) near++;
      // gate run: within 5 km on a highway, not already in the plaza
      const dc = len2(_f.x - g.cx, _f.z - g.cz);
      if (dc < 5000 && dc > 600 && dc < runD) {
        runD = dc;
        run = r;
      }
    }
    const o = this.ctx.origin.offset;
    const onHw = run && _pl.ok ? !!this.ctx.world.isOnHighway?.(_pl.x - o.x, _pl.z - o.z) : false;
    this.runRec = onHw ? run : null;
    Object.assign(this.stats, { gates: this.recs.size, near, built });
    const pg = this.pendingGo;
    if (pg) {
      const r = this.nearestRec();
      if (r?.plaza?.ready && r.dist < 3000) {
        this.pendingGo = null;
        const cmds = this.pendingCmds.splice(0);
        if (cmds.length) for (const c of cmds) this.ctx.events.emit('toast', { text: this.ctx.commands.run(c).split('\n')[0].slice(0, 110), ms: 2200 });
      } else if (this.clock > pg.until) {
        this.pendingGo = null;
        this.pendingCmds.length = 0;
      }
    }
  }

  private addRec(g: TollGate, r: EdgeRoute): void {
    const rec: TollRec = { g, r, dist: Infinity, plaza: null, jam: null, busy: false, near: false, counts: {}, items: 0, inside: false, stopT: 0, carSeen: new Set() };
    this.recs.set(g.id, rec);
    this.list = [...this.recs.values()];
  }

  private dropRec(r: TollRec): void {
    if (r.busy) return;
    if (r.plaza) this.unloadRec(r);
    this.recs.delete(r.g.id);
    this.list = [...this.recs.values()];
  }

  nearestRec(): TollRec | null {
    let best: TollRec | null = null;
    for (const r of this.list) if (!best || r.dist < best.dist) best = r;
    return best;
  }

  // ───────────────────────────── jobs ─────────────────────────────
  private queue(rec: TollRec | null, gen: Generator<void, void>): void {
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
        reportError('[tollgate] job failed', err);
      }
      if (done) {
        this.jobs.shift();
        if (j.rec) j.rec.busy = false;
      }
      if (performance.now() - t0 > TOLLCFG.budgetMs) return false;
    }
    this.task = null;
    return true;
  };

  flushJobs(maxMs = 1500): void {
    const t0 = performance.now();
    while (this.jobs.length && performance.now() - t0 < maxMs) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError('[tollgate] job failed', err);
      }
      if (done) {
        this.jobs.shift();
        if (j.rec) j.rec.busy = false;
      }
    }
  }

  private buildRec(r: TollRec): void {
    if (!this.kit) return;
    r.near = true;
    const kit = this.kit;
    const plaza = new Plaza(this.ctx, r.g, r.r, kit, {
      count: (k, n, at) => this.count(r, k, n, at),
      fold: () => this.onFold(r),
    });
    r.plaza = plaza;
    this.ctx.events.emit('perf.prewarm', { key: 'tollgate' });
    const sys = this;
    this.queue(r, (function* () {
      const g = plaza.buildJob();
      let st = g.next();
      while (!st.done) {
        yield;
        if (!r.near) {
          plaza.dispose();
          r.plaza = null;
          return;
        }
        st = g.next();
      }
      try {
        const jam = new Jam(sys.ctx, r.g, r.r, kit, { count: (k, n, at) => sys.count(r, k, n, at) });
        jam.build();
        r.jam = jam;
      } catch (err) {
        reportError('[tollgate] jam build failed', err);
      }
      plaza.setVisible(!sys.hidden);
    })());
  }

  private unloadRec(r: TollRec): void {
    r.near = false;
    if (r.busy) return; // the job sees near = false and disposes
    r.plaza?.dispose();
    r.plaza = null;
    r.jam?.dispose();
    r.jam = null;
  }

  // ───────────────────────────── receipt ─────────────────────────────
  private count(r: TollRec, k: ReceiptKind, n: number, _at: THREE.Vector3): void {
    r.counts[k] = (r.counts[k] ?? 0) + n;
    r.items += n;
    if (k === 'arm') {
      this.chipArms = r.counts.arm ?? 0;
      this.chip?.setLabel(`ARMS ${this.chipArms}`);
      this.chip?.flash();
      this.chipT = 6;
      if (this.save) this.save.update((d) => {
        d.arms += n;
      });
      // R05 stunt: a run of arms at speed (scored when no arm snapped for 2.5 s)
      this.runArms += n;
      this.runT = 2.5;
      this.runV = Math.max(this.runV, _pl.speed);
    }
  }

  /** A count by LOCAL position (people knocked near a plaza). */
  private countAt(k: ReceiptKind, n: number, p: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    for (const r of this.list) {
      if (!r.plaza?.ready) continue;
      const g = r.g;
      const ax = p.x + o.x, az = p.z + o.z;
      if (ax < g.minX - 300 || ax > g.maxX + 300 || az < g.minZ - 300 || az > g.maxZ + 300) continue;
      this.count(r, k, n, p);
      return;
    }
  }

  /** Traffic cars wrecked / crushed / burnt in the plaza or the jam (2 Hz, each car once per receipt). */
  private countCars(): void {
    const tr = this.traffic();
    if (!tr) return;
    const sim = tr.sim;
    for (const r of this.list) {
      if (!r.plaza?.ready) continue;
      const g = r.g;
      const ext = (r.jam?.length ?? 0) + 200;
      for (let i = 0; i < sim.cap; i++) {
        const f = sim.flags[i];
        if (!(f & F_ALIVE)) continue;
        if (!(sim.crushed[i] || sim.dmg[i] >= 1 || f & F_WRECK)) continue;
        const dx = sim.x[i] - g.cx, dz = sim.z[i] - g.cz;
        if (dx * dx + dz * dz > ext * ext) continue;
        const sd = sim.seed[i];
        if (r.carSeen.has(sd)) continue;
        if (kindOf('tanker').index === sim.kind[i]) continue; // tankers have their own line
        r.carSeen.add(sd);
        _hitP.set(0, 0, 0);
        this.count(r, 'car', 1, _hitP);
      }
    }
  }

  /** Inside / leaving / stopped in the plaza → print the receipt. */
  private track(r: TollRec, rdt: number): void {
    if (!_pl.ok) return;
    const g = r.g;
    const dx = _pl.x - g.cx, dz = _pl.z - g.cz;
    const s = dx * g.tx + dz * g.tz, l = dx * -g.tz + dz * g.tx;
    const halfWin = (g.s1 - g.s0) / 2;
    const inside = Math.abs(s) < halfWin + 40 && Math.abs(l) < g.half + 60;
    const out = Math.abs(s) > halfWin + TOLLCFG.receiptLeave || Math.abs(l) > g.half + TOLLCFG.receiptLeave;
    const any = r.items > 0;
    if (inside) {
      r.inside = true;
      r.stopT = _pl.speed < 1 ? r.stopT + rdt : 0;
      if (any && r.stopT > TOLLCFG.receiptStop) this.print(r);
    } else if (r.inside && out) {
      r.inside = false;
      if (any) this.print(r);
    }
  }

  print(r: TollRec): number {
    const best = this.save?.data.best[r.g.id] ?? 0;
    const total = this.slip.show({ gate: r.g.name.replace(/^[^·]*· /, ''), counts: { ...r.counts } }, best);
    this.stats.receipts++;
    this.stats.lastTotal = total;
    if (this.save) this.save.update((d) => {
      d.receipts++;
      if (total > (d.best[r.g.id] ?? 0)) d.best[r.g.id] = total;
    });
    this.stats.best = Math.max(this.stats.best, total);
    r.counts = {};
    r.items = 0;
    r.carSeen.clear();
    r.stopT = -1e9;
    this.chipT = 0;
    return total;
  }

  private runArms = 0;
  private runT = 0;
  private runV = 0;

  /** R05 stunt `tollrun`: score = arms × speed bonus (best run saved). */
  private endRun(): void {
    const arms = this.runArms, v = this.runV;
    this.runArms = 0;
    this.runV = 0;
    if (arms < 3) return;
    const score = Math.round(arms * 100 * (1 + v / 30));
    this.ctx.events.emit('stunt', { kind: 'tollrun', airTime: 0, distance: score, rolls: arms });
    let best = false;
    if (this.save) this.save.update((d) => {
      if (score > (d.bestRun ?? 0)) {
        d.bestRun = score;
        best = true;
      }
    });
    this.ctx.events.emit('toast', { text: `🚧 TOLL RUN · ${arms} ARMS at ${Math.round(v * 3.6)} km/h · ${score} pts${best ? ' · NEW BEST' : ''}`, ms: 2400 });
  }

  bestOf(id: string): number {
    return this.save?.data.best[id] ?? 0;
  }

  private onFold(r: TollRec): void {
    const ctx = this.ctx;
    ctx.events.emit('toast', { text: `🏗️ ${r.g.name.toUpperCase()} · THE CANOPY IS FOLDING`, ms: 2600 });
    const c = r.plaza!.pointOf('canopy', _v);
    const d = ctx.engine.camera.position.distanceTo(c);
    if (d < 700 && ctx.game.state === 'driving') {
      ctx.game.holdTimeScale(NAME, 0.45);
      this.slowT = 2.2;
    }
    const o = ctx.origin.offset;
    this.marks.ring('collapse', c.x + o.x, c.z + o.z, 180, `🏗️ ${r.g.name}`);
  }

  // ───────────────────────────── go / run ─────────────────────────────
  /** Pose for `toll go <what>` (ABSOLUTE) at a gate. */
  poseFor(r: TollRec, what: string): { x: number; y: number; z: number; yaw: number; speed: number; label: string } {
    const g = r.g, rt = r.r;
    const σ = g.out;
    const laneW = laneWOf(rt.cls), a0 = laneStart(rt.cls);
    const shoulder = a0 + g.K * laneW + 1.5;
    const head = g.jamB;
    const jamLen = Math.abs(g.jamB - g.jamA);
    // a booth lane's lateral where the fan is open by f (the booth roads ease out with the taper)
    const latK = a0 + (g.K - 0.5) * laneW;
    const laneAt = (q: number, st: number) => latK + (g.lat[Math.min(g.lat.length - 1, q)] - latK) * tollFan(g, st, σ);
    const sIn = σ > 0 ? g.b0 : g.b1;
    let s = sIn - σ * 120, l = σ * laneAt(g.K + 3, sIn - σ * 120), speed = 0, label = 'the plaza approach (outbound)';
    void head;
    if (what === 'shoulder' || what === 'run') {
      s = head - σ * Math.min(TOLLCFG.runBack, jamLen - 30);
      l = σ * shoulder;
      speed = TOLLCFG.runSpeed;
      label = `the empty shoulder ${Math.round(Math.min(TOLLCFG.runBack, jamLen))} m before the gate, past the jam`;
    } else if (what === 'tail') {
      s = head - σ * (jamLen + 40);
      l = σ * shoulder;
      label = `the tail of the jam (${(jamLen / 1000).toFixed(1)} km of cars ahead)`;
    } else if (what === 'tankers') {
      s = sIn - σ * 150;
      l = σ * laneAt(TOLL.booths - 3, s);
      label = 'beside the tanker queue';
    } else if (what === 'booths') {
      s = sIn - σ * 25;
      l = σ * g.lat[Math.min(g.lat.length - 1, g.K + 3)];
      label = 'in front of the booths';
    }
    tollPointAt(rt, s, l, _pt);
    const yaw = Math.atan2(_pt.tx * σ, _pt.tz * σ);
    return { x: _pt.x, y: _pt.y + 1, z: _pt.z, yaw, speed, label };
  }

  go(r: TollRec, what: string): string {
    const ctx = this.ctx;
    const pose = this.poseFor(r, what);
    const place = () => {
      const o = ctx.origin.offset;
      const hd = blankHandoff();
      hd.position.set(pose.x - o.x, pose.y, pose.z - o.z);
      hd.yaw = pose.yaw;
      hd.grounded = true;
      hd.agl = 0;
      hd.velocity.set(Math.sin(pose.yaw) * pose.speed, 0, Math.cos(pose.yaw) * pose.speed);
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
        this.pendingGo = { what, until: this.clock + 20 };
      } catch (err) {
        reportError('[tollgate] go failed', err);
      }
    };
    ctx.ui.fade(once);
    window.setTimeout(once, 1500);
    return `🚧 ${r.g.name}: ${pose.label}`;
  }

  /** `toll go` far away: route the guarantee edges (behind the fade) and go to the nearest plaza found. */
  goFar(what: string): string {
    let best: TollRec | null = null, bd = Infinity;
    const fx = this.focusX(), fz = this.focusZ();
    for (const key of TOLL_GUARANTEE) {
      let rt: EdgeRoute | null = null;
      try {
        rt = getRoute(key);
      } catch {
        rt = null;
      }
      if (!rt) continue;
      const g = tollOf(rt);
      if (!g) continue;
      if (!this.recs.has(g.id)) this.addRec(g, rt);
      const r = this.recs.get(g.id)!;
      const d = len2(g.cx - fx, g.cz - fz);
      if (d < bd) {
        bd = d;
        best = r;
      }
      if (best) break; // (each cold route costs 15–150 ms on this thread: the first trunk gate will do)
    }
    if (!best) return 'error: no toll gate found on the trunk highways (try driving the east trunk: they sit on long straights)';
    return this.go(best, what);
  }

  // ───────────────────────────── chaos ─────────────────────────────
  /** Gate crasher: n R04 cars barrel through the outbound booths at speed, snapping arms, some into the booths. */
  crash(r: TollRec, n: number): string {
    const tr = this.traffic();
    const p = r.plaza;
    if (!tr || !p?.ready) return 'error: no traffic / plaza not built';
    const sim = tr.sim, g = r.g, NB = TOLL.booths;
    const sd = g.out > 0 ? 0 : 1;
    let placed = 0;
    for (let k = 0; k < n * 3 && placed < n; k++) {
      const q = g.K + ((k * 7) % (NB - g.K));
      const road = tr.net.roadByKey(`toll:${g.id}.${sd}.${q}`);
      const lane = road?.lanes[0];
      if (!lane || !road?.alive) continue;
      const pArm = Math.abs(g.bc + g.out * 4 - (g.out > 0 ? g.s0 : g.s1));
      const kinds = ['muscle', 'coupe', 'suv', 'hatch', 'van'] as const;
      const i = sim.spawnAt(lane, Math.max(20, pArm - 120 - Math.random() * 120), kindOf(kinds[k % kinds.length]).index, 34, 0);
      if (i < 0) continue;
      lane.closures = [];
      sim.flags[i] |= F_SCRIPTED;
      sim.v0f[i] = 4;
      this.crashers.push({ i, seed: sim.seed[i], b: sd * NB + q, rec: r, t: 12, hit: Math.random() < 0.6 });
      placed++;
    }
    return placed ? `💥 gate crasher: ${placed} cars ram the booths of ${g.name}` : 'error: no open booth lanes yet (wait for traffic)';
  }

  private stepCrashers(dt: number): void {
    if (!this.crashers.length) return;
    const tr = this.traffic();
    if (!tr) {
      this.crashers.length = 0;
      return;
    }
    const sim = tr.sim, o = this.ctx.origin.offset;
    for (let k = this.crashers.length - 1; k >= 0; k--) {
      const c = this.crashers[k];
      c.t -= dt;
      const ok = (sim.flags[c.i] & F_ALIVE) !== 0 && sim.seed[c.i] === c.seed;
      const p = c.rec.plaza;
      if (!ok || !p?.ready || c.t <= 0) {
        if (ok) sim.v0f[c.i] = 1;
        this.crashers.splice(k, 1);
        continue;
      }
      const g = c.rec.g;
      const dx = sim.x[c.i] - g.cx, dz = sim.z[c.i] - g.cz;
      const s = g.bc + dx * g.tx + dz * g.tz;
      const ds = (s - g.bc) * g.out;
      if (ds > -2) {
        // at the booth: through the arm, and most of them into the booth itself
        if (!p.armDown[c.b]) p.breakArm(c.b, null, 30);
        if (c.hit && !p.boothDown[c.b]) {
          p.breakBooth(c.b, null);
          _v.set(sim.x[c.i] - o.x, sim.y[c.i] + 0.5, sim.z[c.i] - o.z);
          tr.blast(_v, 6, 1.6);
        }
        sim.v0f[c.i] = 1;
        this.crashers.splice(k, 1);
      }
    }
  }

  // ───────────────────────────── reset ─────────────────────────────
  resetRec(r: TollRec): void {
    r.plaza?.restore();
    r.jam?.reset();
    r.counts = {};
    r.items = 0;
    r.carSeen.clear();
    r.inside = false;
  }

  restoreAll(): void {
    for (const r of this.list) this.resetRec(r);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel(NAME);
    for (const r of this.list) {
      r.near = false;
      r.busy = false;
      this.unloadRec(r);
    }
    this.recs.clear();
    this.list = [];
    this.marks.clearAll();
    this.slip.dispose();
    this.ctx.game.holdTimeScale(NAME, null);
  }

  /** Short state for gca.json / fstate. */
  nearState(): Record<string, unknown> | null {
    const r = this.nearestRec();
    if (!r) return null;
    const p = r.plaza;
    return {
      id: r.g.id, name: r.g.name, d: Math.round(r.dist), built: !!p?.ready, guaranteed: r.g.guaranteed,
      jam: r.jam ? { km: +(r.jam.length / 1000).toFixed(1), dormant: r.jam.stats.dormant, promoted: r.jam.stats.promoted, tankers: r.jam.stats.tankers, tankersGone: r.jam.stats.tankersGone, on: r.jam.on } : null,
      arms: p?.stats.arms ?? 0, booths: p?.stats.booths ?? 0, canopy: p ? { panels: p.stats.panels, columns: p.stats.columns, folding: p.folding } : null,
      tower: p ? { storeys: p.stats.storeys, down: p.towerDown } : null, served: p?.stats.served ?? 0,
      receipt: { pending: receiptTotal(r.counts), best: this.bestOf(r.g.id), bestShort: short(this.bestOf(r.g.id)) },
    };
  }
}
