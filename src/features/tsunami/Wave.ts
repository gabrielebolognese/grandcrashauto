import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { TC } from './config';
import { WaveStrip } from './WaveMesh';

/**
 * E04 · one tsunami. ABSOLUTE centre and per-sample data (no origin bookkeeping: the strips are noOriginShift and
 * rebuilt every frame from absolute data minus the live offset, so an origin shift never jumps the ring).
 *
 * Front: n azimuth samples {r, A, c, depth}. Each runs at c = clamp(√(g·depth)·speedK, cMin, cMax) over the source's
 * own water body (another lake / a river = land), A = A0·√(Rs/r)·(d0/d)^¼ (spreading × Green's shoaling), capped at
 * 0.8·max(depth, floor) + 4 so the wall stands up near the shore. Depth probes: 10 Hz, round-robin (≤ 64 per tick).
 * A sample that reaches land breaks (spray, boom, D01) and starts a SURGE on that azimuth; the front sample turns
 * into a shadow that keeps moving and comes back by diffraction (neighbour averaging) 300 m past the island.
 * Surge: runs inland at v = v0·(1 − climb/Ru), Ru = 2.8·A_shore, stops at the run-up line or 2.5 km, holds 12–20 s
 * (standing water), then BACKWASH: the flow reverses at 40 % for 15 s and the sheet drains back to the sea.
 * Drawdown: before a big front reaches the shore in front of the camera, the sea there pulls back (O01 dips).
 */

/** Ring cross-section: offsets from the crest (× width) and heights (× A). Swell = long back, gentle front. */
const SW_R = [-6, -4, -2.6, -1.5, -0.7, 0, 0.2, 0.45, 0.7, 0.95, 1.2, 1.5];
const SW_H = [0, 0.06, 0.26, 0.62, 0.92, 1, 0.95, 0.75, 0.48, 0.24, 0.08, 0];
/** Breaking: the crest stands up, the lip throws forward and curls over a hollow face down to the foot. */
const BR_R = [-6, -4, -2.6, -1.5, -0.7, 0, 0.35, 0.62, 0.6, 0.38, 0.25, 0.45];
const BR_H = [0, 0.06, 0.26, 0.62, 0.92, 1, 1.05, 0.85, 0.55, 0.45, 0.25, 0];
export const RING_M = SW_R.length;
/** Surge cross-section vertex count (sea side → shore → sheet → bore back → crest → face → foot). */
export const SURGE_M = 7;

export type TsunamiPhase = 'start' | 'drawdown' | 'landfall' | 'backwash' | 'end';

/** Flow at a point (riders): LOCAL-independent velocity (m/s) and the water surface y there (LOCAL y = absolute y). */
export interface Flow {
  vx: number;
  vz: number;
  surfY: number;
  land: boolean;
}

