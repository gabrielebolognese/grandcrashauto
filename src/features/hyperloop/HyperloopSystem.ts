import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { earthHidden } from '../../world/flat';
import type { DestructibleHandle } from '../damage/types';
import { LOOP } from './config';
import { AIRPORT_GATE, AirportCellsPending, airportCellKnown, airportSiteAtCell } from '../airports/gen';
import { cellLinesJob, homeLine, lineY, profileJob, project, stationAtSection, type LoopLine } from './gen';
import { cabinGeometry, podGeometry, portalGeometry, PYLON_H, pylonGeometry, pylonVariant, shaftGeometry, stationGeometry, tubeGeometry } from './geo';
import { farLineMaterial, structMaterial, tubeMaterial } from './materials';
import { LoopSound } from './sound';
import { LineRT, Pod, quatFromDir, seedPods, STOP_IN, trackDir, trackPos, type Cascade } from './track';

const NAME = 'hyperloop';
const SRC = 'hyperloop';
const STATIC_CAP = 1400;
const POD_CAP = 64;
const UP = new THREE.Vector3(0, 1, 0);

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _fx = new THREE.Vector3();
const _fx2 = new THREE.Vector3();
const _dmgP = new THREE.Vector3();
const _dmgV = new THREE.Vector3();
const _evP = new THREE.Vector3();
const _evV = new THREE.Vector3();
const _regC = new THREE.Vector3();
const _regH = new THREE.Vector3();
const _e = new THREE.Euler();
const _tp = { x: 0, y: 0, z: 0 };
const _tp2 = { x: 0, y: 0, z: 0 };
const _pr = { s: 0, lat: 0 };
const _farSel: LineRT[] = [];
const _leg: [number, number] = [0, 0];

declare module '../../core/events' {
  interface GameEvents {
    /** Y09: a tube section was blown open (cause 'hit' | 'pylon' | 'command'). position LOCAL (shared temp). */
    'hyperloop.break': { lineId: string; section: number; position: THREE.Vector3; cause: string };
    /** Y09: a pod left the tube through a gap (position LOCAL, velocity m/s: shared temps). */
    'hyperloop.podEscape': { lineId: string; pod: number; position: THREE.Vector3; velocity: THREE.Vector3; rider: boolean };
    /** Y09: an escaped pod came to rest (wreck) or sank. */
    'hyperloop.podWreck': { lineId: string; pod: number; position: THREE.Vector3; flown: number; water: boolean };
  }
}

interface Reg {
  rt: LineRT;
  k: number;
  pylon: boolean;
  h: DestructibleHandle | null;
  cols: number[];
}

/**
 * Y09 · Hyperloop tube (T5). Lines are pure data (gen.ts, ABSOLUTE); this system streams them around the camera:
 * the near window (tube InstancedMesh + ONE BatchedMesh for pylons / stations / portals / pods), the far ribbon,
 * D01 handles (sections hp 250 glass, pylons hp 800) within regR, fixed colliders within colR (4 thin slabs per
 * section: pods inside never touch them), pods on a kinematic schedule, gaps that launch pods as analytic ballistic
 * bodies (+ a kinematic shove capsule near the player), the glass-avalanche cascade, wrecks, fires, sounds.
 */
export class HyperloopSystem implements FeatureSystem {
  readonly name = NAME;
  readonly lines = new Map<string, LineRT>();
  private lineIdx = new Map<LineRT, number>();
  /** Lattice cells: a token per queued cell (`done` once its lines are in); a forgotten cell's job aborts. */
  private cells = new Map<string, { done: boolean }>();
  private lineSeq = 0;
  /** Bumped when the line set changes (far ribbon rebuild). */
  private linesVer = 0;
  private farVer = -1;
  private farCx = NaN;
  private farCz = NaN;
  private scanT = 0;
  private homeQueued = false;
  // render
  private batch: THREE.BatchedMesh | null = null;
  private gidPyl: number[] = [];
  private gidPylLo: number[] = [];
  private gidStation = -1;
  private gidShaft = -1;
  private gidPortal = -1;
  private gidPod = -1;
  private podIds: number[] = [];
  private staticIds: number[] = [];
  private staticUsed = 0;
  private tube: THREE.InstancedMesh | null = null;
  private tubeState: THREE.InstancedBufferAttribute | null = null;
  private tubeCap = 1600;
  private far: THREE.Mesh | null = null;
  readonly cabin: THREE.Mesh;
  private ax0 = 0;
  private az0 = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private dirty = true;
  private winLo = new Map<LineRT, [number, number]>();
  private warm: THREE.Object3D[] = [];
  private warmT = 0;
  // near physics + D01
  private regs = new Map<number, Reg>();
  private regT = 0;
  private seen = new Set<number>();
  private pendingBreaks: { rt: LineRT; k: number; cause: string }[] = [];
  private pendingPylons: { rt: LineRT; k: number }[] = [];
  // pods
  /** The pod the player rides (Rider sets it). */
  riding: Pod | null = null;
  /** Hide the ridden pod's exterior (cabin view). */
  hideRidden = false;
  private slowT = -1;
  /** The rider's camera trauma (Rider sets it: the rig's own shake is overwritten in pod mode). */
  riderShake: (k: number) => void = () => undefined;
  readonly sound: LoopSound;
  private unsub: (() => void)[] = [];
  private bursts = 0;
  private clock = 0;
  private hidden = false;

