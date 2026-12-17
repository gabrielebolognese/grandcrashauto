import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput, DestructibleHandle } from '../damage/types';
import { fxKit } from '../meteors/util';
import { CELL, RAMP } from '../../fx/textures';
import { GAS } from './config';
import { Covers } from './Covers';
import { GasFx } from './Effects';
import { Leaks, type Detonation } from './Leaks';
import {
  buildCity, GasNet, HighwayIngest, K_JUNC, K_MAN, K_METER, K_PIPE, K_STATION, K_VALVE, NET_CITY, NET_PIPE,
  S_BURNT, S_DAMAGED, S_HELD, S_HIDDEN, S_LEAK,
} from './Network';
import { GasDraw, GasXRay } from './Render';
import type { GasApi, GasBlastKind } from './types';
import { gasCommand, pipelineCommand } from './agent';

/**
 * D08 · Gas mains & pipelines (docs/part4/D08.md). The network (Network.ts) lies under every street and beside every
 * highway; a blast / crash / spark on a node starts a FRONT: a timed BFS (min-heap on GAME time) racing along the
 * graph at 80 m/s (city) / 150 m/s (pipelines). Each manhole it reaches pops (cover launched, fire geyser, D01 blast,
 * cars above flipped, windows, scorch, cracked asphalt); intact shutoff valves stop it, junctions branch with p 0.75,
 * meters may blow a building floor, pipelines zip fireballs every 30 m to the storage spheres (BLEVE). Leaks (Leaks.ts)
 * fill the street with gas until a spark finds it. Everything ABSOLUTE in the network; LOCAL only at use.
 */

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const UP = new THREE.Vector3(0, 6, 0);
const _p = new THREE.Vector3();
/** Per-pop temps: a pop's blast can re-enter (damage.hit → leak detonation) and must not move its position. */
const _pm = new THREE.Vector3();
const _pp = new THREE.Vector3();
const _pt = new THREE.Vector3();
const _pf = new THREE.Vector3();
const _pb = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const YAX = new THREE.Vector3(0, 1, 0);

interface Ignition {
  used: number;
  max: number;
  speed: number;
  pipe: boolean;
  since: number;
  debris: number;
  shells: number;
  origin: number;
  t0: number;
  pops: number;
}

/** Min-heap of front arrivals (GAME time). */
class Heap {
  t = new Float64Array(1024);
  node = new Int32Array(1024);
  from = new Int32Array(1024);
  ign = new Int32Array(1024);
  size = 0;

  push(t: number, node: number, from: number, ign: number): void {
    if (this.size >= this.t.length) {
      const cap = this.t.length * 2;
      const t2 = new Float64Array(cap); t2.set(this.t); this.t = t2;
      const n2 = new Int32Array(cap); n2.set(this.node); this.node = n2;
      const f2 = new Int32Array(cap); f2.set(this.from); this.from = f2;
      const i2 = new Int32Array(cap); i2.set(this.ign); this.ign = i2;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.t[p] <= t) break;
      this.copy(p, i);
      i = p;
    }
    this.t[i] = t;
    this.node[i] = node;
    this.from[i] = from;
    this.ign[i] = ign;
  }

  private copy(a: number, b: number): void {
    this.t[b] = this.t[a];
    this.node[b] = this.node[a];
    this.from[b] = this.from[a];
    this.ign[b] = this.ign[a];
  }

  /** Pops the min into out fields; returns false when empty. */
  popped = { t: 0, node: 0, from: 0, ign: 0 };
  pop(): boolean {
    if (!this.size) return false;
    const o = this.popped;
    o.t = this.t[0];
    o.node = this.node[0];
    o.from = this.from[0];
    o.ign = this.ign[0];
    const last = --this.size;
    if (last > 0) {
      const t = this.t[last], nd = this.node[last], fr = this.from[last], ig = this.ign[last];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        let mt = t;
        if (l < last && this.t[l] < mt) {
          m = l;
          mt = this.t[l];
        }
        if (r < last && this.t[r] < mt) m = r;
        if (m === i) break;
        this.copy(m, i);
        i = m;
      }
      this.t[i] = t;
      this.node[i] = nd;
      this.from[i] = fr;
      this.ign[i] = ig;
    }
    return true;
  }

  get minT(): number {
    return this.size ? this.t[0] : Infinity;
  }
}

interface Pending {
  t: number;
  kind: 'rupture' | 'fab';
  node: number;
  ax: number;
  az: number;
  y: number;
  first: boolean;
}

export class GasSystem implements FeatureSystem, GasApi {
  readonly name = 'gasmains';
  readonly net = new GasNet();
  private draw: GasDraw | null = null;
  private xray: GasXRay | null = null;
  private covers: Covers | null = null;
  private fx: GasFx;
  private leaks: Leaks;
  private hw: HighwayIngest;
  private heap = new Heap();
  private igns: Ignition[] = [];
  private handles = new Map<number, DestructibleHandle>();
  private pending: Pending[] = [];
  private det: Detonation = { xs: new Float64Array(256), zs: new Float64Array(256), depth: new Float32Array(256), count: 0, y: 0, node: -1, cx: 0, cz: 0, extent: 0 };
  private near = new Int32Array(64);
  private time = 0;
  private cityState: 'none' | 'building' | 'done' = 'none';
  private hwJob = false;
  private offs: (() => void)[] = [];
  private ball: RAPIER.Ball | null = null;
  private seenBodies: number[] = [];
  private slowT = 0;
  private markNode = -1;
  private markT = 0;
  private markPulse = 0;
  frontM = 0;
  burning = 0;
  linesOn = false;

