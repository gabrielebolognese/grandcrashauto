import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp, len3 } from '../core/math';
import type { GameContext, WheelVisual } from '../game/contracts';
import { registry } from '../game/registry';

/**
 * F12 · Replay 2.0, the recorder (T2). Always on (except in a plane: the classic plane replay records those), a ring of
 * `trackSeconds` at `hz` in ONE preallocated Float32Array:
 *  - the subject block (SUBJ floats): focus point, velocity, the subject's actor gen, the car's 4 wheels (pivot y,
 *    steer yaw, spin), a cut flag (reset / teleport / Become: the clip never plays across it), its root world matrix,
 *    airborne;
 *  - `trackCap` extra tracks (TRK floats: world matrix + gen, negative = hidden): the moving top-level objects that
 *    matter, picked every `pickEvery` s by speed × size / distance (debris, torn-off panels, wreck pieces, spawned
 *    cars, missiles…). Instanced / particle / camera-following / environment objects are never recorded (they keep
 *    their live pose: the auto edit stays tight on the subject);
 *  - the moments (explosions, blasts, meteors, plane crashes, hard impacts, bigMoment) scored like F03 (magnitude ×
 *    proximity to the subject): the key moment tK of an auto edit is the best of them;
 *  - the fx clock (Fx.replayClock rewinds particles).
 * An actor = one Object3D with a gen number; the same object keeps its gen while it stays in the tape.
 */

// subject block layout (floats per frame)
export const S_FOCUS = 0; // focus x y z (LOCAL)
export const S_VEL = 3; // velocity x y z (m per game s)
export const S_GEN = 6; // subject actor gen (0 = none)
export const S_WHEELS = 7; // 4 × (pivot y, pivot yaw, spin x)
export const S_CUT = 19; // 1 = discontinuity right before this frame (reset, teleport, Become)
export const S_M = 20; // subject root world matrix (16)
export const S_AIR = 36; // 1 = airborne
export const SUBJ = 40;
export const TRK = 17; // world matrix + gen

export interface Actor {
  gen: number;
  obj: THREE.Object3D;
  /** Recording time it first showed up as a top-level object (born inside the clip: hidden / riding the subject before). */
  born: number;
  lastT: number;
  subject: boolean;
  wheels: WheelVisual[] | null;
}

export interface TapeEvent {
  t: number;
  /** performance.now() when it happened (newest-moment comparisons with the classic plane replay). */
  wall: number;
  kind: string;
  readonly pos: THREE.Vector3;
  radius: number;
  score: number;
  /** Plane events: the payload to re-fire (vectors cloned). */
  data: Record<string, unknown> | null;
}

export class Tape {
  readonly stride: number;
  readonly buf: Float32Array;
  readonly ft: Float64Array; // recording time per frame
  readonly ffc: Float64Array; // fx clock per frame
  head = 0;
  count = 0;
  readonly actors = new Map<number, Actor>();
  events: TapeEvent[] = [];
  /** What the subject was (Become def name / your car), for the title card. */
  subjectName = '';

  constructor(
    readonly cap: number,
    readonly trackCap: number,
  ) {
    this.stride = SUBJ + trackCap * TRK;
    this.buf = new Float32Array(cap * this.stride);
    this.ft = new Float64Array(cap);
    this.ffc = new Float64Array(cap);
  }

  /** Physical index of logical frame i (0 = oldest). */
  idx(i: number): number {
    return (this.head - this.count + i + this.cap * 2) % this.cap;
  }
  time(i: number): number {
    return this.ft[this.idx(i)];
  }
  off(i: number): number {
    return this.idx(i) * this.stride;
  }
  get first(): number {
    return this.count ? this.time(0) : 0;
  }
  get last(): number {
    return this.count ? this.time(this.count - 1) : 0;
  }

  /** Logical frame i with time(i) ≤ t < time(i+1) (clamped), walking from a hint. */
  frameAt(t: number, hint = 0): number {
    let i = clamp(hint, 0, Math.max(0, this.count - 2));
    while (i < this.count - 2 && this.time(i + 1) <= t) i++;
    while (i > 0 && this.time(i) > t) i--;
    return i;
  }

  /** The subject focus at time t (LOCAL). */
  focusAt(t: number, out: THREE.Vector3, hint = 0): THREE.Vector3 {
    if (!this.count) return out.set(0, 0, 0);
    const i = this.frameAt(t, hint);
    const j = Math.min(this.count - 1, i + 1);
    const a = this.off(i), b = this.off(j);
    const ta = this.time(i), tb = this.time(j);
    const u = tb > ta ? clamp((t - ta) / (tb - ta), 0, 1) : 0;
    const B = this.buf;
    return out.set(B[a] + (B[b] - B[a]) * u, B[a + 1] + (B[b + 1] - B[a + 1]) * u, B[a + 2] + (B[b + 2] - B[a + 2]) * u);
  }