  constructor(readonly ctx: GameContext) {
    this.sound = new LoopSound(ctx);
    const cab = new THREE.Mesh(cabinGeometry(), structMaterial());
    cab.name = 'hyperloop-cabin';
    cab.userData.owner = NAME;
    cab.userData.noOriginShift = true;
    cab.frustumCulled = false;
    cab.visible = false;
    this.cabin = cab;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  init(): void {
    const ctx = this.ctx;
    const mat = structMaterial();
    // geometries → one BatchedMesh
    const geos: THREE.BufferGeometry[] = [];
    for (let v = 0; v < PYLON_H.length; v++) geos.push(pylonGeometry(v, false));
    for (let v = 0; v < PYLON_H.length; v++) geos.push(pylonGeometry(v, true));
    const station = stationGeometry();
    const shaft = shaftGeometry();
    const portal = portalGeometry();
    const pod = podGeometry();
    geos.push(station, shaft, portal, pod);
    let verts = 0;
    for (const g of geos) verts += g.getAttribute('position').count;
    const b = new THREE.BatchedMesh(STATIC_CAP + POD_CAP, verts + 64, 0, mat);
    b.name = 'hyperloop-batch';
    b.userData.owner = NAME;
    b.userData.noOriginShift = true;
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.sortObjects = false;
    b.castShadow = ctx.quality.level !== 'low';
    b.receiveShadow = true;
    const ids = geos.map((g) => b.addGeometry(g));
    const nv = PYLON_H.length;
    this.gidPyl = ids.slice(0, nv);
    this.gidPylLo = ids.slice(nv, 2 * nv);
    this.gidStation = ids[2 * nv];
    this.gidShaft = ids[2 * nv + 1];
    this.gidPortal = ids[2 * nv + 2];
    this.gidPod = ids[2 * nv + 3];
    for (let i = 0; i < POD_CAP; i++) {
      const id = b.addInstance(this.gidPod);
      b.setVisibleAt(id, false);
      this.podIds.push(id);
    }
    for (let i = 0; i < STATIC_CAP; i++) {
      const id = b.addInstance(this.gidPyl[0]);
      b.setVisibleAt(id, false);
      this.staticIds.push(id);
    }
    ctx.engine.scene.add(b);
    this.batch = b;
    // glass tube
    const tg = tubeGeometry();
    const st = new THREE.InstancedBufferAttribute(new Float32Array(this.tubeCap), 1);
    st.setUsage(THREE.DynamicDrawUsage);
    tg.setAttribute('aState', st);
    const tube = new THREE.InstancedMesh(tg, tubeMaterial(), this.tubeCap);
    tube.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    tube.count = 0;
    tube.name = 'hyperloop-tube';
    tube.userData.owner = NAME;
    tube.userData.noOriginShift = true;
    tube.frustumCulled = false;
    tube.renderOrder = 2;
    ctx.engine.scene.add(tube);
    this.tube = tube;
    this.tubeState = st;
    ctx.engine.scene.add(this.cabin);
    this.applyQuality();
    this.warmUp(pod);
    const ev = ctx.events;
    this.unsub.push(
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('originShift', () => {
        this.dirty = true;
      }),
    );
    const off = ctx.damage?.onRestore?.((o) => {
      if (o?.near) this.repairNear(o.near, o.radius ?? 0);
      else this.repairAll();
    });
    if (off) this.unsub.push(off);
    // the home line first (its profile is sliced; the lattice cells follow from the scan)
    this.queueHome();
  }

  private warmUp(pod: THREE.BufferGeometry): void {
    const ctx = this.ctx;
    try {
      warmMaterials(ctx, [{ material: tubeMaterial(), instanced: true }, { material: farLineMaterial() }, { material: structMaterial(), shadow: true }]);
      const b = new THREE.BatchedMesh(1, pod.getAttribute('position').count + 8, 0, structMaterial());
      const id = b.addInstance(b.addGeometry(pod));
      b.setMatrixAt(id, new THREE.Matrix4().makeTranslation(0, -900, 0));
      b.frustumCulled = false;
      b.castShadow = true;
      b.userData.warmup = true;
      b.userData.perfOwner = NAME;
      b.name = 'hyperloop-warm';
      ctx.engine.scene.add(b);
      this.warm.push(b);
    } catch (err) {
      reportError('[hyperloop] warm-up failed', err);
    }
  }

  private applyQuality(): void {
    const low = this.ctx.quality.level === 'low';
    tubeMaterial().uniforms.uOpaque.value = low ? 1 : 0;
    if (this.batch) this.batch.castShadow = !low;
    this.dirty = true;
  }

  private nearR(): number {
    return this.ctx.quality.level === 'low' || this.ctx.quality.isMobile ? LOOP.nearLow : LOOP.near;
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.ctx.tasks.cancel(NAME);
    for (const r of this.regs.values()) this.dropReg(r);
    this.regs.clear();
    for (const rt of this.lines.values()) for (const p of rt.pods) this.dropBody(p);
    for (const o of [this.batch, this.tube, this.far, this.cabin, ...this.warm]) {
      if (!o) continue;
      o.removeFromParent();
      (o as THREE.Mesh).geometry?.dispose();
    }
    if (this.batch) this.batch.dispose();
    this.batch = null;
    this.tube = null;
    this.far = null;
    this.sound.dispose();
    if (this.slowT >= 0) this.ctx.game.holdTimeScale(NAME, null);
  }

  // ─────────────────────────────── line streaming ───────────────────────────────

  private queueHome(): void {
    if (this.homeQueued) return;
    this.homeQueued = true;
    let gen: Generator<void, void, void> | null = null;
    let line: LoopLine | null = null;
    this.ctx.tasks.enqueue(
      NAME,
      () => {
        if (this.ctx.streaming?.quiet) return false;
        const t0 = performance.now();
        if (!line) {
          line = homeLine(CONFIG.game.seed);
          if (this.lines.has(line.id)) return true;
          gen = profileJob(line);
          return false;
        }
        while (performance.now() - t0 < 1.5) {
          if (gen!.next().done) {
            this.addLine(line);
            return true;
          }
        }
        return false;
      },
      1,
    );
  }

  private addLine(L: LoopLine): void {
    if (this.lines.has(L.id)) return;
    const rt = new LineRT(L);
    rt.ready = true;
    seedPods(rt);
    this.lines.set(L.id, rt);
    this.lineIdx.set(rt, ++this.lineSeq);
    this.linesVer++;
    this.dirty = true;
  }

  /** A line far away leaves memory (its cell re-surveys it, same id, when the camera comes back). */
  private dropLine(rt: LineRT): void {
    for (const [key, r] of this.regs) {
      if (r.rt !== rt) continue;
      this.dropReg(r);
      this.regs.delete(key);
    }
    for (const p of rt.pods) this.dropBody(p);
    this.winLo.delete(rt);
    this.lineIdx.delete(rt);
    this.lines.delete(rt.L.id);
    this.linesVer++;
    this.dirty = true;
  }

  /** Every 2 s: lattice cells within 8 km of the camera get their lines resolved + profiled (sliced jobs). */
  private scan(cx: number, cz: number): void {
    const C = LOOP.cell;
    const r = 8000;
    for (let I = Math.floor((cx - r) / C); I <= Math.floor((cx + r) / C); I++) {
      for (let J = Math.floor((cz - r) / C); J <= Math.floor((cz + r) / C); J++) {
        const key = `${I}_${J}`;
        if (this.cells.has(key)) continue;
        const tok = { done: false };
        this.cells.set(key, tok);
        this.queueCell(I, J, key, tok);
      }
    }
  }

  private queueCell(I: number, J: number, key: string, tok: { done: boolean }): void {
    const seed = CONFIG.game.seed;
    let job = cellLinesJob(I, J, seed);
    let lines: LoopLine[] | null = null;
    let li = 0;
    let prof: Generator<void, void, void> | null = null;
    // ASK-T1-mxr3fr1o: the S01 sites of a far 60 km cell need airport cells nobody placed yet (S01's settle reads
    // them): with AIRPORT_GATE on, a cold one aborts the step (nothing memoized), goes to the placement worker and
    // the job restarts once it's placed (its settled cells are memo hits). After 8 s: one cell per slice here.
    let pending: number[] | null = null;
    let waitT0 = 0;
    this.ctx.tasks.enqueue(NAME, () => {
      // forgotten (the camera left: unloadFar) → abort; an arrival streams (ASK-T1-mxr54ygk) → wait
      if (this.cells.get(key) !== tok) return true;
      if (this.ctx.streaming?.quiet) return false;
      const t0 = performance.now();
      if (pending) {
        if (!this.cellsReady(pending, t0 - waitT0 > 8000)) return false;
        pending = null;
        job = cellLinesJob(I, J, seed);
      }
      while (performance.now() - t0 < 1.5) {
        if (!lines) {
          let r: IteratorResult<void, LoopLine[]>;
          AIRPORT_GATE.on++;
          try {
            r = job.next();
          } catch (err) {
            if (!(err instanceof AirportCellsPending)) throw err;
            pending = err.cells;
            waitT0 = t0;
            this.cellsReady(pending, false);
            return false;
          } finally {
            AIRPORT_GATE.on--;
          }
          if (r.done) lines = r.value.filter((l) => !this.lines.has(l.id));
          continue;
        }
        if (li >= lines.length) {
          tok.done = true;
          return true;
        }
        if (!prof) prof = profileJob(lines[li]);
        if (prof.next().done) {
          this.addLine(lines[li]);
          li++;
          prof = null;
        }
      }
      return false;
    });
  }

  /** Airport cells placed? Else they go to the placement worker (or, `sync` / no airports feature, one cell here). */
  private cellsReady(cells: readonly number[], sync: boolean): boolean {
    const api = this.ctx.airports;
    if (api && !sync) return api.prefetchCells(cells);
    for (let k = 0; k + 1 < cells.length; k += 2) {
      if (airportCellKnown(cells[k], cells[k + 1])) continue;
      airportSiteAtCell(cells[k], cells[k + 1]);
      return false;
    }
    return true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    // G07 flat worlds: the Earth's tubes go away (and their colliders / D01 handles with them)
    const hidden = earthHidden(ctx);
    if (hidden !== this.hidden) {
      this.hidden = hidden;
      for (const o of [this.batch, this.tube, this.far]) if (o) o.visible = !hidden;
      if (hidden) {
        for (const r of this.regs.values()) this.dropReg(r);
        this.regs.clear();
      }
      this.dirty = true;
    }
    if (hidden) return;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const cx = cam.x + off.x, cz = cam.z + off.z;
    if ((this.scanT -= ctx.engine.realDt) <= 0) {
      // ASK-T1-mxr54ygk: never on the frames of an arrival (streaming.quiet): the survey waits until it settled
      if (ctx.streaming?.quiet) this.scanT = 0.5;
      else {
        this.scanT = 2;
        try {
          this.unloadFar(cx, cz);
          this.scan(cx, cz);
        } catch (err) {
          reportError('[hyperloop] scan failed', err);
        }
      }
    }
    if (this.warm.length && (this.warmT += ctx.engine.realDt) > 6) {
      for (const o of this.warm) {
        o.removeFromParent();
        (o as THREE.BatchedMesh).dispose?.();
      }
      this.warm.length = 0;
    }
    // deferred D01 deaths (never mutate colliders inside a damage callback)
    if (this.pendingPylons.length) {
      const list = this.pendingPylons.splice(0);
      for (const b of list) this.dropPylon(b.rt, b.k);
    }
    if (this.pendingBreaks.length) {
      const list = this.pendingBreaks.splice(0);
      for (const b of list) this.breakSection(b.rt, b.k, b.cause, true);
    }
    this.bursts = 0;
    for (const rt of this.lines.values()) {
      if (rt.cascades.length) this.stepCascades(rt, dt);
      this.stepPods(rt, dt);
    }
    if (this.slowT >= 0 && (this.slowT -= ctx.engine.realDt) < 0) ctx.game.holdTimeScale(NAME, null);
    // near window
    const dx = cx - this.lastX, dz = cz - this.lastZ;
    if (this.dirty || !(dx * dx + dz * dz < LOOP.rebuildMove * LOOP.rebuildMove)) this.rebuild(cx, cz);
    if ((this.regT -= ctx.engine.realDt) <= 0) {
      this.regT = 0.4;
      this.syncRegs(cx, cz);
    }
    this.place();
    this.drawPods(cx, cz);
    this.syncFar(cx, cz);
  }

  /** Anchored meshes follow the origin (their matrices are relative to the anchor). */
  private place(): void {
    const off = this.ctx.origin.offset;
    if (this.batch) this.batch.position.set(this.ax0 - off.x, 0, this.az0 - off.z);
    if (this.tube) this.tube.position.set(this.ax0 - off.x, 0, this.az0 - off.z);
    if (this.far) this.far.position.set(-off.x, 0, -off.z);
  }

  /**
   * Lines far away (> 25 km) heal: broken sections rebuild "on unload", wrecked pods go back to the stations.
   * ASK-T1-mxr54ygk: lines > dropR away leave memory (every frame walked every line ever surveyed, and the far
   * ribbon was rebuilt from all of them: a growing hitch per teleport); cells > forgetR away are forgotten (a queued
   * job aborts) so they are surveyed again, same ids, on the way back.
   */
  private unloadFar(cx: number, cz: number): void {
    const drop2 = LOOP.dropR * LOOP.dropR;
    const homeId = homeLine(CONFIG.game.seed).id;
    for (const rt of this.lines.values()) {
      project(rt.L, cx, cz, _pr);
      const s = Math.max(0, Math.min(rt.L.len, _pr.s));
      const ex = rt.L.ax + rt.L.dx * s - cx, ez = rt.L.az + rt.L.dz * s - cz;
      const d2 = ex * ex + ez * ez;
      if (d2 < 25000 * 25000) continue;
      const ridden = this.riding !== null && this.riding.line === rt;
      if (d2 > drop2 && rt.L.id !== homeId && !ridden) {
        this.dropLine(rt);
        continue;
      }
      if (!rt.damaged && !rt.pods.some((p) => p.free)) continue;
      this.repairLine(rt);
    }
    const C = LOOP.cell, F = LOOP.forgetR;
    for (const key of this.cells.keys()) {
      const u = key.indexOf('_');
      const I = +key.slice(0, u), J = +key.slice(u + 1);
      const ex = Math.max(I * C - cx, 0, cx - (I + 1) * C), ez = Math.max(J * C - cz, 0, cz - (J + 1) * C);
      if (ex * ex + ez * ez > F * F) this.cells.delete(key);
    }
  }

  // ─────────────────────────────── near window ───────────────────────────────

  private rebuild(cx: number, cz: number): void {
    const b = this.batch, tube = this.tube, st = this.tubeState;
    if (!b || !tube || !st) return;
    this.dirty = false;
    this.lastX = cx;
    this.lastZ = cz;
    this.ax0 = Math.round(cx);
    this.az0 = Math.round(cz);
    const R = this.nearR();
    const loR = Math.min(1500, R * 0.4);
    let nt = 0;
    this.staticUsed = 0;
    for (const rt of this.lines.values()) {
      const L = rt.L;
      const prev = this.winLo.get(rt);
      if (prev) {
        for (let k = prev[0]; k <= prev[1]; k++) rt.inst[k] = -1;
        this.winLo.delete(rt);
      }
      if (!rt.ready || !L.y || !L.g || !L.tunnel) continue;
      project(L, cx, cz, _pr);
      if (Math.abs(_pr.lat) > R) continue;
      const half = Math.sqrt(R * R - _pr.lat * _pr.lat);
      const k0 = Math.max(0, Math.floor((_pr.s - half) / L.secLen));
      const k1 = Math.min(L.n - 1, Math.floor((_pr.s + half) / L.secLen));
      if (k0 > k1) continue;
      this.winLo.set(rt, [k0, k1]);
      const yaw = Math.atan2(L.dx, L.dz);
      const tun = L.tunnel, gy = L.g, yy = L.y;
      // tube sections
      for (let k = k0; k <= k1 && nt < this.tubeCap; k++) {
        if (rt.sec[k] === 2 || tun[k]) continue;
        const s0 = k * L.secLen;
        const x0 = L.ax + L.dx * s0 - this.ax0, z0 = L.az + L.dz * s0 - this.az0;
        _z.set(L.dx * L.secLen, yy[k + 1] - yy[k], L.dz * L.secLen);
        _w.copy(_z).normalize();
        _x.crossVectors(UP, _w).normalize();
        _y.crossVectors(_w, _x).normalize();
        _m.makeBasis(_x, _y, _z);
        _m.setPosition(x0, yy[k], z0);
        tube.setMatrixAt(nt, _m);
        st.setX(nt, rt.sec[k] === 1 ? 1 : rt.crack[k]);
        rt.inst[k] = nt++;
      }
      // pylons
      for (let k = k0; k <= k1 + 1; k++) {
        if (rt.pyl[k]) continue;
        const ta = k > 0 ? tun[k - 1] : 1, tb = k < L.n ? tun[k] : 1;
        if (ta && tb) continue;
        const h = yy[k] - LOOP.radius - 1.35 - gy[k];
        if (h < 0.4) continue;
        const s = k * L.secLen;
        const px = L.ax + L.dx * s, pz = L.az + L.dz * s;
        const ex = px - cx, ez = pz - cz;
        const lo = ex * ex + ez * ez > loR * loR;
        const v = pylonVariant(h);
        _m.makeRotationY(yaw);
        _m.setPosition(px - this.ax0, yy[k], pz - this.az0);
        if (!this.pushStatic((lo ? this.gidPylLo : this.gidPyl)[v], _m)) break;
      }
      // tunnel portals
      for (let k = Math.max(1, k0); k <= k1; k++) {
        if (tun[k - 1] === tun[k]) continue;
        const s = k * L.secLen;
        _m.makeRotationY(tun[k] ? yaw + Math.PI : yaw);
        _m.setPosition(L.ax + L.dx * s - this.ax0, yy[k], L.az + L.dz * s - this.az0);
        this.pushStatic(this.gidPortal, _m);
      }
      // stations + lift shafts (+X of the hall = left of A→B)
      for (const ks of L.stations) {
        if (ks < k0 - 1 || ks > k1 + 1) continue;
        const s = ks * L.secLen;
        const px = L.ax + L.dx * s - this.ax0, pz = L.az + L.dz * s - this.az0;
        _m.makeRotationY(yaw);
        _m.setPosition(px, yy[ks], pz);
        this.pushStatic(this.gidStation, _m);
        const lx = L.dz, lz = -L.dx; // left of A→B
        const top = yy[ks] - LOOP.radius + 0.2;
        const g0 = gy[ks] - 1;
        const hgt = Math.max(1, top - g0);
        _m.makeRotationY(yaw);
        _m2.makeScale(1, hgt, 1);
        _m.multiply(_m2);
        _m.setPosition(px + lx * 13.6, g0, pz + lz * 13.6);
        this.pushStatic(this.gidShaft, _m);
      }
    }
    for (let i = this.staticUsed; i < this.staticIds.length; i++) b.setVisibleAt(this.staticIds[i], false);
    tube.count = nt;
    tube.instanceMatrix.needsUpdate = true;
    st.needsUpdate = true;
  }

  private pushStatic(gid: number, m: THREE.Matrix4): boolean {
    const b = this.batch!;
    if (this.staticUsed >= this.staticIds.length) return false;
    const id = this.staticIds[this.staticUsed++];
    b.setGeometryIdAt(id, gid);
    b.setMatrixAt(id, m);
    b.setVisibleAt(id, true);
    return true;
  }

  /** Pods within the near window → the batch's pod ids; the ridden one in cabin view is hidden (the cabin shows). */
  private drawPods(cx: number, cz: number): void {
    const b = this.batch;
    if (!b) return;
    const R = this.nearR();
    let n = 0;
    for (const rt of this.lines.values()) {
      if (!rt.ready) continue;
      for (const p of rt.pods) {
        p.inst = -1;
        if (p.mode === 'sunk' && p.t > 8) continue;
        this.podPose(p, _tp, _q);
        const ex = _tp.x - cx, ez = _tp.z - cz;
        if (ex * ex + ez * ez > R * R) continue;
        if (!p.free && p.v > 120 && p !== this.riding) {
          // a pod rushing past close by
          const ey = _tp.y - this.ctx.engine.camera.position.y;
          const d2 = ex * ex + ez * ez + ey * ey;
          if (d2 < 80 * 80) {
            if (!p.heard) {
              p.heard = true;
              const off = this.ctx.origin.offset;
              _fx.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
              this.sound.whoosh(_fx, Math.min(1, p.v / LOOP.vmax));
            }
          } else if (d2 > 150 * 150) p.heard = false;
        }
        if (p === this.riding && this.hideRidden) continue;
        if (n >= this.podIds.length) break;
        const id = this.podIds[n++];
        _m.compose(_s.set(_tp.x - this.ax0, _tp.y, _tp.z - this.az0), _q, _v.set(1, 1, 1));
        b.setMatrixAt(id, _m);
        b.setVisibleAt(id, true);
        p.inst = id;
      }
    }
    for (let i = n; i < this.podIds.length; i++) b.setVisibleAt(this.podIds[i], false);
  }

  /** ABSOLUTE pose of a pod (track or free). */
  podPose(p: Pod, out: { x: number; y: number; z: number }, q: THREE.Quaternion): void {
    if (p.free) {
      out.x = p.px;
      out.y = p.py;
      out.z = p.pz;
      q.copy(p.q);
      return;
    }
    trackPos(p.line.L, p.s, p.d, out);
    trackDir(p.line.L, p.s, p.d, _fx);
    quatFromDir(_fx, q);
  }

  /** LOCAL position of a pod. */
  podLocal(p: Pod, out: THREE.Vector3): THREE.Vector3 {
    this.podPose(p, _tp2, _q2);
    const off = this.ctx.origin.offset;
    return out.set(_tp2.x - off.x, _tp2.y, _tp2.z - off.z);
  }

  /** Velocity (m/s) of a pod into out. */
  podVel(p: Pod, out: THREE.Vector3): THREE.Vector3 {
    if (p.free) return out.set(p.vx, p.vy, p.vz);
    return trackDir(p.line.L, p.s, p.d, out).multiplyScalar(p.v);
  }

  /**
   * The far ribbon: the ready lines within farR, one mesh (rebuilt when the line set changes or the camera moved
   * farMove; never while an arrival streams), ABSOLUTE positions, typed arrays sized up front.
   */
  private syncFar(cx: number, cz: number): void {
    const mat = farLineMaterial();
    mat.uniforms.uNear.value = this.nearR() - 250;
    const mx = cx - this.farCx, mz = cz - this.farCz;
    if (this.linesVer === this.farVer && mx * mx + mz * mz < LOOP.farMove * LOOP.farMove) return;
    if (this.far && this.ctx.streaming?.quiet) return;
    this.farVer = this.linesVer;
    this.farCx = cx;
    this.farCz = cz;
    const FR = LOOP.farR, step = 4;
    // pass 1: count the open 4-section spans of the lines in range
    let quads = 0;
    _farSel.length = 0;
    for (const rt of this.lines.values()) {
      const L = rt.L;
      if (!rt.ready || !L.y || !L.tunnel) continue;
      project(L, cx, cz, _pr);
      if (Math.abs(_pr.lat) > FR || _pr.s < -FR || _pr.s > L.len + FR) continue;
      _farSel.push(rt);
      const T = L.tunnel;
      for (let k = 0; k + step <= L.n; k += step) {
        if (!T[k] || !T[k + 1] || !T[k + 2] || !T[k + 3]) quads += 2;
      }
    }
    if (this.far) {
      this.far.removeFromParent();
      this.far.geometry.dispose();
      this.far = null;
    }
    if (!quads) {
      _farSel.length = 0;
      return;
    }
    const pos = new Float32Array(quads * 12);
    const offs = new Float32Array(quads * 12);
    const idx = new Uint32Array(quads * 6);
    let v = 0, ii = 0;
    for (const rt of _farSel) {
      const L = rt.L, T = L.tunnel!;
      const lx = L.dz, lz = -L.dx;
      for (let k = 0; k + step <= L.n; k += step) {
        if (T[k] && T[k + 1] && T[k + 2] && T[k + 3]) continue;
        const s0 = k * L.secLen, s1 = (k + step) * L.secLen;
        // two crossed ribbons (vertical + horizontal), widened with distance in the shader
        for (let r = 0; r < 2; r++) {
          const ox = r ? lx : 0, oy = r ? 0 : 1, oz = r ? lz : 0;
          const b0 = v;
          for (let e = 0; e < 2; e++) {
            const s = e ? s1 : s0;
            const x = L.ax + L.dx * s, z = L.az + L.dz * s, y = lineY(L, s);
            for (let sg = 1; sg >= -1; sg -= 2) {
              const o = v * 3;
              pos[o] = x;
              pos[o + 1] = y;
              pos[o + 2] = z;
              offs[o] = ox * sg;
              offs[o + 1] = oy * sg;
              offs[o + 2] = oz * sg;
              v++;
            }
          }
          idx[ii++] = b0;
          idx[ii++] = b0 + 1;
          idx[ii++] = b0 + 3;
          idx[ii++] = b0;
          idx[ii++] = b0 + 3;
          idx[ii++] = b0 + 2;
        }
      }
    }
    _farSel.length = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aOff', new THREE.BufferAttribute(offs, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    const m = new THREE.Mesh(g, mat);
    m.name = 'hyperloop-far';
    m.userData.owner = NAME;
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.visible = !this.hidden;
    this.ctx.engine.scene.add(m);
    this.far = m;
    this.place();
  }

  // ─────────────────────────────── D01 + colliders ───────────────────────────────

  private key(rt: LineRT, k: number, pylon: boolean): number {
    return (this.lineIdx.get(rt) ?? 0) * 1e6 + k * 2 + (pylon ? 1 : 0);
  }

  private syncRegs(cx: number, cz: number): void {
    const ctx = this.ctx;
    const dmg = ctx.damage;
    const seen = this.seen;
    seen.clear();
    const RR = LOOP.regR, CR = LOOP.colR;
    // ASK-T1-mxr54ygk: an arrival next to a line registered every handle within regR in one frame: a budget per
    // tick (handles + collider sets), the rest follow on the next ticks (0.1 s apart while capped)
    let budget = Math.max(1, LOOP.regBudget);
    for (const rt of this.lines.values()) {
      const L = rt.L;
      if (!rt.ready || !L.y || !L.g || !L.tunnel) continue;
      project(L, cx, cz, _pr);
      if (Math.abs(_pr.lat) > RR) continue;
      const half = Math.sqrt(RR * RR - _pr.lat * _pr.lat);
      const k0 = Math.max(0, Math.floor((_pr.s - half) / L.secLen));
      const k1 = Math.min(L.n - 1, Math.floor((_pr.s + half) / L.secLen));
      for (let k = k0; k <= k1 + 1; k++) {
        // section k
        if (k <= k1 && rt.sec[k] !== 2 && !L.tunnel[k] && stationAtSection(L, k) < 0) {
          const key = this.key(rt, k, false);
          seen.add(key);
          let r = this.regs.get(key);
          if (!r && budget > 0) {
            budget--;
            r = { rt, k, pylon: false, h: null, cols: [] };
            this.regs.set(key, r);
            if (dmg) r.h = this.regSection(rt, k);
          }
          if (r) {
            const sm = (k + 0.5) * L.secLen;
            const ex = L.ax + L.dx * sm - cx, ez = L.az + L.dz * sm - cz;
            const wantCol = ex * ex + ez * ez < CR * CR;
            if (wantCol && !r.cols.length) {
              if (budget > 0) {
                budget--;
                this.buildCols(r);
              }
            } else if (!wantCol && r.cols.length) this.dropCols(r);
          }
        }
        // pylon k
        if (!rt.pyl[k]) {
          const h = L.y[k] - LOOP.radius - 1.35 - L.g[k];
          const ta = k > 0 ? L.tunnel[k - 1] : 1, tb = k < L.n ? L.tunnel[k] : 1;
          if (h >= 0.4 && !(ta && tb)) {
            const key = this.key(rt, k, true);
            seen.add(key);
            let r = this.regs.get(key);
            if (!r && budget > 0) {
              budget--;
              r = { rt, k, pylon: true, h: null, cols: [] };
              this.regs.set(key, r);
              if (dmg) r.h = this.regPylon(rt, k, h);
            }
            if (r) {
              const s = k * L.secLen;
              const ex = L.ax + L.dx * s - cx, ez = L.az + L.dz * s - cz;
              const wantCol = ex * ex + ez * ez < CR * CR;
              if (wantCol && !r.cols.length) {
                if (budget > 0) {
                  budget--;
                  this.buildCols(r);
                }
              } else if (!wantCol && r.cols.length) this.dropCols(r);
            }
          }
        }
      }
    }
    for (const [key, r] of this.regs) {
      if (seen.has(key)) continue;
      this.dropReg(r);
      this.regs.delete(key);
    }
    if (budget <= 0) this.regT = 0.1;
  }

  private regSection(rt: LineRT, k: number): DestructibleHandle | null {
    const L = rt.L, off = this.ctx.origin.offset;
    const s = (k + 0.5) * L.secLen;
    _regC.set(L.ax + L.dx * s - off.x, lineY(L, s), L.az + L.dz * s - off.z);
    _regH.set(LOOP.radius, LOOP.radius, L.secLen / 2);
    try {
      return this.ctx.damage!.register({
        kind: 'structure',
        material: 'glass',
        center: _regC,
        half: _regH,
        yaw: Math.atan2(L.dx, L.dz),
        hp: LOOP.sectionHp,
        owner: rt,
        onHit: (h) => {
          const c = Math.max(rt.crack[k], 1 - Math.max(0, h.hp) / LOOP.sectionHp);
          if (c > rt.crack[k] + 0.02) {
            rt.crack[k] = c;
            this.setTubeState(rt, k);
          }
        },
        onDestroyed: () => {
          this.pendingBreaks.push({ rt, k, cause: 'hit' });
        },
        onRestore: () => undefined,
      });
    } catch (err) {
      reportError('[hyperloop] section register failed', err);
      return null;
    }
  }

  private regPylon(rt: LineRT, k: number, h: number): DestructibleHandle | null {
    const L = rt.L, off = this.ctx.origin.offset;
    const s = k * L.secLen;
    const top = L.y![k] - LOOP.radius - 1.35;
    _regC.set(L.ax + L.dx * s - off.x, top - h / 2, L.az + L.dz * s - off.z);
    _regH.set(1.3, h / 2, 1.3);
    try {
      return this.ctx.damage!.register({
        kind: 'structure',
        material: 'concrete',
        center: _regC,
        half: _regH,
        yaw: Math.atan2(L.dx, L.dz),
        hp: LOOP.pylonHp,
        owner: rt,
        noTarget: true,
        onHit: () => undefined,
        onDestroyed: () => {
          this.pendingPylons.push({ rt, k });
        },
      });
    } catch (err) {
      reportError('[hyperloop] pylon register failed', err);
      return null;
    }
  }

  private buildCols(r: Reg): void {
    const ctx = this.ctx;
    const L = r.rt.L;
    const off = ctx.origin.offset;
    const w = ctx.physics.world;
    try {
      if (r.pylon) {
        const k = r.k;
        const s = k * L.secLen;
        const top = L.y![k] - LOOP.radius - 1.35;
        const h = top - L.g![k];
        if (h < 0.4) return;
        _q.setFromAxisAngle(UP, Math.atan2(L.dx, L.dz));
        const d = RAPIER.ColliderDesc.cuboid(1.0, h / 2, 1.0)
          .setTranslation(L.ax + L.dx * s - off.x, top - h / 2, L.az + L.dz * s - off.z)
          .setRotation(_q)
          .setCollisionGroups(groups(G.WORLD, G.ALL));
        const c = w.createCollider(d);
        ctx.physics.tag(c, { kind: 'misc', material: 'concrete' });
        r.cols.push(c.handle);
        r.h?.bindCollider(c.handle);
        return;
      }
      const k = r.k;
      const s0 = k * L.secLen;
      const y0 = L.y![k], y1 = L.y![k + 1];
      _z.set(L.dx * L.secLen, y1 - y0, L.dz * L.secLen);
      const len = _z.length();
      _z.normalize();
      quatFromDir(_z, _q);
      const cxm = L.ax + L.dx * (s0 + L.secLen / 2) - off.x, czm = L.az + L.dz * (s0 + L.secLen / 2) - off.z, cym = (y0 + y1) / 2;
      const R = LOOP.radius;
      const shattered = r.rt.sec[k] === 1;
      const slabs: [number, number, number, number, number][] = shattered
        ? [[0, -R, R * 0.8, 0.3, 0]]
        : [[0, -R, R * 0.8, 0.3, 0], [0, R, R * 0.8, 0.3, 0], [R, 0, 0.3, R * 0.8, 0], [-R, 0, 0.3, R * 0.8, 0]];
      for (const [ox, oy, hx, hy] of slabs) {
        _v.set(ox, oy, 0).applyQuaternion(_q);
        const d = RAPIER.ColliderDesc.cuboid(hx, hy, len / 2)
          .setTranslation(cxm + _v.x, cym + _v.y, czm + _v.z)
          .setRotation(_q)
          .setCollisionGroups(groups(G.WORLD, G.ALL));
        const c = w.createCollider(d);
        ctx.physics.tag(c, { kind: 'misc', material: 'glass' });
        r.cols.push(c.handle);
        r.h?.bindCollider(c.handle);
      }
    } catch (err) {
      reportError('[hyperloop] colliders failed', err);
    }
  }

  private dropCols(r: Reg): void {
    const w = this.ctx.physics.world;
    for (const h of r.cols) {
      const c = w.getCollider(h);
      if (c) w.removeCollider(c, false);
    }
    r.cols.length = 0;
  }

  private dropReg(r: Reg): void {
    this.dropCols(r);
    try {
      r.h?.unregister();
    } catch {
      /* gone */
    }
    r.h = null;
  }

  private dropRegAt(rt: LineRT, k: number, pylon: boolean): void {
    const key = this.key(rt, k, pylon);
    const r = this.regs.get(key);
    if (!r) return;
    this.dropReg(r);
    this.regs.delete(key);
  }

  private setTubeState(rt: LineRT, k: number): void {
    const i = rt.inst[k];
    if (i < 0 || !this.tubeState) return;
    this.tubeState.setX(i, rt.sec[k] === 1 ? 1 : rt.crack[k]);
    this.tubeState.needsUpdate = true;
  }

  // ─────────────────────────────── breaking ───────────────────────────────

  /** Section centre (ABSOLUTE) into _tp. */
  private secCentre(rt: LineRT, k: number, out: { x: number; y: number; z: number }, f = 0.5): { x: number; y: number; z: number } {
    const L = rt.L;
    const s = (k + f) * L.secLen;
    out.x = L.ax + L.dx * s;
    out.z = L.az + L.dz * s;
    out.y = lineY(L, s);
    return out;
  }

  /** Can section k break (not a station hall, not in a tunnel)? */
  breakable(rt: LineRT, k: number): boolean {
    const L = rt.L;
    return k >= 0 && k < L.n && !!L.tunnel && !L.tunnel[k] && stationAtSection(L, k) < 0;
  }

  /** Blow section k open (a gap). `cascade` = start the glass avalanche from here. */
  breakSection(rt: LineRT, k: number, cause: string, cascade: boolean): boolean {
    if (!this.breakable(rt, k) || rt.sec[k] === 2) return false;
    const ctx = this.ctx;
    const L = rt.L;
    rt.sec[k] = 2;
    rt.crack[k] = 1;
    rt.damaged = true;
    rt.breaks++;
    this.dropRegAt(rt, k, false);
    this.dirty = true;
    const off = ctx.origin.offset;
    this.secCentre(rt, k, _tp);
    _evP.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
    const near = _evP.distanceToSquared(ctx.engine.camera.position) < 3000 * 3000;
    if (near) {
      // the burst: glittering shards along the section, ribs and deck plates falling, a mist puff at both ends
      for (let f = 0.1; f < 1; f += 0.2) {
        this.secCentre(rt, k, _tp, f);
        _fx.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
        _fx2.set((Math.random() - 0.5) * 8, 3 + Math.random() * 5, (Math.random() - 0.5) * 8);
        ctx.glass?.shardBurst(_fx, 3.2, 0x9fe4f0, _fx2);
        ctx.fx.glassShards(_fx, 26);
      }
      ctx.damage?.debris.burst(_evP, { count: 10, size: 1.1, look: 'glass', speed: 9 });
      for (let i = 0; i < 2; i++) {
        _fx.set(_evP.x + (Math.random() - 0.5) * 30 * L.dx, _evP.y - 2, _evP.z + (Math.random() - 0.5) * 30 * L.dz);
        _fx2.set(L.dx * (i ? 4 : -4), -2, L.dz * (i ? 4 : -4));
        ctx.damage?.debris.spawn({ position: _fx, half: _s.set(3.2, 0.25, 1.2), look: 'metal', color: 0xf6f3ee, velocity: _fx2, life: 25, collide: 'world', settle: 'fade' });
      }
      for (const f of [0, 1]) {
        this.secCentre(rt, k, _tp, f);
        _fx.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
        _fx2.set(L.dx * (f ? 30 : -30), 4, L.dz * (f ? 30 : -30));
        ctx.fx.mist?.(_fx, _fx2, 14);
      }
      this.sound.glass(_evP, true);
      ctx.cameraRig.shake(Math.min(0.6, 300 / (300 + _evP.distanceTo(ctx.engine.camera.position))), 0.5);
    }
    ctx.events.emit('hyperloop.break', { lineId: L.id, section: k, position: _evP, cause });
    if (cascade) this.startCascade(rt, k);
    return true;
  }

  private dropPylon(rt: LineRT, k: number): void {
    if (rt.pyl[k]) return;
    const ctx = this.ctx;
    const L = rt.L;
    rt.pyl[k] = 1;
    rt.damaged = true;
    this.dropRegAt(rt, k, true);
    this.dirty = true;
    const off = ctx.origin.offset;
    const s = k * L.secLen;
    const top = L.y![k] - LOOP.radius - 1.35;
    const h = Math.max(2, top - L.g![k]);
    _fx.set(L.ax + L.dx * s - off.x, top - h / 2, L.az + L.dz * s - off.z);
    if (_fx.distanceToSquared(ctx.engine.camera.position) < 3000 * 3000) {
      // the column topples as two pieces (D01 debris), dust at the foot
      const lx = L.dz, lz = -L.dx;
      const side = Math.random() < 0.5 ? 1 : -1;
      for (let i = 0; i < 2; i++) {
        _fx2.set(_fx.x, L.g![k] + (h * (i + 0.5)) / 2, _fx.z);
        _v.set(lx * side * (2 + i * 3), 0, lz * side * (2 + i * 3));
        ctx.damage?.debris.spawn({ position: _fx2, half: _s.set(1.0, Math.min(14, h / 4), 1.0), look: 'concrete', color: 0xf6f3ee, velocity: _v, life: 40, collide: 'world', settle: 'rubble' });
      }
      _fx2.set(_fx.x, L.g![k] + 1, _fx.z);
      ctx.fx.dust(_fx2, 1);
    }
    // a fallen pylon drops the two sections it carried (one cascade)
    const a = this.breakSection(rt, k - 1, 'pylon', false);
    const b = this.breakSection(rt, k, 'pylon', false);
    if (a || b) this.startCascade(rt, b ? k : k - 1);
  }

  private startCascade(rt: LineRT, k: number): void {
    const L = rt.L;
    const s0 = (k + 0.5) * L.secLen;
    rt.leg(k, _leg);
    const reach = LOOP.cascadeMin + Math.random() * (LOOP.cascadeMax - LOOP.cascadeMin);
    const c: Cascade = {
      s0,
      reach: [Math.max(0, Math.min(reach, s0 - _leg[0] - L.secLen * 1.5)), Math.max(0, Math.min(reach, _leg[1] - s0 - L.secLen * 1.5))],
      front: 0,
      done: [false, false],
    };
    rt.cascades.push(c);
    // depressurisation: every pod in the leg brakes when the pressure front reaches it (jolt inside the shatter zone)
    for (const p of rt.pods) {
      if (p.free || p.s < _leg[0] - 30 || p.s > _leg[1] + 30) continue;
      const d = Math.abs(p.s - s0);
      const toward = (s0 - p.s) * p.d > 0;
      const dt = d / (LOOP.cascadeSpeed + (toward ? p.v : 0));
      const side = p.s < s0 ? 0 : 1;
      const bt = p.brakeIn < 0 ? dt : Math.min(p.brakeIn, dt);
      p.brakeIn = bt;
      p.brakeDecel = d < c.reach[side] ? LOOP.jolt : LOOP.brake;
    }
  }

  private stepCascades(rt: LineRT, dt: number): void {
    const L = rt.L;
    for (let i = rt.cascades.length - 1; i >= 0; i--) {
      const c = rt.cascades[i];
      const f0 = c.front;
      c.front += LOOP.cascadeSpeed * dt;
      for (let side = 0; side < 2; side++) {
        if (c.done[side]) continue;
        const sg = side ? 1 : -1;
        const a = Math.min(f0, c.reach[side]), b = Math.min(c.front, c.reach[side]);
        const ka = Math.floor((c.s0 + sg * a) / L.secLen), kb = Math.floor((c.s0 + sg * b) / L.secLen);
        for (let k = ka; sg > 0 ? k <= kb : k >= kb; k += sg) {
          if (k < 0 || k >= L.n || rt.sec[k] !== 0 || !this.breakable(rt, k)) continue;
          rt.queue.push(k);
        }
        if (c.front >= c.reach[side]) c.done[side] = true;
      }
      if (c.done[0] && c.done[1]) rt.cascades.splice(i, 1);
    }
    if (!rt.queue.length) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const low = ctx.quality.level === 'low';
    while (rt.queue.length) {
      const k = rt.queue[0];
      this.secCentre(rt, k, _tp);
      _fx.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
      const d2 = _fx.distanceToSquared(cam);
      const fxOn = d2 < 2500 * 2500 && !(low && d2 > LOOP.lowBurstR * LOOP.lowBurstR);
      if (fxOn && this.bursts >= LOOP.burstsPerFrame) break;
      rt.queue.shift();
      if (rt.sec[k] !== 0) continue;
      rt.sec[k] = 1;
      rt.crack[k] = 1;
      rt.shattered++;
      rt.damaged = true;
      this.setTubeState(rt, k);
      // the section keeps only its deck: colliders rebuild as the deck
      const r = this.regs.get(this.key(rt, k, false));
      if (r && r.cols.length) {
        this.dropCols(r);
        this.buildCols(r);
      }
      if (fxOn) {
        this.bursts++;
        _fx2.set((Math.random() - 0.5) * 6, 2 + Math.random() * 4, (Math.random() - 0.5) * 6);
        ctx.glass?.shardBurst(_fx, 2.4, 0xbfefff, _fx2);
        ctx.fx.glassShards(_fx, 18);
        if (rt.shattered % 3 === 0) this.sound.glass(_fx, false);
      }
    }
  }

  // ─────────────────────────────── pods ───────────────────────────────

  private stepPods(rt: LineRT, dt: number): void {
    const L = rt.L;
    if (!rt.ready || !L.y) return;
    const pods = rt.pods;
    for (const p of pods) {
      p.age += dt;
      if (p.free) {
        this.stepFree(p, dt);
        continue;
      }
      if (p.brakeIn >= 0 && (p.brakeIn -= dt) < 0) {
        p.brakeIn = -1;
        if ((p.mode === 'run' || p.mode === 'brake') && p.v > 0.5) {
          p.mode = 'brake';
          if (p === this.riding) this.riderShake(p.brakeDecel > LOOP.brake ? 0.9 : 0.5);
        }
      }
      switch (p.mode) {
        case 'dwell':
          if ((p.t -= dt) <= 0) p.mode = 'run';
          break;
        case 'stuck':
          if ((p.t -= dt) <= 0) p.mode = 'run';
          break;
        case 'brake': {
          p.v = Math.max(0, p.v - p.brakeDecel * dt);
          p.s += p.v * p.d * dt;
          if (p.v <= 0) {
            p.mode = 'stuck';
            // a depressurised leg strands its pods until it is repaired; a rider's brake resumes at once
            p.t = rt.damaged ? 1e9 : 2;
          }
          break;
        }
        case 'run': {
          const sEnd = p.d > 0 ? L.len - STOP_IN : STOP_IN;
          const D = (sEnd - p.s) * p.d;
          let a = LOOP.accel;
          const stop = (p.v * p.v) / (2 * LOOP.decel);
          if (D <= stop + 1) a = -(p.v * p.v) / (2 * Math.max(D, 0.5));
          // headway: never close on the pod ahead on the same track
          let ahead: Pod | null = null, gap = Infinity;
          for (const o of pods) {
            if (o === p || o.free || o.d !== p.d) continue;
            const g = (o.s - p.s) * p.d;
            if (g > 0 && g < gap) {
              gap = g;
              ahead = o;
            }
          }
          if (ahead && p !== this.riding) {
            const va = ahead.mode === 'run' ? ahead.v : 0;
            const need = (p.v * p.v - va * va) / (2 * LOOP.decel) + LOOP.podLen + 150;
            if (p.v > va && gap < need) a = Math.min(a, -LOOP.decel);
          }
          if (p.riderBrake) a = -LOOP.brake;
          p.v = Math.max(0, Math.min(LOOP.vmax, p.v + a * dt));
          p.s += p.v * p.d * dt;
          if (D < 0.6 && p.v < 1.5) {
            p.s = sEnd;
            p.v = 0;
            p.mode = 'dwell';
            p.t = LOOP.dwell;
            p.d = p.d > 0 ? -1 : 1;
          }
          break;
        }
        default:
          break;
      }
      // gap ahead of the nose → out of the tube
      const nose = p.s + p.d * (LOOP.podLen / 2 - 1);
      const k = Math.floor(nose / L.secLen);
      if (p.v > 2 && k >= 0 && k < L.n && rt.sec[k] === 2) this.escape(p);
    }
    // slams: a faster pod running into the one ahead on the same track
    for (const p of pods) {
      if (p.free) continue;
      for (const o of pods) {
        if (o === p || o.free || o.d !== p.d) continue;
        const g = (o.s - p.s) * p.d;
        if (g <= 0 || g >= LOOP.podLen) continue;
        const dv = p.v - (o.mode === 'run' || o.mode === 'brake' ? o.v : 0);
        if (dv <= 0) continue;
        const vm = (p.v + o.v) / 2;
        p.v = vm * 0.85;
        o.v = vm * 0.85;
        p.s = o.s - p.d * LOOP.podLen;
        if (o.mode === 'stuck' || o.mode === 'dwell') o.mode = 'brake';
        p.mode = 'brake';
        if (p.brakeDecel <= 0) p.brakeDecel = LOOP.brake;
        if (o.brakeDecel <= 0) o.brakeDecel = LOOP.brake;
        if (dv > 3) this.slam(p, o, dv);
      }
    }
  }

  private slam(p: Pod, o: Pod, dv: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    trackPos(p.line.L, p.s + p.d * LOOP.podLen * 0.5, p.d, _tp);
    _fx.set(_tp.x - off.x, _tp.y, _tp.z - off.z);
    const near = _fx.distanceToSquared(ctx.engine.camera.position) < 1500 * 1500;
    if (near) {
      _fx2.set(0, 1, 0);
      ctx.fx.sparks(_fx, _fx2, Math.min(3, dv / 8));
      ctx.glass?.shardBurst(_fx, 2, 0xbfefff);
      this.sound.thud(_fx, Math.min(1, dv / 40));
    }
    if (p === this.riding || o === this.riding) this.riderShake(Math.min(1, 0.3 + dv / 30));
    if (dv > 25) {
      // a hard slam cracks the tube around it
      const k = Math.floor((p.s + p.d * LOOP.podLen * 0.5) / p.line.L.secLen);
      if (k >= 0 && k < p.line.L.n && p.line.sec[k] === 0) {
        p.line.crack[k] = Math.max(p.line.crack[k], 0.7);
        this.setTubeState(p.line, k);
      }
    }
  }

  /** Out through the gap: ballistic from the track pose at its velocity. */
  escape(p: Pod): void {
    const ctx = this.ctx;
    const L = p.line.L;
    trackPos(L, p.s, p.d, _tp);
    trackDir(L, p.s, p.d, _fx);
    p.px = _tp.x;
    p.py = _tp.y;
    p.pz = _tp.z;
    p.vx = _fx.x * p.v;
    p.vy = _fx.y * p.v + 1.5;
    p.vz = _fx.z * p.v;
    quatFromDir(_fx, p.q);
    p.wx = (Math.random() - 0.5) * 0.25;
    p.wy = (Math.random() - 0.5) * 0.15;
    p.wz = (Math.random() - 0.5) * 1.2;
    p.mode = 'fly';
    p.fromX = p.px;
    p.fromZ = p.pz;
    p.escapeV = p.v;
    p.flown = 0;
    p.bounces = 0;
    p.hitT = 0;
    p.gx = NaN;
    p.t = 0;
    p.brakeIn = -1;
    p.riderBrake = false;
    const off = ctx.origin.offset;
    _evP.set(p.px - off.x, p.py, p.pz - off.z);
    _evV.set(p.vx, p.vy, p.vz);
    const camD = _evP.distanceTo(ctx.engine.camera.position);
    if (camD < 2500) {
      // the bullet leaves the gap: a cone of glass, a pressure puff, a crack of thunder
      _fx2.copy(_evV).multiplyScalar(0.25);
      ctx.glass?.shardBurst(_evP, 4, 0x9fe4f0, _fx2);
      ctx.fx.mist?.(_evP, _fx2, 18);
      this.sound.glass(_evP, true);
      ctx.cameraRig.shake(Math.min(0.8, 400 / (400 + camD)), 0.6);
    }
    if (p === this.riding) this.riderShake(0.8);
    if (p === this.riding || camD < 1500) {
      ctx.game.holdTimeScale(NAME, 0.3);
      this.slowT = 1.6;
      ctx.events.emit('bigMoment', { position: _evP, score: 2, kind: 'hyperloop.escape', radius: 60 });
    }
    ctx.events.emit('hyperloop.podEscape', { lineId: L.id, pod: p.no, position: _evP, velocity: _evV, rider: p === this.riding });
  }

  /** Free pod: flight, bounces, the plough slide, the wreck. ABSOLUTE state. */
  private stepFree(p: Pod, dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    if (p.mode === 'wreck' || p.mode === 'sunk') {
      p.t += dt;
      if (p.mode === 'sunk') p.py -= dt * 1.2;
      if (p.t > (p.mode === 'sunk' ? 20 : LOOP.wreckS)) this.respawn(p);
      this.syncBody(p);
      return;
    }
    const lx = p.px - off.x, lz = p.pz - off.z;
    let ground = 0;
    try {
      ground = ctx.world.groundHeightAt(lx, lz);
    } catch {
      ground = 0;
    }
    if (!Number.isFinite(ground)) ground = 0;
    const R = LOOP.podR;
    if (p.mode === 'fly') {
      const sp = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
      const k = Math.max(0, 1 - LOOP.dragK * sp * dt);
      p.vx *= k;
      p.vy = p.vy * k - 9.81 * dt;
      p.vz *= k;
      p.px += p.vx * dt;
      p.py += p.vy * dt;
      p.pz += p.vz * dt;
      // nose follows the velocity, plus the tumble
      _fx.set(p.vx, p.vy, p.vz);
      if (_fx.lengthSq() > 1) {
        quatFromDir(_fx, _q);
        p.q.slerp(_q, 1 - Math.exp(-dt * 2));
      }
      this.tumble(p, dt);
      if (p.py - R <= ground) {
        const water = ground < 0.5 && ctx.world.isDeepWater(lx, lz);
        if (water) {
          this.sink(p);
          return;
        }
        p.py = ground + R;
        const vn = -p.vy;
        const vh = Math.sqrt(p.vx * p.vx + p.vz * p.vz);
        this.contact(p, Math.max(vn, vh * 0.1), true);
        if (vn > LOOP.bounceMin && p.bounces < 6) {
          p.vy = vn * LOOP.bounce;
          p.vx *= 0.82;
          p.vz *= 0.82;
          p.bounces++;
          p.wx += (Math.random() - 0.5) * 1.5;
          p.wy += (Math.random() - 0.5) * 0.8;
        } else {
          p.vy = 0;
          p.mode = 'slide';
        }
      }
    } else if (p.mode === 'slide') {
      const vh = Math.sqrt(p.vx * p.vx + p.vz * p.vz);
      const decel = LOOP.plough + LOOP.ploughV * vh;
      const nv = Math.max(0, vh - decel * dt);
      if (vh > 0.01) {
        p.vx *= nv / vh;
        p.vz *= nv / vh;
      }
      p.px += p.vx * dt;
      p.pz += p.vz * dt;
      let g2 = ground;
      try {
        g2 = ctx.world.groundHeightAt(p.px - off.x, p.pz - off.z);
      } catch {
        g2 = ground;
      }
      if (!Number.isFinite(g2)) g2 = ground;
      if (g2 < p.py - R - 4 && nv > 25) {
        // off a ridge: airborne again
        p.mode = 'fly';
        p.vy = 0;
      } else p.py = g2 + R * 0.75;
      // yaw drift + settle the roll
      _fx.set(p.vx, 0, p.vz);
      if (_fx.lengthSq() > 0.5) {
        quatFromDir(_fx, _q, Math.sin(p.age * 0.7) * 0.25);
        p.q.slerp(_q, 1 - Math.exp(-dt * 3));
      }
      p.hitT -= dt;
      if (p.hitT <= 0 && nv > 3) {
        p.hitT = LOOP.hitEvery;
        this.contact(p, nv * 0.2, false);
      }
      if (nv < 0.8) this.wreck(p);
    }
    const fx = p.px - p.fromX, fz = p.pz - p.fromZ;
    p.flown = Math.max(p.flown, Math.sqrt(fx * fx + fz * fz));
    this.syncBody(p);
  }

  private tumble(p: Pod, dt: number): void {
    _e.set(p.wx * dt, p.wy * dt, p.wz * dt, 'XYZ');
    _q.setFromEuler(_e);
    p.q.multiply(_q).normalize();
    const k = Math.exp(-dt * 0.4);
    p.wx *= k;
    p.wy *= k;
    p.wz *= k;
  }

  /** Ground contact: D01 impact (radius landR on landings, hitR while ploughing), dust, gouge, sparks, thud. */
  private contact(p: Pod, k: number, landing: boolean): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const vh = Math.sqrt(p.vx * p.vx + p.vz * p.vz);
    // the nose ploughs ahead of the centre
    const nx = vh > 1 ? p.vx / vh : 0, nz = vh > 1 ? p.vz / vh : 0;
    _dmgP.set(p.px - off.x + nx * 8, p.py - LOOP.podR * 0.5, p.pz - off.z + nz * 8);
    _dmgV.set(p.vx, p.vy, p.vz);
    ctx.physicsBudget.thawNear(_dmgP.x, _dmgP.y, _dmgP.z, landing ? LOOP.landR : LOOP.hitR);
    ctx.damage?.apply({
      position: _dmgP,
      radius: landing ? LOOP.landR : LOOP.hitR,
      impulse: Math.min(30, 6 + k * 0.6),
      kind: 'impact',
      source: SRC,
      sourceRef: p,
      velocity: _dmgV,
      legacyEvent: landing,
    });
    if (p === this.riding) this.riderShake(Math.min(1, (landing ? 0.3 : 0.05) + k / 25));
    const camD2 = _dmgP.distanceToSquared(ctx.engine.camera.position);
    if (camD2 > 2500 * 2500) return;
    ctx.fx.dust(_dmgP, Math.min(1.6, 0.5 + k / 30));
    if (landing) {
      _fx2.set(0, 1, 0);
      ctx.fx.sparks(_dmgP, _fx2, 1.5);
      this.sound.thud(_dmgP, Math.min(1, k / 30));
      ctx.cameraRig.shake(Math.min(0.7, 250 / (250 + Math.sqrt(camD2))), 0.5);
    }
    // gouge from the last ground point
    if (p.gx === p.gx) {
      _fx.set(p.gx - off.x, p.gy, p.gz - off.z);
      _fx2.set(p.px - off.x, p.py - LOOP.podR, p.pz - off.z);
      ctx.fx.gouge?.(_fx, _fx2, 3);
    }
    p.gx = p.px;
    p.gz = p.pz;
    p.gy = p.py - LOOP.podR;
  }

