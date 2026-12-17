import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../game/registry';
import type { Spawn } from '../fx/ParticlePool';
import { CELL, RAMP } from '../fx/textures';

declare module '../core/events' {
  interface GameEvents {
    /**
     * A player-car tyre just burst (src/vehicle/Tyres.ts): `wheel` 0..3 = FL FR RL RR, `position` = the hub (LOCAL),
     * `cause` = 'blast' | 'command' | 'god' | … (V05 adds 'bullet'), `flat` = how many tyres are flat now.
     */
    'vehicle.tyre': { wheel: number; position: THREE.Vector3; cause: string; flat: number };
  }
}

/** The fx particle kit (src/fx `Fx`, T8's): duck-typed, optional (0 extra draw calls: the shared GPU pools). */
interface FxKitLike {
  s?: Spawn;
  main?: { emit(s: Spawn, now: number): void };
  time?: number;
  q?: number;
  wind?: THREE.Vector3;
  gravity?: number;
  ground?(x: number, z: number): number;
}

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export const WHEEL_IDS = ['fl', 'fr', 'rl', 'rr'] as const;
/** V03: tyre slots (= PlayerVehicle MAX_WHEELS). */
const TYRE_SLOTS = 32; // T6-N15: Junkworks builds drive up to 32 raycast wheels
const ZERO = new THREE.Vector3();
const _d = new THREE.Vector3();
const _evPos = new THREE.Vector3();

let noise: AudioBuffer | null = null;
function noiseBuffer(ac: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === ac.sampleRate) return noise;
  const len = Math.floor(ac.sampleRate * 2);
  const b = ac.createBuffer(1, len, ac.sampleRate);
  const d = b.getChannelData(0);
  let seed = 90127;
  for (let i = 0; i < len; i++) {
    seed = (seed * 16807) % 2147483647;
    d[i] = (seed / 2147483647) * 2 - 1;
  }
  noise = b;
  return b;
}

/**
 * Burst tyres of the player car (T6 · first slice of V05 "Damage 2.0", asked by T8 for F01: a huge / nuke pressure
 * wave "pops its tyres and windows"). Owner: src/vehicle.
 *
 * This class owns the per-wheel state and the moment of the burst (bang + air hiss, a pale puff, black rubber shreds,
 * rim sparks, the `vehicle.tyre` event). PlayerVehicle reads `radius` / `grip` every step (Rapier wheel radius × 0.8,
 * friction × 0.4) and does the rest: the dragging rim pulls the car to that side, the carcass thumps once per turn, the
 * rim sparks on hard ground (scrape events → fx sparks + scrape audio), the wheel is drawn squashed. Reset repairs.
 * Nothing here caches world positions (floating-origin safe).
 */
export class Tyres {
  // V03: sized for the most wheels a driven vehicle has (PlayerVehicle MAX_WHEELS = 12; trucks: 2 per axle)
  /** Rapier wheel radius multiplier per wheel (1 intact). */
  readonly radius: number[] = new Array(TYRE_SLOTS).fill(1);
  /** Friction multiplier per wheel (μ and side stiffness). */
  readonly grip: number[] = new Array(TYRE_SLOTS).fill(1);
  readonly flat: boolean[] = new Array(TYRE_SLOTS).fill(false);
  /** Wheel rotation phase since the burst (one carcass thump per turn). */
  readonly phase: number[] = new Array(TYRE_SLOTS).fill(0);
  /** Seconds since each burst (the rubber shreds off: the rim sparks more). */
  readonly age: number[] = new Array(TYRE_SLOTS).fill(0);
  /** Bit i = wheel i is flat. */
  mask = 0;
  count = 0;

  constructor(private ctx: GameContext) {
    liveCtx = ctx;
  }

  reset(): void {
    for (let i = 0; i < TYRE_SLOTS; i++) {
      this.radius[i] = this.grip[i] = 1;
      this.flat[i] = false;
      this.phase[i] = this.age[i] = 0;
    }
    this.mask = this.count = 0;
  }

