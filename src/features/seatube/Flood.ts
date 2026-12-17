import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { sharedMaterial } from '../../core/materials';
import { setUpdateRange } from '../../core/nogc';
import { tubePointAt, type TubePt } from '../../highway/net/seatube';
import type { Highways } from '../../highway/Highways';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { TUBE } from './config';
import { KH } from './kit';
import type { Tube } from './Tube';
import type { TubeSystem } from './TubeSystem';

/**
 * T5-N07 · the flood of one Sea Tube: a 1D shallow-water column per bore (cells of `cell` m from portal to portal,
 * virtual-pipe model: flux per interface driven by the water-surface slope, so the sea runs DOWNHILL to the low point
 * and fills it, then climbs the ramps toward the portals until it stands level with the sea). Inflow at each breach ∝
 * √(head) × area; the bores exchange water through dead cross-passage doors. ONE water mesh for both bores (strip of
 * 2 × N vertices each, heights written in place, foam = vertex colour where the surface steps), fx at the breach jets
 * and the front, section lights die past `lightsDie`, fans stop, lane signals go red X, nav closes the edge, traffic
 * rows close over the flooded cells (`route.down`), cars the water reaches go physical and float (buoyancy, drag, the
 * flow's push), the trapped air blasts out of a sealed portal, vent shafts geyser. State is station-indexed (no
 * positions): floating-origin free.
 */

const _pt: TubePt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _t = new THREE.Vector3();
const _lv = new THREE.Vector3();
const _proj = new Float64Array(4);
const HFULL = KH - 1.2; // m of water that fills a bore (the arch crown minus the lining)

interface Breach {
  s: number;
  side: number;
  area: number;
  cell: number;
  what: 'glass' | 'joint' | 'vent';
  t: number;
}

export class Flood {
  readonly N: number;
  readonly cell: number;
  /** road height at each cell centre */
  readonly z: Float64Array;
  /** water depth per bore (0: +s bore = right of travel, 1: the other) */
  readonly h: [Float64Array, Float64Array];
  private F: [Float64Array, Float64Array];
  private V: [Float64Array, Float64Array];
  readonly breaches: Breach[] = [];
  active = false;
  private w: number;
  private area: number;
  private mesh: THREE.Mesh | null = null;
  private pos: Float32Array | null = null;
  private col: Float32Array | null = null;
  /** per cell × bore: left / right edge x, z (anchor-relative) */
  private ex: Float32Array;
  private ez: Float32Array;
  private renderT = 0;
  private fxT = 0;
  private stateT = 0;
  private forceT = 0;
  private time = 0;
  private steps = 0;
  private downDirty = false;
  private closed = false;
  /** front stations (furthest wet cell each way, per bore) and its speed */
  frontLo = Infinity;
  frontHi = -Infinity;
  private lastHi = -Infinity;
  private lastLo = Infinity;
  frontSpeed = 0;
  /** air blast done at portal a / b */
  private blasted = [false, false];
  private blastT = [0, 0];
  /** vent geysers: seconds left of the big column, per vent */
  private geyser: Float32Array;
  private geyserOn: Uint8Array;
  readonly floodedFrac = { v: 0 };

