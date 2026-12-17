import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageHit } from '../damage/types';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit } from '../meteors/util';
import { BC, qKey, type BloomColor, type BloomSize } from './config';
import { F_CROWN, F_FLOE, F_RAMP, Field, S_GONE, S_GROWING, S_GROWN, S_PENDING, S_STUMP, TILE, type LotRef, type Tile } from './Field';
import { SING_UNIFORMS, Spires } from './Spires';
import { SeedFall, buildCrackStar, makeCrackMaterial } from './Seed';
import { BloomVoices, chime, crownCrash, crownGroan, seedImpact, seedWhistle, shatterSound, snapSound } from './sound';

/**
 * T4-N03 · Bloom: the system. Up to 3 living fields (a 4th makes the oldest shatter). Per field: seed fall → impact
 * (blast, crack star, shock ring, slow-mo dip) → the lobed front starts spires in arrival order (≤ N growers animated
 * per frame) → launches / skewers bodies, impales D02 lots, fells trees, registers its 64 m tiles with the collider
 * streamer (one entry per tile, colliders enabled as spires finish) and D01 (hits snap spires) → resonance (horn,
 * blasts, gunfire, revving) → the SHATTER chain at 120 m/s, the crown spire falling last in 3 pieces.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N03: a bloom seed hit the ground (LOCAL, REUSED). */
    'bloom.impact': { position: THREE.Vector3; radius: number };
    /** T4-N03: a field started to shatter (LOCAL trigger point, REUSED). */
    'bloom.shatter': { position: THREE.Vector3; radius: number };
  }
}

export interface BloomStatus {
  fields: { id: number; size: BloomSize; phase: string; ax: number; az: number; radius: number; reach: number; spires: number; grown: number; sing: number; crownTip: number | null }[];
  spires: number;
  growers: number;
  skewered: number;
  pieces: number;
  frozen: boolean;
  color: BloomColor;
}