  /** A compacted copy (a saved clip): same actors and events, its own buffers. */
  clone(from = 0, to = this.count - 1): Tape {
    const n = Math.max(0, to - from + 1);
    const c = new Tape(Math.max(1, n), this.trackCap);
    for (let i = 0; i < n; i++) {
      const src = this.idx(from + i);
      c.buf.set(this.buf.subarray(src * this.stride, (src + 1) * this.stride), i * c.stride);
      c.ft[i] = this.ft[src];
      c.ffc[i] = this.ffc[src];
    }
    c.count = n;
    c.head = n % c.cap;
    for (const [g, a] of this.actors) c.actors.set(g, { ...a });
    const t0 = n ? c.time(0) - 0.5 : 0, t1 = n ? c.time(n - 1) + 0.5 : 0;
    c.events = this.events.filter((e) => e.t >= t0 && e.t <= t1).map((e) => ({ ...e, pos: e.pos.clone(), data: e.data ? cloneData(e.data) : null }));
    c.subjectName = this.subjectName;
    return c;
  }

  /** Floating origin: every recorded position moves by -delta. */
  shift(dx: number, dz: number): void {
    const B = this.buf;
    for (let i = 0; i < this.count; i++) {
      const o = this.off(i);
      B[o + S_FOCUS] -= dx;
      B[o + S_FOCUS + 2] -= dz;
      B[o + S_M + 12] -= dx;
      B[o + S_M + 14] -= dz;
      for (let k = 0; k < this.trackCap; k++) {
        const q = o + SUBJ + k * TRK;
        B[q + 12] -= dx;
        B[q + 14] -= dz;
      }
    }
    for (const e of this.events) {
      e.pos.x -= dx;
      e.pos.z -= dz;
      const p = e.data?.position as THREE.Vector3 | undefined;
      if (p?.isVector3) {
        p.x -= dx;
        p.z -= dz;
      }
    }
  }
}

export function cloneData(d: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = { ...d };
  for (const k of Object.keys(o)) if ((o[k] as THREE.Vector3)?.isVector3) o[k] = (o[k] as THREE.Vector3).clone();
  return o;
}

interface Sample {
  x: number;
  y: number;
  z: number;
  t: number;
  born: number;
  r: number;
}

// owners whose top-level objects are never recorded (environment, effects, cameras, overlays)
const EXCLUDE = new Set([
  'untagged', 'fx', 'env', 'world', 'terrain', 'highways', 'cameraRig', 'camera', 'ui', 'audio', 'replay', 'replay2',
  'director', 'slowmo', 'shockwave', 'blast', 'lightning', 'weather', 'water', 'biomesky', 'map', 'god', 'nav', 'walker',
  'garage', 'perf', 'craters',
]);

const _box = new THREE.Box3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

export class TrackRecorder {
  readonly tape: Tape;
  recT = 0;
  private acc = 0;
  private pickAcc = 0;
  private genSeq = 1;
  readonly slots: (Actor | null)[];
  private readonly objGen = new WeakMap<THREE.Object3D, number>();
  private readonly samples = new WeakMap<THREE.Object3D, Sample>();
  // the pick's top-K (preallocated)
  private readonly cObj: (THREE.Object3D | null)[];
  private readonly cScore: Float64Array;
  private readonly cSample: (Sample | null)[];
  private cN = 0;
  // subject
  private readonly focus = new THREE.Vector3();
  private readonly vel = new THREE.Vector3();
  private readonly prevFocus = new THREE.Vector3();
  private hasPrev = false;
  private subjObj: THREE.Object3D | null = null;
  private subjWheels: WheelVisual[] | null = null;
  private subjGen = 0;
  private genericSubj: THREE.Object3D | null = null;
  private cutPending = true;
  private lastImpactT = -1;
  /** Top score of a moment in the last second (the feature's REPLAY prompt / auto replay read it). */
  lastMoment: TapeEvent | null = null;

  constructor(private ctx: GameContext) {
    const R = CONFIG.replay;
    const cap = Math.ceil(R.trackSeconds * R.hz) + 2;
    this.tape = new Tape(cap, R.trackCap);
    this.slots = new Array<Actor | null>(R.trackCap).fill(null);
    this.cObj = new Array<THREE.Object3D | null>(R.trackCap).fill(null);
    this.cScore = new Float64Array(R.trackCap);
    this.cSample = new Array<Sample | null>(R.trackCap).fill(null);
  }

