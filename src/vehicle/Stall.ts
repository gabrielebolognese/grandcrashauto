import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp, damp, lerp } from '../core/math';
import type { CarVisual, GameContext, VehicleState } from '../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../game/registry';
import type { Spawn } from '../fx/ParticlePool';
import { CELL, RAMP } from '../fx/textures';

declare module '../core/events' {
  interface GameEvents {
    /**
     * Player-car engine stall (`vehicle.stall(s)`, e.g. a lightning strike, src/vehicle/Stall.ts). 'dead' = the engine
     * just died (`seconds` = how long it stays dead, including the crank), 'crank' = the starter turns it over (audio
     * plays the starter; the engine catches ~0.5 s later), 'run' = it caught.
     */
    'vehicle.stall': { phase: 'dead' | 'crank' | 'run'; seconds: number };
  }
}

/** The fx particle kit (src/fx `Fx` implements it, T8's): GPU pools, 0 extra draw calls. Duck-typed, optional. */
interface FxKitLike {
  s?: Spawn;
  glow?: { emit(s: Spawn, now: number): void };
  time?: number;
  flash?(x: number, y: number, z: number, peak: number, decay: number, distance: number, delay?: number, r?: number, g?: number, b?: number): void;
}

export type StallPhase = 'run' | 'dead' | 'crank';

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