  constructor(private ctx: GameContext) {
    this.fx = new GasFx(ctx);
    this.leaks = new Leaks(ctx, this.fx);
    this.hw = new HighwayIngest(this.net, ctx);
    // Z08-e: a node freed by the window (far away): drop its instances / D01 handle / leak + marker refs first
    this.net.onFree = (i) => {
      this.draw?.forget(i);
      this.leaks.forgetNode(i);
      if (this.markNode === i) this.markNode = -1;
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.draw = new GasDraw(ctx, this.net, { show: (i) => this.onShow(i), hide: (i) => this.onHide(i) });
    this.xray = new GasXRay(ctx, this.net);
    this.covers = new Covers(ctx, this.draw.flyers);
    const ev = ctx.events;
    this.offs.push(
      ev.on('damage.hit', (e) => this.onDamage(e.input)),
      ev.on('impact', (e) => {
        if (e.speed >= GAS.crashSpeed) this.sparkAt(e.position, 3, 'crash');
      }),
      ev.on('scrape', (e) => {
        if (e.intensity > 0.05) this.leakSpark(e.position.x, e.position.z);
      }),
      ev.on('lightning', (e) => this.sparkAt(e.position, 8, 'lightning')),
      ev.on('turbo', (e) => {
        if (e.on && ctx.vehicle.active) this.leakSpark(ctx.vehicle.state.position.x, ctx.vehicle.state.position.z);
      }),
      ev.on('wildfire.ignite', (e) => this.leakSpark(e.position.x, e.position.z)),
      ev.on('originShift', (e) => this.covers?.onOriginShift(e.delta.x, e.delta.z)),
    );
    const off = ctx.damage?.onRestore((o) => {
      if (o?.near) {
        const off2 = ctx.origin.offset;
        this.restore(o.near.x + off2.x, o.near.z + off2.z, o.radius ?? 200);
      } else this.restore();
    });
    if (off) this.offs.push(off);
  }

  // ─────────────────────────────── public API ───────────────────────────────

  get stats(): GasApi['stats'] {
    return {
      nodes: this.net.live, burning: this.burning, frontM: Math.round(this.frontM), covers: this.covers?.count() ?? 0,
      leaks: this.leaks.list.length, pipelines: Math.round(this.net.counts.pipeM), stations: this.net.counts.stations,
    };
  }

  ignite(pos: THREE.Vector3, maxDist = 60): number {
    const o = this.ctx.origin.offset;
    const i = this.net.nearest(pos.x + o.x, pos.z + o.z, maxDist, -1, 1 << K_JUNC);
    if (i < 0) return -1;
    return this.igniteNode(i) ? i : -1;
  }

  nearestNode(pos: THREE.Vector3, maxDist: number, out?: THREE.Vector3, kind: 'city' | 'pipe' | 'any' = 'any'): number {
    const o = this.ctx.origin.offset;
    const net = kind === 'city' ? NET_CITY : kind === 'pipe' ? NET_PIPE : -1;
    const i = this.net.nearest(pos.x + o.x, pos.z + o.z, maxDist, net, 1 << K_JUNC);
    if (i >= 0 && out) out.set(this.net.ax[i] - o.x, this.net.y[i], this.net.az[i] - o.z);
    return i;
  }

  leak(pos: THREE.Vector3, size: 'small' | 'big' = 'big'): number {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x, az = pos.z + o.z;
    const node = this.net.nearest(ax, az, 25, NET_CITY, (1 << K_JUNC) | (1 << K_PIPE) | (1 << K_STATION));
    if (node >= 0) this.net.state[node] |= S_LEAK;
    let y = pos.y;
    try {
      const g = this.ctx.world.groundHeightNear ? this.ctx.world.groundHeightNear(pos.x, pos.y + 2, pos.z) : this.ctx.world.groundHeightAt(pos.x, pos.z);
      if (Number.isFinite(g)) y = g;
    } catch {
      /* keep y */
    }
    const L = this.leaks.add(node >= 0 ? this.net.ax[node] : ax, y, node >= 0 ? this.net.az[node] : az, size, node);
    // the hiss: a little white plume out of the valve box
    this.ctx.fx.steam?.(_p.set(L.cx - o.x, y + 0.2, L.cz - o.z), 1.2);
    return L.id;
  }

  showLines(on: boolean): void {
    this.linesOn = on;
    this.xray?.set(on);
  }

  // ─────────────────────────────── ignition ───────────────────────────────

  private onDamage(input: Readonly<DamageInput>): void {
    const src = input.source ?? '';
    const p = input.position;
    const o = this.ctx.origin.offset;
    // any spark in a gas cloud: own blasts too (a front reaching a leak sets it off)
    if (input.kind !== 'flood' && input.kind !== 'shake' && input.kind !== 'crush') this.leakSpark(p.x, p.z);
    if (src.startsWith('gasmains')) return;
    const k = input.kind;
    if (!(k === 'explosion' || k === 'electric' || k === 'lava') || input.radius < GAS.igniteMinRadius) return;
    const reach = Math.min(14, GAS.igniteReach + input.radius * 0.25);
    const n = this.net.within(p.x + o.x, p.z + o.z, reach, this.near);
    let best = -1, bd = Infinity;
    for (let k2 = 0; k2 < n; k2++) {
      const i = this.near[k2];
      const kind = this.net.kind[i];
      if (kind === K_JUNC || this.net.state[i] & (S_BURNT | S_HIDDEN)) continue;
      if (Math.abs(this.net.y[i] - p.y) > reach + 3) continue;
      if (kind === K_VALVE) this.net.state[i] |= S_DAMAGED;
      const dx = this.net.ax[i] - o.x - p.x, dz = this.net.az[i] - o.z - p.z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best >= 0) this.igniteNode(best);
  }

  /** Crash / lightning near a node (LOCAL position): valves + meters for crashes, anything for lightning. */
  private sparkAt(pos: THREE.Vector3, r: number, why: 'crash' | 'lightning'): void {
    this.leakSpark(pos.x, pos.z);
    const o = this.ctx.origin.offset;
    const n = this.net.within(pos.x + o.x, pos.z + o.z, r, this.near);
    for (let k = 0; k < n; k++) {
      const i = this.near[k];
      const kind = this.net.kind[i];
      if (this.net.state[i] & (S_BURNT | S_HIDDEN)) continue;
      if (why === 'crash' && kind !== K_VALVE && kind !== K_METER) continue;
      if (kind === K_VALVE) this.net.state[i] |= S_DAMAGED;
      this.igniteNode(i);
      return;
    }
  }

  /** A spark at LOCAL x/z: detonates the gas cloud there if any. */
  private leakSpark(x: number, z: number): void {
    if (!this.leaks.list.length) return;
    const o = this.ctx.origin.offset;
    const hit = this.leaks.find(x + o.x, z + o.z);
    if (!hit) return;
    this.leaks.detonate(hit.leak, hit.cell, this.det);
    this.fuelAir(this.det);
  }

  /** Start a front at node i. False when it is already burnt. */
  igniteNode(i: number, max?: number): boolean {
    const net = this.net;
    if (i < 0 || i >= net.n || net.state[i] & S_BURNT) return false;
    if (net.kind[i] === K_VALVE) net.state[i] |= S_DAMAGED;
    const pipe = net.net[i] === NET_PIPE;
    const q = this.ctx.quality.level;
    const ig: Ignition = {
      used: 0, max: max ?? (pipe ? GAS.maxPipe : GAS.maxCity), speed: pipe ? GAS.speedPipe : GAS.speedCity, pipe, since: 1e9,
      debris: q === 'low' ? GAS.pipeDebrisPhysical.low : q === 'medium' ? GAS.pipeDebrisPhysical.medium : GAS.pipeDebrisPhysical.high,
      shells: q === 'low' ? GAS.shellsPhysical.low : q === 'medium' ? GAS.shellsPhysical.medium : GAS.shellsPhysical.high,
      origin: i, t0: this.time, pops: 0,
    };
    // a quiet network: start the bookkeeping over (heap entries index igns, so never splice while fronts run)
    if (this.heap.size === 0) {
      this.igns.length = 0;
      this.frontM = 0;
    }
    this.igns.push(ig);
    this.heap.push(this.time, i, -1, this.igns.length - 1);
    const o = this.ctx.origin.offset;
    const pos = new THREE.Vector3(net.ax[i] - o.x, net.y[i], net.az[i] - o.z);
    this.ctx.events.emit('gasmains.ignite', { position: pos, pipeline: pipe });
    this.ctx.events.emit('bigMoment', { position: pos, score: pipe ? 1.6 : 1.3, kind: pipe ? 'gasmains.pipeline' : 'gasmains', radius: pipe ? 120 : 60 });
    return true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    this.ensureBuilt();
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const fx = cam.x + o.x, fz = cam.z + o.z;
    // Z08-e: the highway part of the net lives in a window around the camera (fronts / pops in flight hold indices)
    this.hw.sync(dt, fx, fz, this.heap.size > 0 || this.pending.length > 0);
    this.draw?.update(dt, fx, fz);
    this.xray?.update(dt, fx, fz, this.time);
    this.runFront();
    this.runPending();
    this.covers?.update(dt);
    this.fx.update(dt);
    this.leaks.update(dt);
    this.burning = this.fx.active;
    this.markTick(dt);
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('gasmains', null);
    }
  }