const UP = new THREE.Vector3(0, 1, 0);
const XA = new THREE.Vector3(1, 0, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _ql = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _col = new THREE.Color();
const _rv = { x: 0, y: 0, z: 0 };
const _he = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _rl = { x: 0, y: 0, z: 0 };

const MAX_SKEWER = 24;
const MAX_CAND = 64;
const HITQ = 64;
const HITW = 9;

interface Piece {
  alive: boolean;
  handle: number;
  slot: number;
  L: number;
  r: number;
  age: number;
  vy: number;
  color: number;
}

interface CrownSeg {
  alive: boolean;
  delay: number;
  slot: number;
  /** ABSOLUTE centre x / z, y */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  q: THREE.Quaternion;
  axis: THREE.Vector3;
  w: number;
  L: number;
  r: number;
  color: number;
}

interface Timer {
  at: number;
  fn: () => void;
}

export class BloomSystem implements FeatureSystem {
  readonly name = 'bloom';
  spires!: Spires;
  readonly fields: Field[] = [];
  private readonly byFi: (Field | null)[] = new Array(8).fill(null);
  private seeds = new Map<Field, SeedFall>();
  private cracks = new Map<Field, THREE.Mesh>();
  private crackMat!: THREE.ShaderMaterial;
  private seedGeo!: THREE.BufferGeometry;
  private seedMat!: THREE.MeshBasicMaterial;
  private voices: BloomVoices;
  private ids = 0;
  /** Slot → (fi · 2^20 + spire index), −1 = free. */
  private slotOwner!: Int32Array;
  frozen = false;
  color: BloomColor = 'mixed';
  // candidates (4 Hz scan of dynamic bodies near growing fronts)
  private candH = new Float64Array(MAX_CAND);
  private candX = new Float32Array(MAX_CAND);
  private candY = new Float32Array(MAX_CAND);
  private candZ = new Float32Array(MAX_CAND);
  private candM = new Float32Array(MAX_CAND);
  private candN = 0;
  private scanT = 0;
  // skewered cars
  private skH = new Float64Array(MAX_SKEWER);
  private skF = new Int8Array(MAX_SKEWER);
  private skI = new Int32Array(MAX_SKEWER);
  private skFrac = new Float32Array(MAX_SKEWER);
  private skN = 0;
  // queued D01 hits (onHit must not do the work)
  private hitQ = new Float32Array(HITQ * HITW);
  private hitN = 0;
  private pieces: Piece[] = [];
  private crown: CrownSeg[] = [];
  private timers: Timer[] = [];
  private time = 0;
  private legacyT = 0;
  private chipT = 0;
  private shakeT = 0;
  private cineUntil = 0;
  private cine = false;
  // resonance input
  singHeld = false;
  singCmd = 0;
  private hornForced = false;
  /** Nearest living field edge from the player (m), for the SING button. */
  nearEdge = Infinity;
  private bedLevel = 0;
  private pendingClear = false;
  private dustN = 0;
  private dmgN = 0;
  private offShift: (() => void) | null = null;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.voices = new BloomVoices(ctx);
    for (let k = 0; k < BC.pieces; k++) this.pieces.push({ alive: false, handle: -1, slot: -1, L: 1, r: 1, age: 0, vy: 0, color: 0 });
    for (let k = 0; k < 3; k++) {
      this.crown.push({ alive: false, delay: 0, slot: -1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, q: new THREE.Quaternion(), axis: new THREE.Vector3(), w: 0, L: 1, r: 1, color: 0 });
    }
  }

  init(): void {
    const ctx = this.ctx;
    this.spires = new Spires(ctx);
    this.slotOwner = new Int32Array(this.spires.pool.capacity).fill(-1);
    this.crackMat = makeCrackMaterial();
    this.seedGeo = new THREE.IcosahedronGeometry(1, 0);
    this.seedMat = new THREE.MeshBasicMaterial({ color: 0xd9a8ff, toneMapped: false });
    try {
      warmMaterials(ctx, [
        { material: this.spires.material, instanced: 'color', shadow: true, geometry: this.spires.near },
        { material: this.crackMat, geometry: new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3)).setAttribute('aD', new THREE.Float32BufferAttribute([0, 0, 0], 1)).setAttribute('aE', new THREE.Float32BufferAttribute([0, 0, 0], 1)) },
        { material: this.seedMat },
      ]);
    } catch (err) {
      reportError('[bloom] warm', err);
    }
    this.offShift = ctx.events.on('originShift', (e) => {
      for (let k = 0; k < this.candN; k++) {
        this.candX[k] -= e.delta.x;
        this.candZ[k] -= e.delta.z;
      }
    });
    this.offs.push(ctx.events.on('damage.hit', (e) => this.onDamageHit(e.input.position, e.input.kind, e.input.radius, e.input.damage ?? e.input.impulse * 20, e.input.source ?? '')));
    this.offs.push(ctx.events.on('physicsBudget.cleanup', () => (this.pendingClear = true)));
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (!e.near) this.pendingClear = true;
      }),
    );
  }

  // ─────────────────────────────── public API ───────────────────────────────

  /** Drop a seed on LOCAL (x, z). Returns the field id (0 = refused). */
  plant(x: number, z: number, size: BloomSize = 'bloom', color?: BloomColor, o?: { dormant?: boolean; fromYaw?: number }): number {
    if (!this.spires) return 0;
    const ctx = this.ctx;
    const alive = this.fields.filter((f) => f.phase !== 'shatter' && f.phase !== 'dead');
    if (alive.length >= BC.maxFields) this.shatter(alive[0], alive[0].cx - ctx.origin.offset.x, alive[0].cz - ctx.origin.offset.z);
    // free a small index (fields that are fully dead + shattered go first)
    let fi = this.byFi.indexOf(null);
    if (fi < 0) {
      const old = this.fields.find((f) => f.phase === 'dead') ?? this.fields[0];
      this.removeField(old);
      fi = this.byFi.indexOf(null);
      if (fi < 0) return 0;
    }
    const off = ctx.origin.offset;
    const f = new Field(++this.ids, size, BC.radius[size], color ?? this.color, x + off.x, z + off.z, this.spires.pool.capacity);
    f.fi = fi;
    f.born = this.time;
    this.byFi[fi] = f;
    this.fields.push(f);
    const gen = f.generate(ctx);
    ctx.tasks.enqueue('bloom', () => {
      if (this.byFi[f.fi] !== f) return true;
      try {
        return !!gen.next().done;
      } catch (err) {
        reportError('[bloom] generate', err);
        f.genDone = true;
        return true;
      }
    });
    if (o?.dormant) {
      ctx.tasks.flush('bloom');
      f.phase = 'grow';
      f.t = 1e4;
      return f.id;
    }
    let gy = 0;
    try {
      gy = ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(gy)) gy = 0;
    } catch {
      gy = 0;
    }
    const cam = ctx.engine.camera.position;
    const yaw = o?.fromYaw ?? Math.atan2(cam.x - x, cam.z - z) + 0.9;
    const seed = new SeedFall(ctx, this.seedGeo, this.seedMat, f.cx, gy, f.cz, yaw, BC.seedHeight, BC.seedSpeed);
    this.seeds.set(f, seed);
    seedWhistle(ctx, seed.T);
    return f.id;
  }

  /** A silent, fully grown field (natural landmarks: biomes may call it). ABSOLUTE coords. */
  dormant(absX: number, absZ: number, R: number, color: BloomColor = 'mixed'): number {
    const size: BloomSize = R >= 700 ? 'plague' : R >= 300 ? 'bloom' : 'patch';
    const o = this.ctx.origin.offset;
    return this.plant(absX - o.x, absZ - o.z, size, color, { dormant: true });
  }

  /** Make the field `id` (or the nearest living one) shatter from its centre / a LOCAL point. */
  resonate(id?: number, at?: THREE.Vector3): string {
    const f = id ? this.fields.find((x) => x.id === id) : this.nearestLiving();
    if (!f) return 'error: no living bloom field';
    const o = this.ctx.origin.offset;
    this.shatter(f, at ? at.x : f.cx - o.x, at ? at.z : f.cz - o.z);
    return `ok: field ${f.id} shatters`;
  }

  nearestLiving(): Field | null {
    const p = this.playerPos();
    const o = this.ctx.origin.offset;
    let best: Field | null = null;
    let bd = Infinity;
    for (const f of this.fields) {
      if (f.phase === 'shatter' || f.phase === 'dead') continue;
      const dx = f.cx - o.x - p.x, dz = f.cz - o.z - p.z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  nearestAny(ax: number, az: number): Field | null {
    let best: Field | null = null;
    let bd = Infinity;
    for (const f of this.fields) {
      const d = (f.cx - ax) ** 2 + (f.cz - az) ** 2;
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  crownTip(f: Field): number | null {
    if (f.crown < 0 || f.state[f.crown] !== S_GROWN) return null;
    return f.by[f.crown] + f.vh(f.crown);
  }

  clearAll(): void {
    while (this.fields.length) this.removeField(this.fields[0]);
    for (const p of this.pieces) if (p.alive) this.dropPiece(p);
    for (const c of this.crown) if (c.alive) this.dropCrownSeg(c);
    this.timers.length = 0;
    this.setCine(false);
  }

  status(): BloomStatus {
    const fields = this.fields.map((f) => {
      let grown = 0;
      for (let i = 0; i < f.n; i++) if (f.state[i] === S_GROWN) grown++;
      return { id: f.id, size: f.size, phase: f.phase, ax: Math.round(f.cx), az: Math.round(f.cz), radius: f.R, reach: Math.round(f.reach), spires: f.n, grown, sing: +f.sing.toFixed(2), crownTip: this.crownTip(f) };
    });
    let growers = 0;
    for (const f of this.fields) growers += f.growing;
    let pieces = 0;
    for (const p of this.pieces) if (p.alive) pieces++;
    return { fields, spires: this.spires?.pool.count ?? 0, growers, skewered: this.skN, pieces, frozen: this.frozen, color: this.color };
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private playerPos(): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ?? this.ctx.vehicle.state.position;
  }

  private qOf(f: Field, i: number, out: THREE.Quaternion): THREE.Quaternion {
    _qy.setFromAxisAngle(UP, f.yaw[i]);
    _ql.setFromAxisAngle(XA, f.lean[i]);
    return out.multiplyQuaternions(_qy, _ql);
  }

  /** Unit axis of spire i (LOCAL = ABSOLUTE direction). */
  private axisOf(f: Field, i: number, out: THREE.Vector3): THREE.Vector3 {
    const sl = Math.sin(f.lean[i]);
    return out.set(Math.sin(f.yaw[i]) * sl, Math.cos(f.lean[i]), Math.cos(f.yaw[i]) * sl);
  }

  private baseOf(f: Field, i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(f.ax[i] - o.x, f.by[i], f.az[i] - o.z);
  }

  private spireMatrix(f: Field, i: number, g: number, out: THREE.Matrix4): THREE.Matrix4 {
    this.baseOf(f, i, _p);
    this.qOf(f, i, _q);
    _s.set(f.r[i], Math.max(0.02, f.h[i] * g), f.r[i]);
    return out.compose(_p, _q, _s);
  }

  private growth(f: Field, i: number): number {
    const st = f.state[i];
    if (st === S_GROWN) return 1;
    if (st === S_STUMP) return f.stumpF[i];
    if (st !== S_GROWING) return 0;
    const u = (f.t - f.start[i]) / Math.max(0.05, f.growT[i]);
    if (u >= 1) return 1;
    const os = BC.overshoot;
    if (u < 0.75) {
      const k = u / 0.75;
      return os * (1 - (1 - k) * (1 - k) * (1 - k));
    }
    return os + (1 - os) * ((u - 0.75) / 0.25);
  }

  private colorOf(f: Field, i: number): number {
    return f.palette[f.hue[i] % f.palette.length];
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private setCine(on: boolean): void {
    if (this.cine === on) return;
    this.cine = on;
    try {
      this.ctx.ui.setCinematic?.('bloom', on);
    } catch {
      /* no ui */
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (!this.spires) return;
    const ctx = this.ctx;
    this.time += dt;
    this.dustN = 0;
    this.dmgN = 0;
    if (this.pendingClear) {
      this.pendingClear = false;
      this.clearAll();
    }
    // timers
    for (let k = this.timers.length - 1; k >= 0; k--) {
      if (this.timers[k].at <= this.time) {
        const t = this.timers[k];
        this.timers.splice(k, 1);
        try {
          t.fn();
        } catch (err) {
          reportError('[bloom] timer', err);
        }
      }
    }
    // seeds
    if (this.seeds.size) for (const [f, s] of this.seeds) {
      if (s.update(ctx, dt, f.palette[0])) {
        this.impact(f);
        s.dispose(ctx);
        this.seeds.delete(f);
      }
    }
    // the 4 Hz candidate scan
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1 / BC.scanHz;
      this.scan();
      this.treesTick();
    }
    this.processHits();
    const P = this.playerPos();
    this.nearEdge = Infinity;
    let bed = 0;
    const o = ctx.origin.offset;
    for (let k = 0; k < this.fields.length; k++) {
      const f = this.fields[k];
      const dx = f.cx - o.x - P.x, dz = f.cz - o.z - P.z;
      const dc = Math.sqrt(dx * dx + dz * dz);
      if (f.phase === 'grow' || f.phase === 'grown') {
        const edge = Math.max(0, dc - f.reach - 4);
        if (edge < this.nearEdge) this.nearEdge = edge;
        this.updateGrowth(f, dt);
        this.updateResonance(f, dt, edge);
        if (f.phase === 'grow' && f.growing > 0) bed = Math.max(bed, Math.min(1, f.growing / 30) / (1 + Math.max(0, Math.abs(dc - f.reach) - 30) / 120));
      } else if (f.phase === 'shatter') {
        this.updateChain(f, dt);
      }
    }
    this.updateSkewered();
    this.updatePieces(dt);
    this.updateCrown(dt);
    this.ram();
    // the horn on the car for SING / `bloom sing` (touch horn = the real car horn)
    const wantHorn = (this.singHeld || this.singCmd > 0) && ctx.game.mode === 'car';
    if (wantHorn !== this.hornForced) {
      this.hornForced = wantHorn;
      ctx.input.touch.horn = wantHorn;
    }
    if (this.singCmd > 0) this.singCmd = Math.max(0, this.singCmd - dt);
    // uniforms
    const U = SING_UNIFORMS.uSingF.value;
    let maxSing = 0;
    let singNear = 0;
    let u = 0;
    for (let k = 0; k < this.fields.length && u < 3; k++) {
      const f = this.fields[k];
      if (f.phase !== 'grow' && f.phase !== 'grown' && f.phase !== 'shatter') continue;
      U[u++].set(f.cx - o.x, f.cz - o.z, f.R + 40, f.phase === 'shatter' ? 1 : f.sing);
      if (f.phase === 'shatter') continue;
      if (f.sing > maxSing) maxSing = f.sing;
      const dx = f.cx - o.x - P.x, dz = f.cz - o.z - P.z;
      singNear = Math.max(singNear, 1 / (1 + Math.max(0, Math.sqrt(dx * dx + dz * dz) - f.R) / 150));
    }
    while (u < 3) U[u++].set(0, 0, 0, 0);
    for (let k = 0; k < this.fields.length; k++) {
      const f = this.fields[k];
      const m = this.cracks.get(f);
      if (!m) continue;
      const mat = m.material as THREE.ShaderMaterial;
      mat.uniforms.uR.value = Math.min(48, f.t * 55);
      mat.uniforms.uGlow.value = 0.8 + 0.25 * Math.sin(this.time * 2.2) + f.sing * 2.5 + (f.phase === 'dead' ? -0.5 : 0);
    }
    this.bedLevel += (bed - this.bedLevel) * Math.min(1, dt * 4);
    this.voices.set(this.bedLevel, maxSing, singNear);
    if (this.cine && this.time > this.cineUntil) this.setCine(false);
  }

  // ─────────────────────────────── impact ───────────────────────────────

  private impact(f: Field): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const x = f.cx - o.x, z = f.cz - o.z;
    const y = this.ground(x, z);
    _p.set(x, y, z);
    f.phase = 'grow';
    f.t = 0;
    try {
      ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', damage: false, style: 'crystal', source: 'bloom.seed', fires: false });
    } catch (err) {
      reportError('[bloom] blast', err);
    }
    ctx.damage?.apply({ position: _p, radius: 12, impulse: 18, kind: 'impact', source: 'bloom', sourceRef: this, legacyEvent: true });
    try {
      const m = buildCrackStar(ctx, this.crackMat.clone(), x, z, f.id * 7919 + 13);
      _col.setHex(f.palette[0]);
      (m.material as THREE.ShaderMaterial).uniforms.uColor.value.setRGB(_col.r * 1.8 + 0.2, _col.g * 1.8 + 0.15, _col.b * 1.8 + 0.3);
      this.cracks.set(f, m);
    } catch (err) {
      reportError('[bloom] cracks', err);
    }
    ctx.craters?.mark(_p, 14, 'glitter', 600);
    ctx.features.shockwave?.spawn({ position: _p, tier: 'small', source: 'bloom', damage: false });
    ctx.env.addFlash?.(0.55, 0.5, f.palette[0]);
    seedImpact(ctx, _p);
    const P = this.playerPos();
    const dx = P.x - x, dz = P.z - z;
    if (dx * dx + dz * dz < BC.seedSlowMoReach * BC.seedSlowMoReach) ctx.game.slowMo(0.45, 1);
    ctx.events.emit('bloom.impact', { position: _p, radius: f.R });
  }

  // ─────────────────────────────── the front ───────────────────────────────

  private updateGrowth(f: Field, dt: number): void {
    if (!this.frozen) f.t += dt;
    const maxG = BC.growers[qKey(this.ctx.quality.level)];
    // start what the front reached
    if (f.genDone) {
      let started = 0;
      while (f.ptr < f.order.length && f.growing < maxG && started < 160) {
        const i = f.order[f.ptr];
        if (f.arrive[i] > f.t) break;
        f.ptr++;
        if (f.state[i] !== S_PENDING) continue;
        this.startSpire(f, i);
        started++;
      }
      // impaled lots
      let lots = 0;
      while (f.lotPtr < f.lots.length && f.lots[f.lotPtr].arrive <= f.t && lots < 2) {
        this.impale(f, f.lots[f.lotPtr++]);
        lots++;
      }
    }
    // animate growers
    for (let k = f.growing - 1; k >= 0; k--) {
      const i = f.growers[k];
      if (f.state[i] !== S_GROWING) {
        f.growers[k] = f.growers[--f.growing];
        continue;
      }
      const g = this.growth(f, i);
      const done = f.t - f.start[i] >= f.growT[i];
      if (done) {
        f.state[i] = S_GROWN;
        f.growers[k] = f.growers[--f.growing];
        this.colliderOn(f, i);
      }
      if (f.slot[i] >= 0) this.spires.pool.set(f.slot[i], this.spireMatrix(f, i, done ? 1 : g, _m));
    }
    if (f.phase === 'grow' && f.genDone && f.ptr >= f.order.length && f.growing === 0 && f.lotPtr >= f.lots.length) f.phase = 'grown';
  }

  private startSpire(f: Field, i: number): void {
    const ctx = this.ctx;
    _col.setHex(this.colorOf(f, i));
    const slot = this.spires.pool.add(this.spireMatrix(f, i, 0.02, _m), _col);
    if (slot < 0) {
      f.state[i] = S_GONE;
      return;
    }
    f.slot[i] = slot;
    this.slotOwner[slot] = f.fi * 0x100000 + i;
    f.state[i] = S_GROWING;
    f.start[i] = f.t;
    f.growers[f.growing++] = i;
    if (f.d[i] > f.reach) f.reach = f.d[i];
    const T = f.tiles[f.tile[i]];
    if (T && T.entry < 0) this.registerTile(f, f.tile[i]);
    if (f.flags[i] & F_FLOE) return;
    const vh = f.vh(i);
    this.baseOf(f, i, _p);
    _p.y = f.by[i] + Math.sin(f.lean[i]) * f.r[i] * 0.9 + 0.35;
    // dirt ring (1 per 4), chime
    if (((i & 3) === 0 || vh > 20) && this.dustN < 10) {
      this.dustN++;
      ctx.fx.dust(_p, Math.min(2.5, 0.4 + vh * 0.04), 0x9a8a78);
    }
    chime(ctx, _p, vh, this.time);
    // launches / skewers
    if (vh >= 2.5) this.launchAt(f, i, vh);
    // kerbs, props, people on the spire point
    if (vh >= 6 && ctx.damage && this.dmgN < 8) {
      const legacy = vh >= 12 && this.time - this.legacyT > 0.25;
      if (legacy) this.legacyT = this.time;
      if (legacy || (i % 3) === 0) {
        this.dmgN++;
        _dir.set(0, 1, 0);
        ctx.damage.apply({ position: _p, radius: 2 + f.r[i], impulse: Math.min(30, vh), kind: 'impact', source: 'bloom', sourceRef: this, dir: _dir, legacyEvent: legacy });
      }
    }
    if (f.flags[i] & F_CROWN) {
      crownGroan(ctx, _p);
      ctx.cameraRig.vibrate?.(0.25, 2.5);
    }
  }

  private launchAt(f: Field, i: number, vh: number): void {
    if (!this.candN) return;
    const ctx = this.ctx;
    const W = ctx.physics.world;
    this.baseOf(f, i, _p);
    const rad = f.r[i] + 2.2;
    const chassis = ctx.vehicle.chassis;
    for (let k = 0; k < this.candN; k++) {
      const h = this.candH[k];
      if (h < 0) continue;
      const dx = this.candX[k] - _p.x, dz = this.candZ[k] - _p.z;
      if (dx * dx + dz * dz > rad * rad) continue;
      if (this.candY[k] > _p.y + vh + 4) continue;
      const body = W.getRigidBody(h);
      if (!body || !body.isDynamic()) continue;
      this.candH[k] = -1;
      const isPlayer = !!chassis && body.handle === chassis.handle;
      const mass = this.candM[k];
      if (!isPlayer && mass > 500 && mass < 60000 && vh >= 6 && this.skN < MAX_SKEWER && Math.random() < BC.skewerChance) {
        this.skewer(f, i, body);
        continue;
      }
      this.axisOf(f, i, _dir);
      const v = Math.min(BC.launchMax, (f.h[i] / Math.max(0.2, f.growT[i])) * BC.launchK);
      const lv = body.linvel(_rl);
      _rv.x = lv.x * 0.3 + _dir.x * v + (Math.random() - 0.5) * 3;
      _rv.y = Math.max(lv.y, 0) + _dir.y * v;
      _rv.z = lv.z * 0.3 + _dir.z * v + (Math.random() - 0.5) * 3;
      body.setLinvel(_rv, true);
      _rv.x = (Math.random() - 0.5) * 4;
      _rv.y = (Math.random() - 0.5) * 2;
      _rv.z = (Math.random() - 0.5) * 4;
      body.setAngvel(_rv, true);
      if (isPlayer && v > 25) ctx.game.slowMo(0.4, 1);
    }
  }

  private skewer(f: Field, i: number, body: RAPIER_T.RigidBody): void {
    try {
      body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    } catch {
      return;
    }
    const k = this.skN++;
    this.skH[k] = body.handle;
    this.skF[k] = f.fi;
    this.skI[k] = i;
    this.skFrac[k] = 0.6 + Math.random() * 0.3;
    this.baseOf(f, i, _p);
    _col.setHex(this.colorOf(f, i));
    this.ctx.glass?.shardBurst(_p, 1.5, _col.getHex());
  }

  private updateSkewered(): void {
    const W = this.ctx.physics.world;
    for (let k = this.skN - 1; k >= 0; k--) {
      const body = W.getRigidBody(this.skH[k]);
      const f = this.byFi[this.skF[k]];
      const i = this.skI[k];
      if (!body || !f || f.state[i] === S_STUMP || f.state[i] === S_GONE || f.state[i] === S_PENDING) {
        this.releaseSkewer(k);
        continue;
      }
      const g = this.growth(f, i);
      this.baseOf(f, i, _p);
      this.axisOf(f, i, _dir);
      const s = f.h[i] * g * this.skFrac[k];
      _rv.x = _p.x + _dir.x * s;
      _rv.y = _p.y + _dir.y * s + 0.6;
      _rv.z = _p.z + _dir.z * s;
      body.setNextKinematicTranslation(_rv);
    }
  }

  private releaseSkewer(k: number): void {
    const body = this.ctx.physics.world.getRigidBody(this.skH[k]);
    if (body) {
      try {
        body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        _rv.x = (Math.random() - 0.5) * 4;
        _rv.y = 1;
        _rv.z = (Math.random() - 0.5) * 4;
        body.setLinvel(_rv, true);
      } catch {
        /* gone */
      }
    }
    const last = --this.skN;
    this.skH[k] = this.skH[last];
    this.skF[k] = this.skF[last];
    this.skI[k] = this.skI[last];
    this.skFrac[k] = this.skFrac[last];
  }

  // ─────────────────────────────── the candidate scan ───────────────────────────────

  private scanField: Field[] = [];
  private scan(): void {
    this.candN = 0;
    const F = this.scanField;
    F.length = 0;
    for (const f of this.fields) if (f.phase === 'grow' && f.genDone) F.push(f);
    if (!F.length) return;
    try {
      this.ctx.physics.world.forEachRigidBody(this.scanBody);
    } catch {
      /* world busy */
    }
  }

  private readonly scanBody = (b: RAPIER_T.RigidBody): void => {
    if (this.candN >= MAX_CAND) return;
    if (!b.isDynamic()) return;
    const t = b.translation(_rt);
    const o = this.ctx.origin.offset;
    for (const f of this.scanField) {
      const dx = t.x - (f.cx - o.x), dz = t.z - (f.cz - o.z);
      const d2 = dx * dx + dz * dz;
      const lo = Math.max(0, f.reach - 50);
      if (d2 > (f.R + 10) * (f.R + 10) || d2 < lo * lo) continue;
      const k = this.candN++;
      this.candH[k] = b.handle;
      this.candX[k] = t.x;
      this.candY[k] = t.y;
      this.candZ[k] = t.z;
      this.candM[k] = b.mass();
      return;
    }
  };

  // ─────────────────────────────── impale ───────────────────────────────

  private impale(f: Field, L: LotRef): void {
    if (L.done) return;
    L.done = true;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    _p.set(L.ax - o.x, L.y + 1.5, L.az - o.z);
    try {
      ctx.cityDamage?.activate(L.set, L.lot);
    } catch {
      /* over budget */
    }
    ctx.damage?.apply({ position: _p, radius: Math.max(6, L.size * 0.55), impulse: 25, damage: 600 + L.h * 12, kind: 'crush', source: 'bloom', sourceRef: this });
    _p2.set(_p.x, L.y + L.h * 0.5, _p.z);
    ctx.glass?.shatterSphere(_p2, L.size * 0.8 + 12, { speed: 220, source: 'bloom' });
    ctx.fx.dust(_p, 3, 0xbdb3a8);
    if (L.h > 40 && ctx.cityDamage) {
      const set = L.set, lot = L.lot;
      this.timers.push({
        at: this.time + 0.7,
        fn: () => {
          const cd = this.ctx.cityDamage;
          if (!cd) return;
          const n = cd.slabs(set, lot);
          cd.collapse(set, lot, Math.max(1, Math.floor(n * 0.45)));
        },
      });
    }
  }

  // ─────────────────────────────── colliders + D01 per 64 m tile ───────────────────────────────

  private colliderPose(f: Field, i: number): number {
    // centre (_p), rotation (_q), half extents (_he); returns the length
    const g = f.state[i] === S_STUMP ? f.stumpF[i] : 1;
    const Lc = f.h[i] * g * (f.state[i] === S_STUMP ? 1 : 0.86);
    this.baseOf(f, i, _p);
    this.axisOf(f, i, _dir);
    _p.addScaledVector(_dir, Lc / 2);
    this.qOf(f, i, _q);
    const ap = f.r[i] * 0.82;
    _he.x = ap;
    _he.y = Math.max(0.2, Lc / 2);
    _he.z = ap;
    return Lc;
  }

  private registerTile(f: Field, ti: number): void {
    const ctx = this.ctx;
    const T = f.tiles[ti];
    // ABSOLUTE bounds of every spire (tips lean out)
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const i of T.all) {
      this.axisOf(f, i, _dir);
      const tx = f.ax[i] + _dir.x * f.h[i], tz = f.az[i] + _dir.z * f.h[i];
      const r = f.r[i];
      minX = Math.min(minX, f.ax[i] - r, tx - r);
      maxX = Math.max(maxX, f.ax[i] + r, tx + r);
      minZ = Math.min(minZ, f.az[i] - r, tz - r);
      maxZ = Math.max(maxZ, f.az[i] + r, tz + r);
    }
    if (T.col.length) {
      try {
        T.entry = ctx.colliders.addStatic('bloom', { minX, minY: T.minY - 2, minZ, maxX, maxY: T.maxY + 2, maxZ }, () => this.buildTile(f, T));
      } catch (err) {
        reportError('[bloom] colliders', err);
        T.entry = 0;
      }
    } else T.entry = 0;
    if (ctx.damage && !T.d01) {
      const o = ctx.origin.offset;
      _p.set((minX + maxX) / 2 - o.x, (T.minY + T.maxY) / 2, (minZ + maxZ) / 2 - o.z);
      _s.set((maxX - minX) / 2 + 2, Math.max(2, (T.maxY - T.minY) / 2), (maxZ - minZ) / 2 + 2);
      const fi = f.fi;
      try {
        T.d01 = ctx.damage.register({
          kind: 'structure',
          material: 'crystal',
          center: _p.clone(),
          half: _s.clone(),
          hp: Infinity,
          noTarget: true,
          owner: this,
          height: T.maxY - T.minY,
          onHit: (_h, hit) => this.queueHit(fi, ti, hit),
        });
      } catch (err) {
        reportError('[bloom] d01', err);
      }
    }
  }

  private buildTile(f: Field, T: Tile): RAPIER_T.Collider[] {
    const ctx = this.ctx;
    const out: RAPIER_T.Collider[] = [];
    const grp = groups(G.WORLD, G.ALL);
    for (let k = 0; k < T.col.length; k++) {
      const i = T.col[k];
      this.colliderPose(f, i);
      const desc = RAPIER.ColliderDesc.cuboid(_he.x, _he.y, _he.z)
        .setTranslation(_p.x, _p.y, _p.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCollisionGroups(grp)
        .setFriction(f.flags[i] & F_RAMP ? 1.1 : 0.7);
      const col = ctx.physics.world.createCollider(desc);
      ctx.physics.tag(col, { kind: 'misc', material: 'glass', data: 'crystal' });
      const st = f.state[i];
      if (st !== S_GROWN && st !== S_STUMP) col.setEnabled(false);
      out.push(col);
    }
    return out;
  }

  private colOf(f: Field, i: number): RAPIER_T.Collider | null {
    const T = f.tiles[f.tile[i]];
    const k = f.tileK[i];
    if (!T || T.entry <= 0 || k < 0) return null;
    const cols = this.ctx.colliders.collidersOf(T.entry);
    if (!cols || k >= cols.length) return null;
    const c = cols[k];
    try {
      return this.ctx.physics.world.colliders.contains(c.handle) ? c : null;
    } catch {
      return null;
    }
  }

  private colliderOn(f: Field, i: number): void {
    const c = this.colOf(f, i);
    if (c) c.setEnabled(true);
  }

  /** Stump: shrink the collider in place; gone: disable it. */
  private colliderSync(f: Field, i: number): void {
    const c = this.colOf(f, i);
    if (!c) return;
    if (f.state[i] === S_STUMP && f.vh(i) * f.stumpF[i] >= 1) {
      this.colliderPose(f, i);
      try {
        c.setHalfExtents(_he);
        c.setTranslation(_p);
        c.setEnabled(true);
      } catch {
        c.setEnabled(false);
      }
    } else c.setEnabled(false);
  }

  // ─────────────────────────────── D01 hits → snaps ───────────────────────────────

  private queueHit(fi: number, ti: number, hit: DamageHit): void {
    if (this.hitN >= HITQ) return;
    const o = this.hitN++ * HITW;
    const q = this.hitQ;
    q[o] = fi;
    q[o + 1] = ti;
    q[o + 2] = hit.point.x;
    q[o + 3] = hit.point.y;
    q[o + 4] = hit.point.z;
    q[o + 5] = Math.max(1, hit.input.radius);
    q[o + 6] = hit.amount;
    q[o + 7] = hit.dir.x;
    q[o + 8] = hit.dir.z;
  }

  private processHits(): void {
    const q = this.hitQ;
    for (let h = 0; h < this.hitN; h++) {
      const o = h * HITW;
      const f = this.byFi[q[o]];
      if (!f) continue;
      const T = f.tiles[q[o + 1]];
      if (!T) continue;
      const px = q[o + 2], py = q[o + 3], pz = q[o + 4], rad = q[o + 5], amt = q[o + 6];
      let broke = 0;
      for (const i of T.all) {
        const st = f.state[i];
        if ((st !== S_GROWN && st !== S_GROWING) || f.flags[i] & (F_CROWN | F_FLOE)) continue;
        this.baseOf(f, i, _p);
        this.axisOf(f, i, _dir);
        const len = f.h[i] * this.growth(f, i);
        const s = Math.max(0, Math.min(len, (px - _p.x) * _dir.x + (py - _p.y) * _dir.y + (pz - _p.z) * _dir.z));
        const dx = px - (_p.x + _dir.x * s), dy = py - (_p.y + _dir.y * s), dz = pz - (_p.z + _dir.z * s);
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) - f.r[i];
        if (d > rad) continue;
        const e = amt * (1 - Math.max(0, d) / (rad + 1));
        if (e > BC.breakBase + BC.breakPerM * f.vh(i)) {
          this.breakSpire(f, i, q[o + 7], q[o + 8], 6 + Math.min(20, e / 100));
          if (++broke >= 12) break;
        }
      }
    }
    this.hitN = 0;
  }

  /** Snap spire i: a stump stays, the top flies as a body (or bursts when the piece pool is full). */
  breakSpire(f: Field, i: number, dx: number, dz: number, speed: number): void {
    const ctx = this.ctx;
    const vh = f.vh(i);
    const color = this.colorOf(f, i);
    this.axisOf(f, i, _dir);
    this.baseOf(f, i, _p);
    if (f.h[i] < 3 || f.state[i] === S_GROWING) {
      _p.addScaledVector(_dir, f.h[i] * 0.5);
      ctx.glass?.shardBurst(_p, Math.max(0.8, f.r[i] * 1.5), color);
      this.removeSpire(f, i);
      snapSound(ctx, _p, 0.4);
      return;
    }
    const sf = 0.2 + Math.random() * 0.2;
    f.stumpF[i] = sf;
    f.state[i] = S_STUMP;
    if (f.slot[i] >= 0) this.spires.pool.set(f.slot[i], this.spireMatrix(f, i, sf, _m));
    this.colliderSync(f, i);
    // the top piece
    const L = f.h[i] * (1 - sf);
    _p.addScaledVector(_dir, f.h[i] * sf);
    ctx.glass?.shardBurst(_p, Math.max(1, f.r[i] * 1.2), color);
    snapSound(ctx, _p, Math.min(2, 0.4 + vh / 30));
    const piece = this.pieces.find((p) => !p.alive);
    if (!piece) {
      _p.addScaledVector(_dir, L * 0.5);
      ctx.glass?.shardBurst(_p, Math.max(1, L * 0.3), color);
      return;
    }
    this.qOf(f, i, _q);
    _p2.copy(_p).addScaledVector(_dir, L / 2);
    try {
      const W = ctx.physics.world;
      const bd = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_p2.x, _p2.y, _p2.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setLinvel(dx * speed, 2 + Math.random() * 3, dz * speed)
        .setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 1, z: (Math.random() - 0.5) * 2 });
      const body = W.createRigidBody(bd);
      const cd = RAPIER.ColliderDesc.cuboid(f.r[i] * 0.7, L / 2, f.r[i] * 0.7)
        .setDensity(500)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PLAYER | G.PARKED | G.PROP | G.DEBRIS))
        .setFriction(0.6);
      const col = W.createCollider(cd, body);
      ctx.physics.tag(col, { kind: 'debris', material: 'glass' });
      ctx.physicsBudget?.track(body, { owner: 'bloom', priority: 1 });
      _col.setHex(color);
      piece.slot = this.spires.pieces.add(this.pieceMatrix(_p2, _q, L, f.r[i], _m), _col);
      piece.alive = true;
      piece.handle = body.handle;
      piece.L = L;
      piece.r = f.r[i];
      piece.age = 0;
      piece.vy = 0;
      piece.color = color;
    } catch (err) {
      reportError('[bloom] piece', err);
    }
  }

  private pieceMatrix(c: THREE.Vector3, q: THREE.Quaternion, L: number, r: number, out: THREE.Matrix4): THREE.Matrix4 {
    _v.set(0, -L / 2, 0).applyQuaternion(q).add(c);
    _s.set(r, L, r);
    return out.compose(_v, q, _s);
  }

  private removeSpire(f: Field, i: number): void {
    if (f.slot[i] >= 0) {
      this.spires.pool.remove(f.slot[i]);
      this.slotOwner[f.slot[i]] = -1;
      f.slot[i] = -1;
    }
    f.state[i] = S_GONE;
    this.colliderSync(f, i);
  }

  private updatePieces(dt: number): void {
    const W = this.ctx.physics.world;
    for (const p of this.pieces) {
      if (!p.alive) continue;
      const body = W.getRigidBody(p.handle);
      if (!body) {
        this.dropPiece(p);
        continue;
      }
      p.age += dt;
      const t = body.translation(_rt);
      const r = body.rotation(_rr);
      _p.set(t.x, t.y, t.z);
      _q.set(r.x, r.y, r.z, r.w);
      const vy = body.linvel(_rl).y;
      const landed = p.age > 0.35 && p.vy < -3 && vy > p.vy + 3;
      p.vy = vy;
      if (landed || p.age > 7) {
        _col.setHex(p.color);
        this.ctx.glass?.shardBurst(_p, Math.max(1, p.L * 0.35), p.color);
        this.glitter(_p, 10, p.color);
        snapSound(this.ctx, _p, Math.min(2, p.L / 15));
        this.dropPiece(p);
        continue;
      }
      if (p.slot >= 0) this.spires.pieces.set(p.slot, this.pieceMatrix(_p, _q, p.L, p.r, _m));
    }
  }

  private dropPiece(p: Piece): void {
    const W = this.ctx.physics.world;
    const body = W.getRigidBody(p.handle);
    if (body) {
      try {
        W.removeRigidBody(body);
      } catch {
        /* gone */
      }
    }
    if (p.slot >= 0) this.spires.pieces.remove(p.slot);
    p.slot = -1;
    p.handle = -1;
    p.alive = false;
  }

  // ─────────────────────────────── ramming ───────────────────────────────

  private ram(): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !this.fields.length) return;
    const st = ctx.vehicle.state;
    const v = st.velocity;
    const sp = Math.sqrt(v.x * v.x + v.z * v.z);
    if (sp < BC.ramBreak) return;
    const t = 0.12;
    this.ramDx = v.x / sp;
    this.ramDz = v.z / sp;
    this.ramSp = sp;
    this.spires.pool.forEachNear(st.position.x + v.x * t, st.position.y, st.position.z + v.z * t, 4.5, this.ramSlot);
    // breaking happens after the walk (no add / remove inside forEachNear)
    for (let k = 0; k < this.ramN; k++) {
      const own = this.ramList[k];
      const f = this.byFi[(own / 0x100000) | 0];
      const i = own % 0x100000;
      if (f && (f.state[i] === S_GROWN || f.state[i] === S_GROWING)) this.breakSpire(f, i, this.ramDx, this.ramDz, this.ramSp * 0.6);
    }
    this.ramN = 0;
  }
  private ramDx = 0;
  private ramDz = 0;
  private ramSp = 0;
  private ramList = new Int32Array(8);
  private ramN = 0;
  private readonly ramSlot = (slot: number): void => {
    const own = this.slotOwner[slot];
    if (own < 0 || this.ramN >= 8) return;
    const f = this.byFi[(own / 0x100000) | 0];
    const i = own % 0x100000;
    if (!f || f.flags[i] & (F_CROWN | F_FLOE | F_RAMP) || f.vh(i) > BC.ramMaxH) return;
    this.ramList[this.ramN++] = own;
  };

  // ─────────────────────────────── resonance ───────────────────────────────

  private onDamageHit(pos: THREE.Vector3, kind: string, radius: number, energy: number, source: string): void {
    if (source === 'bloom' || source.startsWith('bloom.')) return;
    const o = this.ctx.origin.offset;
    for (const f of this.fields) {
      if (f.phase !== 'grow' && f.phase !== 'grown') continue;
      const dx = pos.x - (f.cx - o.x), dz = pos.z - (f.cz - o.z);
      const r = f.reach + 15;
      if (dx * dx + dz * dz > r * r) continue;
      let add = kind === 'bullet' ? 0.01 : kind === 'explosion' && radius >= 6 ? 0.25 : Math.min(0.2, energy / 2000);
      if (kind === 'shake') add *= 0.2;
      f.sing += add;
      f.trigX = pos.x + o.x;
      f.trigZ = pos.z + o.z;
    }
  }

  private updateResonance(f: Field, dt: number, edge: number): void {
    const ctx = this.ctx;
    const hornOn = (ctx.game.mode === 'car' && ctx.input.state.horn) || this.singHeld || this.singCmd > 0;
    const P = this.playerPos();
    const o = ctx.origin.offset;
    if (hornOn && edge < BC.hornReach) {
      f.sing += BC.hornRate * (edge < BC.hornNear ? 1.5 : 1) * dt;
      f.trigX = P.x + o.x;
      f.trigZ = P.z + o.z;
    }
    if (ctx.game.mode === 'car' && edge < 20 && ctx.vehicle.state.rpmNorm > 0.92) f.sing += BC.engineRate * dt;
    f.sing = Math.max(0, f.sing - BC.decay * dt);
    if (f.sing >= 1) {
      this.shatter(f, f.trigX - o.x, f.trigZ - o.z);
      return;
    }
    if (f.sing > 0.25 && edge < 200) {
      this.chipT -= dt;
      if (this.chipT <= 0) {
        this.chipT = 0.06 / f.sing;
        this.chip(f, P);
      }
      this.shakeT -= dt;
      if (this.shakeT <= 0) {
        this.shakeT = 0.2;
        ctx.cameraRig.vibrate?.(0.02 + 0.12 * f.sing * f.sing, 0.25);
      }
    }
  }

  /** A tiny chip of light falling from a grown spire near the player. */
  private chip(f: Field, P: THREE.Vector3): void {
    const K = fxKit(this.ctx);
    if (!K || !f.n) return;
    const o = this.ctx.origin.offset;
    for (let tries = 0; tries < 6; tries++) {
      const i = (Math.random() * f.n) | 0;
      if (f.state[i] !== S_GROWN) continue;
      const x = f.ax[i] - o.x, z = f.az[i] - o.z;
      if ((x - P.x) ** 2 + (z - P.z) ** 2 > 160 * 160) continue;
      this.axisOf(f, i, _dir);
      const s = f.h[i] * (0.3 + Math.random() * 0.6);
      _col.setHex(this.colorOf(f, i));
      const sp = K.s.reset();
      sp.x = x + _dir.x * s;
      sp.y = f.by[i] + _dir.y * s;
      sp.z = z + _dir.z * s;
      sp.vx = (Math.random() - 0.5) * 2;
      sp.vy = -1;
      sp.vz = (Math.random() - 0.5) * 2;
      sp.ay = -9.8;
      sp.life = 1.6;
      sp.size0 = 0.5;
      sp.size1 = 0.3;
      sp.cell = CELL.STAR;
      sp.ramp = RAMP.GLINT;
      sp.heat = 2;
      sp.spin = 6;
      sp.tint(_col.r + 0.4, _col.g + 0.4, _col.b + 0.4, 1);
      K.glow.emit(sp, K.time);
      return;
    }
  }

  private glitter(p: THREE.Vector3, n: number, color: number): void {
    const K = fxKit(this.ctx);
    if (!K) return;
    _col.setHex(color);
    const cnt = Math.max(2, Math.round(n * K.q));
    for (let k = 0; k < cnt; k++) {
      const sp = K.s.reset();
      sp.x = p.x + (Math.random() - 0.5) * 3;
      sp.y = p.y + Math.random() * 2;
      sp.z = p.z + (Math.random() - 0.5) * 3;
      sp.vx = (Math.random() - 0.5) * 8;
      sp.vy = Math.random() * 6;
      sp.vz = (Math.random() - 0.5) * 8;
      sp.ay = -3;
      sp.drag = 0.8;
      sp.life = 2 + Math.random() * 2;
      sp.size0 = 0.6;
      sp.size1 = 0.2;
      sp.cell = CELL.STAR;
      sp.ramp = RAMP.GLINT;
      sp.heat = 1.6;
      sp.spin = 5;
      sp.tint(_col.r + 0.5, _col.g + 0.5, _col.b + 0.5, 1);
      K.glow.emit(sp, K.time);
    }
  }

  // ─────────────────────────────── the shatter chain ───────────────────────────────

  /** Start the chain from LOCAL (x, z). */
  shatter(f: Field, x: number, z: number): void {
    if (f.phase === 'shatter' || f.phase === 'dead') return;
    const ctx = this.ctx;
    if (!f.genDone) ctx.tasks.flush('bloom');
    const seed = this.seeds.get(f);
    if (seed) {
      seed.dispose(ctx);
      this.seeds.delete(f);
    }
    const o = ctx.origin.offset;
    f.phase = 'shatter';
    f.sing = 1;
    f.chainX = x + o.x;
    f.chainZ = z + o.z;
    f.chainR = 0;
    f.chainPtr = 0;
    // pending spires never come; growing ones count as grown
    const dist = new Float32Array(f.n);
    const idx: number[] = [];
    let far = 0;
    for (let i = 0; i < f.n; i++) {
      const st = f.state[i];
      if (st === S_PENDING) {
        f.state[i] = S_GONE;
        continue;
      }
      if (st === S_GONE) continue;
      const dx = f.ax[i] - f.chainX, dz = f.az[i] - f.chainZ;
      dist[i] = Math.sqrt(dx * dx + dz * dz);
      if (dist[i] > far) far = dist[i];
      idx.push(i);
    }
    if (f.crown >= 0) dist[f.crown] = far + 30; // the crown goes last
    idx.sort((a, b) => dist[a] - dist[b]);
    f.chainOrder = Uint32Array.from(idx);
    f.chainDist = dist;
    f.growing = 0;
    _p.set(x, this.ground(x, z) + 1, z);
    ctx.features.shockwave?.spawn({ position: _p, tier: 'medium', source: 'bloom', damage: false, strength: 0.6 });
    ctx.glass?.shatterSphere(_p, f.R + 250, { speed: BC.chain.speed, source: 'bloom' });
    shatterSound(ctx, _p, 1);
    ctx.env.addFlash?.(0.7, 0.6, f.palette[0]);
    const P = this.playerPos();
    const dx = P.x - x, dz = P.z - z;
    if (dx * dx + dz * dz < (f.R + 500) ** 2) {
      ctx.game.slowMo(BC.slowMo, BC.slowMoS);
      this.setCine(true);
      this.cineUntil = this.time + (far + 40) / BC.chain.speed + 3;
    }
    ctx.events.emit('bloom.shatter', { position: _p, radius: f.R });
  }

  private updateChain(f: Field, dt: number): void {
    const ctx = this.ctx;
    const ord = f.chainOrder;
    const dist = f.chainDist;
    if (!ord || !dist) {
      f.phase = 'dead';
      return;
    }
    f.chainR += BC.chain.speed * dt;
    const maxN = BC.chain[qKey(ctx.quality.level)];
    let n = 0;
    while (f.chainPtr < ord.length && n < maxN) {
      const i = ord[f.chainPtr];
      if (dist[i] > f.chainR) break;
      f.chainPtr++;
      n++;
      this.burst(f, i, n);
    }
    if (f.chainPtr >= ord.length) {
      f.phase = 'dead';
      f.sing = 0;
      this.haze(f);
    }
  }

  private burst(f: Field, i: number, n: number): void {
    const ctx = this.ctx;
    const st = f.state[i];
    if (st === S_GONE) return;
    const color = this.colorOf(f, i);
    this.baseOf(f, i, _p);
    this.axisOf(f, i, _dir);
    const len = f.h[i] * (st === S_STUMP ? f.stumpF[i] : 1);
    _p2.copy(_p).addScaledVector(_dir, len * 0.55);
    // skewered cars on it drop
    for (let k = this.skN - 1; k >= 0; k--) if (this.skF[k] === f.fi && this.skI[k] === i) this.releaseSkewer(k);
    if (f.flags[i] & F_CROWN) {
      this.crownFall(f, i);
      return;
    }
    const vh = f.vh(i);
    if (st !== S_STUMP && vh >= 8 && !(f.flags[i] & F_FLOE)) {
      f.stumpF[i] = 0.1 + Math.random() * 0.15;
      f.state[i] = S_STUMP;
      if (f.slot[i] >= 0) this.spires.pool.set(f.slot[i], this.spireMatrix(f, i, f.stumpF[i], _m));
      this.colliderSync(f, i);
    } else this.removeSpire(f, i);
    if (n % 3 === 0 || vh > 25) {
      _v.set(_p2.x - (f.chainX - ctx.origin.offset.x), 0, _p2.z - (f.chainZ - ctx.origin.offset.z));
      const l = _v.length() || 1;
      _v.multiplyScalar(10 / l);
      _v.y = 4;
      ctx.glass?.shardBurst(_p2, Math.max(1, Math.min(8, f.r[i] * 2 + vh * 0.05)), color, _v);
    }
    if (n % 2 === 0) this.flashAt(_p2, color, Math.min(14, 3 + vh * 0.2));
    if (vh >= 20 && ctx.damage) ctx.damage.apply({ position: _p2, radius: 4, impulse: 12, kind: 'impact', source: 'bloom', sourceRef: this });
    if (n % 8 === 0) shatterSound(ctx, _p2, 0.6);
  }

  private flashAt(p: THREE.Vector3, color: number, size: number): void {
    const K = fxKit(this.ctx);
    if (!K) return;
    _col.setHex(color);
    const sp = K.s.reset();
    sp.pos(p);
    sp.life = 0.45;
    sp.size0 = size;
    sp.size1 = size * 1.6;
    sp.cell = CELL.GLOW;
    sp.ramp = RAMP.FLASH;
    sp.heat = 2.5;
    sp.tint(_col.r * 1.5 + 0.3, _col.g * 1.5 + 0.3, _col.b * 1.5 + 0.3, 1);
    K.glow.emit(sp, K.time);
  }

  /** The glitter haze after a shatter (fx particles, 20 s). */
  private haze(f: Field): void {
    const K = fxKit(this.ctx);
    if (!K) return;
    const o = this.ctx.origin.offset;
    const n = Math.round(Math.min(260, f.R * 0.5) * K.q);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * f.R;
      const x = f.cx - o.x + Math.sin(a) * r, z = f.cz - o.z + Math.cos(a) * r;
      _col.setHex(f.palette[k % f.palette.length]);
      const sp = K.s.reset();
      sp.x = x;
      sp.y = f.y0 + 1 + Math.random() * 30;
      sp.z = z;
      sp.vx = (Math.random() - 0.5) * 0.6;
      sp.vy = -0.25;
      sp.vz = (Math.random() - 0.5) * 0.6;
      sp.life = 14 + Math.random() * 8;
      sp.delay = Math.random() * 2;
      sp.size0 = 1.4;
      sp.size1 = 0.8;
      sp.cell = CELL.STAR;
      sp.ramp = RAMP.GLINT;
      sp.heat = 1.2;
      sp.spin = 2;
      sp.tint(_col.r + 0.4, _col.g + 0.4, _col.b + 0.4, 0.8);
      K.glow.emit(sp, K.time);
    }
  }

  // ─────────────────────────────── the crown falls in three pieces ───────────────────────────────

  private crownFall(f: Field, i: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const color = this.colorOf(f, i);
    this.baseOf(f, i, _p);
    this.axisOf(f, i, _dir);
    this.qOf(f, i, _q);
    // topple away from the trigger
    let tx = f.ax[i] - f.chainX, tz = f.az[i] - f.chainZ;
    const tl = Math.sqrt(tx * tx + tz * tz);
    if (tl < 1) {
      tx = Math.sin(f.yaw[i]);
      tz = Math.cos(f.yaw[i]);
    } else {
      tx /= tl;
      tz /= tl;
    }
    const H = f.h[i];
    const cuts = [0.08, 0.38, 0.68, 1.0];
    for (let k = 0; k < 3; k++) {
      const c = this.crown.find((s) => !s.alive);
      if (!c) break;
      const a0 = cuts[k] * H, a1 = cuts[k + 1] * H;
      const L = a1 - a0;
      const mid = (a0 + a1) / 2;
      c.alive = true;
      c.delay = (2 - k) * 0.5;
      c.x = _p.x + _dir.x * mid + o.x;
      c.y = _p.y + _dir.y * mid;
      c.z = _p.z + _dir.z * mid + o.z;
      const jit = (Math.random() - 0.5) * 0.8;
      const dx = tx * Math.cos(jit) - tz * Math.sin(jit), dz = tx * Math.sin(jit) + tz * Math.cos(jit);
      c.vx = dx * (3 + 4 * k);
      c.vy = 0;
      c.vz = dz * (3 + 4 * k);
      c.q.copy(_q);
      c.axis.set(dz, 0, -dx).normalize(); // tips the top toward (dx, dz)
      c.w = 0.1 + 0.05 * k;
      c.L = L;
      c.r = f.r[i] * (1 - cuts[k] * 0.3);
      c.color = color;
      _col.setHex(color);
      _p2.set(c.x - o.x, c.y, c.z - o.z);
      c.slot = this.spires.pieces.add(this.pieceMatrix(_p2, c.q, c.L, c.r, _m), _col);
    }
    f.stumpF[i] = 0.08;
    f.state[i] = S_STUMP;
    if (f.slot[i] >= 0) this.spires.pool.set(f.slot[i], this.spireMatrix(f, i, 0.08, _m));
    this.colliderSync(f, i);
    _p2.copy(_p).addScaledVector(_dir, H * 0.08);
    ctx.glass?.shardBurst(_p2, 10, color);
    ctx.features.shockwave?.spawn({ position: _p2, tier: 'medium', source: 'bloom', damage: false });
    crownGroan(ctx, _p2);
    ctx.cameraRig.vibrate?.(0.4, 2);
    f.crownFell = true;
    if (this.cine) this.cineUntil = Math.max(this.cineUntil, this.time + 6);
  }

  private updateCrown(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const g = 9.81 * 0.7;
    for (const c of this.crown) {
      if (!c.alive) continue;
      if (c.delay > 0) {
        c.delay -= dt;
        continue;
      }
      c.vy -= g * dt;
      c.x += c.vx * dt;
      c.y += c.vy * dt;
      c.z += c.vz * dt;
      _v.set(0, 1, 0).applyQuaternion(c.q);
      if (Math.abs(_v.y) > 0.22) c.w = Math.min(0.7, c.w + 0.25 * dt);
      else c.w *= Math.max(0, 1 - 2 * dt);
      _qy.setFromAxisAngle(c.axis, c.w * dt);
      c.q.premultiply(_qy);
      // lowest end
      _v.set(0, c.L / 2, 0).applyQuaternion(c.q);
      const lx = c.x - o.x, lz = c.z - o.z;
      const yA = c.y + _v.y, yB = c.y - _v.y;
      const xL = yA < yB ? lx + _v.x : lx - _v.x;
      const zL = yA < yB ? lz + _v.z : lz - _v.z;
      const low = Math.min(yA, yB);
      const gy = this.ground(xL, zL);
      _p.set(lx, c.y, lz);
      if (c.slot >= 0) this.spires.pieces.set(c.slot, this.pieceMatrix(_p, c.q, c.L, c.r, _m));
      if (low <= gy + 0.5 || c.y <= this.ground(lx, lz) + c.r) this.landCrown(c, lx, lz);
    }
  }

  private landCrown(c: CrownSeg, lx: number, lz: number): void {
    const ctx = this.ctx;
    _v.set(0, c.L / 2, 0).applyQuaternion(c.q);
    for (let k = -1; k <= 1; k++) {
      _p.set(lx + _v.x * k * 0.8, 0, lz + _v.z * k * 0.8);
      _p.y = this.ground(_p.x, _p.z) + 1;
      ctx.damage?.apply({ position: _p, radius: c.r + 8, impulse: 30, damage: 3000, kind: 'crush', source: 'bloom', sourceRef: this, legacyEvent: k === 0 });
      ctx.glass?.shardBurst(_p, Math.min(12, c.r * 1.5), c.color);
      ctx.fx.dust(_p, 4, 0xc8bcd8);
      this.glitter(_p, 20, c.color);
    }
    _p.set(lx, this.ground(lx, lz) + 1, lz);
    ctx.features.shockwave?.spawn({ position: _p, tier: 'small', source: 'bloom', damage: false });
    ctx.craters?.mark(_p, c.r * 1.5, 'glitter', 600);
    crownCrash(ctx, _p);
    ctx.cameraRig.vibrate?.(0.5, 1.2);
    this.dropCrownSeg(c);
  }

  private dropCrownSeg(c: CrownSeg): void {
    if (c.slot >= 0) this.spires.pieces.remove(c.slot);
    c.slot = -1;
    c.alive = false;
  }

  // ─────────────────────────────── removal ───────────────────────────────

  removeField(f: Field): void {
    const ctx = this.ctx;
    const k = this.fields.indexOf(f);
    if (k >= 0) this.fields.splice(k, 1);
    if (this.byFi[f.fi] === f) this.byFi[f.fi] = null;
    for (let s = this.skN - 1; s >= 0; s--) if (this.skF[s] === f.fi) this.releaseSkewer(s);
    for (let i = 0; i < f.n; i++) {
      if (f.slot[i] >= 0) {
        this.spires.pool.remove(f.slot[i]);
        this.slotOwner[f.slot[i]] = -1;
        f.slot[i] = -1;
      }
      f.state[i] = S_GONE;
    }
    for (const T of f.tiles) {
      if (T.entry > 0) ctx.colliders.remove(T.entry);
      T.entry = -1;
      try {
        T.d01?.unregister();
      } catch {
        /* gone */
      }
      T.d01 = null;
    }
    const seed = this.seeds.get(f);
    if (seed) {
      seed.dispose(ctx);
      this.seeds.delete(f);
    }
    const m = this.cracks.get(f);
    if (m) {
      ctx.engine.scene.remove(m);
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      this.cracks.delete(f);
    }
    f.phase = 'dead';
  }

  /** Trees fall along the front (4 Hz, ≤ 2 tiles per field). */
  treesTick(): void {
    const ctx = this.ctx;
    if (!ctx.terrain?.blastTrees) return;
    const o = ctx.origin.offset;
    for (const f of this.fields) {
      if (f.phase !== 'grow') continue;
      let n = 0;
      for (const T of f.tiles) {
        if (T.trees || T.entry < 0) continue;
        T.trees = true;
        _p.set((T.tx + 0.5) * TILE - o.x, f.y0, (T.tz + 0.5) * TILE - o.z);
        try {
          ctx.terrain.blastTrees(_p, TILE * 0.6);
        } catch {
          /* no trees */
        }
        if (++n >= 2) break;
      }
    }
  }

  dispose(): void {
    this.clearAll();
    this.ctx.tasks.cancel('bloom');
    this.offShift?.();
    for (const off of this.offs) off();
    this.voices.dispose();
    if (this.hornForced) this.ctx.input.touch.horn = false;
    this.spires?.dispose(this.ctx);
    this.crackMat?.dispose();
    this.seedGeo?.dispose();
    this.seedMat?.dispose();
  }
}
