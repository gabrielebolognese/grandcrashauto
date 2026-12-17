import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Highways } from '../../highway/Highways';
import { CONFIG } from '../../config';
import { getNode, ij, presentIncident, type EdgeRef } from '../../highway/net/lattice';
import { getRoute, laneStart, laneWOf, type EdgeRoute } from '../../highway/net/route';
import { tubeOf, tubePointAt, type SeaTube, type TubePt } from '../../highway/net/seatube';
import { earthHidden } from '../../world/flat';
import { blankHandoff } from '../../game/control/carPlayable';
import { LiveMarks } from '../../world/liveMarks';
import { SHELTER } from '../../world/shelter';
import { TUBE } from './config';
import { Tube } from './Tube';
import { SHELL, tubeKit } from './kit';
import { Flood, floodMaterial } from './Flood';
import { Floats, TubeCam } from './Float';
import { Outside } from './Outside';
import { warmMaterials } from '../../core/warm';

const NAME = 'seatube';
const HF40 = 0.4 * (8.7 - 1.2); // a segment still floats when its bores are < 40 % flooded
const _pt: TubePt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
const _proj = new Float64Array(4);
const _v = new THREE.Vector3();

export interface TubeRec {
  t: SeaTube;
  dist: number;
  tube: Tube | null;
  flood: Flood | null;
  outside: Outside | null;
  busy: boolean;
  /** segments floated away this session (kept across unload / rebuild) */
  floated: Set<number>;
  /** portals (ABSOLUTE) */
  pa: { x: number; z: number };
  pb: { x: number; z: number };
}

export type GoWhere = 'gallery' | 'portal' | 'vent' | 'far';

/**
 * T5-N07 · the Sea Tube runtime: finds the tube routes Highways has routed (1 Hz), builds the near ones (sliced),
 * runs their floods, answers the dry-shelter question (SHELTER.fn: water physics + underwater look), the 🌊 TUBE
 * context button, `tube go` (near: fade + place; far: a sliced lattice search for the nearest tube edge first).
 */
export class TubeSystem implements FeatureSystem {
  readonly name = NAME;
  readonly recs = new Map<string, TubeRec>();
  list: TubeRec[] = [];
  private checked = new WeakSet<EdgeRoute>();
  private jobs: { rec: TubeRec | null; gen: Generator<void, unknown> }[] = [];
  private task: TaskHandle | null = null;
  private scanT = 0;
  private clock = 0;
  private hidden = false;
  private offs: (() => void)[] = [];
  readonly marks: LiveMarks;
  pendingGo: { until: number } | null = null;
  pendingCmds: string[] = [];
  private buttonRec: TubeRec | null = null;
  private chip: ReturnType<GameContext['ui']['addButton']> | null = null;
  private chipOn = false;
  private chipT = 0;
  searching = false;
  private slowT = 0;
  readonly floats: Floats;
  private cam = new TubeCam();
  readonly stats = { tubes: 0, built: 0, breaches: 0, floods: 0, floated: 0, blasts: 0 };

  constructor(private ctx: GameContext) {
    this.marks = new LiveMarks(ctx, 2, 6);
    this.floats = new Floats(ctx);
    ctx.ui.addButton({
      id: 'seatube.go', slot: 'context', label: 'TUBE', icon: '🌊', modes: ['car'], priority: 3,
      visible: () => !!this.buttonRec,
      onPress: () => {
        const r = this.buttonRec;
        if (r) ctx.events.emit('toast', { text: this.go(r, 'gallery'), ms: 2200 });
      },
    });
    this.chip = ctx.ui.addButton({
      id: 'seatube.flood', slot: 'chip', label: 'FLOOD', icon: '🌊', modes: 'all', priority: 5,
      visible: () => this.chipOn,
    });
  }

