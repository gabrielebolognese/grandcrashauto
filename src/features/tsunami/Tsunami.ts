import RAPIER from '@dimforge/rapier3d-compat';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { newWaterInfo } from '../../terrain/gen/water';
import { TC } from './config';
import { Wave, type Flow, type TsunamiPhase, type WaveHost } from './Wave';
import { makeWaveMaterial } from './WaveMesh';

/**
 * E04 · Tsunami system (ctx.features.tsunami). ≤ 2 waves at once (mega waves A0 ≥ 150: one), each = 2 draw calls
 * (ring + surge strips). Sources: D01 water hits (radius ≥ 250 m: nukes, never
 * missiles or bombs), plane impacts on water ≥ 5 GJ, giant+ meteors on
 * water, and the API `spawn({ x, z, A0 })` (LOCAL x / z, like the rest of the runtime API; `abs: true` = ABSOLUTE)
 * used by E01 (flank slides), E08 (apocalypse), commands, god menu, chaos and the Spawn menu.
 * Riders: every 0.1 s up to 40 dynamic bodies near the camera inside a wave (on the face, or in the surge on land) are
 * listed; each fixed step pushes them toward the flow (≤ 0.7·v per second) and floats them while the water covers
 * them (cars, debris, wreck pieces, ships, your car / boat: surf it). R (reset) never stops a wave.
 */

export interface SpawnOpts {
  x: number;
  z: number;
  A0: number;
  /** Start radius (crater radius, ≥ 40 m). */
  R0?: number;
  /** x / z are ABSOLUTE (default LOCAL). */
  abs?: boolean;
  source?: string;
}

export interface TsunamiStatus {
  active: number;
  phase: TsunamiPhase | 'none';
  maxAmplitude: number;
  openAmplitude: number;
  frontKm: number;
  landfallInS: number | null;
  waves: { id: number; A0: number; t: number; phase: TsunamiPhase; open: number; surging: number; backwash: number; landfalls: number; revived: number; floods: number; x: number; z: number }[];
  pushed: number;
  riders: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** E04: a tsunami's phase changed (position LOCAL, amplitude m). */
    tsunami: { phase: TsunamiPhase; position: THREE.Vector3; amplitude: number };
    /** E04: a wave is about to hit the coast near you (first drawdown / landfall of a wave; position = the shore, LOCAL). E06 exodus evacuates. */
    'tsunami.start': { position: THREE.Vector3; amplitude: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    tsunami: TsunamiApi;
  }
}

/** The public API other features use (E01, E06, E08, E09…). */
export interface TsunamiApi {
  spawn(o: SpawnOpts): string;
  heightAt(ax: number, az: number): number;
  readonly active: number;
  /** T4-N09: live wave ids. */
  liveIds?(): number[];
  /** T4-N09: hold a wave still (Deep Freeze); false = no such live wave. */
  freeze?(id: number): boolean;
  /** T4-N09: release a held wave with `k` of its height (thaw: 0.7). */
  resume?(id: number, k?: number): boolean;
  /** T4-N09: crest samples of a wave (see Wave.crest, stride 7) within range of an ABSOLUTE point; 0 = no wave. */
  crest?(id: number, ax: number, az: number, range: number, out: Float64Array): number;
}

const RCAP = 64;
const rH = new Float64Array(RCAP);
let rN = 0;
const wakeH = new Float64Array(16);
let wakeN = 0;
function visit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < rN; i++) if (rH[i] === h) return true;
    if (rN < RCAP) rH[rN++] = h;
  } else if (b.isKinematic() && wakeN < 16) wakeH[wakeN++] = col.handle;
  return true;
}

const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _c = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const FLOW: Flow = { vx: 0, vz: 0, surfY: 0, land: false };
const CNT = { open: 0, surging: 0, backwash: 0, frontKm: 0 };
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/** A0 (m) from an energy in MJ (spec: clamp(0.9·E^¼, 3, 450)). */
export const a0FromMJ = (mj: number): number => clamp(0.9 * Math.pow(Math.max(0, mj), 0.25), 3, 450);
/** A0 (m) from a D01 blast radius on water (Sunbreaker 280 m ≈ 36, full nuke 700 m ≈ 74). */
export const a0FromBlast = (r: number): number => clamp(6 * Math.pow(Math.max(1, r) / 30, 0.8), 3, 450);