  private wreck(p: Pod): void {
    const ctx = this.ctx;
    p.mode = 'wreck';
    p.t = 0;
    p.vx = p.vy = p.vz = 0;
    const off = ctx.origin.offset;
    _evP.set(p.px - off.x, p.py, p.pz - off.z);
    try {
      ctx.fx.blast?.({ position: _evP, tier: 'medium', radius: 22, fireball: 9, impulse: 14, source: SRC, sourceRef: p });
    } catch (err) {
      reportError('[hyperloop] wreck blast failed', err);
    }
    ctx.fx.fuelFire?.({ position: _evP, size: 9, duration: LOOP.fireS, onWater: false });
    ctx.events.emit('hyperloop.podWreck', { lineId: p.line.L.id, pod: p.no, position: _evP, flown: Math.round(p.flown), water: false });
    if (p === this.riding) ctx.events.emit('toast', { text: `🚄 Pod down: ${Math.round(p.flown)} m from the tube · F to climb out`, ms: 3000 });
  }

  private sink(p: Pod): void {
    const ctx = this.ctx;
    p.mode = 'sunk';
    p.t = 0;
    const off = ctx.origin.offset;
    _evP.set(p.px - off.x, Math.max(0, p.py), p.pz - off.z);
    _evV.set(p.vx, p.vy, p.vz);
    ctx.fx.splash?.({ position: _evP, velocity: _evV, size: 40 });
    ctx.fx.steam?.(_evP, 12);
    ctx.events.emit('hyperloop.podWreck', { lineId: p.line.L.id, pod: p.no, position: _evP, flown: Math.round(p.flown), water: true });
    p.vx = p.vy = p.vz = 0;
  }