  private ensureBuilt(): void {
    const ctx = this.ctx;
    if (this.cityState === 'none' && ctx.world.data?.roads) {
      this.cityState = 'building';
      const it = buildCity(this.net, ctx);
      ctx.tasks.enqueue('gasmains', () => {
        try {
          const r = it.next();
          if (r.done) this.cityState = 'done';
          return !!r.done;
        } catch (err) {
          reportError('[gasmains] city network build failed', err);
          this.cityState = 'done';
          return true;
        }
      });
    }
    if (!this.hwJob && this.hw.pending()) {
      this.hwJob = true;
      ctx.tasks.enqueue('gasmains', () => {
        try {
          if (!this.hw.pending()) {
            this.hwJob = false;
            return true;
          }
          // ASK-T1-mxr2b6oo: an arrival is streaming / just revealed: the window waits (the slice stays queued)
          if (ctx.streaming?.quiet) return false;
          this.hw.step();
          return false;
        } catch (err) {
          reportError('[gasmains] highway network failed', err);
          this.hwJob = false;
          return true;
        }
      }, -1);
    }
  }

  private runFront(): void {
    const net = this.net;
    let budget = 28;
    while (budget > 0 && this.heap.minT <= this.time) {
      if (!this.heap.pop()) break;
      const e = this.heap.popped;
      const I = this.igns[e.ign];
      if (!I) continue;
      const i = e.node;
      const st = net.state[i];
      if (st & S_BURNT) continue;
      const d = e.from >= 0 ? net.dist(e.from, i) : 0;
      if (e.from >= 0 && I.used + d > I.max) continue;
      const kind = net.kind[i];
      if (kind === K_VALVE && e.from >= 0 && !(st & S_DAMAGED)) {
        // an intact shutoff valve slams shut: the front dies here
        if (!(st & S_HELD)) {
          net.state[i] |= S_HELD;
          this.valveHeld(i);
        }
        continue;
      }
      budget--;
      I.used += d;
      if (I.used > this.frontM) this.frontM = I.used;
      net.state[i] |= S_BURNT;
      this.draw?.refresh(i);
      if (e.from >= 0) this.draw?.refresh(e.from);
      if (this.xray) this.xray.burnGen++;
      try {
        this.pop(i, e.from, I, d);
      } catch (err) {
        reportError('[gasmains] pop failed', err);
      }
      this.spread(i, e.from, I, e.ign, e.t);
    }
  }