  /** A discontinuity (reset, teleport, Become): the next frame starts a new take. */
  cut(): void {
    this.cutPending = true;
  }

  // ─────────────────────────────── moments ───────────────────────────────
  /** Record a moment (position LOCAL, magnitude ≈ F03's). The score adds proximity to the subject. */
  moment(kind: string, pos: THREE.Vector3, radius: number, mag: number, data: Record<string, unknown> | null = null): TapeEvent | null {
    if (!this.tape.count || !(mag > 0) || !Number.isFinite(pos.x + pos.y + pos.z)) return null;
    const R = Math.max(1, radius);
    const d = this.focus.distanceTo(pos);
    const prox = clamp(1 - (d - 2 * R) / (250 + 6 * R), 0.15, 1);
    const score = mag * prox;
    if (score < 0.2) return null;
    const ev = this.tape.events;
    // too many: drop the oldest
    while (ev.length >= 48) ev.shift();
    const e: TapeEvent = { t: this.recT, wall: performance.now(), kind, pos: pos.clone(), radius: R, score, data: data ? cloneData(data) : null };
    ev.push(e);
    if (!this.lastMoment || score >= this.lastMoment.score || this.recT - this.lastMoment.t > 1) this.lastMoment = e;
    return e;
  }

  /** A hard impact of the subject (strength 0..1): rate-limited, the strongest in 0.25 s wins. */
  impact(pos: THREE.Vector3, strength: number): void {
    if (strength <= 0.5 || this.focus.distanceToSquared(pos) > 100) return;
    const ev = this.tape.events;
    const last = ev[ev.length - 1];
    if (last && last.kind === 'impact' && this.recT - this.lastImpactT < 0.25) {
      if (strength > last.score) {
        last.score = Math.min(1.2, strength);
        last.pos.copy(pos);
      }
      return;
    }
    this.lastImpactT = this.recT;
    this.moment('impact', pos, 3, Math.min(1.2, strength));
  }

  // ─────────────────────────────── recording ───────────────────────────────
  record(dt: number): void {
    if (!(dt > 0)) return; // frozen (bullet-time freeze, agent freeze): the ring pauses
    if (!this.findSubject(dt)) return;
    this.recT += dt;
    this.acc += dt;
    this.pickAcc += dt;
    const R = CONFIG.replay;
    if (this.pickAcc >= R.pickEvery) {
      this.pickAcc = 0;
      this.pick();
      this.prune();
    }
    if (this.acc < 1 / R.hz) return;
    this.acc = Math.min(this.acc - 1 / R.hz, 1 / R.hz);
    this.write();
  }

  /** The subject now (focus + velocity + object). False = nothing to record (a plane: the classic replay). */
  private findSubject(dt: number): boolean {
    const { ctx } = this;
    if (ctx.game.mode === 'plane') {
      this.hasPrev = false;
      return false;
    }
    let obj: THREE.Object3D | null = null;
    let wheels: WheelVisual[] | null = null;
    const v = ctx.vehicle;
    if (ctx.game.mode === 'car') {
      if (!v.active || !v.object) return false;
      obj = v.object;
      wheels = v.visual?.wheels ?? null;
      this.focus.copy(v.state.position);
      this.vel.copy(v.state.velocity);
    } else {
      const f = ctx.control.active?.focus;
      if (!f) return false;
      this.focus.copy(f);
      if (this.hasPrev) this.vel.subVectors(this.focus, this.prevFocus).divideScalar(Math.max(1e-3, dt));
      else this.vel.set(0, 0, 0);
      obj = this.genericSubj && this.genericSubj.parent ? this.genericSubj : null;
      // on foot: the walker's avatar (one instance of an InstancedMesh: its instance matrix is the pose)
      const av = ctx.walker.active ? (ctx.walker as unknown as { avatar?: { object?: THREE.Object3D } }).avatar?.object : null;
      if (av && (av as THREE.InstancedMesh).isInstancedMesh && av.parent) obj = av;
    }
    // a teleport (> 120 m in one frame) cuts the take
    if (this.hasPrev && this.prevFocus.distanceToSquared(this.focus) > 120 * 120) this.cutPending = true;
    this.prevFocus.copy(this.focus);
    this.hasPrev = true;
    if (obj !== this.subjObj) {
      this.subjObj = obj;
      this.subjGen = obj ? this.actorFor(obj, true).gen : 0;
      const id = ctx.control.active?.id ?? '';
      this.tape.subjectName = ctx.game.mode === 'car' && id === 'car' ? (v.build ? 'Your car' : 'Car') : (registry.playable(id)?.name ?? id);
    }
    this.subjWheels = wheels;
    return true;
  }