export interface WaveHost {
  ctx: GameContext;
  /** fx budget shared by all waves (spray, splashes): returns true and spends one when there is room. */
  spend(): boolean;
  phase(w: Wave, phase: TsunamiPhase, ax: number, az: number, y: number, A: number): void;
}

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);
const TAU = Math.PI * 2;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class Wave {
  id: number;
  readonly n: number;
  on = false;
  t = 0;
  /** ABSOLUTE centre, still water level, the body it runs on, source amplitude, start radius, source depth. */
  cx = 0;
  cz = 0;
  level = 0;
  bodyId = '';
  A0 = 0;
  R0 = 40;
  d0 = 60;
  phaseNow: TsunamiPhase = 'start';
  /** E06 exodus told (once per wave). */
  alerted = false;
  /** T4-N09 Deep Freeze holds the wave: no step, no draw, no flow, no height (the ice wave stands in). */
  frozen = false;
  private fadeAll = 1;
  // ── front (per sample) ──
  private rg: Float64Array;
  private A: Float32Array;
  private c: Float32Array;
  private depth: Float32Array;
  private fade: Float32Array;
  private steep: Float32Array;
  /** 0 open · 1 shadow (behind land, may diffract back) · 2 dead */
  private st: Uint8Array;
  private deadR: Float32Array;
  private sprayAcc: Float32Array;
  private ca: Float32Array;
  private sa: Float32Array;
  // ── surge (per sample) ──
  /** 0 none · 1 running · 2 standing (peak) · 3 backwash · 4 done */
  private sOn: Uint8Array;
  private sLx: Float64Array;
  private sLz: Float64Array;
  private sDist: Float32Array;
  private sPeak: Float32Array;
  private sRu: Float32Array;
  private sV0: Float32Array;
  private sA: Float32Array;
  private sT: Float32Array;
  private sG: Float32Array;
  private sH: Float32Array;
  private sLeft: Float32Array;
  private sFx: Float32Array;
  // ── round-robins / timers ──
  private rr = 0;
  private gRR = 0;
  private fRR = 0;
  private tick = 0;
  private floodT = 0;
  private ddT = 0;
  private boomT = 0;
  private wi = newWaterInfo();
  // ── drawdown / camera shore ──
  private dipSlot = -1;
  private dipOn = false;
  private shoreEta = -1;
  private warned = false;
  private seen = { drawdown: false, landfall: false, backwash: false };
  // ── stats ──
  maxA = 0;
  openA = 0;
  readonly stats = { landfalls: 0, floods: 0, pushed: 0, revived: 0 };
  // ── meshes ──
  readonly ring: WaveStrip;
  readonly surge: WaveStrip;

  constructor(private host: WaveHost, id: number, n: number, ringMat: THREE.Material, surgeMat: THREE.Material) {
    this.id = id;
    this.n = n;
    this.rg = new Float64Array(n);
    this.A = new Float32Array(n);
    this.c = new Float32Array(n);
    this.depth = new Float32Array(n);
    this.fade = new Float32Array(n);
    this.steep = new Float32Array(n);
    this.st = new Uint8Array(n);
    this.deadR = new Float32Array(n);
    this.sprayAcc = new Float32Array(n);
    this.ca = new Float32Array(n);
    this.sa = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU;
      this.ca[i] = Math.cos(a);
      this.sa[i] = Math.sin(a);
    }
    this.sOn = new Uint8Array(n);
    this.sLx = new Float64Array(n);
    this.sLz = new Float64Array(n);
    this.sDist = new Float32Array(n);
    this.sPeak = new Float32Array(n);
    this.sRu = new Float32Array(n);
    this.sV0 = new Float32Array(n);
    this.sA = new Float32Array(n);
    this.sT = new Float32Array(n);
    this.sG = new Float32Array(n);
    this.sH = new Float32Array(n);
    this.sLeft = new Float32Array(n);
    this.sFx = new Float32Array(n);
    this.ring = new WaveStrip(n, RING_M, ringMat, `tsunami.ring.${id}`, -9);
    this.surge = new WaveStrip(n, SURGE_M, surgeMat, `tsunami.surge.${id}`, -8);
  }

  private get ctx(): GameContext {
    return this.host.ctx;
  }

  /** Depth (m) at an ABSOLUTE point on THIS wave's water body (anything else = land → 0). */
  depthAt(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const I = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, this.wi);
      if (!I || I.kind === 'none' || I.bodyId !== this.bodyId) return 0;
      return Math.max(0, I.depth);
    } catch {
      return 0;
    }
  }

  private groundAbs(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - off.x, az - off.z);
      return Number.isFinite(g) ? g : this.level;
    } catch {
      return this.level;
    }
  }

  /** Start from an ABSOLUTE point on water (level / body / depth from waterInfo), source amplitude A0, start radius R0. */
  launch(ax: number, az: number, A0: number, R0: number, level: number, bodyId: string, depth0: number): void {
    this.cx = ax;
    this.cz = az;
    this.level = level;
    this.bodyId = bodyId;
    this.A0 = A0;
    this.R0 = Math.max(40, R0);
    this.d0 = Math.max(8, depth0 || 30);
    this.t = 0;
    this.on = true;
    this.fadeAll = 1;
    this.maxA = 0;
    this.openA = 0;
    this.phaseNow = 'start';
    this.warned = false;
    this.alerted = false;
    this.seen.drawdown = this.seen.landfall = this.seen.backwash = false;
    this.shoreEta = -1;
    this.stats.landfalls = this.stats.floods = this.stats.pushed = this.stats.revived = 0;
    this.rr = this.gRR = this.fRR = 0;
    this.tick = this.floodT = this.ddT = this.boomT = 0;
    const r0 = this.R0 * 0.5;
    for (let i = 0; i < this.n; i++) {
      this.rg[i] = r0;
      this.A[i] = A0 * 0.7;
      this.c[i] = TC.cMin;
      this.depth[i] = this.d0;
      this.fade[i] = 0;
      this.steep[i] = 0;
      this.st[i] = 0;
      this.deadR[i] = 0;
      this.sprayAcc[i] = Math.random();
      this.sOn[i] = 0;
    }
    this.ring.mesh.visible = true;
    this.surge.mesh.visible = true;
  }

  /** Upgrade the source (a meteor's D01 hit arriving with its own meteorImpact). */
  boost(A0: number): void {
    if (A0 <= this.A0) return;
    const k = A0 / Math.max(0.1, this.A0);
    this.A0 = A0;
    for (let i = 0; i < this.n; i++) this.A[i] *= k;
  }

  private width(i: number): number {
    return clamp(0.5 * this.depth[i] + 2.2 * this.A[i] + 20, 35, 220);
  }

  /** Cross-section offset (× width) and height (× A) of profile vertex j for steepness s. */
  private prof(j: number, s: number, out: { r: number; h: number }): void {
    out.r = SW_R[j] + (BR_R[j] - SW_R[j]) * s;
    out.h = SW_H[j] + (BR_H[j] - SW_H[j]) * s;
  }

  private sampleOf(ax: number, az: number): number {
    let a = Math.atan2(az - this.cz, ax - this.cx);
    if (a < 0) a += TAU;
    return Math.round((a / TAU) * this.n) % this.n;
  }

  /** Extra water height above the still level at an ABSOLUTE point (open-sea front only; pumice, buoys). O(1). */
  heightAt(ax: number, az: number): number {
    if (!this.on || this.frozen) return 0;
    const x = ax - this.cx, z = az - this.cz;
    const rho = Math.sqrt(x * x + z * z);
    const i = this.sampleOf(ax, az);
    if (this.st[i] !== 0) return 0;
    const w = this.width(i);
    const f = (rho - this.rg[i]) / w;
    if (f < SW_R[0] || f > SW_R[RING_M - 1]) return 0;
    let j = 0;
    while (j < 4 && SW_R[j + 1] < f) j++;
    if (f >= 0) {
      // the front half: swell profile (the curl's overhang is not a height field)
      j = 5;
      while (j < RING_M - 2 && SW_R[j + 1] < f) j++;
    }
    const t = clamp((f - SW_R[j]) / (SW_R[j + 1] - SW_R[j]), 0, 1);
    return this.A[i] * this.fade[i] * this.fadeAll * (SW_H[j] + (SW_H[j + 1] - SW_H[j]) * t);
  }

  /** Water flow at an ABSOLUTE point / LOCAL y (riders). False = the wave does not reach it. */
  flowAt(ax: number, az: number, by: number, o: Flow): boolean {
    if (!this.on || this.frozen) return false;
    const i = this.sampleOf(ax, az);
    const ux = this.ca[i], uz = this.sa[i];
    const s = this.sOn[i];
    if (s >= 1 && s <= 3) {
      const along = (ax - this.sLx[i]) * ux + (az - this.sLz[i]) * uz;
      if (along > -80 && along < this.sDist[i] + 18) {
        const surf = this.surgeSurf(i, along);
        if (by < surf + 1.5) {
          const sp = s === 1 ? this.sV0[i] * Math.max(0.15, this.sLeft[i]) : s === 3 ? -TC.backwashK * this.sV0[i] : 0;
          o.vx = ux * sp;
          o.vz = uz * sp;
          o.surfY = surf;
          o.land = true;
          return true;
        }
      }
    }
    if (this.st[i] !== 0 || this.A[i] < 1.5) return false;
    const x = ax - this.cx, z = az - this.cz;
    const rho = Math.sqrt(x * x + z * z);
    const w = this.width(i);
    const dr = rho - this.rg[i];
    if (dr < -2.6 * w || dr > 0.6 * w) return false;
    const h = this.heightAt(ax, az);
    const surf = this.level + h;
    if (by > surf + 2) return false;
    const k = clamp(h / Math.max(0.5, this.A[i]), 0, 1);
    const sp = this.c[i] * (0.35 + 0.65 * k) * (0.5 + 0.5 * this.steep[i]);
    o.vx = ux * sp;
    o.vz = uz * sp;
    o.surfY = surf;
    o.land = false;
    return true;
  }

  /** Surge water surface (absolute y) `along` m inland of sample i's landfall point. */
  private surgeSurf(i: number, along: number): number {
    const hF = this.sH[i];
    const y0 = this.level + Math.max(0.8, 0.45 * hF);
    const y1 = Math.max(this.sG[i], this.level) + hF * 0.8;
    const f = clamp(along / Math.max(1, this.sDist[i]), 0, 1);
    return y0 + (y1 - y0) * f;
  }

  /** Up to `max` query points near the camera where bodies are pushed (ABSOLUTE x, z, LOCAL y, radius). */
  pushPoints(camX: number, camZ: number, range: number, out: Float64Array, max: number): number {
    if (!this.on || this.frozen) return 0;
    let k = 0;
    const r2 = range * range;
    // a cheap stride over the samples: every surging front near the camera, then open faces near it
    for (let pass = 0; pass < 2 && k < max; pass++) {
      for (let i = 0; i < this.n && k < max; i++) {
        let x = 0, z = 0, y = 0, r = 0;
        if (pass === 0) {
          const s = this.sOn[i];
          if (s < 1 || s > 3) continue;
          const d = Math.max(0, this.sDist[i] - 20);
          x = this.sLx[i] + this.ca[i] * d;
          z = this.sLz[i] + this.sa[i] * d;
          y = this.surgeSurf(i, d);
          r = clamp(this.spacing(i) * 0.6 + 25, 30, 90);
        } else {
          if (this.st[i] !== 0 || this.A[i] < 3) continue;
          const rg = this.rg[i] - this.width(i) * 0.4;
          x = this.cx + this.ca[i] * rg;
          z = this.cz + this.sa[i] * rg;
          y = this.level + this.A[i] * 0.5;
          r = clamp(this.width(i) * 0.8, 30, 90);
        }
        if ((x - camX) ** 2 + (z - camZ) ** 2 > r2) continue;
        out[k * 4] = x;
        out[k * 4 + 1] = z;
        out[k * 4 + 2] = y;
        out[k * 4 + 3] = r;
        k++;
        i += 1; // neighbours overlap: every other sample is enough
      }
    }
    return k;
  }

  /**
   * T4-N09: every sample's crest (ring order) into `out` (stride 7: ABSOLUTE x, z, base y, height, ux, uz, valid):
   * the open front (A ≥ 2, valid 1) and the running / standing surge fronts (valid 2); valid 0 = a gap (dead, shadow, out of `range` m
   * of (ax, az)). Returns n.
   */
  crest(ax: number, az: number, range: number, out: Float64Array): number {
    const r2 = range * range;
    for (let i = 0; i < this.n; i++) {
      const k = i * 7;
      let x = 0, z = 0, y = this.level, h = 0, ok = 0;
      const s = this.sOn[i];
      if (this.st[i] === 0 && this.A[i] >= 2 && this.fade[i] > 0.3) {
        x = this.cx + this.ca[i] * this.rg[i];
        z = this.cz + this.sa[i] * this.rg[i];
        h = this.A[i] * this.fade[i] * this.fadeAll;
        ok = 1;
      } else if (s === 1 || s === 2) {
        x = this.sLx[i] + this.ca[i] * this.sDist[i];
        z = this.sLz[i] + this.sa[i] * this.sDist[i];
        y = Math.max(this.level, this.sG[i]);
        h = this.sH[i];
        ok = 2;
      }
      if (ok && (x - ax) * (x - ax) + (z - az) * (z - az) > r2) ok = 0;
      out[k] = x;
      out[k + 1] = z;
      out[k + 2] = y;
      out[k + 3] = h;
      out[k + 4] = this.ca[i];
      out[k + 5] = this.sa[i];
      out[k + 6] = ok;
    }
    return this.n;
  }

  /** T4-N09: hold / release the wave (release keeps `k` of its height: the ice gave some back). */
  setFrozen(on: boolean, k = 1): void {
    if (on === this.frozen) return;
    this.frozen = on;
    this.ring.mesh.visible = !on;
    this.surge.mesh.visible = !on;
    if (!on && k !== 1) {
      for (let i = 0; i < this.n; i++) {
        this.A[i] *= k;
        this.sH[i] *= k;
      }
    }
  }

  private spacing(i: number): number {
    const s = this.sOn[i];
    const r = s ? Math.sqrt((this.sLx[i] - this.cx) ** 2 + (this.sLz[i] - this.cz) ** 2) : this.rg[i];
    return (r * TAU) / this.n;
  }

  // ─────────────────────────────── simulation ───────────────────────────────

  update(dt: number, camX: number, camZ: number, camY: number): void {
    if (!this.on || this.frozen) return;
    if (dt > 0) {
      try {
        this.step(dt, camX, camZ, camY);
      } catch (err) {
        reportError('[tsunami] wave step failed', err);
        this.end();
        return;
      }
    }
    if (this.on) this.draw();
  }

  private step(dt: number, camX: number, camZ: number, camY: number): void {
    this.t += dt;
    const W = TC;
    // 10 Hz: depth probes (≤ 64), surge ground probes (≤ 32)
    this.tick += dt;
    if (this.tick >= 0.1) {
      this.tick = 0;
      this.probe();
      this.probeGround(camX, camZ);
    }
    let open = 0, alive = 0, deepN = 0, deepSum = 0;
    const Rs = Math.max(this.R0, W.spreadR0);
    for (let i = 0; i < this.n; i++) {
      const st = this.st[i];
      if (st !== 0) {
        // shadows and the dead keep moving (no gap stretching across the ring), flat and invisible
        this.rg[i] += this.c[i] * dt;
        this.fade[i] = Math.max(0, this.fade[i] - dt / 1.2);
        if (st === 1) {
          alive++;
          if (this.rg[i] > W.maxR) this.st[i] = 2;
        }
        continue;
      }
      const dep = this.depth[i];
      const c = clamp(Math.sqrt(9.81 * dep) * W.speedK, W.cMin, W.cMax);
      this.c[i] = c;
      this.rg[i] += c * dt;
      const r = this.rg[i];
      const shoal = clamp(Math.pow(this.d0 / Math.max(1, dep), 0.25), W.shoalMin, W.shoalMax);
      const target = Math.min(this.A0 * Math.sqrt(Rs / Math.max(Rs, r)) * shoal, 0.8 * Math.max(dep, W.capDepthFloor) + 4);
      this.A[i] += (target - this.A[i]) * Math.min(1, dt * 1.2);
      this.fade[i] = Math.min(1, this.fade[i] + dt / 0.8);
      const sTarget = dep < 90 ? clamp((this.A[i] / Math.max(1, dep) - 0.3) / 0.5, 0, 1) : 0;
      this.steep[i] += (sTarget - this.steep[i]) * Math.min(1, dt * 0.8);
      if (this.A[i] > this.maxA) this.maxA = this.A[i];
      if (dep >= 60 && r > 1500) {
        deepN++;
        deepSum += this.A[i];
      }
      if (r > W.maxR) this.st[i] = 2;
      open++;
      alive++;
    }
    if (deepN > 3) this.openA = deepSum / deepN;
    // surges
    let surging = 0;
    let backwash = false;
    for (let i = 0; i < this.n; i++) {
      const s = this.sOn[i];
      if (s === 0 || s === 4) continue;
      surging++;
      if (s === 1) {
        const climb = Math.max(0, this.sG[i] - this.level);
        const left = 1 - climb / Math.max(1, this.sRu[i]);
        this.sLeft[i] = left;
        const v = this.sV0[i] * Math.max(0, left) * clamp(1.15 - this.sDist[i] / W.runupMax, 0.2, 1);
        this.sDist[i] += v * dt;
        this.sH[i] += (clamp(0.32 * this.sA[i] * Math.max(0.15, left) + 1.5, 1.5, 22) - this.sH[i]) * Math.min(1, dt * 2);
        if (v < 2 || left <= 0.02 || this.sDist[i] >= W.runupMax) {
          this.sOn[i] = 2;
          this.sPeak[i] = this.sDist[i];
          this.sT[i] = rr(W.hold[0], W.hold[1]);
        } else this.surgeFx(i, v * dt, v, camX, camZ);
      } else if (s === 2) {
        this.sH[i] += (1.2 - this.sH[i]) * Math.min(1, dt * 0.5);
        this.sT[i] -= dt;
        if (this.sT[i] <= 0) {
          this.sOn[i] = 3;
          this.sT[i] = W.backwashS;
          backwash = true;
        }
      } else {
        this.sT[i] -= dt;
        this.sDist[i] = this.sPeak[i] * Math.max(0, this.sT[i] / W.backwashS);
        this.sH[i] += (0.8 - this.sH[i]) * Math.min(1, dt * 0.5);
        if (this.sT[i] <= 0) this.sOn[i] = 4;
      }
    }
    if (backwash && !this.seen.backwash) {
      this.seen.backwash = true;
      this.setPhase('backwash', camX, camZ);
    }
    // lip spray off the steep faces near the camera
    this.lipSpray(dt, camX, camZ);
    // D01 'flood' along the surge fronts near the camera
    this.floodT += dt;
    if (this.floodT >= W.floodEvery) {
      this.floodT = 0;
      this.flood(camX, camZ);
    }
    this.boomT -= dt;
    this.ddT -= dt;
    if (this.ddT <= 0) {
      this.ddT = 0.5;
      if (W.drawdown) this.drawdown(camX, camZ, camY);
    }
    if (this.t > W.life - 8) this.fadeAll = Math.max(0, (W.life - this.t) / 8);
    if ((open === 0 && surging === 0 && (alive === 0 || this.t > 30)) || this.t > W.life) this.end();
    else if (open === 0 && surging === 0 && this.t > 20) this.fadeAll = Math.max(0, this.fadeAll - dt / 4);
  }

  /** Round-robin depth probes: landfall on land, diffraction back into the open behind islands. */
  private probe(): void {
    const W = TC;
    let budget = 64;
    let guard = this.n;
    while (budget > 0 && guard-- > 0) {
      const i = this.rr;
      this.rr = (this.rr + 1) % this.n;
      const st = this.st[i];
      if (st === 2) continue;
      budget--;
      const r = this.rg[i];
      const x = this.cx + this.ca[i] * r, z = this.cz + this.sa[i] * r;
      const d = this.depthAt(x, z);
      if (st === 0) {
        if (d <= 0.6) this.landfall(i, x, z);
        else this.depth[i] = d;
        continue;
      }
      // shadow: diffraction from open neighbours once past the obstacle
      if (d > 2 && r - this.deadR[i] > W.diffraction) {
        const a = (i + this.n - 1) % this.n, b = (i + 1) % this.n;
        let sum = 0, k = 0;
        if (this.st[a] === 0) {
          sum += this.A[a];
          k++;
        }
        if (this.st[b] === 0) {
          sum += this.A[b];
          k++;
        }
        if (k > 0) {
          this.st[i] = 0;
          this.A[i] = (sum / k) * 0.55;
          this.depth[i] = d;
          this.fade[i] = 0;
          this.stats.revived++;
        }
      }
    }
  }

  /** Ground height at the running surge fronts (the run-up stops where the ground climbs above it). */
  private probeGround(camX: number, camZ: number): void {
    let budget = 32;
    let guard = this.n;
    while (budget > 0 && guard-- > 0) {
      const i = this.gRR;
      this.gRR = (this.gRR + 1) % this.n;
      if (this.sOn[i] !== 1) continue;
      const d = this.sDist[i] + 10;
      const x = this.sLx[i] + this.ca[i] * d, z = this.sLz[i] + this.sa[i] * d;
      // far surges (> 6 km) don't need their ground often: they only show as a thin line
      if ((x - camX) ** 2 + (z - camZ) ** 2 > 36e6 && Math.random() < 0.7) continue;
      budget--;
      this.sG[i] = this.groundAbs(x, z);
    }
  }

  /** A sample reached land: the wall breaks (spray, boom, D01) and its azimuth starts a surge inland. */
  private landfall(i: number, x: number, z: number): void {
    const W = TC;
    this.st[i] = 1;
    this.deadR[i] = this.rg[i];
    const A = this.A[i] * Math.max(0.3, this.fade[i]);
    this.stats.landfalls++;
    if (A < 1 || (this.sOn[i] !== 0 && this.sOn[i] !== 4)) return;
    this.sOn[i] = 1;
    this.sLx[i] = x;
    this.sLz[i] = z;
    this.sDist[i] = 0;
    this.sPeak[i] = 0;
    this.sA[i] = A;
    this.sRu[i] = W.runupK * A;
    this.sV0[i] = clamp(W.surgeBase + W.surgeA * A, 10, W.surgeMax);
    this.sG[i] = this.level;
    this.sH[i] = clamp(0.5 * A, 2, 26);
    this.sLeft[i] = 1;
    this.sFx[i] = 0;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const d = Math.sqrt((x - off.x - cam.x) ** 2 + (z - off.z - cam.z) ** 2);
    if (!this.seen.landfall && A >= 2 && d < 8000) {
      this.seen.landfall = true;
      this.setPhase('landfall', x, z, A);
      if (TC.director && d < 4000) {
        try {
          this.ctx.director?.request({ position: new THREE.Vector3(x - off.x, this.level + A * 0.6, z - off.z), kind: 'tsunami', prefer: 'side', duration: 6, radius: 120 + A * 4, score: 9 });
        } catch {
          /* director optional */
        }
      }
    }
    if (A < 1.5 || d > 6000 || !this.host.spend()) return;
    const ux = this.ca[i], uz = this.sa[i];
    const lx = x - off.x, lz = z - off.z;
    _p.set(lx, this.level, lz);
    _v.set(ux * this.c[i], this.c[i] * 0.5, uz * this.c[i]);
    try {
      this.ctx.fx.splash?.({ position: _p, velocity: _v, size: clamp(A * 1.4, 8, 45) });
      _p.y = this.level + A * 0.7;
      _v.set(ux * this.c[i] * 0.8, 6 + A * 0.4, uz * this.c[i] * 0.8);
      this.ctx.fx.spraySheet?.(_p, _v, clamp(0.6 + A / 15, 0.6, 2.5));
    } catch (err) {
      reportError('[tsunami] landfall fx failed', err);
    }
    if (this.boomT <= 0 && d < 3500) {
      this.boomT = 0.5;
      this.ctx.events.emit('wonders.sfx', { kind: 'land', position: new THREE.Vector3(lx, this.level, lz), size: Math.min(2400, 400 + A * 60) });
      if (d < 1500) this.ctx.cameraRig.shake(Math.min(0.7, 0.12 + A * 0.014), 1.4);
    }
  }

  /** The white bore rolling inland: splashes along the front, near the camera only. */
  private surgeFx(i: number, step: number, v: number, camX: number, camZ: number): void {
    this.sFx[i] += step;
    if (this.sFx[i] < 38) return;
    this.sFx[i] = 0;
    const d = this.sDist[i];
    const x = this.sLx[i] + this.ca[i] * d, z = this.sLz[i] + this.sa[i] * d;
    if ((x - camX) ** 2 + (z - camZ) ** 2 > 2500 * 2500 || !this.host.spend()) return;
    const off = this.ctx.origin.offset;
    _p.set(x - off.x, Math.max(this.sG[i], this.level) + this.sH[i] * 0.6, z - off.z);
    _v.set(this.ca[i] * v * 0.8, 3 + this.sH[i] * 0.4, this.sa[i] * v * 0.8);
    try {
      if (Math.random() < 0.5) this.ctx.fx.splash?.({ position: _p, velocity: _v, size: clamp(this.sH[i] * 1.6, 6, 30) });
      else this.ctx.fx.spraySheet?.(_p, _v, clamp(this.sH[i] / 8, 0.5, 2));
    } catch {
      /* fx optional */
    }
  }

  /** The lip: spray sheets thrown off steep crests near the camera. */
  private lipSpray(dt: number, camX: number, camZ: number): void {
    const off = this.ctx.origin.offset;
    for (let i = 0; i < this.n; i += 2) {
      if (this.st[i] !== 0 || this.steep[i] < 0.45 || this.A[i] < 4) continue;
      this.sprayAcc[i] += dt * (0.8 + this.steep[i] * 2.2);
      if (this.sprayAcc[i] < 1) continue;
      this.sprayAcc[i] = 0;
      const r = this.rg[i] + this.width(i) * 0.5 * this.steep[i];
      const x = this.cx + this.ca[i] * r, z = this.cz + this.sa[i] * r;
      if ((x - camX) ** 2 + (z - camZ) ** 2 > 2600 * 2600 || !this.host.spend()) continue;
      const A = this.A[i] * this.fade[i] * this.fadeAll;
      _p.set(x - off.x, this.level + A * 1.02, z - off.z);
      _v.set(this.ca[i] * this.c[i] * 0.9, 4 + A * 0.25, this.sa[i] * this.c[i] * 0.9);
      try {
        this.ctx.fx.spraySheet?.(_p, _v, clamp(0.5 + A / 18, 0.5, 2.5));
      } catch {
        /* fx optional */
      }
    }
  }

  /** D01 'flood' at the surge fronts near the camera (+ people bowled over / carried), round-robin. */
  private flood(camX: number, camZ: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const r2 = TC.floodRange * TC.floodRange;
    let budget = TC.floodPerTick;
    let guard = this.n;
    while (budget > 0 && guard-- > 0) {
      const i = this.fRR;
      this.fRR = (this.fRR + 1) % this.n;
      const s = this.sOn[i];
      if (s !== 1 && s !== 3) continue;
      const d = Math.max(0, this.sDist[i] - 8);
      const x = this.sLx[i] + this.ca[i] * d, z = this.sLz[i] + this.sa[i] * d;
      if ((x - camX) ** 2 + (z - camZ) ** 2 > r2) continue;
      budget--;
      const back = s === 3;
      const sp = back ? -TC.backwashK * this.sV0[i] : this.sV0[i] * Math.max(0.15, this.sLeft[i]);
      const A = this.sA[i];
      _p.set(x - off.x, Math.max(this.sG[i], this.level) + 2, z - off.z);
      _v.set(this.ca[i] * sp, back ? 0 : 1.5, this.sa[i] * sp);
      try {
        ctx.damage?.apply({ position: _p, radius: 25, impulse: (back ? 2 : 6) + A * (back ? 0.4 : 1.4), kind: 'flood', source: 'tsunami', velocity: _v, legacyEvent: false });
        this.stats.floods++;
      } catch (err) {
        reportError('[tsunami] flood damage failed', err);
      }
      // trees, palms, fences, sheds: W03 ignores 'flood', so the running bore crushes them itself
      if (!back && A >= 3) {
        try {
          ctx.terrain?.breakAt?.(_p, 18 + Math.min(20, A * 0.6), 'crush', 6 + A * 1.4);
        } catch {
          /* terrain optional */
        }
      }
      try {
        const up = back ? 1 : 2 + A * 0.08;
        ctx.npcs.ragdollHit?.(_p.x, _p.y - 1.5, _p.z, 22, _v.x, up, _v.z);
        ctx.ragdolls?.throwAt(_p, 26, _v.x * 0.8, up, _v.z * 0.8);
      } catch {
        /* people optional */
      }
    }
  }

  /** The sea pulls back off the shore in front of the camera while a big front is on its way (O01 dips). */
  private drawdown(camX: number, camZ: number, camY: number): void {
    const env = this.ctx.env;
    const W = TC;
    const x = camX - this.cx, z = camZ - this.cz;
    const rho = Math.sqrt(x * x + z * z);
    this.shoreEta = -1;
    let want = 0, sx = 0, sz = 0, A = 0, eta = Infinity;
    const i = rho > 1 ? this.sampleOf(camX, camZ) : -1;
    if (i >= 0 && this.st[i] === 0 && camY < this.level + 600) {
      const ux = x / rho, uz = z / rho;
      // the shore: march from the camera toward the source until the water is ≥ 1.5 m deep (≤ drawdownReach)
      const here = this.depthAt(camX, camZ);
      if (here < 12) {
        let s = 0;
        let found = false;
        for (s = 0; s <= W.drawdownReach; s += 60) {
          if (this.depthAt(camX - ux * s, camZ - uz * s) >= 1.5) {
            found = true;
            break;
          }
        }
        if (found) {
          const rhoS = rho - s;
          eta = (rhoS - this.rg[i]) / Math.max(1, this.c[i]);
          if (eta > -2) this.shoreEta = Math.max(0, eta);
          A = this.A[i];
          sx = camX - ux * s;
          sz = camZ - uz * s;
          if (A >= W.drawdownMinA && eta > 1.5 && eta < 25) want = 0.6 * A * clamp((25 - eta) / 10, 0, 1);
        }
      }
    }
    if (want > 0.3 && env.setWaterDip) {
      const off = this.ctx.origin.offset;
      const ux = x / rho, uz = z / rho;
      const R = clamp(260 + A * 7, 320, 750);
      // centred offshore of the waterline: the sea recedes ~200 m, boats sit down on the sand
      this.dipSlot = env.setWaterDip(sx - ux * R * 0.55 - off.x, sz - uz * R * 0.55 - off.z, R, want, this.dipSlot >= 0 ? this.dipSlot : undefined);
      this.dipOn = true;
      if (!this.seen.drawdown) {
        this.seen.drawdown = true;
        this.setPhase('drawdown', sx, sz, A);
      }
      if (!this.warned && eta < 18) {
        this.warned = true;
        this.ctx.events.emit('toast', { text: '🌊 The sea is pulling back… RUN', ms: 2800 });
        if (TC.director) {
          try {
            this.ctx.director?.request({ position: new THREE.Vector3(sx - ux * 300 - off.x, this.level + 8, sz - uz * 300 - off.z), kind: 'tsunami', prefer: 'witness', duration: 6, predictedAt: eta, radius: 300, score: 8 });
          } catch {
            /* director optional */
          }
        }
      }
    } else if (this.dipOn) this.releaseDip();
  }

  /** Seconds until the front reaches the shore in front of the camera (-1 = unknown / not coming). */
  get landfallIn(): number {
    return this.shoreEta;
  }

  private releaseDip(): void {
    if (this.dipOn && this.dipSlot >= 0) {
      try {
        this.ctx.env.setWaterDip?.(0, 0, 0, 0, this.dipSlot);
      } catch {
        /* env optional */
      }
    }
    this.dipOn = false;
    this.dipSlot = -1;
  }

  private setPhase(p: TsunamiPhase, ax: number, az: number, A = this.maxA): void {
    this.phaseNow = p;
    this.host.phase(this, p, ax, az, this.level, A);
  }

  // ─────────────────────────────── drawing ───────────────────────────────

  private readonly pr = { r: 0, h: 0 };

  private draw(): void {
    const off = this.ctx.origin.offset;
    const n = this.n;
    // ── ring ──
    {
      const P = this.ring.P, Wv = this.ring.W;
      const lx = this.cx - off.x, lz = this.cz - off.z;
      const y0 = this.level + 0.35;
      const gf = this.fadeAll;
      // the source dome: the sea heaves up over the impact and collapses into the ring (first 4 s)
      const t = this.t;
      const dome = t < 1.2 ? t / 1.2 : Math.max(0, 1 - (t - 1.2) / 2.8);
      for (let i = 0; i < n; i++) {
        const ca = this.ca[i], sa = this.sa[i];
        const r = this.rg[i];
        const amp = this.A[i] * this.fade[i] * gf * (1 + 1.3 * dome * (r < this.R0 * 4 ? 1 : 0));
        const w = this.width(i);
        const wb = Math.max(18, 1.15 * this.A[i]);
        const s = this.steep[i];
        const dep = Math.max(1, this.depth[i]);
        // foam: shoaling faces (A / depth), the chaotic source region, the breaking crest
        const foam = Math.min(1, Math.max(0, (this.A[i] / dep - 0.12) * 3) + (r < 900 ? 0.7 * (1 - r / 900) : 0) + s * 0.6);
        const alpha = (amp > 0.4 ? 1 : amp / 0.4) * gf;
        for (let j = 0; j < RING_M; j++) {
          this.prof(j, s, this.pr);
          // the back keeps the swell's length; the front shortens to the wall's own size as it stands up
          const ww = j <= 5 ? w : w + (wb - w) * s;
          const rho = Math.max(r * 0.08, r + this.pr.r * ww);
          const o = (i * RING_M + j) * 3;
          P[o] = lx + ca * rho;
          P[o + 1] = y0 + amp * this.pr.h;
          P[o + 2] = lz + sa * rho;
          Wv[o] = this.pr.h;
          Wv[o + 1] = j >= 6 ? Math.min(1, foam + s * 0.5) : foam;
          Wv[o + 2] = alpha;
        }
      }
      this.ring.upload();
    }
    // ── surge ──
    {
      const P = this.surge.P, Wv = this.surge.W;
      let any = false;
      for (let i = 0; i < n; i++) {
        const s = this.sOn[i];
        if (s === 0 || s === 4) continue;
        any = true;
        const ca = this.ca[i], sa = this.sa[i];
        const Lx = this.sLx[i] - off.x, Lz = this.sLz[i] - off.z;
        const D = Math.max(1, this.sDist[i]);
        const h = this.sH[i];
        const g = Math.max(this.sG[i], this.level);
        const thick = clamp(20 + this.sA[i] * 1.2, 20, 60);
        const run = s === 1;
        const fade = s === 3 ? clamp(this.sT[i] / 4, 0, 1) : 1;
        const a = clamp(D / 25, 0, 1) * fade * this.fadeAll;
        const yS = this.level + Math.max(0.8, 0.45 * h);
        const back = Math.max(D * 0.5, D - thick);
        const crest = Math.max(D * 0.7, D - thick * 0.3);
        // along, y, profile height (colour), foam
        const yB = yS + (g + h * 0.75 - yS) * clamp(back / D, 0, 1);
        const k0 = i * SURGE_M * 3;
        this.sv(k0, 0, Lx, Lz, ca, sa, -40, this.level - 0.6, 0.3, 0.2, a);
        this.sv(k0, 1, Lx, Lz, ca, sa, 0, yS, 0.4, 0.35, a);
        this.sv(k0, 2, Lx, Lz, ca, sa, D * 0.45, yS + (yB - yS) * 0.45, 0.5, 0.3, a);
        this.sv(k0, 3, Lx, Lz, ca, sa, back, yB, 0.65, run ? 0.6 : 0.3, a);
        this.sv(k0, 4, Lx, Lz, ca, sa, crest, g + h * (run ? 1.05 : 0.8), 1, run ? 1 : 0.4, a);
        this.sv(k0, 5, Lx, Lz, ca, sa, D, g + h * (run ? 0.45 : 0.3), 0.7, run ? 1 : 0.4, a);
        this.sv(k0, 6, Lx, Lz, ca, sa, D + thick * 0.2, g - 0.8, 0.2, run ? 0.8 : 0.2, a);
      }
      // non-surging samples: copy a surging neighbour with alpha 0 (zero-width quads), else collapse out of sight
      for (let i = 0; i < n; i++) {
        const s = this.sOn[i];
        if (s !== 0 && s !== 4) continue;
        const a = (i + n - 1) % n, b = (i + 1) % n;
        const sa_ = this.sOn[a], sb = this.sOn[b];
        const src = sa_ !== 0 && sa_ !== 4 ? a : sb !== 0 && sb !== 4 ? b : -1;
        const k0 = i * SURGE_M * 3;
        if (src >= 0) {
          const s0 = src * SURGE_M * 3;
          for (let q = 0; q < SURGE_M * 3; q++) P[k0 + q] = P[s0 + q];
        } else {
          for (let q = 0; q < SURGE_M; q++) {
            P[k0 + q * 3] = 0;
            P[k0 + q * 3 + 1] = -5000;
            P[k0 + q * 3 + 2] = 0;
          }
        }
        for (let q = 0; q < SURGE_M; q++) Wv[k0 + q * 3 + 2] = 0;
      }
      this.surge.mesh.visible = any;
      if (any) this.surge.upload();
    }
  }

  /** One surge vertex: `al` m along the azimuth from the landfall point (LOCAL Lx, Lz). */
  private sv(k0: number, j: number, Lx: number, Lz: number, ca: number, sa: number, al: number, y: number, ph: number, fm: number, a: number): void {
    const o = k0 + j * 3;
    const P = this.surge.P, Wv = this.surge.W;
    P[o] = Lx + ca * al;
    P[o + 1] = y;
    P[o + 2] = Lz + sa * al;
    Wv[o] = ph;
    Wv[o + 1] = fm;
    Wv[o + 2] = a;
  }

  // ─────────────────────────────── status / end ───────────────────────────────

  counts(out: { open: number; surging: number; backwash: number; frontKm: number }): void {
    let open = 0, surging = 0, bw = 0, front = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] === 0) {
        open++;
        if (this.rg[i] > front) front = this.rg[i];
      }
      const s = this.sOn[i];
      if (s >= 1 && s <= 3) surging++;
      if (s === 3) bw++;
    }
    out.open = open;
    out.surging = surging;
    out.backwash = bw;
    out.frontKm = Math.round(front / 100) / 10;
  }

  end(): void {
    if (!this.on) return;
    this.on = false;
    this.ring.mesh.visible = false;
    this.surge.mesh.visible = false;
    this.releaseDip();
    this.phaseNow = 'end';
    try {
      this.host.phase(this, 'end', this.cx, this.cz, this.level, this.maxA);
    } catch {
      /* listeners */
    }
  }

  dispose(): void {
    this.releaseDip();
    this.on = false;
    this.ring.dispose();
    this.surge.dispose();
  }
}