  /** Back into service at a terminus (wrecks are cleared, the schedule goes on). */
  respawn(p: Pod): void {
    this.dropBody(p);
    if (p === this.riding) return;
    const L = p.line.L;
    const atA = p.no % 2 === 0;
    p.mode = 'dwell';
    p.t = LOOP.dwell * (0.5 + Math.random());
    p.d = atA ? 1 : -1;
    p.s = atA ? STOP_IN : L.len - STOP_IN;
    p.v = 0;
    p.brakeIn = -1;
    p.brakeDecel = 0;
    p.flown = 0;
  }

  /** Kinematic shove capsule within bodyR of the player (cars, props, planes get rammed). */
  private syncBody(p: Pod): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const lx = p.px - off.x, lz = p.pz - off.z;
    const ex = lx - cam.x, ez = lz - cam.z;
    const want = p.mode !== 'sunk' && ex * ex + ez * ez < LOOP.bodyR * LOOP.bodyR;
    if (!want) {
      if (p.body) this.dropBody(p);
      return;
    }
    const w = ctx.physics.world;
    try {
      if (!p.body) {
        const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(lx, p.py, lz));
        _q.setFromAxisAngle(_x.set(1, 0, 0), Math.PI / 2);
        const c = w.createCollider(
          RAPIER.ColliderDesc.capsule(LOOP.podLen / 2 - LOOP.podR, LOOP.podR).setRotation(_q).setFriction(0.6).setCollisionGroups(groups(G.WORLD, G.ALL)),
          b,
        );
        ctx.physics.tag(c, { kind: 'misc', material: 'metal' });
        p.body = b;
      }
      p.body.setNextKinematicTranslation({ x: lx, y: p.py, z: lz });
      p.body.setNextKinematicRotation(p.q);
    } catch (err) {
      reportError('[hyperloop] pod body failed', err);
      p.body = null;
    }
  }

  private dropBody(p: Pod): void {
    if (!p.body) return;
    const w = this.ctx.physics.world;
    try {
      const b = w.getRigidBody(p.body.handle);
      if (b) w.removeRigidBody(b);
    } catch {
      /* gone */
    }
    p.body = null;
  }

  // ─────────────────────────────── repair ───────────────────────────────

  repairLine(rt: LineRT): void {
    for (const [key, r] of this.regs) {
      if (r.rt !== rt) continue;
      this.dropReg(r);
      this.regs.delete(key);
    }
    rt.repair();
    for (const p of rt.pods) {
      if (p === this.riding) continue;
      this.dropBody(p);
    }
    const rider = rt.pods.includes(this.riding!) ? this.riding : null;
    const keep = rider ? { s: rider.s, d: rider.d, v: rider.v, mode: rider.mode, free: rider.free } : null;
    seedPods(rt);
    if (rider && keep) {
      // the ridden pod keeps going where it is (a free one keeps its flight: seedPods never touches px.. / q)
      rider.s = keep.s;
      rider.d = keep.d;
      rider.v = keep.v;
      rider.mode = keep.free ? keep.mode : keep.mode === 'stuck' || keep.mode === 'brake' ? 'run' : keep.mode;
      rider.rider = true;
    }
    this.dirty = true;
  }

  repairAll(): void {
    for (const rt of this.lines.values()) this.repairLine(rt);
  }

  private repairNear(near: THREE.Vector3, radius: number): void {
    const off = this.ctx.origin.offset;
    for (const rt of this.lines.values()) {
      if (!rt.damaged) continue;
      project(rt.L, near.x + off.x, near.z + off.z, _pr);
      if (Math.abs(_pr.lat) > radius + 100) continue;
      if (_pr.s < -radius || _pr.s > rt.L.len + radius) continue;
      this.repairLine(rt);
    }
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Nearest ready line to the ABSOLUTE point: the line, its distance and arc length. */
  nearestLine(ax: number, az: number): { rt: LineRT; dist: number; s: number } | null {
    let best: LineRT | null = null, bd = Infinity, bs = 0;
    for (const rt of this.lines.values()) {
      if (!rt.ready) continue;
      project(rt.L, ax, az, _pr);
      const s = Math.max(0, Math.min(rt.L.len, _pr.s));
      const ex = rt.L.ax + rt.L.dx * s - ax, ez = rt.L.az + rt.L.dz * s - az;
      const d = Math.sqrt(ex * ex + ez * ez);
      if (d < bd) {
        bd = d;
        best = rt;
        bs = s;
      }
    }
    return best ? { rt: best, dist: bd, s: bs } : null;
  }

  /** ABSOLUTE ground point under station i of a line (the lift shaft door) + the tube height. */
  stationPoint(rt: LineRT, i: number, out: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
    const L = rt.L;
    const ks = L.stations[i];
    const s = ks * L.secLen;
    const lx = L.dz, lz = -L.dx;
    out.x = L.ax + L.dx * s + lx * 18;
    out.z = L.az + L.dz * s + lz * 18;
    out.y = L.g ? L.g[ks] : 0;
    return out;
  }

  /** The station whose lift is within boardR of the ABSOLUTE point. */
  stationNear(ax: number, az: number, r = LOOP.boardR): { rt: LineRT; i: number; d: number } | null {
    let best: { rt: LineRT; i: number; d: number } | null = null;
    for (const rt of this.lines.values()) {
      if (!rt.ready) continue;
      project(rt.L, ax, az, _pr);
      if (Math.abs(_pr.lat) > r + 40 || _pr.s < -r || _pr.s > rt.L.len + r) continue;
      for (let i = 0; i < rt.L.stations.length; i++) {
        this.stationPoint(rt, i, _tp);
        const d = Math.sqrt((_tp.x - ax) ** 2 + (_tp.z - az) ** 2);
        if (d < r && (!best || d < best.d)) best = { rt, i, d };
      }
    }
    return best;
  }

  /** Put a pod at station i ready to depart (dwell `wait` s) toward the farther terminus; returns it. */
  podAtStation(rt: LineRT, i: number, wait = 3): Pod | null {
    const L = rt.L;
    const s = Math.max(STOP_IN, Math.min(L.len - STOP_IN, L.stations[i] * L.secLen));
    const d: 1 | -1 = s < L.len / 2 ? 1 : -1;
    // the nearest in-service pod on that track comes (dwelling ones first)
    let best: Pod | null = null, bd = Infinity;
    for (const p of rt.pods) {
      if (p.free || p === this.riding) continue;
      const score = Math.abs(p.s - s) + (p.d === d ? 0 : 5000) + (p.mode === 'dwell' ? 0 : 2000);
      if (score < bd) {
        bd = score;
        best = p;
      }
    }
    if (!best) best = rt.pods.find((p) => p !== this.riding) ?? null;
    if (!best) return null;
    this.dropBody(best);
    best.s = s;
    best.d = d;
    best.v = 0;
    best.mode = 'dwell';
    best.t = wait;
    best.brakeIn = -1;
    best.brakeDecel = 0;
    // pods parked right there move away (no slam at departure)
    for (const o of rt.pods) {
      if (o === best || o.free || o.d !== d) continue;
      if (Math.abs(o.s - s) < LOOP.podLen + 10) o.s = Math.max(STOP_IN, Math.min(L.len - STOP_IN, s + d * (LOOP.podLen + 400)));
    }
    return best;
  }

  /** Pod number n (1-based) of a line. */
  pod(rt: LineRT, n: number): Pod | null {
    return rt.pods[n - 1] ?? null;
  }

  /** Break the tube far enough ahead of a pod that it flies out at speed (launches it if it was standing). */
  breakAheadOf(p: Pod): { k: number; dist: number } | null {
    const rt = p.line;
    const L = rt.L;
    if (p.free) return null;
    if (p.mode !== 'run' || p.v < 150) {
      // send it off at cruise speed toward the farther end
      if ((p.d > 0 && L.len - p.s < 3000) || (p.d < 0 && p.s < 3000)) p.d = p.d > 0 ? -1 : 1;
      p.mode = 'run';
      p.v = LOOP.vmax;
      p.brakeIn = -1;
    }
    const ahead = Math.max(900, p.v * 4);
    for (let extra = 0; extra < 2000; extra += L.secLen) {
      const s = p.s + p.d * (ahead + extra);
      const k = Math.floor(s / L.secLen);
      if (k < 0 || k >= L.n) break;
      if (!this.breakable(rt, k) || rt.sec[k] === 2) continue;
      // nothing in the way: pods between it and the break are moved aside to the other end
      this.breakSection(rt, k, 'command', true);
      return { k, dist: Math.round(ahead + extra) };
    }
    return null;
  }

  stats(): { lines: number; pods: number; escaped: number; broken: number; shattered: number; regs: number; colliders: number } {
    let pods = 0, esc = 0, br = 0, sh = 0, cols = 0;
    for (const rt of this.lines.values()) {
      pods += rt.pods.length;
      for (const p of rt.pods) if (p.free) esc++;
      for (let k = 0; k < rt.sec.length; k++) {
        if (rt.sec[k] === 2) br++;
        else if (rt.sec[k] === 1) sh++;
      }
    }
    for (const r of this.regs.values()) cols += r.cols.length;
    return { lines: this.lines.size, pods, escaped: esc, broken: br, shattered: sh, regs: this.regs.size, colliders: cols };
  }
}