  /** T6 (ASK-T2 rewind): tyre `i` flat / whole again with no bang, no fx. */
  setFlat(i: number, on: boolean): void {
    if (i < 0 || i >= TYRE_SLOTS || this.flat[i] === on) return;
    const C = CONFIG.vehicle.tyreBurst;
    this.flat[i] = on;
    this.radius[i] = on ? C.radius : 1;
    this.grip[i] = on ? C.grip : 1;
    this.phase[i] = this.age[i] = 0;
    if (on) {
      this.mask |= 1 << i;
      this.count++;
    } else {
      this.mask &= ~(1 << i);
      this.count = Math.max(0, this.count - 1);
    }
  }

  tick(dt: number): void {
    if (!this.count) return;
    for (let i = 0; i < TYRE_SLOTS; i++) if (this.flat[i]) this.age[i] += dt;
  }

  /**
   * Blow tyre `i`. `hub` = the wheel centre (LOCAL world), `vel` = the car velocity, `out` = the side the tyre faces
   * (shreds fly that way), `delay` = s before the bang (two tyres of one blast wave pop a beat apart).
   * false when it is already flat.
   */
  burst(i: number, hub: THREE.Vector3, vel: THREE.Vector3, out: THREE.Vector3, cause: string, delay = 0): boolean {
    if (i < 0 || i >= TYRE_SLOTS || this.flat[i]) return false;
    const C = CONFIG.vehicle.tyreBurst;
    this.flat[i] = true;
    this.radius[i] = C.radius;
    this.grip[i] = C.grip;
    this.phase[i] = this.age[i] = 0;
    this.mask |= 1 << i;
    this.count++;
    try {
      this.fx(hub, vel, out);
    } catch {
      /* fx not ready */
    }
    this.bang(delay);
    const ev = this.ctx.events;
    ev.emit('vehicle.tyre', { wheel: i, position: _evPos.copy(hub), cause, flat: this.count });
    ev.emit('vibrate', { pattern: [35, 25, 70] });
    if (cause !== 'blast') this.ctx.cameraRig.shake(0.16, 0.22); // a blast wave already shakes the camera
    return true;
  }

  private kit(): FxKitLike | null {
    const k = this.ctx.fx as unknown as FxKitLike;
    return k && k.s && k.main && typeof k.time === 'number' ? k : null;
  }

  /** A pale puff of air and talc, black rubber shreds flung outward, a spark where the rim meets the road. */
  private fx(hub: THREE.Vector3, vel: THREE.Vector3, out: THREE.Vector3): void {
    const C = CONFIG.vehicle.tyreBurst;
    const fx = this.ctx.fx;
    fx.dust(hub, 0.55, '#d9d3c8');
    fx.smoke(hub, 0.18);
    const speed = vel.length();
    if (speed > 4) fx.sparks(_d.set(hub.x, hub.y - 0.25, hub.z), out, Math.min(1, 0.35 + speed / 40));
    const k = this.kit();
    if (!k) return;
    const s = k.s!;
    const n = Math.max(3, Math.round(C.shreds * Math.max(0.4, k.q ?? 1)));
    const floor = k.ground ? k.ground(hub.x, hub.z) + 0.03 : hub.y - 0.5;
    const wind = k.wind ?? ZERO;
    for (let j = 0; j < n; j++) {
      // outward (the tyre's side) + up, with a wide random cone
      _d.set(Math.random() * 2 - 1, Math.random() * 1.2 + 0.2, Math.random() * 2 - 1).addScaledVector(out, 1.3).normalize();
      const sp = 3 + Math.random() * 7;
      s.reset().pos(hub);
      s.vx = vel.x + _d.x * sp;
      s.vy = vel.y + _d.y * sp;
      s.vz = vel.z + _d.z * sp;
      s.air(0.35, wind, k.gravity ?? -9.81);
      s.floor = floor;
      s.life = 2.5 + Math.random() * 2.5;
      s.size0 = s.size1 = 0.07 + Math.random() * 0.13;
      s.rot = Math.random() * 6.28;
      s.spin = (Math.random() * 2 - 1) * 14;
      s.cell = Math.random() < 0.5 ? CELL.CHIP : CELL.SHARD;
      s.ramp = RAMP.SOLID;
      const sh = 0.05 + Math.random() * 0.05;
      s.tint(sh, sh, sh * 1.08, 1);
      k.main!.emit(s, k.time!);
    }
  }