  constructor(private ctx: GameContext, readonly tube: Tube, private sys: TubeSystem) {
    const t = tube.t;
    this.cell = Math.max(5, TUBE.cell);
    this.N = Math.max(4, Math.min(900, Math.ceil((t.c1 - t.c0) / this.cell)));
    const N = this.N;
    this.cell = (t.c1 - t.c0) / N;
    this.z = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      tubePointAt(t.route, t.c0 + (i + 0.5) * this.cell, 0, _pt);
      this.z[i] = _pt.y;
    }
    this.h = [new Float64Array(N), new Float64Array(N)];
    this.V = [new Float64Array(N), new Float64Array(N)];
    this.F = [new Float64Array(N + 1), new Float64Array(N + 1)];
    this.w = tube.W - 0.5;
    this.area = this.w * this.cell;
    this.ex = new Float32Array((N + 1) * 4);
    this.ez = new Float32Array((N + 1) * 4);
    for (let i = 0; i <= N; i++) {
      const s = t.c0 + i * this.cell;
      let q = 0;
      for (const l of [0.6, tube.W - 0.2, -(tube.W - 0.2), -0.6]) {
        tubePointAt(t.route, s, l, _pt);
        this.ex[i * 4 + q] = _pt.x - tube.ax;
        this.ez[i * 4 + q] = _pt.z - tube.az;
        q++;
      }
    }
    this.geyser = new Float32Array(t.vents.length);
    this.geyserOn = new Uint8Array(t.vents.length);
  }

  // ───────────────────────────── breaches ─────────────────────────────
  cellOf(s: number): number {
    return Math.max(0, Math.min(this.N - 1, Math.floor((s - this.tube.t.c0) / this.cell)));
  }

  breach(s: number, side: number, area: number, what: 'glass' | 'joint' | 'vent'): void {
    const c = this.cellOf(s);
    // a neighbouring breach just widens
    for (const b of this.breaches) {
      if (Math.abs(b.cell - c) <= 1 && b.what === what) {
        b.area += area;
        return;
      }
    }
    this.breaches.push({ s, side, area, cell: c, what, t: 0 });
    const first = !this.active;
    this.active = true;
    this.ensureMesh();
    this.tube.setSignals(true);
    const ctx = this.ctx;
    // nav: the edge is closed from the first breach (routes around it)
    if (!this.closed) {
      this.closed = true;
      (ctx.highways as unknown as Highways | undefined)?.setRouteClosed?.(this.tube.r.key, true);
    }
    // traffic in the tube panics
    this.pointAt(s, 0, 2, _v);
    const tr = this.traffic();
    tr?.panic(_v, 600);
    tr?.dropCars(_v, 40, 3); // the cars at the hole turn physical: the jet shoves them
    if (first) {
      this.sys.stats.floods++;
      const d = ctx.engine.camera.position.distanceTo(_v);
      ctx.events.emit('toast', { text: `🌊 ${this.tube.t.name.toUpperCase()} IS BREACHED · the sea is coming in`, ms: 2600 });
      if (d < 500) {
        this.sys.slowMo(0.5, 1.1);
        ctx.cameraRig.shake(0.7, 1.2);
      }
    }
  }

  private traffic(): TrafficSystem | null {
    const t = this.ctx.features.traffic as unknown as TrafficSystem | undefined;
    return t ?? null;
  }

  /** LOCAL scene point at station s, lateral l, height y over the road. */
  pointAt(s: number, l: number, y: number, out: THREE.Vector3): THREE.Vector3 {
    tubePointAt(this.tube.r, s, l, _pt);
    const o = this.ctx.origin.offset;
    return out.set(_pt.x - o.x, _pt.y + y, _pt.z - o.z);
  }

  /** Is the point (station s, lateral l, height h over the road) under the flood water? (full cells only for physics) */
  wetAt(s: number, l: number, h: number): boolean {
    if (!this.active) return false;
    const i = this.cellOf(s);
    const b = l >= 0 ? 0 : 1;
    const d = this.h[b][i];
    // the sea takes over (T3's water physics, the underwater look) where the bore is nearly full over the point
    return d > HFULL * 0.82 && h < d;
  }

  /** Water depth (m) at station s on side l (0 outside / dry). */
  depthAt(s: number, l: number): number {
    if (!this.active) return 0;
    return this.h[l >= 0 ? 0 : 1][this.cellOf(s)];
  }

  // ───────────────────────────── simulation ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.active) return;
    this.time += dt;
    // 30 Hz sim (every other 60 Hz step) with the doubled step
    if ((++this.steps & 1) === 1) return;
    this.step(dt * 2);
    this.forceT -= dt * 2;
    if (this.forceT <= 0) {
      this.forceT = 0.1;
      this.applyForces(0.1);
    }
  }

  private step(dt: number): void {
    const N = this.N, cell = this.cell, A0 = this.area, g = 9.81;
    const t = this.tube.t;
    const K = TUBE.inflowK;
    // inflow at the breaches (√ head between the sea and the water inside)
    for (const br of this.breaches) {
      br.t += dt;
      const i = br.cell;
      for (let b = 0; b < 2; b++) {
        if (br.side !== 0 && (br.side > 0 ? 0 : 1) !== b) continue;
        const eta = this.z[i] + this.h[b][i];
        const head = t.surf - eta;
        if (head <= 0) continue;
        const share = br.side === 0 ? 0.5 : 1;
        this.V[b][i] += K * br.area * share * Math.sqrt(head) * dt * (br.what === 'glass' ? 1 : 1.3);
      }
    }
    const damp = 0.996, fmax = TUBE.flowMax;
    for (let b = 0; b < 2; b++) {
      const h = this.h[b], F = this.F[b], V = this.V[b];
      for (let i = 0; i < N; i++) h[i] = V[i] / A0;
      // fluxes per interface (i ↔ i + 1), F[i + 1]
      for (let i = 0; i < N - 1; i++) {
        const e0 = this.z[i] + h[i], e1 = this.z[i + 1] + h[i + 1];
        const up = e0 > e1 ? h[i] : h[i + 1];
        let f = F[i + 1];
        if (up < 0.005) {
          F[i + 1] = 0;
          continue;
        }
        const A = this.w * Math.min(up, HFULL);
        f = f * damp + (dt * g * A * (e0 - e1)) / cell;
        const cap = A * fmax;
        F[i + 1] = f > cap ? cap : f < -cap ? -cap : f;
      }
      // never take more than a cell holds
      for (let i = 0; i < N; i++) {
        const out = Math.max(0, F[i + 1]) + Math.max(0, -F[i]);
        if (out <= 0) continue;
        const k = V[i] / (out * dt);
        if (k < 1) {
          if (F[i + 1] > 0) F[i + 1] *= k;
          if (F[i] < 0) F[i] *= k;
        }
      }
      for (let i = 0; i < N; i++) {
        V[i] += dt * (F[i] - F[i + 1]);
        if (V[i] < 0) V[i] = 0;
        // the water stands level with the sea at most (pressure)
        const vmax = Math.max(0, t.surf - this.z[i]) * A0;
        if (V[i] > vmax) V[i] = vmax;
        h[i] = V[i] / A0;
      }
    }
    // the bores share water through the cross-passages (every ~120 m): doors burst when the difference grows
    const every = Math.max(1, Math.round(120 / cell));
    const [h0, h1] = this.h, [V0, V1] = this.V;
    for (let i = Math.floor(every / 2); i < N; i += every) {
      const d = h0[i] - h1[i];
      if (Math.abs(d) < 0.05) continue;
      const rate = Math.abs(d) > 1.2 ? 0.8 : 0.08;
      const q = d * A0 * Math.min(0.5, rate * dt);
      V0[i] -= q;
      V1[i] += q;
      h0[i] = V0[i] / A0;
      h1[i] = V1[i] / A0;
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, rdt: number, dist: number): void {
    if (!this.active) return;
    this.renderT -= rdt;
    if (this.renderT <= 0 && dist < 4000) {
      this.renderT = dist < 600 ? 0 : 1 / 15;
      this.writeMesh();
    }
    this.stateT -= rdt;
    if (this.stateT <= 0) {
      this.stateT = 0.25;
      this.updateState(0.25);
    }
    this.fxT -= rdt;
    if (this.fxT <= 0) {
      this.fxT = 0.09;
      if (dist < 1500) this.fx();
    }
    for (let p = 0; p < 2; p++) if (this.blastT[p] > 0) this.blastStep(p, rdt);
    void dt;
  }

  private updateState(st: number): void {
    const tube = this.tube, t = tube.t, N = this.N;
    // fronts
    let lo = Infinity, hi = -Infinity, wet = 0;
    for (let b = 0; b < 2; b++) for (let i = 0; i < N; i++) {
      if (this.h[b][i] < 0.08) continue;
      wet++;
      const s = t.c0 + (i + 0.5) * this.cell;
      if (s < lo) lo = s;
      if (s > hi) hi = s;
    }
    const sp = Math.max(this.lastHi === -Infinity ? 0 : hi - this.lastHi, this.lastLo === Infinity ? 0 : this.lastLo - lo, 0) / st;
    this.frontSpeed += (sp - this.frontSpeed) * 0.4;
    this.lastHi = hi;
    this.lastLo = lo;
    this.frontLo = lo;
    this.frontHi = hi;
    this.floodedFrac.v = wet / (2 * N);
    // section lights + fans
    for (let k = 0; k < tube.nSeg; k++) {
      const i = this.cellOf((t.joints[k] + t.joints[k + 1]) / 2);
      const f = Math.max(this.h[0][i], this.h[1][i]) / HFULL;
      const dead = f > TUBE.lightsDie;
      if (dead && tube.powerTarget[k] > 0) {
        tube.powerTarget[k] = 0;
      }
      const run = dead || tube.powerTarget[k] === 0 ? 0 : 1;
      if (tube.fanRun[k] !== run) {
        tube.fanRun[k] = run;
        tube.fanDirty = true;
      }
    }
    // traffic: rows of flooded cells closed (route.down), cars ahead of the front dropped into physics
    const r = tube.r;
    let changed = false;
    for (let i = 0; i < N; i++) {
      const on = Math.max(this.h[0][i], this.h[1][i]) > 0.35 ? 1 : 0;
      const s = t.c0 + (i + 0.5) * this.cell;
      const row = Math.max(0, Math.min(r.n - 1, Math.floor(s / r.ds)));
      if (!r.down) {
        if (!on) continue;
        r.down = new Uint8Array(Math.max(1, r.n));
      }
      if (r.down[row] !== on) {
        const r0 = Math.max(0, Math.floor((s - this.cell / 2) / r.ds)), r1 = Math.min(r.n - 1, Math.ceil((s + this.cell / 2) / r.ds));
        for (let q = r0; q <= r1; q++) r.down[q] = on;
        changed = true;
      }
    }
    if (changed) this.downDirty = true;
    const tr = this.traffic();
    if (this.downDirty && tr) {
      this.downDirty = false;
      tr.bridgeChanged(r);
    }
    if (tr && hi > -Infinity) {
      for (const s of [lo, hi]) {
        this.pointAt(s, 0, 2, _v);
        tr.dropCars(_v, 26, 2);
        tr.panic(_v, 260);
      }
    }
    // vents geyser when the tube under them floods
    for (let v = 0; v < t.vents.length; v++) {
      const i = this.cellOf(t.joints[t.vents[v]]);
      const f = Math.max(this.h[0][i], this.h[1][i]) / HFULL;
      if (f > 0.5 && !this.geyserOn[v]) {
        this.geyserOn[v] = 1;
        this.geyser[v] = 10;
      }
      if (this.geyser[v] > 0) this.geyser[v] -= st;
    }
    // the air blast: a front within blastReach of a portal on a run still sealed toward it
    if (TUBE.airBlast && hi > -Infinity) {
      let minBr = Infinity, maxBr = -Infinity;
      for (const b of this.breaches) {
        if (b.s < minBr) minBr = b.s;
        if (b.s > maxBr) maxBr = b.s;
      }
      if (!this.blasted[1] && t.c1 - hi < TUBE.blastReach && maxBr < hi - 200) this.startBlast(1);
      if (!this.blasted[0] && lo - t.c0 < TUBE.blastReach && minBr > lo + 200) this.startBlast(0);
    }
  }

  // ───────────────────────────── air blast ─────────────────────────────
  /** Fire the air blast out of portal p (0 = a, 1 = b) now. */
  blast(p: number): void {
    this.blasted[p] = false;
    this.ensureMesh();
    this.active = true;
    this.startBlast(p);
  }

  private startBlast(p: number): void {
    this.blasted[p] = true;
    this.blastT[p] = TUBE.blastS;
    this.sys.stats.blasts++;
    const t = this.tube.t;
    const s = p ? t.c1 : t.c0;
    this.pointAt(s, 0, 4, _v);
    const ctx = this.ctx;
    ctx.features.shockwave?.spawn({ position: _v, tier: 'small', source: 'seatube.blast', pure: true, damage: false, strength: 0.6 });
    ctx.cameraRig.shake(0.5, 1.2);
    const tr = this.traffic();
    tr?.blast(_v, TUBE.blastR, 18);
    ctx.events.emit('toast', { text: `💨 the trapped air blows out of the ${p ? 'far' : 'near'} portal of the ${t.name}`, ms: 2400 });
  }

  private blastStep(p: number, rdt: number): void {
    this.blastT[p] -= rdt;
    const t = this.tube.t;
    const dir = p ? 1 : -1;
    const s = p ? t.c1 : t.c0;
    // spray hurricane out of both bores
    for (const l of [-7, 7]) {
      this.pointAt(s - dir * 20, l, 3.5, _v);
      tubePointAt(t.route, s, 0, _pt);
      _v2.set(_pt.tx * dir * 45, 6 + Math.random() * 6, _pt.tz * dir * 45);
      this.ctx.fx.spraySheet?.(_v, _v2, 1);
      if (Math.random() < 0.35) this.ctx.fx.splash?.({ position: _v, velocity: _v2, size: 3 });
    }
    // push everything near the mouth outward (dynamic bodies; the player car included)
    this.pointAt(s, 0, 3, _v);
    const R = TUBE.blastR, push = TUBE.blastPush;
    tubePointAt(t.route, s, 0, _pt);
    const fx = _pt.tx * dir, fz = _pt.tz * dir;
    this.ctx.physics.world.forEachRigidBody((b) => {
      if (!b.isDynamic()) return;
      const q = b.translation(_t as unknown as RAPIER.Vector);
      const dx = q.x - _v.x, dz = q.z - _v.z, d2 = dx * dx + dz * dz;
      if (d2 > R * R || Math.abs(q.y - _v.y) > 20) return;
      // only what is in the tube / mouth (behind the portal along the axis, or just out of it)
      const along = dx * fx + dz * fz;
      if (along > 80) return;
      const k = 1 - Math.sqrt(d2) / R;
      const lv = b.linvel(_lv as unknown as RAPIER.Vector);
      const target = push * k;
      const cur = lv.x * fx + lv.z * fz;
      if (cur >= target) return;
      const m = Math.min(b.mass(), 40000);
      const dv = Math.min(target - cur, push * 6 * rdt);
      _lv.set(fx * dv * m, dv * m * 0.12, fz * dv * m);
      b.applyImpulse(_lv as unknown as RAPIER.Vector, true);
    });
  }

  // ───────────────────────────── forces on bodies ─────────────────────────────
  /** Buoyancy + drag + the flow's push on dynamic bodies in flooded cells (every 0.1 s, impulses ×0.1 s). */
  private applyForces(dt: number): void {
    if (!this.tube.ready) return;
    this.fDt = dt;
    this.ctx.physics.world.forEachRigidBody(this.forceFn);
  }
  private fDt = 0.1;
  private readonly forceFn = (b: RAPIER.RigidBody): void => {
    const tube = this.tube, t = tube.t, dt = this.fDt;
    const o = this.ctx.origin.offset;
    if (!b.isDynamic() || b.isSleeping()) return;
    const q = b.translation(_t as unknown as RAPIER.Vector);
    const ax = q.x + o.x, az = q.z + o.z;
    if (ax < t.minX || ax > t.maxX || az < t.minZ || az > t.maxZ) return;
    if (!tube.project(ax, q.y, az, tube.W, _proj)) return;
    const s = _proj[0], l = _proj[1], hh = _proj[2];
    if (s < t.c0 || s > t.c1 || hh < -2 || hh > KH) return;
    const i = this.cellOf(s), bo = l >= 0 ? 0 : 1;
    const d = this.h[bo][i];
    // the breach jet: the sea comes in sideways and shoves whatever is beside the hole toward the centre wall
    for (let j = 0; j < this.breaches.length; j++) {
      const br = this.breaches[j];
      if (Math.abs(s - br.s) > 9 + br.area * 0.3 || (br.side !== 0 && (br.side > 0 ? 0 : 1) !== bo) || d > HFULL * 0.85) continue;
      tubePointAt(t.route, s, 0, _pt);
      const sg = l >= 0 ? -1 : 1; // toward the centre wall
      const m0 = Math.min(b.mass(), 30000);
      const dv = Math.min(14, 2 + br.area * 0.4) * dt * 4;
      _v.set(-_pt.tz * sg * dv * m0, dv * 0.25 * m0, _pt.tx * sg * dv * m0);
      b.applyImpulse(_v as unknown as RAPIER.Vector, true);
      break;
    }
    if (d < 0.25 || d > HFULL * 0.82) return; // (full: T3's water physics for the player; the sea for the rest)
    const sub = Math.max(0, Math.min(1, (d - Math.max(0, hh - 0.6)) / 1.6));
    if (sub <= 0) return;
    const m = Math.min(b.mass(), 30000);
    const lv = b.linvel(_lv as unknown as RAPIER.Vector);
    // flow velocity along the bore (from the interface fluxes) in the tube direction
    const F = this.F[bo];
    const qf = (F[i] + F[i + 1]) / 2 / Math.max(0.2, this.w * Math.min(d, HFULL));
    tubePointAt(t.route, s, 0, _pt);
    const vf = Math.max(-TUBE.flowMax, Math.min(TUBE.flowMax, qf));
    const vAlong = lv.x * _pt.tx + lv.z * _pt.tz;
    const rel = vf - vAlong;
    // F = ρ·A·(v_flow − v)² (A ~ 2.5 m² × submerged), as an impulse over dt, capped at the velocity change
    const push = Math.sign(rel) * Math.min(Math.abs(rel), (1000 * 2.5 * sub * rel * rel * dt) / m);
    const lift = 9.81 * 1.3 * sub * dt; // a car floats with ~¾ of it under (equilibrium sub = 0.77)
    const dragY = -lv.y * 0.6 * sub * dt * 4;
    _v.set(_pt.tx * push * m, (lift + dragY) * m, _pt.tz * push * m);
    b.applyImpulse(_v as unknown as RAPIER.Vector, true);
    // the water damps the spin
    const ang = b.angvel(_v2 as unknown as RAPIER.Vector);
    _v2.set(ang.x * (1 - 0.3 * sub), ang.y * (1 - 0.2 * sub), ang.z * (1 - 0.3 * sub));
    b.setAngvel(_v2 as unknown as RAPIER.Vector, true);
  };

  // ───────────────────────────── fx ─────────────────────────────
  private fx(): void {
    const ctx = this.ctx, t = this.tube.t;
    // the breach jets: the sea comes in as a white column, shoved inward
    for (const br of this.breaches) {
      const i = br.cell;
      const full = Math.min(this.h[0][i], this.h[1][i]) > HFULL * 0.9;
      if (full) {
        if (Math.random() < 0.3) {
          this.pointAt(br.s, (Math.random() - 0.5) * 20, 5, _v);
          ctx.fx.bubbles?.(_v, 2);
        }
        continue;
      }
      const pw = Math.min(1, br.area / 20);
      for (const side of [1, -1]) {
        if (br.side !== 0 && br.side !== side) continue;
        const l = side * (br.what === 'glass' ? this.tube.W - 1 : this.tube.W * 0.5);
        this.pointAt(br.s, l, br.what === 'glass' ? 6 : 7.5, _v);
        tubePointAt(t.route, br.s, 0, _pt);
        // inward = toward the centre wall (−side · right)
        const rx = -_pt.tz * -side, rz = _pt.tx * -side;
        _v2.set(rx * (16 + 10 * pw), -3 - Math.random() * 4, rz * (16 + 10 * pw));
        ctx.fx.spraySheet?.(_v, _v2, 1);
        if (Math.random() < 0.45) ctx.fx.splash?.({ position: _v, velocity: _v2, size: 2 + 2 * pw });
      }
    }
    // the front: a foam wall with spray off its crest
    for (const s of [this.frontLo, this.frontHi]) {
      if (!Number.isFinite(s)) continue;
      const i = this.cellOf(s);
      const d = Math.max(this.h[0][i], this.h[1][i]);
      if (d > HFULL * 0.9 || this.frontSpeed < 0.5) continue;
      for (const l of [-8, 8]) {
        this.pointAt(s, l, Math.min(d, 4), _v);
        tubePointAt(t.route, s, 0, _pt);
        const dir = s === this.frontHi ? 1 : -1;
        _v2.set(_pt.tx * dir * (4 + this.frontSpeed), 3 + Math.random() * 3, _pt.tz * dir * (4 + this.frontSpeed));
        ctx.fx.spraySheet?.(_v, _v2, 0.8);
      }
    }
    // vent geysers (60 m column for 10 s, then a 10 m fountain while it keeps flooding)
    for (let v = 0; v < t.vents.length; v++) {
      if (!this.geyserOn[v]) continue;
      const big = this.geyser[v] > 0;
      if (!big && Math.random() < 0.6) continue;
      tubePointAt(t.route, t.joints[t.vents[v]], 0, _pt);
      const o = ctx.origin.offset;
      for (const side of [-1, 1]) {
        _v.set(_pt.x - o.x + _pt.tz * side * 9, t.surf + 4, _pt.z - o.z - _pt.tx * side * 9);
        _v2.set((Math.random() - 0.5) * 3, big ? 34 : 14, (Math.random() - 0.5) * 3);
        ctx.fx.splash?.({ position: _v, velocity: _v2, size: big ? 6 : 3 });
      }
    }
  }

  // ───────────────────────────── the water mesh ─────────────────────────────
  private ensureMesh(): void {
    if (this.mesh) return;
    const N = this.N;
    const nv = 2 * (N + 1) * 2; // 2 bores × (N + 1) rows × 2 edges
    this.pos = new Float32Array(nv * 3);
    this.col = new Float32Array(nv * 3);
    const idx: number[] = [];
    for (let b = 0; b < 2; b++) {
      const base = b * (N + 1) * 2;
      for (let i = 0; i < N; i++) {
        const a = base + i * 2, c = a + 2;
        idx.push(a, c, a + 1, a + 1, c, c + 1);
      }
    }
    const g = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(this.pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    const ca = new THREE.BufferAttribute(this.col, 3);
    ca.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', pa);
    g.setAttribute('color', ca);
    g.setIndex(idx);
    const mat = floodMaterial();
    const m = (this.mesh = new THREE.Mesh(g, mat));
    m.frustumCulled = false;
    m.renderOrder = 1;
    m.name = 'seatube.water';
    this.tube.root.add(m);
    this.writeMesh();
  }

  private writeMesh(): void {
    const pos = this.pos, col = this.col, mesh = this.mesh;
    if (!pos || !col || !mesh) return;
    const N = this.N;
    for (let b = 0; b < 2; b++) {
      const h = this.h[b];
      const base = b * (N + 1) * 2;
      for (let i = 0; i <= N; i++) {
        // vertex row i sits between cells i − 1 and i
        const ha = i > 0 ? h[i - 1] : h[0], hb = i < N ? h[i] : h[N - 1];
        const dd = Math.max(ha, hb) < 0.04 ? 0 : (ha + hb) / 2;
        const za = i > 0 ? this.z[i - 1] : this.z[0], zb = i < N ? this.z[i] : this.z[N - 1];
        const y = (za + zb) / 2 + (dd > 0 ? Math.min(dd, HFULL) : -0.4);
        const foam = Math.min(1, Math.abs(ha - hb) * 1.6 + (dd > 0 && dd < 0.5 ? 0.6 : 0));
        for (let e = 0; e < 2; e++) {
          const q = b * 2 + e;
          const v = (base + i * 2 + e) * 3;
          pos[v] = this.ex[i * 4 + q];
          pos[v + 1] = y;
          pos[v + 2] = this.ez[i * 4 + q];
          col[v] = 0.13 + 0.85 * foam;
          col[v + 1] = 0.42 + 0.55 * foam;
          col[v + 2] = 0.5 + 0.47 * foam;
        }
      }
    }
    const g = mesh.geometry;
    const pa = g.getAttribute('position') as THREE.BufferAttribute, ca = g.getAttribute('color') as THREE.BufferAttribute;
    setUpdateRange(pa, pos.length);
    setUpdateRange(ca, col.length);
    pa.needsUpdate = true;
    ca.needsUpdate = true;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  /** Drain: the water goes, lights come back, signals green, nav + traffic reopen. */
  reset(): void {
    for (let b = 0; b < 2; b++) {
      this.h[b].fill(0);
      this.V[b].fill(0);
      this.F[b].fill(0);
    }
    this.breaches.length = 0;
    this.active = false;
    this.frontLo = Infinity;
    this.frontHi = -Infinity;
    this.lastHi = -Infinity;
    this.lastLo = Infinity;
    this.frontSpeed = 0;
    this.blasted[0] = this.blasted[1] = false;
    this.blastT[0] = this.blastT[1] = 0;
    this.geyser.fill(0);
    this.geyserOn.fill(0);
    this.floodedFrac.v = 0;
    if (this.mesh) this.mesh.visible = false;
    this.disposeMesh();
    const r = this.tube.r;
    if (r.down) {
      const t = this.tube.t;
      for (let q = Math.max(0, Math.floor(t.c0 / r.ds) - 1); q <= Math.min(r.n - 1, Math.ceil(t.c1 / r.ds) + 1); q++) r.down[q] = 0;
      this.traffic()?.bridgeChanged(r);
    }
    if (this.closed) {
      this.closed = false;
      (this.ctx.highways as unknown as Highways | undefined)?.setRouteClosed?.(r.key, false);
    }
  }

  private disposeMesh(): void {
    if (!this.mesh) return;
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh = null;
    this.pos = this.col = null;
  }

  dispose(): void {
    this.reset();
  }
}

export function floodMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('seatube.water', () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.88, side: THREE.DoubleSide, depthWrite: false }));
}