  private spread(i: number, from: number, I: Ignition, ign: number, t: number): void {
    const net = this.net;
    const A = net.adj[i];
    // the straightest continuation always goes on; other branches with p = branchP
    let straight = -1, bestDot = -2;
    if (from >= 0) {
      const ix = net.ax[i] - net.ax[from], iz = net.az[i] - net.az[from];
      const il = Math.sqrt(ix * ix + iz * iz) || 1;
      for (let k = 0; k < A.length; k++) {
        const j = A[k];
        if (j === from || net.state[j] & S_BURNT || net.kind[j] === K_METER) continue;
        const jx = net.ax[j] - net.ax[i], jz = net.az[j] - net.az[i];
        const dot = (ix * jx + iz * jz) / (il * (Math.sqrt(jx * jx + jz * jz) || 1));
        if (dot > bestDot) {
          bestDot = dot;
          straight = j;
        }
      }
    }
    for (let k = 0; k < A.length; k++) {
      const j = A[k];
      if (j === from || net.state[j] & S_BURNT) continue;
      const kj = net.kind[j];
      const go = from < 0 || j === straight || kj === K_METER || kj === K_STATION || net.kind[i] === K_JUNC || Math.random() < GAS.branchP;
      if (!go) continue;
      const delay = kj === K_STATION ? 1.1 : 0;
      this.heap.push(t + net.dist(i, j) / I.speed + delay, j, i, ign);
    }
  }

  private runPending(): void {
    for (let k = this.pending.length - 1; k >= 0; k--) {
      const p = this.pending[k];
      if (p.t > this.time) continue;
      this.pending[k] = this.pending[this.pending.length - 1];
      this.pending.pop();
      if (p.kind === 'rupture') this.igniteNode(p.node);
      else this.fireball(p.ax, p.y, p.az, p.first);
    }
  }

  // ─────────────────────────────── pops ───────────────────────────────

  private local(i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(this.net.ax[i] - o.x, this.net.y[i], this.net.az[i] - o.z);
  }