  private actorFor(obj: THREE.Object3D, subject: boolean): Actor {
    const g = this.objGen.get(obj);
    const have = g !== undefined ? this.tape.actors.get(g) : undefined;
    if (have && have.obj === obj) {
      have.subject = have.subject || subject;
      return have;
    }
    const gen = this.genSeq++;
    const born = this.samples.get(obj)?.born ?? this.recT;
    const a: Actor = { gen, obj, born, lastT: this.recT, subject, wheels: null };
    this.tape.actors.set(gen, a);
    this.objGen.set(obj, gen);
    return a;
  }

  private excluded(o: THREE.Object3D): boolean {
    const u = o.userData;
    if (!o.visible || u.noOriginShift || u.replayIgnore) return true;
    const m = o as THREE.Mesh & { isInstancedMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean; isLight?: boolean; isCamera?: boolean };
    if (m.isInstancedMesh || m.isPoints || m.isLine || m.isSprite || m.isLight || m.isCamera) return true;
    const owner = typeof u.owner === 'string' ? u.owner : u.perfOwner;
    return typeof owner !== 'string' || EXCLUDE.has(owner);
  }

  /** Every pickEvery s: the moving top-level objects that matter, by speed × size / distance (sticky ×1.5). */
  private pick(): void {
    const { ctx } = this;
    const kids = ctx.engine.scene.children;
    const ox = ctx.origin.offset.x, oz = ctx.origin.offset.z;
    const K = this.slots.length;
    this.cN = 0;
    const fx = this.focus.x, fy = this.focus.y, fz = this.focus.z;
    const generic = ctx.game.mode !== 'car';
    let bestSubj: THREE.Object3D | null = null;
    let bestSubjD = 16; // 4 m²
    for (let i = 0; i < kids.length; i++) {
      const o = kids[i];
      if (o === this.subjObj || this.excluded(o)) continue;
      const e = o.matrixWorld.elements;
      const lx = e[12], ly = e[13], lz = e[14];
      const ax = lx + ox, az = lz + oz;
      let s = this.samples.get(o);
      if (!s) {
        this.samples.set(o, { x: ax, y: ly, z: az, t: this.recT, born: this.recT, r: -1 });
        continue;
      }
      const dtS = this.recT - s.t;
      if (dtS <= 0) continue;
      const sp = len3(ax - s.x, ly - s.y, az - s.z) / dtS;
      s.x = ax;
      s.y = ly;
      s.z = az;
      s.t = this.recT;
      // the hero / ship / machine itself: the moving object at the focus (non-car modes)
      if (generic) {
        const d2 = (lx - fx) ** 2 + (ly - fy) ** 2 + (lz - fz) ** 2;
        if (d2 < bestSubjD) {
          bestSubjD = d2;
          bestSubj = o;
        }
      }
      const tracked = this.slotOf(o) >= 0;
      if (sp < (tracked ? 0.3 : 1.5) || sp > 600) continue;
      if (s.r < 0) {
        _box.setFromObject(o);
        s.r = _box.isEmpty() ? 0 : _box.getSize(_v).length() * 0.5;
      }
      if (s.r > 40 || s.r < 0.12) continue;
      const d = len3(lx - fx, ly - fy, lz - fz);
      if (d > 600) continue;
      let score = (sp * Math.min(s.r, 8)) / Math.max(4, d);
      if (tracked) score *= 1.5;
      // insert into the sorted top-K
      let k = this.cN < K ? this.cN++ : K - 1;
      if (k === K - 1 && this.cN === K && score <= this.cScore[k] && this.cObj[k]) continue;
      while (k > 0 && this.cScore[k - 1] < score) {
        this.cScore[k] = this.cScore[k - 1];
        this.cObj[k] = this.cObj[k - 1];
        this.cSample[k] = this.cSample[k - 1];
        k--;
      }
      this.cScore[k] = score;
      this.cObj[k] = o;
      this.cSample[k] = s;
    }
    if (generic) this.genericSubj = bestSubj;
    // keep the slots whose object is still a candidate, free the others, fill them with the new ones
    for (let s = 0; s < K; s++) {
      const a = this.slots[s];
      if (!a) continue;
      let keep = false;
      for (let c = 0; c < this.cN; c++) if (this.cObj[c] === a.obj) keep = true;
      if (!keep || a.obj === this.subjObj) this.slots[s] = null;
    }
    for (let c = 0; c < this.cN; c++) {
      const o = this.cObj[c]!;
      if (this.slotOf(o) >= 0) continue;
      const free = this.slots.indexOf(null);
      if (free < 0) break;
      this.slots[free] = this.actorFor(o, false);
    }
    for (let c = 0; c < K; c++) {
      this.cObj[c] = null;
      this.cSample[c] = null;
    }
  }