  /** 🌊 FLOOD chip (4 Hz): you are in a flooding tube → how far behind you the front is, in seconds. */
  private floodChip(): void {
    const ctx = this.ctx, o = ctx.origin.offset;
    const p = ctx.engine.camera.position;
    let on = false;
    for (const r of this.list) {
      const f = r.flood, tb = r.tube;
      if (!f?.active || !tb?.ready || !Number.isFinite(f.frontHi)) continue;
      if (!tb.project(p.x + o.x, p.y, p.z + o.z, tb.W + 2, _proj)) continue;
      const s = _proj[0];
      if (s < r.t.c0 - 300 || s > r.t.c1 + 300) continue;
      // the nearer front edge (beyond you on either side), its speed
      const d = s > f.frontHi ? s - f.frontHi : s < f.frontLo ? f.frontLo - s : 0;
      const v = Math.max(0.5, f.frontSpeed);
      const label = d <= 0 ? 'FLOOD · IN THE WATER' : `FLOOD ${Math.min(99, d / v).toFixed(1)} s behind`;
      this.chip?.setLabel(label);
      on = true;
      break;
    }
    this.chipOn = on;
  }

  hw(): Highways | null {
    return (this.ctx.highways as unknown as Highways | undefined) ?? null;
  }

  init(): void {
    SHELTER.fn = this.shelter;
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    wg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
    const kit = tubeKit(this.ctx);
    warmMaterials(this.ctx, [
      { material: floodMaterial(), geometry: wg },
      { material: kit.mat, geometry: kit.bore, shadow: true },
    ]);
    const D = this.ctx.damage;
    if (D) this.offs.push(D.onRestore((o) => {
      for (const r of this.list) {
        if (o?.near && r.tube) {
          r.tube.root.getWorldPosition(_v);
          if (_v.distanceTo(o.near) > (o.radius ?? 0) + 5000) continue;
        }
        this.resetRec(r);
      }
    }));
    this.offs.push(this.ctx.events.on('physicsBudget.cleanup', () => {
      // (the budget removes the tracked float bodies itself: their onRemove drops the visuals)
      this.stats.floated = this.floats.count;
    }));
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
        reportError('[seatube] scan failed', err);
      }
    }
    for (let i = 0; i < this.list.length; i++) {
      const r = this.list[i];
      if (!r.tube?.ready) continue;
      try {
        r.tube.update(dt, rdt);
        r.flood?.update(dt, rdt, r.dist);
        r.outside?.update(rdt);
      } catch (err) {
        reportError('[seatube] update failed', err);
      }
    }
    this.floats.update();
    this.chipT -= rdt;
    if (this.chipT <= 0) {
      this.chipT = 0.25;
      this.floodChip();
    }
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale(NAME, null);
    }
    this.marks.update();
  }

  fixedUpdate(dt: number): void {
    for (let i = 0; i < this.list.length; i++) {
      const f = this.list[i].flood;
      if (f) f.fixedUpdate(dt);
    }
    if (this.floats.list.length) this.floats.fixedUpdate(dt);
  }

  slowMo(scale: number, seconds: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.ctx.game.holdTimeScale(NAME, scale);
    this.slowT = seconds;
  }

  focusX(): number {
    return this.ctx.engine.camera.position.x + this.ctx.origin.offset.x;
  }
  focusZ(): number {
    return this.ctx.engine.camera.position.z + this.ctx.origin.offset.z;
  }

  private setHidden(on: boolean): void {
    this.hidden = on;
    for (const r of this.list) if (r.tube) r.tube.root.visible = !on;
  }

  private scan(): void {
    const hw = this.hw();
    if (!hw) return;
    for (const r of hw.trafficRoutes()) {
      if (!r.desc.ref.tube || this.checked.has(r)) continue;
      this.checked.add(r);
      const t = tubeOf(r);
      if (t && !this.recs.has(t.id)) this.addRec(t);
    }
    const fx = this.focusX(), fz = this.focusZ();
    let built = 0;
    let btn: TubeRec | null = null, bd = Infinity;
    const veh = this.ctx.vehicle, o = this.ctx.origin.offset;
    const carOk = !!(veh?.active && veh.object && this.ctx.game.mode === 'car');
    const px = carOk ? veh.object!.position.x + o.x : fx, pz = carOk ? veh.object!.position.z + o.z : fz;
    for (const r of [...this.list]) {
      const t = r.t;
      const dx = Math.max(t.minX - fx, 0, fx - t.maxX), dz = Math.max(t.minZ - fz, 0, fz - t.maxZ);
      r.dist = len2(dx, dz);
      if (r.dist > TUBE.dropRadius + 8000) {
        this.dropRec(r);
        continue;
      }
      if (!r.tube && !r.busy && r.dist < TUBE.nearRadius) this.buildRec(r);
      else if (r.tube && !r.busy && r.dist > TUBE.dropRadius && !r.flood?.active) this.unloadRec(r);
      if (r.tube?.ready) built++;
      if (carOk) {
        const d = Math.min(len2(px - r.pa.x, pz - r.pa.z), len2(px - r.pb.x, pz - r.pb.z));
        if (d < TUBE.buttonR && d < bd) {
          bd = d;
          btn = r;
        }
      }
    }
    const onHw = btn ? !!this.ctx.world.isOnHighway?.(px - o.x, pz - o.z) : false;
    this.buttonRec = onHw ? btn : null;
    this.stats.tubes = this.recs.size;
    this.stats.built = built;
    const pg = this.pendingGo;
    if (pg) {
      const r = this.nearestRec();
      if (r?.tube?.ready && r.dist < 2500) {
        this.pendingGo = null;
        const cmds = this.pendingCmds.splice(0);
        for (const c of cmds) this.ctx.events.emit('toast', { text: this.ctx.commands.run(c).split('\n')[0].slice(0, 110), ms: 2200 });
      } else if (this.clock > pg.until) {
        this.pendingGo = null;
        this.pendingCmds.length = 0;
      }
    }
  }

  addRec(t: SeaTube): TubeRec {
    const old = this.recs.get(t.id);
    if (old) return old;
    tubePointAt(t.route, t.c0, 0, _pt);
    const pa = { x: _pt.x, z: _pt.z };
    tubePointAt(t.route, t.c1, 0, _pt);
    const pb = { x: _pt.x, z: _pt.z };
    const rec: TubeRec = { t, dist: Infinity, tube: null, flood: null, outside: null, busy: false, floated: new Set(), pa, pb };
    this.recs.set(t.id, rec);
    this.list = [...this.recs.values()];
    return rec;
  }

  private dropRec(r: TubeRec): void {
    if (r.busy) return;
    if (r.tube) this.unloadRec(r);
    this.recs.delete(r.t.id);
    this.list = [...this.recs.values()];
  }

  nearestRec(): TubeRec | null {
    let best: TubeRec | null = null;
    for (const r of this.list) if (!best || r.dist < best.dist) best = r;
    return best;
  }

  private buildRec(r: TubeRec): void {
    const tube = new Tube(this.ctx, r.t, {
      breach: (s, side, area, what) => this.onBreach(r, s, side, area, what),
    });
    r.tube = tube;
    this.queue(r, (function* (sys: TubeSystem) {
      sys.ctx.engine.scene.add(tube.root);
      tube.syncRoot();
      yield* tube.buildGen();
      for (const k of r.floated) tube.setSegmentIn(k, false);
      r.flood = new Flood(sys.ctx, tube, sys);
      yield;
      try {
        r.outside = new Outside(sys.ctx, tube);
      } catch (err) {
        reportError('[seatube] outside failed', err);
      }
    })(this));
  }

  private unloadRec(r: TubeRec): void {
    if (this.ctx.cameraRig.override === this.cam) this.ctx.cameraRig.setOverride?.(null, 0.5);
    r.flood?.dispose();
    r.flood = null;
    r.outside?.dispose();
    r.outside = null;
    r.tube?.dispose();
    r.tube = null;
  }

  resetRec(r: TubeRec): void {
    r.outside?.restore();
    if (r.tube) {
      this.floats.clear(r.tube);
      for (const k of r.floated) r.tube.setSegmentIn(k, true);
    }
    r.floated.clear();
    r.tube?.restoreAll();
    r.flood?.reset();
    this.stats.floated = this.floats.count;
  }

  // ───────────────────────────── float / blast / watch ─────────────────────────────
  /** Cut segment n (−1: an intact dry one near the middle, off the gallery) free: it rises and breaches. */
  floatSegment(r: TubeRec, n: number): string | null {
    const tb = r.tube, f = r.flood;
    if (!tb?.ready || !f) return null;
    const t = r.t;
    const ok = (k: number) => k >= 1 && k < t.nSeg - 1 && tb.segIn[k] && f.depthAt((t.joints[k] + t.joints[k + 1]) / 2, 1) < HF40 && f.depthAt((t.joints[k] + t.joints[k + 1]) / 2, -1) < HF40 && t.surf - tb.jy[k] > 14;
    let k = n;
    if (!(k >= 0 && ok(k))) {
      k = -1;
      const mid = (t.w0 + t.w1) / 2;
      let bd = Infinity;
      for (let j = 1; j < t.nSeg - 1; j++) {
        if (!ok(j) || tb.galOf(j) >= 0 || t.vents.includes(j) || t.vents.includes(j + 1)) continue;
        const sm = (t.joints[j] + t.joints[j + 1]) / 2;
        const d = Math.abs(sm - mid) + (t.joints[j] < t.w0 + 200 || t.joints[j + 1] > t.w1 - 200 ? 1e6 : 0);
        if (d < bd) {
          bd = d;
          k = j;
        }
      }
    }
    if (k < 0) return null;
    tb.killJoint(k);
    tb.killJoint(k + 1);
    const fl = this.floats.launch(tb, k);
    if (!fl) return null;
    r.floated.add(k);
    this.stats.floated = this.floats.count;
    return `🐋 segment ${k} of the ${t.name} tears free of the trench: ${Math.round(t.surf - tb.jy[k])} m of sea above it`;
  }

  forceBlast(r: TubeRec): string {
    const f = r.flood;
    if (!f) return 'error: the tube is not built';
    if (!f.active) {
      // flood it from the near end first: the air has to go somewhere
      r.tube?.killJoint(1);
    }
    f.blast(1);
    return `💨 the trapped air of the ${r.t.name} blows out of its far portal`;
  }

  watch(r: TubeRec): string {
    const ctx = this.ctx;
    if (!ctx.cameraRig.setOverride) return 'error: no camera override here';
    const cam = this.cam;
    const tgt = { p: new THREE.Vector3(), r: 120 };
    cam.target = () => {
      const fl = this.floats.last();
      if (fl) {
        tgt.p.copy(fl.group.position);
        tgt.r = 150;
        return tgt;
      }
      const f = r.flood;
      if (f?.active && Number.isFinite(f.frontHi)) {
        f.pointAt(f.frontHi, 0, 3, tgt.p);
        tgt.r = 28;
        return tgt;
      }
      if (!r.tube?.ready) return null;
      r.flood?.pointAt((r.t.gal0 + r.t.gal1) / 2, 0, 4, tgt.p) ?? null;
      tgt.r = 60;
      return tgt;
    };
    cam.reset();
    ctx.cameraRig.setOverride(cam);
    return `🎥 watching the ${r.t.name} (C / any camera drag ends it)`;
  }

  private onBreach(r: TubeRec, s: number, side: number, area: number, what: 'glass' | 'joint' | 'vent'): void {
    this.stats.breaches++;
    r.flood?.breach(s, side, area, what);
    if (what === 'glass') r.outside?.startle();
    const t = r.t;
    tubePointAt(t.route, s, 0, _pt);
    this.marks.ring('collapse', _pt.x, _pt.z, 260, `🌊 ${t.name}`);
  }

  // ───────────────────────────── jobs ─────────────────────────────
  private queue(rec: TubeRec | null, gen: Generator<void, unknown>): void {
    if (rec) rec.busy = true;
    this.jobs.push({ rec, gen });
    if (!this.task || this.task.done || this.task.cancelled) this.task = this.ctx.tasks.enqueue(NAME, this.runJobs);
  }

  private readonly runJobs = (): boolean => {
    const t0 = performance.now();
    const budget = this.ctx.ui.fadeCovered ? 6 : TUBE.budgetMs;
    while (this.jobs.length) {
      const j = this.jobs[0];
      let done = true;
      try {
        done = !!j.gen.next().done;
      } catch (err) {
        reportError('[seatube] job failed', err);
        done = true;
        if (j.rec?.tube && !j.rec.tube.ready) {
          j.rec.tube.dispose();
          j.rec.tube = null;
        }
      }
      if (done) {
        this.jobs.shift();
        if (j.rec) j.rec.busy = false;
      }
      if (performance.now() - t0 > budget) return false;
    }
    return true;
  };

  // ───────────────────────────── dry shelter ─────────────────────────────
  /** SHELTER.fn: LOCAL point inside a built tube's dry bore → 1 (2 in the gallery), else 0 (flooded = 0). */
  readonly shelter = (x: number, y: number, z: number): number => {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    for (let i = 0; i < this.list.length; i++) {
      const r = this.list[i];
      const tb = r.tube;
      if (!tb?.ready) continue;
      const t = r.t;
      if (ax < t.minX || ax > t.maxX || az < t.minZ || az > t.maxZ) continue;
      if (!tb.project(ax, y, az, tb.W + 1.4, _proj)) continue;
      const s = _proj[0], l = _proj[1], h = _proj[2], k = _proj[3];
      if (s < t.c0 - 2 || s > t.c1 + 2 || h < -2.5 || h > SHELL.y1) continue;
      if (!tb.segIn[k]) return 0;
      if (r.flood && r.flood.wetAt(s, l, h)) return 0;
      return tb.galOf(k) >= 0 ? 2 : 1;
    }
    return 0;
  };

  // ───────────────────────────── go ─────────────────────────────
  poseFor(r: TubeRec, what: GoWhere): { x: number; y: number; z: number; yaw: number; speed: number; label: string } {
    const t = r.t, rt = t.route;
    const lane = laneStart(rt.cls) + 1.5 * laneWOf(rt.cls);
    if (what === 'vent' && t.vents.length) {
      const k = t.vents[0];
      tubePointAt(rt, t.joints[k], 0, _pt);
      const yaw = Math.atan2(_pt.tx, _pt.tz);
      // the helipad: 13 m off the island centre (island frame: −z' = against the tube direction)
      return { x: _pt.x - _pt.tx * 13, y: t.surf + 3.6, z: _pt.z - _pt.tz * 13, yaw, speed: 0, label: 'on the vent island (helipad), the tube 30 m below you' };
    }
    if (what === 'portal') {
      const s = Math.max(30, t.c0 - 260);
      tubePointAt(rt, s, lane, _pt);
      return { x: _pt.x, y: _pt.y + 0.6, z: _pt.z, yaw: Math.atan2(_pt.tx, _pt.tz), speed: 12, label: `the approach ramp, ${Math.round(t.c0 - s)} m before the portal` };
    }
    const s = Math.max(t.c0 + 20, t.gal0 - TUBE.tubeBack);
    tubePointAt(rt, s, lane, _pt);
    return { x: _pt.x, y: _pt.y + 0.6, z: _pt.z, yaw: Math.atan2(_pt.tx, _pt.tz), speed: TUBE.tubeSpeed, label: `in the tube, ${Math.round(t.gal0 - s)} m before the glass gallery at ${Math.round(TUBE.tubeSpeed * 3.6)} km/h` };
  }

  go(r: TubeRec, what: GoWhere): string {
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
        this.pendingGo = { until: this.clock + 25 };
      } catch (err) {
        reportError('[seatube] go failed', err);
      }
    };
    ctx.ui.fade(once);
    window.setTimeout(once, 1500);
    return `🌊 ${r.t.name} (${((r.t.c1 - r.t.c0) / 1000).toFixed(1)} km, ${Math.round(r.t.depth)} m down): ${pose.label}`;
  }

  /** `tube go` with no tube known nearby: a sliced spiral search over the lattice for the nearest tube edge. */
  goFar(what: GoWhere): string {
    if (this.searching) return '🌊 still searching for a sea tube…';
    this.searching = true;
    const fx = this.focusX(), fz = this.focusZ();
    this.queue(null, this.searchGen(fx, fz, what));
    return '🌊 looking for the nearest sea tube (they cross wide straits and sounds under the water)…';
  }

  private *searchGen(fx: number, fz: number, what: GoWhere): Generator<void, void> {
    const C = CONFIG.highway;
    const ic = Math.round(fx / C.cell), jc = Math.round((C.rowZ0 - fz) / C.cell);
    let found: EdgeRef | null = null, fd = Infinity;
    try {
      for (let ring = 0; ring <= 22 && !found; ring++) {
        let n = 0;
        for (let i = ic - ring; i <= ic + ring; i++) for (let j = jc - ring; j <= jc + ring; j++) {
          if (Math.max(Math.abs(i - ic), Math.abs(j - jc)) !== ring) continue;
          const key = ij(i, j);
          const node = getNode(key);
          if ((++n & 1) === 0) yield; // (a cold junction + its 4 chords cost a few ms: two per slice)
          if (!node) continue;
          for (const e of presentIncident(key)) {
            if (!e.tube) continue;
            const d = len2(node.x - fx, node.z - fz);
            if (d < fd) {
              fd = d;
              found = e;
            }
          }
        }
      }
    } finally {
      this.searching = false;
    }
    if (!found) {
      this.ctx.events.emit('toast', { text: '🌊 no sea tube within 90 km (they need a wide strait between two dry junctions)', ms: 3000 });
      return;
    }
    const key = found.key;
    yield;
    // route it behind the fade, then go
    const ctx = this.ctx;
    ctx.ui.fade(() => {
      try {
        const rt = getRoute(key);
        const t = rt ? tubeOf(rt) : null;
        if (!t) {
          ctx.events.emit('toast', { text: '🌊 that tube did not route (try again elsewhere)', ms: 2500 });
          return;
        }
        const rec = this.addRec(t);
        const pose = this.poseFor(rec, what === 'far' ? 'gallery' : what);
        const o = ctx.origin.offset;
        const hd = blankHandoff();
        hd.position.set(pose.x - o.x, pose.y, pose.z - o.z);
        hd.yaw = pose.yaw;
        hd.grounded = true;
        hd.velocity.set(Math.sin(pose.yaw) * pose.speed, 0, Math.cos(pose.yaw) * pose.speed);
        if (ctx.game.state !== 'driving') ctx.game.play();
        if (ctx.game.mode === 'plane') ctx.planes.backToCar();
        else if (ctx.game.mode !== 'car') void ctx.control.become('car');
        ctx.control.place(hd);
        ctx.fx.clearAll();
        this.pendingGo = { until: this.clock + 25 };
        ctx.events.emit('toast', { text: `🌊 ${t.name}: ${pose.label}`, ms: 2600 });
      } catch (err) {
        reportError('[seatube] far go failed', err);
      }
    });
  }

  // ───────────────────────────── teardown ─────────────────────────────
  dispose(): void {
    if (SHELTER.fn === this.shelter) SHELTER.fn = null;
    this.ctx.tasks.cancel(NAME);
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.floats.clear(null);
    for (const r of this.list) this.unloadRec(r);
    this.recs.clear();
    this.list = [];
    this.ctx.game.holdTimeScale(NAME, null);

  }
}