  /** BANG (a noise crack + a low thump) then the air rushing out (a hiss fading over a second). sfx bus. */
  private bang(delay: number): void {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return;
    const vol = CONFIG.vehicle.tyreBurst.volume;
    const t = ac.currentTime + Math.max(0, delay);
    const buf = noiseBuffer(ac);
    // crack
    const n = ac.createBufferSource();
    n.buffer = buf;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1300 + Math.random() * 500;
    bp.Q.value = 0.55;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    n.connect(bp).connect(g).connect(dest);
    n.start(t, Math.random() * 1.5);
    n.stop(t + 0.25);
    // thump
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(115, t);
    o.frequency.exponentialRampToValueAtTime(36, t + 0.17);
    const og = ac.createGain();
    og.gain.setValueAtTime(vol * 0.9, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    o.connect(og).connect(dest);
    o.start(t);
    o.stop(t + 0.32);
    // hiss
    const h = ac.createBufferSource();
    h.buffer = buf;
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2400;
    const hg = ac.createGain();
    hg.gain.setValueAtTime(0.0001, t);
    hg.gain.linearRampToValueAtTime(vol * 0.3, t + 0.02);
    hg.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
    h.connect(hp).connect(hg).connect(dest);
    h.start(t, Math.random() * 0.8);
    h.stop(t + 1.15);
  }
}

// ─────────────────────────────── commands / codex / god menu ───────────────────────────────
let liveCtx: GameContext | null = null;

const WRECK_DOC =
  'wreck front|rear|left|right|roof [dp=100] — damage a zone of your car (door springs open at 50 dp, off at 100; hood 60/110; trunk 60/110; bumpers 40/70; ≥150 dp folds the body in) · wreck wheel fl|fr|rl|rr|all — tear a wheel off (the corner drops and sparks) · wreck door l|r [off] · wreck hood [off] · wreck trunk [off] · wreck tyre fl|fr|rl|rr|front|rear|left|right|all|random [n] — burst tyres · wreck stats — zones, panels, wheels · wreck fix — repair everything in place. Alias: tyre …';

/** Wheel indices named by `spec` (+ how many for random). V03: trucks have 2 wheels per axle (left = even). */
function wheelsFor(spec: string[], v: { state: { flatTyres?: number; wheels?: unknown[] } }): number[] | null {
  const w = spec[0] ?? 'random';
  const nW = Math.max(4, Math.min(TYRE_SLOTS, v.state.wheels?.length ?? 4));
  const all = Array.from({ length: nW }, (_, i) => i);
  const idx = WHEEL_IDS.indexOf(w as (typeof WHEEL_IDS)[number]);
  if (idx >= 0) return [idx === 2 || idx === 3 ? nW - 4 + idx : idx];
  switch (w) {
    case 'front':
      return [0, 1];
    case 'rear':
    case 'back':
      return all.slice(2);
    case 'left':
      return all.filter((i) => i % 2 === 0);
    case 'right':
      return all.filter((i) => i % 2 === 1);
    case 'all':
      return all;
    case 'random':
    case 'any': {
      const n = Math.max(1, Math.min(nW, Math.round(Number(spec[1] ?? 1)) || 1));
      const mask = v.state.flatTyres ?? 0;
      const free = all.filter((i) => !(mask & (1 << i)));
      for (let i = free.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const t = free[i];
        free[i] = free[j];
        free[j] = t;
      }
      return free.slice(0, n);
    }
  }
  return null;
}

function flatList(mask: number): string {
  const out: string[] = [];
  for (let i = 0; i < TYRE_SLOTS; i++) if (mask & (1 << i)) out.push(i < 4 ? WHEEL_IDS[i].toUpperCase() : `W${i}`);
  return out.join(' ') || 'none';
}

/** V05 Damage 2.0 sub-commands live on the player vehicle (zones, wheels, panels, leak, fire, split, stats, fix). */
interface WreckCommander {
  wreckCommand?(sub: string, rest: string[]): string | null;
}

function runWreck(args: string[], ctx: GameContext): string {
  const v = ctx.vehicle;
  let sub = args[0] ?? 'stats';
  let rest = args.slice(1);
  const v5 = (v as unknown as WreckCommander).wreckCommand?.(sub, rest);
  if (v5 != null) return v5;
  if (sub === 'tyre' || sub === 'tyres' || sub === 'tire' || sub === 'tires') sub = 'tyre';
  else if (wheelsFor([sub], { state: { flatTyres: 0 } })) {
    rest = args;
    sub = 'tyre';
  }
  if (sub === 'stats' || sub === 'status') {
    return JSON.stringify({ flatTyres: flatList(v.state.flatTyres ?? 0), exploded: v.state.exploded });
  }
  if (!v.active) return 'error: no car';
  if (sub === 'fix' || sub === 'repair' || sub === 'inflate') {
    v.repairTyres?.();
    return 'tyres re-inflated';
  }
  if (sub !== 'tyre') return `error: usage: ${WRECK_DOC}`;
  if (!v.burstTyre) return 'error: this car has no tyre model';
  if (v.state.exploded) return 'error: the car is a wreck (reset first)';
  const wheels = wheelsFor(rest.length ? rest : ['random'], v);
  if (!wheels) return 'error: which tyre? fl|fr|rl|rr|front|rear|left|right|all|random [n]';
  let n = 0;
  wheels.forEach((i, k) => {
    if (v.burstTyre!(i, 'command', k * 0.07)) n++;
  });
  return n ? `burst ${n} tyre${n > 1 ? 's' : ''}: flat now ${flatList(v.state.flatTyres ?? 0)}` : `nothing to burst (flat: ${flatList(v.state.flatTyres ?? 0)})`;
}

registerAgentCommand('wreck', (args, _raw, ctx) => runWreck(args, ctx), WRECK_DOC, { feature: 'vehicle', aliases: ['tyre'] });

registerAgentState('vehicle.tyres', (ctx) => ({ flat: flatList(ctx.vehicle.state.flatTyres ?? 0) }));

registerGodItem({
  id: 'vehicle.tyres',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Blow two of my tyres',
  icon: '💨',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    const c = liveCtx;
    if (c) runWreck(['tyre', 'random', '2'], c);
  },
  command: 'wreck tyre random 2',
});

registerCodex({
  id: 'vehicle.tyres',
  title: 'Blown tyres',
  pitch: 'A big blast wave pops the tyres facing it: BANG, rubber everywhere, the car drops onto its rims, pulls to that side and drags a fan of sparks.',
  category: 'Destruction',
  feature: 'vehicle',
  controls: {
    pc: 'Be within 250 m of a huge blast (1.5 km of a nuke) when its pressure wave arrives, or Tab → Chaos → Vehicles → Blow two of my tyres. Steer against the pull. R repairs.',
    pad: 'GOD → Chaos → Vehicles → Blow two of my tyres (or catch a big blast wave). RESET repairs.',
    phone: '☰ GOD → Chaos → Vehicles → Blow two of my tyres (or catch a big blast wave). ↺ repairs.',
  },
  tryIt: 'car; teleport highway; gas 6; wait 3; wreck tyre fl; gas 4; wait 4',
});