export class TsunamiSystem implements FeatureSystem, WaveHost, TsunamiApi {
  readonly name = 'tsunami';
  private waves: (Wave | null)[] = [];
  private ringMat: THREE.ShaderMaterial | null = null;
  private surgeMat: THREE.ShaderMaterial | null = null;
  private nextId = 1;
  private fxBudget = 0;
  private wi = newWaterInfo();
  private offs: (() => void)[] = [];
  /** Sources queued by event handlers (handled in update: handlers stay cheap). ABSOLUTE x, z, A0, R0. */
  private queue: number[] = [];
  // riders: handle + flow, applied every fixed step
  private riderH = new Float64Array(TC.maxRiders);
  private riderF = new Float32Array(TC.maxRiders * 4); // vx, vz, surfY, land
  private riders = 0;
  private riderT = 0;
  private pts = new Float64Array(12 * 4);
  private pushedTotal = 0;
  private lastSource = { ax: 0, az: 0, t: -99 };
  private clock = 0;

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    this.ringMat = makeWaveMaterial('tsunami.ring', 0);
    this.surgeMat = makeWaveMaterial('tsunami.surge', 1);
    // warm both programs with the strip's own attributes (aW, no normals)
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aW', new THREE.BufferAttribute(new Float32Array(9), 3));
    warmMaterials(ctx, [{ material: this.ringMat, geometry: g }, { material: this.surgeMat, geometry: g }]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('damage.hit', (e) => {
        if (!TC.sources || e.surface !== 'water') return;
        const I = e.input;
        if (I.radius < TC.minBlastR || (I.kind !== 'explosion' && I.kind !== 'impact' && I.kind !== 'crush')) return;
        if (I.source && I.source.startsWith('tsunami')) return;
        this.enqueue(I.position.x, I.position.z, a0FromBlast(I.radius), I.radius);
      }),
      ev.on('meteorImpact', (e) => {
        if (!TC.sources || !e.onWater || e.fragment || (e.size !== 'giant' && e.size !== 'extinction')) return;
        this.enqueue(e.position.x, e.position.z, a0FromMJ(e.energy / 1e6), e.radius);
      }),
      ev.on('planeImpact', (e) => {
        if (!TC.sources || e.surface !== 'water' || e.replay || !(e.energy >= TC.minPlaneJ)) return;
        this.enqueue(e.position.x, e.position.z, a0FromMJ(e.energy / 1e6), 40);
      }),
    );
  }

  private enqueue(lx: number, lz: number, A0: number, R0: number): void {
    if (this.queue.length >= 16) return;
    const o = this.ctx.origin.offset;
    this.queue.push(lx + o.x, lz + o.z, A0, R0);
  }

  // ─────────────────────────────── API ───────────────────────────────

  get active(): number {
    let n = 0;
    for (const w of this.waves) if (w?.on) n++;
    return n;
  }

  /** Start a tsunami (LOCAL x / z unless abs). Returns "ok: …" or "error: …". */
  spawn(o: SpawnOpts): string {
    const ctx = this.ctx;
    if (!this.ringMat || !this.surgeMat) return 'error: tsunami not initialised yet';
    const off = ctx.origin.offset;
    const ax = o.abs ? o.x : o.x + off.x, az = o.abs ? o.z : o.z + off.z;
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: bad point';
    let I;
    try {
      I = ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, this.wi);
    } catch {
      I = undefined;
    }
    if (!I || I.kind === 'none' || I.kind === 'river' || I.depth < 3) return 'error: that point is not on open water (sea or lake ≥ 3 m deep)';
    let A0 = clamp(o.A0 || 0, 3, 450);
    if (I.depth < 15) A0 = Math.max(3, A0 * (I.depth / 15));
    // one source, several reports (a meteor's own D01 hit + its meteorImpact): the bigger wins
    for (const w of this.waves) {
      if (w?.on && w.t < 4 && (w.cx - ax) ** 2 + (w.cz - az) ** 2 < 1500 * 1500) {
        w.boost(A0);
        return `ok: tsunami #${w.id} grows to A0 ${Math.round(w.A0)} m`;
      }
    }
    const mega = A0 >= TC.megaA0;
    if (mega && this.waves.some((w) => w?.on && w.A0 >= TC.megaA0)) return 'error: a mega tsunami is already running (one at a time)';
    // a free slot, else the oldest (non-mega first) makes room
    const cap = Math.max(1, Math.min(4, TC.maxWaves | 0));
    let slot = -1;
    for (let i = 0; i < cap; i++) {
      if (!this.waves[i]?.on) {
        slot = i;
        break;
      }
    }
    if (slot < 0) {
      let best = -1, bestT = -1;
      for (let i = 0; i < cap; i++) {
        const w = this.waves[i]!;
        const t = w.t + (w.A0 >= TC.megaA0 ? -1e6 : 0);
        if (t > bestT) {
          bestT = t;
          best = i;
        }
      }
      slot = Math.max(0, best);
      this.waves[slot]!.end();
    }
    const n = this.samples();
    let w = this.waves[slot];
    if (!w || w.n !== n) {
      w?.dispose();
      w = new Wave(this, this.nextId, n, this.ringMat, this.surgeMat);
      ctx.engine.scene.add(w.ring.mesh, w.surge.mesh);
      this.waves[slot] = w;
    }
    w.id = this.nextId++;
    w.launch(ax, az, A0, o.R0 ?? 40, I.level, I.bodyId, I.depth);
    this.sourceFx(w);
    this.phase(w, 'start', ax, az, I.level, A0);
    const cam = ctx.engine.camera.position;
    const dKm = Math.sqrt((ax - off.x - cam.x) ** 2 + (az - off.z - cam.z) ** 2) / 1000;
    return `ok: tsunami #${w.id}, A0 ${Math.round(A0)} m, ${dKm.toFixed(1)} km away (${I.kind}, ${Math.round(I.depth)} m deep)`;
  }

  /** Extra water height above the still level from every wave at an ABSOLUTE point. */
  heightAt(ax: number, az: number): number {
    let h = 0;
    for (const w of this.waves) if (w?.on) h += w.heightAt(ax, az);
    return h;
  }

  // T4-N09 Deep Freeze exports
  liveIds(): number[] {
    const out: number[] = [];
    for (const w of this.waves) if (w?.on) out.push(w.id);
    return out;
  }

  private waveOf(id: number): Wave | null {
    for (const w of this.waves) if (w?.on && w.id === id) return w;
    return null;
  }

  freeze(id: number): boolean {
    const w = this.waveOf(id);
    if (!w) return false;
    w.setFrozen(true);
    return true;
  }

  resume(id: number, k = 1): boolean {
    const w = this.waveOf(id);
    if (!w) return false;
    w.setFrozen(false, k);
    return true;
  }

  crest(id: number, ax: number, az: number, range: number, out: Float64Array): number {
    const w = this.waveOf(id);
    if (!w || out.length < w.n * 7) return 0;
    return w.crest(ax, az, range, out);
  }

  stopAll(): number {
    let n = 0;
    for (const w of this.waves) {
      if (w?.on) {
        w.end();
        n++;
      }
    }
    this.riders = 0;
    return n;
  }

  private samples(): number {
    const q = this.ctx.quality;
    const lvl = q.level;
    let n = lvl === 'high' ? 256 : lvl === 'medium' ? 192 : 128;
    if (q.isMobile) n = Math.min(n, 160);
    return n;
  }

  // ─────────────────────────────── WaveHost ───────────────────────────────

  spend(): boolean {
    if (this.fxBudget < 1) return false;
    this.fxBudget -= 1;
    return true;
  }

  phase(w: Wave, phase: TsunamiPhase, ax: number, az: number, y: number, A: number): void {
    const off = this.ctx.origin.offset;
    this.ctx.events.emit('tsunami', { phase, position: new THREE.Vector3(ax - off.x, y, az - off.z), amplitude: Math.round(A * 10) / 10 });
    if ((phase === 'drawdown' || phase === 'landfall') && !w.alerted) {
      w.alerted = true;
      this.ctx.events.emit('tsunami.start', { position: new THREE.Vector3(ax - off.x, y, az - off.z), amplitude: Math.round(A * 10) / 10 });
    }
    if (phase === 'landfall') {
      const cam = this.ctx.engine.camera.position;
      const d = Math.sqrt((ax - off.x - cam.x) ** 2 + (az - off.z - cam.z) ** 2);
      if (d < 2500 && A >= 8) this.ctx.game.slowMo(0.45, 1.6);
    }
  }

  /** The source: the sea heaves into a dome, a white column and a ring of spray (the ring mesh draws the dome). */
  private sourceFx(w: Wave): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = w.cx - off.x, lz = w.cz - off.z;
    const cam = ctx.engine.camera.position;
    const d = Math.sqrt((lx - cam.x) ** 2 + (lz - cam.z) ** 2);
    if (d > 12000) return;
    try {
      _p.set(lx, w.level, lz);
      _v.set(0, 30 + w.A0 * 0.6, 0);
      ctx.fx.splash?.({ position: _p, velocity: _v, size: clamp(w.A0 * 0.9, 12, 45) });
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2;
        _p.set(lx + Math.cos(a) * w.R0, w.level + 2, lz + Math.sin(a) * w.R0);
        _v.set(Math.cos(a) * 30, 18 + w.A0 * 0.3, Math.sin(a) * 30);
        ctx.fx.spraySheet?.(_p, _v, clamp(w.A0 / 20, 0.8, 2.5));
      }
      if (d < 4000) ctx.events.emit('wonders.sfx', { kind: 'land', position: new THREE.Vector3(lx, w.level, lz), size: Math.min(2400, 600 + w.A0 * 30) });
      if (TC.director && d < 9000) ctx.director?.request({ position: new THREE.Vector3(lx, w.level + w.A0, lz), kind: 'tsunami', prefer: 'wide', duration: 5, radius: Math.max(200, w.A0 * 8), score: 7 });
    } catch (err) {
      reportError('[tsunami] source fx failed', err);
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────

  update(dt: number): void {
    this.clock += dt;
    const ctx = this.ctx;
    // queued sources (event handlers)
    while (this.queue.length >= 4) {
      const R0 = this.queue.pop()!, A0 = this.queue.pop()!, az = this.queue.pop()!, ax = this.queue.pop()!;
      // repeated reports of one blast within 1 s and 300 m (D01 echoes): once
      if (this.clock - this.lastSource.t < 1 && (ax - this.lastSource.ax) ** 2 + (az - this.lastSource.az) ** 2 < 300 * 300 && this.active) continue;
      this.lastSource.ax = ax;
      this.lastSource.az = az;
      this.lastSource.t = this.clock;
      const r = this.spawn({ x: ax, z: az, A0, R0, abs: true, source: 'event' });
      if (r.startsWith('ok') && !r.includes('grows')) ctx.events.emit('toast', { text: `🌊 ${A0 >= 40 ? 'TSUNAMI' : 'A wave'} is leaving the impact (A0 ${Math.round(A0)} m)`, ms: 2600 });
    }
    if (!this.active) {
      this.riders = 0;
      return;
    }
    const q = ctx.quality;
    this.fxBudget = Math.min(this.fxBudget + dt * 16 * clamp(q.current?.particleScale ?? 1, 0.3, 1) * (q.isMobile ? 0.6 : 1), 8);
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const camX = cam.x + off.x, camZ = cam.z + off.z;
    for (const w of this.waves) if (w?.on) w.update(dt, camX, camZ, cam.y);
    this.riderT += dt;
    if (this.riderT >= 0.1) {
      this.riderT = 0;
      try {
        this.collectRiders(camX, camZ);
      } catch (err) {
        this.riders = 0;
        reportError('[tsunami] riders failed', err);
      }
    }
  }

  /** Every 0.1 s: the dynamic bodies near the camera that the water holds (≤ maxRiders) and their flow. */
  private collectRiders(camX: number, camZ: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    this.riders = 0;
    if (!world) return;
    const off = ctx.origin.offset;
    const max = Math.min(TC.maxRiders | 0, this.riderH.length);
    for (const w of this.waves) {
      if (!w?.on || this.riders >= max) continue;
      const k = w.pushPoints(camX, camZ, TC.pushRange, this.pts, 12);
      for (let q = 0; q < k && this.riders < max; q++) {
        const ax = this.pts[q * 4], az = this.pts[q * 4 + 1], y = this.pts[q * 4 + 2], r = this.pts[q * 4 + 3];
        _c.x = ax - off.x;
        _c.y = y;
        _c.z = az - off.z;
        rN = wakeN = 0;
        try {
          ctx.physicsBudget?.thawNear?.(_c.x, _c.y, _c.z, r);
        } catch {
          /* optional */
        }
        world.intersectionsWithShape(_c, _rot, ballFor(r), visit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE));
        const traffic = ctx.features.traffic;
        for (let i = 0; i < wakeN; i++) traffic?.wake(wakeH[i]);
        for (let i = 0; i < rN && this.riders < max; i++) {
          const b = world.getRigidBody(rH[i]);
          if (!b || !b.isDynamic()) continue;
          let dup = false;
          for (let j = 0; j < this.riders; j++) if (this.riderH[j] === rH[i]) dup = true;
          if (dup) continue;
          const t = b.translation(_bt as RAPIER_T.Vector);
          if (!w.flowAt(t.x + off.x, t.z + off.z, t.y, FLOW)) continue;
          const j = this.riders++;
          this.riderH[j] = rH[i];
          this.riderF[j * 4] = FLOW.vx;
          this.riderF[j * 4 + 1] = FLOW.vz;
          this.riderF[j * 4 + 2] = FLOW.surfY;
          this.riderF[j * 4 + 3] = FLOW.land ? 1 : 0;
        }
      }
    }
  }

  /** Every fixed step: the water pushes and floats the listed bodies. */
  fixedUpdate(dt: number): void {
    if (!this.riders) return;
    const world = this.ctx.physics.world;
    if (!world) return;
    for (let j = 0; j < this.riders; j++) {
      const b = world.getRigidBody(this.riderH[j]);
      if (!b || !b.isDynamic()) continue;
      const m = b.mass();
      if (!(m > 0) || m > 2e8) continue;
      const fx = this.riderF[j * 4], fz = this.riderF[j * 4 + 1], surf = this.riderF[j * 4 + 2], land = this.riderF[j * 4 + 3] > 0;
      const V = Math.sqrt(fx * fx + fz * fz);
      const t = b.translation(_bt as RAPIER_T.Vector);
      const sub = surf - t.y;
      if (sub < -1.5) continue;
      const lv = b.linvel(_lv as RAPIER_T.Vector);
      let ix = 0, iz = 0;
      if (V > 0.5) {
        const ux = fx / V, uz = fz / V;
        const along = lv.x * ux + lv.z * uz;
        const dv = Math.min(Math.max(0, V - along), 0.7 * V * dt);
        ix = ux * dv * m;
        iz = uz * dv * m;
        // the cross-flow is damped too: things line up with the water
        const cx = lv.x - ux * along, cz = lv.z - uz * along;
        ix -= cx * Math.min(1, 0.8 * dt) * m;
        iz -= cz * Math.min(1, 0.8 * dt) * m;
      }
      // float while the water covers it (on the open sea only the part the wave adds above a floating body)
      const cover = clamp(sub + 1.5, 0, 3) / 3;
      let ay = 0;
      if (land) ay = 9.81 * (0.55 + 0.75 * cover) - lv.y * 1.2;
      else if (sub > 0.3) ay = 9.81 * 0.6 * cover - lv.y * 0.6;
      _imp.x = ix;
      _imp.y = Math.max(0, ay) * dt * m;
      _imp.z = iz;
      b.applyImpulse(_imp, true);
      if (V > 4) {
        // tumble: rolled by the bore
        const tq = m * dt * Math.min(1.2, V / 30) * 0.6;
        _imp.x = -fz / V * tq * (Math.random() + 0.5);
        _imp.y = (Math.random() - 0.5) * tq;
        _imp.z = fx / V * tq * (Math.random() + 0.5);
        b.applyTorqueImpulse(_imp, true);
      }
      this.pushedTotal++;
    }
  }

  // ─────────────────────────────── status ───────────────────────────────

  status(): TsunamiStatus {
    const off = this.ctx.origin.offset;
    const out: TsunamiStatus = { active: 0, phase: 'none', maxAmplitude: 0, openAmplitude: 0, frontKm: 0, landfallInS: null, waves: [], pushed: this.pushedTotal, riders: this.riders };
    let newest: Wave | null = null;
    for (const w of this.waves) {
      if (!w?.on) continue;
      out.active++;
      if (!newest || w.t < newest.t) newest = w;
      w.counts(CNT);
      out.waves.push({ id: w.id, A0: Math.round(w.A0), t: Math.round(w.t * 10) / 10, phase: w.phaseNow, open: CNT.open, surging: CNT.surging, backwash: CNT.backwash, landfalls: w.stats.landfalls, revived: w.stats.revived, floods: w.stats.floods, x: Math.round(w.cx - off.x), z: Math.round(w.cz - off.z) });
      out.maxAmplitude = Math.max(out.maxAmplitude, Math.round(w.maxA * 10) / 10);
      out.openAmplitude = Math.max(out.openAmplitude, Math.round(w.openA * 10) / 10);
      out.frontKm = Math.max(out.frontKm, CNT.frontKm);
      const eta = w.landfallIn;
      if (eta >= 0) out.landfallInS = out.landfallInS === null ? Math.round(eta) : Math.min(out.landfallInS, Math.round(eta));
    }
    if (newest) out.phase = newest.phaseNow;
    return out;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const w of this.waves) w?.dispose();
    this.waves.length = 0;
    this.ringMat?.dispose();
    this.surgeMat?.dispose();
    this.ringMat = this.surgeMat = null;
    this.riders = 0;
  }
}

const balls = new Map<number, RAPIER.Ball>();
function ballFor(r: number): RAPIER.Ball {
  const k = Math.max(4, Math.round(r / 5) * 5);
  let b = balls.get(k);
  if (!b) {
    b = new RAPIER.Ball(k);
    balls.set(k, b);
  }
  return b;
}