/** Deterministic 0..1 hash of an integer (flicker frames). */
function h01(i: number, seed: number): number {
  let h = Math.imul(i | 0, 374761393) ^ Math.imul(seed | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Engine stall of the player car (E03 lightning → `vehicle.stall(seconds)`). Owner: src/vehicle (T6).
 * Timeline (game time, so it stretches in slow-mo):
 *  - strike: the lamps blaze with the surge, then die; blue arcs crawl over the body and the tyres spit sparks
 *    into the ground; the engine spins down to 0 rpm;
 *  - dead: the lamps and the dash stutter like a shorted harness, fewer and fewer sparks of life;
 *  - crank (last `crankTime` s): the starter turns it over, the rpm chugs and every stroke dims the lamps;
 *  - catch: a rev blip, a black cough and a flame pop out of the exhaust, the lamps surge back.
 * PlayerVehicle owns the physics (no drive force, turbo cut, dead-engine coast, the jolt); this class owns the
 * timeline, the engine rpm while stalled, the lamp level and the fx. Nothing here caches world positions.
 */
export class EngineStall {
  /** Seconds left (dead + crank); 0 = running. */
  left = 0;
  phase: StallPhase = 'run';
  /** Lamp / dash electrical level: 1 normal, 0 dark, > 1 surge. */
  level = 1;
  /** Engine rpm while stalled (spins down, chugs while cranking). */
  rpm = 0;
  private fxAge = 0; // s since the last strike (flare, arcs, flicker density)
  private crankAge = 0;
  private caughtAge = -1; // s since it caught (surge), -1 = none
  private cough = false; // exhaust cough pending (next frame)
  private seed = 1;
  private arcAcc = 0;
  private flashPending = false;

  constructor(private ctx: GameContext) {
    liveCtx = ctx;
  }

  get dead(): boolean {
    return this.left > 0;
  }

  /** Kill the engine for `seconds` (a running stall is extended and re-struck). Returns true when it just died. */
  start(seconds: number, rpm: number): boolean {
    const C = CONFIG.vehicle.stall;
    const s = clamp(Number.isFinite(seconds) ? seconds : 3, C.crankTime + 0.25, C.maxSeconds);
    const fresh = this.left <= 0;
    const wasCranking = this.phase === 'crank';
    if (fresh) this.rpm = Math.max(0, rpm);
    this.left = Math.max(this.left, s);
    this.phase = 'dead';
    this.fxAge = 0;
    this.caughtAge = -1;
    this.cough = false;
    this.flashPending = true;
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    // a strike during the crank kills the starter too (audio: the catch is cancelled)
    if (fresh || wasCranking) this.ctx.events.emit('vehicle.stall', { phase: 'dead', seconds: this.left });
    return fresh;
  }

  /** Crank it back to life now (stall 0 / stall off). */
  restart(): void {
    if (this.left <= 0) return;
    const C = CONFIG.vehicle.stall;
    this.left = Math.min(this.left, C.crankTime);
    if (this.phase !== 'crank') this.enterCrank();
  }

  /** Reset / respawn / explosion: running again at once, silently (the reset flow restarts the engine sound). */
  clear(): void {
    this.left = 0;
    this.phase = 'run';
    this.level = 1;
    this.caughtAge = -1;
    this.cough = false;
    this.flashPending = false;
    this.arcAcc = 0;
  }

  private enterCrank(): void {
    this.phase = 'crank';
    this.crankAge = 0;
    this.ctx.events.emit('vehicle.stall', { phase: 'crank', seconds: this.left });
  }

  /** Fixed step (game time). Returns 'run' on the step it catches (the vehicle blips the rpm). */
  step(dt: number): 'run' | null {
    if (this.left <= 0) return null;
    const C = CONFIG.vehicle.stall;
    this.left = Math.max(0, this.left - dt);
    if (this.left <= 0) {
      this.phase = 'run';
      this.caughtAge = 0;
      this.cough = true;
      this.ctx.events.emit('vehicle.stall', { phase: 'run', seconds: 0 });
      return 'run';
    }
    if (this.phase === 'dead' && this.left <= C.crankTime) this.enterCrank();
    if (this.phase === 'crank') {
      this.crankAge += dt;
      // the starter: ~6 compression strokes a second, the engine never quite fires
      this.rpm = 170 + 210 * Math.abs(Math.sin(this.crankAge * Math.PI * 6));
    } else {
      this.rpm = damp(this.rpm, 0, C.spinDown, dt);
      if (this.rpm < 40) this.rpm = 0;
    }
    return null;
  }

  /** Per frame (game dt): lamp level + fx. `obj` = the interpolated car root. Returns the lamp level. */
  frame(dt: number, obj: THREE.Object3D, visual: CarVisual, st: VehicleState): number {
    const C = CONFIG.vehicle.stall;
    if (this.left > 0) {
      this.fxAge += dt;
      this.level = this.phase === 'crank' ? this.crankLevel() : this.deadLevel();
      if (this.flashPending) {
        this.flashPending = false;
        // the short: a cold blue flash off the body
        const y = obj.position.y + visual.dims.colliderOffset.y + visual.dims.halfExtents.y;
        this.kit()?.flash?.(obj.position.x, y + 0.6, obj.position.z, 700, 9, 16, 0, 0.55, 0.75, 1);
      }
      if (this.fxAge < C.arcTime) this.arcs(dt, obj, visual, st);
    } else if (this.caughtAge >= 0) {
      if (this.cough) {
        this.cough = false;
        this.exhaustCough(obj, visual, st);
      }
      this.caughtAge += dt;
      const k = this.caughtAge / Math.max(0.05, C.surgeTime);
      this.level = k >= 1 ? 1 : lerp(C.surge, 1, k);
      if (k >= 1) this.caughtAge = -1;
    } else this.level = 1;
    return this.level;
  }

  /** Dead phase: the surge flare, then a shorted harness stuttering, dying down. */
  private deadLevel(): number {
    const C = CONFIG.vehicle.stall;
    const a = this.fxAge;
    if (a < C.flareTime) return lerp(C.flare, 1.3, a / Math.max(0.01, C.flareTime));
    const slot = Math.floor(a / Math.max(0.01, C.slot));
    const p = lerp(0.62, 0.12, clamp((a - C.flareTime) / 2.4, 0, 1));
    if (h01(slot, this.seed) < p) return 0.25 + 0.85 * h01(slot, this.seed + 7);
    return h01(slot >> 2, this.seed + 3) < 0.3 ? 0.07 : 0; // dark, a faint glow now and then
  }

  /** Crank phase: the starter drags the battery down on every stroke. */
  private crankLevel(): number {
    return 0.3 + 0.24 * (0.5 + 0.5 * Math.cos(this.crankAge * Math.PI * 12));
  }

  private kit(): FxKitLike | null {
    const k = this.ctx.fx as unknown as FxKitLike;
    return k && k.s && k.glow && typeof k.time === 'number' ? k : null;
  }

  /** Blue arcs between random points of the body shell; some of them ground through a tyre (sparks). */
  private arcs(dt: number, obj: THREE.Object3D, visual: CarVisual, st: VehicleState): void {
    const C = CONFIG.vehicle.stall;
    const fade = 1 - this.fxAge / C.arcTime;
    const q = this.ctx.quality.current.particleScale ?? 1;
    this.arcAcc += C.arcRate * fade * fade * Math.max(0.3, q) * dt;
    let n = Math.floor(this.arcAcc);
    this.arcAcc -= n;
    n = Math.min(n, 3);
    if (n <= 0) return;
    const k = this.kit();
    if (!k) return;
    const h = visual.dims.halfExtents;
    const o = visual.dims.colliderOffset;
    for (let i = 0; i < n; i++) {
      this.bodyPoint(_a, h, o).applyQuaternion(obj.quaternion).add(obj.position);
      this.bodyPoint(_b, h, o).applyQuaternion(obj.quaternion).add(obj.position);
      this.arc(k, _a, _b, st.velocity);
      if (Math.random() < 0.3) {
        const w = st.wheels[(Math.random() * st.wheels.length) | 0];
        if (w?.contact) this.ctx.fx.sparks(w.position, w.normal, 0.35);
      }
    }
  }

  /** A random point on the chassis box shell (roof, flanks, nose / tail), car-local. */
  private bodyPoint(out: THREE.Vector3, h: THREE.Vector3, o: THREE.Vector3): THREE.Vector3 {
    const r = Math.random();
    let x = (Math.random() * 2 - 1) * h.x;
    let y = (Math.random() * 1.0 - 0.4) * h.y;
    let z = (Math.random() * 2 - 1) * h.z;
    if (r < 0.4) {
      y = h.y; // the roof
      z *= 0.45;
    } else if (r < 0.8) x = x < 0 ? -h.x : h.x; // a flank
    else z = z < 0 ? -h.z : h.z; // nose / tail
    return out.set(x + o.x, y + o.y, z + o.z);
  }

  /** One jagged arc of glowing beads from a to b, riding with the car. */
  private arc(k: FxKitLike, a: THREE.Vector3, b: THREE.Vector3, vel: THREE.Vector3): void {
    const s = k.s!;
    const now = k.time!;
    const SEG = 6;
    const jag = Math.min(0.35, 0.1 + a.distanceTo(b) * 0.07);
    _p.copy(a);
    for (let i = 1; i <= SEG; i++) {
      _q.lerpVectors(a, b, i / SEG);
      if (i < SEG) {
        _q.x += (Math.random() * 2 - 1) * jag;
        _q.y += (Math.random() * 2 - 1) * jag;
        _q.z += (Math.random() * 2 - 1) * jag;
      }
      for (let j = 0; j < 2; j++) {
        const f = (j + 0.5) * 0.5;
        s.reset();
        s.x = _p.x + (_q.x - _p.x) * f;
        s.y = _p.y + (_q.y - _p.y) * f;
        s.z = _p.z + (_q.z - _p.z) * f;
        s.vx = vel.x;
        s.vy = vel.y;
        s.vz = vel.z;
        s.cell = CELL.GLOW;
        s.ramp = RAMP.SHOCK;
        s.size0 = 0.2 + Math.random() * 0.08;
        s.size1 = 0.08;
        s.life = 0.08 + Math.random() * 0.06;
        s.heat = 2.6;
        s.tint(0.6, 0.82, 1, 1);
        k.glow!.emit(s, now);
      }
      _p.copy(_q);
    }
    // crackling hot spots where it touches the paint
    for (let e = 0; e < 2; e++) {
      const at = e === 0 ? a : b;
      s.reset().pos(at);
      s.vx = vel.x;
      s.vy = vel.y;
      s.vz = vel.z;
      s.cell = CELL.STAR;
      s.ramp = RAMP.GLINT;
      s.size0 = 0.55;
      s.size1 = 0.3;
      s.life = 0.14;
      s.heat = 3;
      s.rot = Math.random() * 6.28;
      s.tint(0.7, 0.88, 1, 1);
      k.glow!.emit(s, now);
    }
  }

  /** It caught: a black cough and a flame pop out of every exhaust tip. */
  private exhaustCough(obj: THREE.Object3D, visual: CarVisual, st: VehicleState): void {
    const pts = visual.exhaustPoints;
    const k = this.kit();
    const d = visual.dims;
    const n = pts && pts.length ? pts.length : 1;
    for (let i = 0; i < n; i++) {
      if (pts && pts.length) _a.copy(pts[i]);
      else _a.set(0, d.colliderOffset.y - d.halfExtents.y * 0.6, d.colliderOffset.z - d.halfExtents.z);
      _a.applyQuaternion(obj.quaternion).add(obj.position);
      this.ctx.fx.smoke(_a, 0.5);
      if (!k) continue;
      _b.set(0, 0, -1).applyQuaternion(obj.quaternion);
      const s = k.s!;
      s.reset().pos(_a);
      s.vx = st.velocity.x + _b.x * 3;
      s.vy = st.velocity.y + _b.y * 3;
      s.vz = st.velocity.z + _b.z * 3;
      s.cell = CELL.STAR;
      s.ramp = RAMP.FLASH;
      s.size0 = 0.9;
      s.size1 = 0.35;
      s.life = 0.1;
      s.heat = 4;
      s.rot = Math.random() * 3.14;
      k.glow!.emit(s, k.time!);
    }
    if (k?.flash) k.flash(_a.x, _a.y, _a.z, 160, 16, 7, 0, 1, 0.62, 0.3);
  }
}

// ─────────────────────────────── commands / codex / god menu ───────────────────────────────
let liveCtx: GameContext | null = null;

const STALL_DOC =
  'stall [seconds|off|status] — kill the car engine like a lightning strike: no throttle, lamps and dash flicker, blue arcs, then it cranks and catches (default 3 s; off = crank now)';

function runStall(args: string[], ctx: GameContext): string {
  const v = ctx.vehicle;
  if (!v.stall) return 'error: this car cannot stall';
  const a = (args[0] ?? '').toLowerCase();
  if (a === 'status') {
    const st = v.state;
    return JSON.stringify({ stalled: +(st.stalled ?? 0).toFixed(2), lamp: +(st.lampLevel ?? 1).toFixed(2), rpm: Math.round(st.rpm) });
  }
  if (!v.active) return 'error: no car';
  if (v.state.exploded) return 'error: the car is a wreck (reset first)';
  if (a === 'off' || a === 'start' || a === '0') {
    v.stall(0);
    return 'cranking: the engine catches in ~0.5 s';
  }
  const s = a ? Number(a) : 3;
  if (!Number.isFinite(s) || s < 0) return 'error: usage: stall [seconds|off|status]';
  v.stall(s);
  return `engine stalled for ${Math.max(s, CONFIG.vehicle.stall.crankTime + 0.25).toFixed(1)} s`;
}

registerAgentCommand('stall', (args, _raw, ctx) => runStall(args, ctx), STALL_DOC, { feature: 'vehicle' });

registerAgentState('vehicle.stall', (ctx) => {
  const st = ctx.vehicle.state;
  return { stalled: +(st.stalled ?? 0).toFixed(2), lamp: +(st.lampLevel ?? 1).toFixed(2) };
});

registerGodItem({
  id: 'vehicle.stall',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Stall my engine (3 s)',
  icon: '🔌',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => liveCtx?.vehicle.stall?.(3),
  command: 'stall 3',
});

registerCodex({
  id: 'vehicle.stall',
  title: 'Engine stall',
  pitch: 'Lightning hits your car: the lamps blaze and die, blue arcs crawl over the paint, the engine coughs back to life.',
  category: 'Disasters',
  feature: 'vehicle',
  controls: {
    pc: 'Drive in a storm (or Tab → Chaos → Lightning magnet). Tab → Chaos → Stall my engine does it on demand. The gas is dead for ~3 s; brakes and steering still work.',
    pad: 'GOD → Chaos → Stall my engine (or the Lightning magnet in a storm).',
    phone: '☰ GOD → Chaos → Stall my engine (or the Lightning magnet in a storm).',
  },
  tryIt: 'car; time 21:30; weather storm; gas 7; wait 3; stall 3',
});