  private camDist(p: THREE.Vector3): number {
    const c = this.ctx.engine.camera.position;
    const dx = p.x - c.x, dz = p.z - c.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  private pop(i: number, from: number, I: Ignition, d: number): void {
    I.pops++;
    switch (this.net.kind[i]) {
      case K_MAN:
      case K_VALVE:
        return this.popManhole(i, from);
      case K_METER:
        return this.popMeter(i);
      case K_PIPE:
        return this.popPipe(i, from, I, d);
      case K_STATION:
        return this.bleve(i, I);
      default:
        return;
    }
  }

  private blast(p: THREE.Vector3, tier: 'small' | 'medium' | 'huge', radius: number, impulse: number, source: string, extra?: { chunks?: boolean; fires?: boolean; shock?: boolean; sound?: boolean; fireball?: number }): void {
    const fx = this.ctx.fx;
    const dc = this.camDist(p);
    if (fx.blast && dc < 2500) {
      fx.blast({ position: p.clone(), velocity: UP, tier, radius, impulse, source, chunks: dc < 250 && (extra?.chunks ?? true), fires: extra?.fires ?? false, shock: extra?.shock ?? tier !== 'small', sound: extra?.sound ?? true, fireball: extra?.fireball });
      return;
    }
    this.ctx.damage?.apply({ position: p.clone(), radius, impulse, kind: 'explosion', source, legacyEvent: dc < 2500 });
    if (dc < 2500) fx.explosionEx?.({ position: p, radius: radius * 0.5, kind: 'secondary', nearSurface: 'ground' });
    else fx.flash?.(p.x, p.y + 4, p.z, 6, 0.4, radius * 6);
  }

  private emitBlast(p: THREE.Vector3, kind: GasBlastKind): void {
    this.ctx.events.emit('gasBlast', { position: p.clone(), kind });
  }

  private popManhole(i: number, from: number): void {
    const ctx = this.ctx;
    const net = this.net;
    const p = this.local(i, _pm);
    const dc = this.camDist(p);
    this.covers?.launch(p, dc < 350);
    const [h0, h1] = GAS.geyserH, [s0, s1] = GAS.geyserS;
    this.fx.geyser(net.ax[i], net.y[i], net.az[i], rr(h0, h1), rr(s0, s1));
    this.blast(p, 'small', GAS.blastRadius, GAS.blastImpulse, 'gasmains');
    this.flip(p);
    ctx.glass?.shatterSphere(p, GAS.glassR, { speed: 300 });
    ctx.craters?.mark(p, rr(2.6, 3.8), 'scorch');
    if (dc < 300) ctx.damage?.debris.burst(_a.copy(p).setY(p.y + 0.4), { count: 3, size: 0.32, look: 'concrete', color: 0x4a4d57, speed: 9, hot: 0.3 });
    if (Math.random() < 0.4) ctx.fx.fuelFire?.({ position: p.clone(), size: 1.6, duration: rr(10, 22), onWater: false });
    // cracked asphalt along the main, the front's path
    if (from >= 0 && dc < 900 && net.kind[from] !== K_METER && ctx.fx.gouge) {
      this.local(from, _a);
      const L = net.dist(from, i);
      const pieces = Math.min(7, Math.max(1, Math.round(L / 9)));
      for (let k = 0; k < pieces; k++) {
        const t0 = k / pieces, t1 = (k + 1) / pieces;
        _b.lerpVectors(_a, p, t0);
        _v.lerpVectors(_a, p, t1);
        _b.y += 0.02;
        _v.y += 0.02;
        ctx.fx.gouge(_b, _v, 0.55);
      }
    }
    ctx.features.traffic?.panic(p, 60);
    if (net.state[i] & S_LEAK) this.leakSpark(p.x, p.z);
    this.emitBlast(p, 'manhole');
  }

  private popMeter(i: number): void {
    const ctx = this.ctx;
    const p = this.local(i, _pt);
    ctx.fx.sparks(p, _v.set(Math.sin(this.net.yaw[i]), 0.5, Math.cos(this.net.yaw[i])), 0.8);
    ctx.fx.flash?.(p.x, p.y + 0.5, p.z, 3, 0.25, 12);
    if (Math.random() >= GAS.meterBlastP) return;
    // the building's gas service lets go: one floor's facade blown out + fire
    const yaw = this.net.yaw[i];
    _a.set(p.x - Math.sin(yaw) * 2.5, p.y + 2.2, p.z - Math.cos(yaw) * 2.5);
    this.blast(_a, 'medium', 9, 24, 'gasmains.meter', { fires: true, chunks: true });
    ctx.fire?.ignite(_a, 6, 1);
    ctx.glass?.shatterSphere(_a, 32, { speed: 340 });
    ctx.events.emit('toast', { text: '🔥 A building gas line blew!', ms: 1800 });
    this.emitBlast(_a, 'meter');
  }

  private popPipe(i: number, from: number, I: Ignition, d: number): void {
    const ctx = this.ctx;
    const net = this.net;
    const p = this.local(i, _pp);
    const dc = this.camDist(p);
    I.since += d;
    const first = from < 0;
    if (first || I.since >= GAS.pipeBlastEvery) {
      I.since = 0;
      this.blast(p, 'medium', 10, 18, 'gasmains.pipeline', { chunks: false, fires: false, shock: dc < 900, sound: dc < 1800 || first });
      this.emitBlast(p, 'pipeline');
    }
    if (first) {
      // the rupture: a roaring jet fire for 30 s + burning ground
      const yaw = net.yaw[i];
      const side = Math.random() < 0.5 ? 1 : -1;
      this.fx.jet(net.ax[i], net.y[i], net.az[i], -Math.cos(yaw) * side, Math.sin(yaw) * side, 9, 30);
      _a.set(p.x, net.aux[i] + 0.1, p.z);
      ctx.fx.fuelFire?.({ position: _a.clone(), size: 4, duration: 30, onWater: false });
    }
    if (net.state[i] & S_HIDDEN) return;
    // the span flies
    if (this.draw?.span(i, _a, _b) || (from >= 0 && this.draw?.span(from, _a, _b))) {
      _v.subVectors(_b, _a);
      const len = _v.length();
      if (I.debris > 0 && dc < 700 && ctx.damage) {
        I.debris--;
        _q.setFromUnitVectors(YAX, _v.normalize());
        ctx.damage.debris.spawn({
          position: _a.lerp(_b, 0.5).clone(), quaternion: _q.clone(), half: new THREE.Vector3(0.6, len * 0.42, 0.6), shape: 'cylinder', look: 'metal',
          color: 0x9aa0a6, velocity: new THREE.Vector3(rr(-5, 5), rr(10, 18), rr(-5, 5)), angular: new THREE.Vector3(rr(-2, 2), rr(-1, 1), rr(-2, 2)),
          mass: 900, life: 40, hot: 0.7, collide: 'full', settle: 'fade',
        });
      } else if (dc < 1500) {
        ctx.fx.debrisBurst?.({ position: _a.lerp(_b, 0.5), velocity: _v.set(0, 14, 0), count: 5, size: 0.9, kind: 'metal' });
      }
    }
    if (Math.random() < 0.3) {
      _a.set(p.x + rr(-3, 3), net.aux[i] + 0.1, p.z + rr(-3, 3));
      ctx.fx.fuelFire?.({ position: _a.clone(), size: 2.4, duration: rr(12, 22), onWater: false });
      if (Math.random() < 0.5) ctx.fire?.ignite(_a, 8, 0.8);
    }
  }

  private bleve(i: number, I: Ignition): void {
    const ctx = this.ctx;
    const net = this.net;
    const R = net.aux[i];
    const p = this.local(i, _p).clone();
    const gy = p.y - R * 1.4;
    const dc = this.camDist(p);
    this.draw?.refresh(i);
    this.blast(p, 'huge', Math.max(60, R * 5), 40, 'gasmains.sphere', { fires: true, chunks: true, shock: false, fireball: Math.min(GAS.bleveFireball, R * 3.5) });
    this.fx.column(net.ax[i], gy, net.az[i], GAS.bleveFireball * 0.5, 10);
    ctx.fx.flash?.(p.x, p.y + R, p.z, 40, 1.6, 1200);
    ctx.features.shockwave?.spawn({ position: _a.set(p.x, gy, p.z), tier: 'huge', reach: GAS.bleveReach, dv: 14, source: 'gasmains', inner: Math.max(60, R * 5) });
    ctx.damage?.rubble.addPile({ center: _a.set(p.x, gy, p.z), halfX: R * 0.8, halfZ: R * 0.8, height: R * 0.3, look: 'metal', color: 0x3a3632, smoke: 1 });
    ctx.fire?.ignite(_a.set(p.x, gy, p.z), 50, 1);
    ctx.glass?.shatterSphere(p, 400, { speed: 340 });
    // shell fragments: the nearest few physical, the rest a burst
    const D = ctx.damage;
    for (let k = 0; k < 4; k++) {
      const a = rr(0, Math.PI * 2), up = rr(0.5, 1.0), sp = rr(60, 82);
      _v.set(Math.cos(a) * Math.cos(up) * sp, Math.sin(up) * sp, Math.sin(a) * Math.cos(up) * sp);
      if (k < I.shells && D && dc < 1500) {
        D.debris.spawn({
          position: _a.set(p.x + Math.cos(a) * R, p.y, p.z + Math.sin(a) * R).clone(), half: new THREE.Vector3(R * 0.32, 0.12, R * 0.24), shape: 'slab',
          look: 'metal', color: 0xd8d2c6, velocity: _v.clone(), angular: new THREE.Vector3(rr(-3, 3), rr(-3, 3), rr(-3, 3)), mass: 4000, life: 60, hot: 1, collide: 'full', settle: 'fade',
        });
      }
    }
    if (dc < 3000) ctx.fx.debrisBurst?.({ position: p, velocity: _v.set(0, 30, 0), count: 26, size: 2.5, kind: 'metal' });
    if (dc < 1500) {
      ctx.game.holdTimeScale('gasmains', 0.35);
      this.slowT = 1.4;
    }
    ctx.events.emit('toast', { text: '☢ STORAGE SPHERE BLEVE', ms: 2600 });
    ctx.events.emit('bigMoment', { position: p.clone(), score: 2.4, kind: 'gasmains.sphere', radius: GAS.bleveFireball });
    this.emitBlast(p, 'sphere');
  }

  private valveHeld(i: number): void {
    const p = this.local(i, _p);
    this.ctx.fx.sparks(p, _v.set(0, 1, 0), 0.6);
    this.ctx.fx.steam?.(p, 1.5);
    this.draw?.refresh(i);
    if (this.xray) this.xray.burnGen++;
  }

  /** Cars / props / debris above a popping manhole: flipped up with a tumble. */
  private flip(p: THREE.Vector3): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const r = GAS.flipR;
    ctx.physicsBudget?.thawNear(p.x, p.y + 1, p.z, r + 2);
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    this.seenBodies.length = 0;
    _a.set(p.x, p.y + 1, p.z);
    try {
      world.intersectionsWithShape(_a, _rot, this.ball, (c) => {
        const b = c.parent();
        if (b && b.isDynamic() && this.seenBodies.length < 12 && this.seenBodies.indexOf(b.handle) < 0) this.seenBodies.push(b.handle);
        return true;
      }, undefined, groups(G.ALL, G.PARKED | G.PLAYER | G.PROP | G.DEBRIS));
    } catch {
      return;
    }
    const [u0, u1] = GAS.flipUp, [w0, w1] = GAS.flipSpin;
    for (const h of this.seenBodies) {
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic()) continue;
      const t = b.translation(_lv);
      const dx = t.x - p.x, dz = t.z - p.z;
      const dl = Math.sqrt(dx * dx + dz * dz) || 1;
      const k = Math.max(0.35, 1 - dl / (r + 1));
      const v = b.linvel(_lv);
      const up = rr(u0, u1) * k;
      b.setLinvel({ x: v.x + (dx / dl) * 2.5 * k, y: Math.max(v.y, 0) + up, z: v.z + (dz / dl) * 2.5 * k }, true);
      // tumble about a horizontal axis across the push
      const w = rr(w0, w1) * k * (Math.random() < 0.5 ? -1 : 1);
      const av = b.angvel(_lv);
      b.setAngvel({ x: av.x + (-dz / dl) * w, y: av.y + rr(-0.6, 0.6), z: av.z + (dx / dl) * w }, true);
    }
  }

  // ─────────────────────────────── fuel-air ───────────────────────────────

  private fuelAir(D: Detonation): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const n = D.count;
    if (!n) return;
    const max = GAS.leakBlasts;
    const step = n > max ? n / max : 1;
    let first = true;
    for (let f = 0; f < n; f += step) {
      const k = Math.floor(f);
      this.pending.push({ t: this.time + D.depth[k] * 0.3, kind: 'fab', node: -1, ax: D.xs[k], az: D.zs[k], y: D.y, first });
      first = false;
    }
    const c = _pf.set(D.cx - o.x, D.y + 1.5, D.cz - o.z);
    const R = D.extent + 8;
    ctx.damage?.apply({ position: c.clone(), radius: R, impulse: 26, kind: 'explosion', source: 'gasmains.leak', legacyEvent: true, falloff: 'smooth' });
    ctx.features.shockwave?.spawn({ position: c.clone(), tier: n > 30 ? 'huge' : 'medium', source: 'gasmains', inner: R });
    ctx.glass?.shatterSphere(c, R + 30, { speed: 340 });
    ctx.fx.flash?.(c.x, c.y + 4, c.z, 18, 0.9, R * 5);
    if (this.camDist(c) < 900) {
      ctx.game.holdTimeScale('gasmains', 0.4);
      this.slowT = 1.0;
    }
    ctx.events.emit('toast', { text: `💥 FUEL-AIR EXPLOSION · ${n} cells`, ms: 2200 });
    ctx.events.emit('bigMoment', { position: c.clone(), score: 2, kind: 'gasmains.leak', radius: R });
    this.emitBlast(c, 'leak');
    if (D.node >= 0) {
      this.net.state[D.node] &= ~S_LEAK;
      this.pending.push({ t: this.time + 0.15, kind: 'rupture', node: D.node, ax: 0, az: 0, y: 0, first: false });
    }
  }

  private fireball(ax: number, y: number, az: number, first: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const p = _pb.set(ax - o.x + rr(-2, 2), y + rr(1, 3), az - o.z + rr(-2, 2));
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: p.clone(), tier: 'small', fireball: rr(4, 6), damage: false, legacy: first, sound: first, camera: first, shock: false, chunks: false, fires: Math.random() < 0.2, source: 'gasmains.leak' });
    } else ctx.fx.explosionEx?.({ position: p, radius: 5, kind: 'secondary', nearSurface: 'ground' });
  }

  // ─────────────────────────────── D01 handles (streamed with the drawn nodes) ───────────────────────────────

  private onShow(i: number): void {
    const D = this.ctx.damage;
    if (!D) return;
    const net = this.net;
    const k = net.kind[i];
    const o = this.ctx.origin.offset;
    let h: DestructibleHandle | null = null;
    try {
      if (k === K_VALVE) {
        h = D.register({
          kind: 'pipe', material: 'metal', center: new THREE.Vector3(net.ax[i] - o.x, net.y[i] + 0.1, net.az[i] - o.z), radius: 0.7, hp: Infinity, noTarget: true, owner: this,
          onHit: (_h, hit) => this.onNodeHit(i, hit.input.kind, hit.amount, hit.input.source),
        });
      } else if (k === K_PIPE && net.next[i] >= 0 && !(net.state[i] & S_BURNT)) {
        const j = net.next[i];
        const dx = net.ax[j] - net.ax[i], dz = net.az[j] - net.az[i];
        h = D.register({
          kind: 'pipe', material: 'metal', center: new THREE.Vector3((net.ax[i] + net.ax[j]) / 2 - o.x, (net.y[i] + net.y[j]) / 2, (net.az[i] + net.az[j]) / 2 - o.z),
          half: new THREE.Vector3(0.75, 0.75, Math.sqrt(dx * dx + dz * dz) / 2), yaw: Math.atan2(dx, dz), hp: Infinity, noTarget: true, owner: this,
          onHit: (_h, hit) => this.onNodeHit(i, hit.input.kind, hit.amount, hit.input.source),
        });
      } else if (k === K_STATION && !(net.state[i] & S_BURNT)) {
        const R = net.aux[i];
        h = D.register({
          kind: 'pipe', material: 'metal', center: new THREE.Vector3(net.ax[i] - o.x, net.y[i], net.az[i] - o.z), radius: R, hp: 600, owner: this, height: R * 2.4,
          onHit: () => undefined,
          onDestroyed: () => {
            if (!(net.state[i] & S_BURNT)) this.igniteNode(i);
          },
          onRestore: () => {
            net.state[i] &= ~S_BURNT;
            this.draw?.refresh(i);
          },
        });
      }
    } catch (err) {
      reportError('[gasmains] D01 register failed', err);
    }
    if (h) this.handles.set(i, h);
  }

  private onHide(i: number): void {
    const h = this.handles.get(i);
    if (!h) return;
    this.handles.delete(i);
    try {
      h.unregister();
    } catch {
      /* already gone */
    }
  }

  /** Bullets / beams / crashes on a valve or a pipe span (explosions come through onDamage too). */
  private onNodeHit(i: number, kind: string, amount: number, source?: string): void {
    const net = this.net;
    // the front's own blasts never start new fronts (each ignition keeps its 1.2 / 6 km budget)
    if (net.state[i] & S_BURNT || source?.startsWith('gasmains')) return;
    if (net.kind[i] === K_VALVE) {
      net.state[i] |= S_DAMAGED;
      this.draw?.refresh(i);
      if (kind === 'bullet' && !(net.state[i] & S_LEAK)) {
        const o = this.ctx.origin.offset;
        this.leak(_p.set(net.ax[i] - o.x, net.y[i], net.az[i] - o.z), 'big');
        this.ctx.events.emit('toast', { text: '💨 Gas leak! One spark…', ms: 1800 });
      } else if (kind !== 'bullet' && amount > 5) this.igniteNode(i);
      return;
    }
    if (net.kind[i] !== K_PIPE) return;
    if (kind === 'bullet') {
      if (net.state[i] & S_LEAK) return;
      net.state[i] |= S_LEAK;
      const yaw = net.yaw[i];
      const side = Math.random() < 0.5 ? 1 : -1;
      this.fx.jet(net.ax[i], net.y[i], net.az[i], -Math.cos(yaw) * side, Math.sin(yaw) * side, 6, GAS.jetLeakS);
      this.pending.push({ t: this.time + GAS.jetLeakS, kind: 'rupture', node: i, ax: 0, az: 0, y: 0, first: false });
      return;
    }
    if (kind === 'explosion' || kind === 'impact' || kind === 'beam' || kind === 'electric' || kind === 'lava' || kind === 'crush') {
      if (amount > 4) this.igniteNode(i);
    }
  }

  // ─────────────────────────────── restore ───────────────────────────────

  /** Re-seat covers, repair pipes, clear leaks (everything, or the nodes within r of ABSOLUTE ax/az). */
  restore(ax?: number, az?: number, r = 200): void {
    const net = this.net;
    const all = ax === undefined || az === undefined;
    const r2 = r * r;
    for (let i = 0; i < net.n; i++) {
      if (!all) {
        const dx = net.ax[i] - ax!, dz = net.az[i] - az!;
        if (dx * dx + dz * dz > r2) continue;
      }
      net.state[i] &= ~(S_BURNT | S_DAMAGED | S_LEAK | S_HELD);
    }
    if (all) {
      this.heap.size = 0;
      this.igns.length = 0;
      this.pending.length = 0;
      this.covers?.clear();
      this.fx.clear();
      this.leaks.clear();
      this.frontM = 0;
    }
    for (const h of this.handles.values()) {
      try {
        if (h.dead) h.restore();
      } catch {
        /* gone */
      }
    }
    this.draw?.rebuildAll();
    if (this.xray) this.xray.burnGen++;
  }

  // ─────────────────────────────── marker (Codex TRY IT) ───────────────────────────────

  /** Pulse a ring over node i for `s` seconds. */
  mark(i: number, s: number): void {
    this.markNode = i;
    this.markT = s;
    this.markPulse = 0;
  }

  private markTick(dt: number): void {
    if (this.markNode < 0) return;
    this.markT -= dt;
    if (this.markT <= 0 || this.net.state[this.markNode] & S_BURNT) {
      this.markNode = -1;
      return;
    }
    this.markPulse -= dt;
    if (this.markPulse > 0) return;
    this.markPulse = 0.7;
    const k = fxKit(this.ctx);
    if (!k) return;
    const p = this.local(this.markNode, _p);
    const s = k.s.reset().pos(p);
    s.y = p.y + 0.3;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.size0 = 5;
    s.size1 = 1.2;
    s.life = 0.65;
    s.heat = 1.6;
    s.tint(1, 0.55, 0.1, 0.8);
    k.glow.emit(s, k.time);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('gasmains');
    for (const i of [...this.handles.keys()]) this.onHide(i);
    this.covers?.dispose();
    this.draw?.dispose();
    this.xray?.dispose();
    this.ctx.game.holdTimeScale('gasmains', null);
  }

  /** God menu buttons: run a `gas …` / `pipeline …` command. */
  command(which: 'gas' | 'pipeline', args: string[]): string {
    return which === 'gas' ? gasCommand(this, args, this.ctx) : pipelineCommand(this, args, this.ctx);
  }

  /** For the agent: the node info line. */
  describe(i: number): string {
    const net = this.net;
    const names = ['manhole', 'valve', 'meter', 'pipeline', 'storage sphere', 'junction'];
    return `${names[net.kind[i]] ?? 'node'} #${i} at ${Math.round(net.ax[i])} ${Math.round(net.az[i])}`;
  }

  /** Spawn handles: a leak's LOCAL centre (null when gone) / remove it. */
  leakPos(id: number, out: THREE.Vector3): THREE.Vector3 | null {
    const L = this.leaks.list.find((l) => l.id === id && l.live);
    if (!L) return null;
    const o = this.ctx.origin.offset;
    return out.set(L.cx - o.x, L.y, L.cz - o.z);
  }

  removeLeak(id: number): void {
    const L = this.leaks.list.find((l) => l.id === id);
    if (!L) return;
    L.live = false;
    if (L.node >= 0) this.net.state[L.node] &= ~S_LEAK;
  }

  leakStats(): { cells: number; maxConc: number }[] {
    return this.leaks.list.map((L) => ({ cells: L.over, maxConc: Math.round(L.max * 100) / 100 }));
  }
}