  private slotOf(o: THREE.Object3D): number {
    for (let s = 0; s < this.slots.length; s++) if (this.slots[s]?.obj === o) return s;
    return -1;
  }

  /** Actors no frame of the ring refers to any more go (and their object references with them). */
  private pruneOld = 0;
  private readonly pruneOne = (a: Actor, g: number): void => {
    if (a.lastT >= this.pruneOld || a.gen === this.subjGen || this.slots.includes(a)) return;
    this.tape.actors.delete(g); // deleting the visited entry inside Map.forEach is safe
    if (this.objGen.get(a.obj) === g) this.objGen.delete(a.obj);
  };
  private prune(): void {
    const old = (this.pruneOld = this.recT - CONFIG.replay.trackSeconds - 1);
    this.tape.actors.forEach(this.pruneOne);
    const ev = this.tape.events;
    while (ev.length && ev[0].t < old) ev.shift();
  }

  private write(): void {
    const { ctx } = this;
    const tp = this.tape;
    const p = tp.head;
    const B = tp.buf;
    const o = p * tp.stride;
    tp.ft[p] = this.recT;
    tp.ffc[p] = ctx.fx.clock ?? 0;
    B[o + S_FOCUS] = this.focus.x;
    B[o + S_FOCUS + 1] = this.focus.y;
    B[o + S_FOCUS + 2] = this.focus.z;
    B[o + S_VEL] = this.vel.x;
    B[o + S_VEL + 1] = this.vel.y;
    B[o + S_VEL + 2] = this.vel.z;
    B[o + S_CUT] = this.cutPending ? 1 : 0;
    this.cutPending = false;
    B[o + S_AIR] = ctx.game.mode === 'car' && ctx.vehicle.state.airborne ? 1 : 0;
    const so = this.subjObj;
    if (so) {
      const a = this.tape.actors.get(this.subjGen);
      if (a) {
        a.lastT = this.recT;
        a.wheels = this.subjWheels;
      }
      if ((so as THREE.InstancedMesh).isInstancedMesh) {
        (so as THREE.InstancedMesh).getMatrixAt(0, _m);
        B.set(_m.elements, o + S_M);
      } else {
        so.updateWorldMatrix(true, false);
        B.set(so.matrixWorld.elements, o + S_M);
      }
      B[o + S_GEN] = this.subjGen;
    } else B[o + S_GEN] = 0;
    const w = this.subjWheels;
    for (let i = 0; i < 4; i++) {
      const q = o + S_WHEELS + i * 3;
      const wh = w?.[i];
      B[q] = wh ? wh.pivot.position.y : 0;
      B[q + 1] = wh ? wh.pivot.rotation.y : 0;
      B[q + 2] = wh ? wh.spin.rotation.x : 0;
    }
    for (let s = 0; s < this.slots.length; s++) {
      const q = o + SUBJ + s * TRK;
      const a = this.slots[s];
      if (!a) {
        B[q + 16] = 0;
        continue;
      }
      a.lastT = this.recT;
      a.obj.updateWorldMatrix(true, false);
      B.set(a.obj.matrixWorld.elements, q);
      B[q + 16] = a.obj.visible && a.obj.parent ? a.gen : -a.gen;
    }
    tp.head = (p + 1) % tp.cap;
    if (tp.count < tp.cap) tp.count++;
  }

  /** The subject's current focus (LOCAL): the moments' proximity. */
  get subjectFocus(): THREE.Vector3 {
    return this.focus;
  }

  shift(dx: number, dz: number): void {
    this.tape.shift(dx, dz);
    this.focus.x -= dx;
    this.focus.z -= dz;
    this.prevFocus.x -= dx;
    this.prevFocus.z -= dz;
  }

  clear(): void {
    this.tape.count = 0;
    this.tape.head = 0;
    this.tape.events = [];
    this.tape.actors.clear();
    this.slots.fill(null);
    this.subjObj = null;
    this.subjGen = 0;
    this.lastMoment = null;
    this.cutPending = true;
  }
}
