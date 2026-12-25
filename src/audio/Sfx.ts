import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp } from '../core/math';
import type { GameEvents } from '../core/events';
import type { SfxBank } from './bakes';
import type { BusName, Mixer } from './Mixer';
import { Listener, TAPE, Voice, VoicePool, envelope, setSmooth, type SpatialResult, type Vec3Like } from './Voices';

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
function pick<T>(a: readonly T[]): T | undefined {
  return a.length ? a[Math.floor(Math.random() * a.length)] : undefined;
}

type NoiseColor = 'white' | 'pink' | 'brown';
type Grain = [dt: number, amp: number, tau: number];
/** F11 slice 4: what a creaking / falling structure is made of (giants, D03 collapses, D02 towers). */
export type CreakMat = 'wood' | 'stone' | 'concrete' | 'metal' | 'soft' | 'crystal' | 'bone' | 'ice';
/** F11 far-sound lowpass: 9 kHz at 0 m → 300 Hz at 8 km (exponential in distance). */
export function farCutoff(dist: number): number {
  return 9000 * Math.pow(300 / 9000, Math.min(1, Math.max(0, dist) / 8000));
}
export type VocalKind = 'whoa' | 'hey' | 'ah' | 'eek' | 'scream' | 'oof';
const SCREAMS = ['scream', 'eek', 'scream', 'whoa'] as const;
const SHOUTS = ['whoa', 'hey', 'ah', 'whoa'] as const;
const _vp = { x: 0, y: 0, z: 0 };
/** Wheel bounce times / amps (partDetached) and the vocal formant Qs / gains: constants, not per-call arrays. */
const WHEEL_T = [0, 0.38, 0.66, 0.86, 1.0];
const WHEEL_A = [1, 0.6, 0.38, 0.22, 0.12];
const VOCAL_Q = [5, 8, 10];
const VOCAL_G = [3, 1.65, 0.9];
/** F11 ships: the ring of an empty steel hull (plate-like inharmonic modes), the engine-room repeater bell, the shaft clunk. */
const HULL_R = [1, 1.59, 2.14, 2.65, 3.91];
const HULL_A = [1, 0.75, 0.55, 0.4, 0.25];
const BELL_R = [1, 2.0, 2.76, 5.4];
const BELL_A = [1, 0.45, 0.3, 0.12];
const BELL_T = [0.5, 0.35, 0.25, 0.12];
const CLUNK_R = [1, 2.41, 3.93];
const CLUNK_A = [1, 0.55, 0.3];
const CLUNK_T = [0.7, 0.45, 0.25];

const VOWELS: Record<string, [number, number, number]> = {
  a: [800, 1200, 2500],
  ae: [700, 1700, 2600],
  e: [550, 1850, 2500],
  i: [300, 2300, 3000],
  o: [500, 900, 2400],
  u: [350, 800, 2300],
};
interface VocalSpec {
  dur: number;
  v: [number, string][]; // [time fraction, vowel]
  p: [number, number][]; // [time fraction, pitch multiplier]
  breath: number;
  vib: number; // vibrato depth (fraction of f0)
  vibHz: number;
  level: number;
}
/** Short, cartoonish, non-verbal reactions (formant synthesis). */
const VOCALS: Record<VocalKind, VocalSpec> = {
  whoa: { dur: 0.42, v: [[0, 'u'], [0.3, 'o'], [0.7, 'a']], p: [[0, 1.0], [0.35, 1.35], [1, 0.95]], breath: 0.15, vib: 0.015, vibHz: 5, level: 1 },
  hey: { dur: 0.3, v: [[0, 'e'], [0.6, 'i']], p: [[0, 1.2], [0.4, 1.45], [1, 1.25]], breath: 0.5, vib: 0.01, vibHz: 6, level: 1 },
  ah: { dur: 0.24, v: [[0, 'a']], p: [[0, 1.3], [0.3, 1.5], [1, 1.15]], breath: 0.3, vib: 0.01, vibHz: 6, level: 0.9 },
  eek: { dur: 0.36, v: [[0, 'i']], p: [[0, 2.5], [0.3, 3.0], [1, 2.4]], breath: 0.1, vib: 0.03, vibHz: 7, level: 0.75 },
  scream: { dur: 0.72, v: [[0, 'a'], [0.6, 'ae']], p: [[0, 2.1], [0.25, 2.5], [0.75, 2.3], [1, 1.7]], breath: 0.15, vib: 0.04, vibHz: 6.5, level: 0.85 },
  oof: { dur: 0.2, v: [[0, 'u'], [0.5, 'o']], p: [[0, 1.1], [1, 0.78]], breath: 0.6, vib: 0, vibHz: 5, level: 0.9 },
};

/** A held, moving voice (horn, fire, alarm): spatial params re-evaluated every frame. */
export class Held {
  readonly pos = new THREE.Vector3();
  dead = false;
  constructor(
    readonly v: Voice,
    readonly ref: number,
    public base: number,
    readonly maxDist: number = CONFIG.audio.spatial.maxDistance,
  ) {}
  stop(fade = 0.3): void {
    if (this.dead) return;
    this.dead = true;
    this.v.release(this.v.out.context.currentTime, fade);
  }
}

export interface VoiceOpts {
  ref?: number;
  send?: number;
  gain?: number;
  /** Audibility limit (m). Default CONFIG.audio.spatial.maxDistance. */
  maxDist?: number;
  /** F11: never slowed by the slow-motion tape (the slow-mo whoosh / heartbeat themselves, the ear ring). */
  raw?: boolean;
}

/**
 * Procedural one-shot library. Every sound is a Voice from the pool (capped, stolen by priority, auto-freed);
 * recipes are built from a few primitives: enveloped oscillators, filtered noise from shared buffers, modal partials,
 * baked buffers and noise "grain" trains.
 */
export class Sfx {
  private sp: SpatialResult = { gain: 1, pan: 0, dist: 0, cutoff: 20000 };
  private readonly hasPanner: boolean;
  private held: Held[] = [];
  private lastImpactT = -1;
  private lastImpactS = 0;
  private lastPropT = -1;
  private lastParkedT = -1;
  private lastGlassT = -1;
  private lastAlarmT = -100;
  private lastStartleT = -1;
  private vocalEnds: number[] = [];
  /**
   * Z02: the 2nd / 3rd scream of a startle burst (each vocal builds ~14 WebAudio nodes) is created a frame or two
   * later by tick(), one per frame, keeping its start time (they start 50–200 ms apart anyway). Ring of 8.
   */
  private readonly vq = Array.from({ length: 8 }, () => ({ x: 0, y: 0, z: 0, kind: 'ah' as VocalKind, at: 0, gain: 1 }));
  private vqHead = 0;
  private vqN = 0;
  private hornCurve: Float32Array<ArrayBuffer>;
  readonly counts: Record<string, number> = {};

  constructor(
    private ac: AudioContext,
    private mixer: Mixer,
    readonly pool: VoicePool,
    private listener: Listener,
    private bank: SfxBank,
  ) {
    this.hasPanner = typeof ac.createStereoPanner === 'function';
    const c = new Float32Array(1024);
    for (let i = 0; i < c.length; i++) {
      const x = (i / (c.length - 1)) * 2 - 1;
      c[i] = Math.tanh(3 * x) / Math.tanh(3);
    }
    this.hornCurve = c;
  }

  get now(): number {
    return this.ac.currentTime;
  }

  private count(k: string): void {
    this.counts[k] = (this.counts[k] ?? 0) + 1;
  }

  // ─────────────────────────────── voice plumbing ───────────────────────────────
  /** Voice routed to a bus, spatialized at `pos` (centred if null). Null when inaudible or refused by the cap. */
  voice(bus: BusName, prio: number, pos: Vec3Like | null, o: VoiceOpts = {}, forceSpatialNodes = false): Voice | null {
    TAPE.cur = (bus === 'ui' || o.raw ? 1 : TAPE.rate) * TAPE.shift;
    let gain = o.gain ?? 1;
    let pan = 0;
    let cutoff = 20000;
    if (pos) {
      this.listener.calc(pos, this.sp, o.ref, o.maxDist);
      gain *= this.sp.gain;
      pan = this.sp.pan;
      cutoff = this.sp.cutoff;
    }
    if (gain < 0.002 && !forceSpatialNodes) return null;
    const v = this.pool.create(prio);
    if (!v) return null;
    const ac = this.ac;
    v.out.gain.value = gain;
    let node: AudioNode = v.out;
    if (pos && (cutoff < 16000 || forceSpatialNodes)) {
      const f = v.add(ac.createBiquadFilter());
      f.type = 'lowpass';
      f.Q.value = 0.5;
      f.frequency.value = cutoff;
      node.connect(f);
      node = f;
      v.air = f;
    }
    if (pos && this.hasPanner) {
      const p = v.add(ac.createStereoPanner());
      p.pan.value = pan;
      node.connect(p);
      node = p;
      v.panner = p;
    }
    const b = this.mixer.buses[bus];
    node.connect(b.input);
    if (o.send && b.send) {
      const s = v.add(ac.createGain());
      s.gain.value = o.send;
      node.connect(s);
      s.connect(b.send);
    }
    return v;
  }

  /** Held voice that follows a position each frame. */
  holdVoice(bus: BusName, prio: number, pos: Vec3Like, o: VoiceOpts = {}): Held | null {
    const v = this.voice(bus, prio, pos, o, true);
    if (!v) return null;
    const h = new Held(v, o.ref ?? CONFIG.audio.spatial.refDistance, o.gain ?? 1, o.maxDist);
    h.pos.set(pos.x, pos.y, pos.z);
    this.held.push(h);
    return h;
  }

  updateHeld(): void {
    const ac = this.ac;
    for (let i = this.held.length - 1; i >= 0; i--) {
      const h = this.held[i];
      if (h.dead || h.v.freed || h.v.stolen) {
        h.dead = true;
        this.held.splice(i, 1);
        continue;
      }
      this.listener.calc(h.pos, this.sp, h.ref, h.maxDist);
      setSmooth(ac, h.v.out.gain, this.sp.gain * h.base, 0.05, 1e-3);
      if (h.v.panner) setSmooth(ac, h.v.panner.pan, this.sp.pan, 0.05, 1e-3);
      if (h.v.air) setSmooth(ac, h.v.air.frequency, this.sp.cutoff, 0.1, 1e-2);
    }
  }

  /** Floating origin: cached held positions move with the world. */
  shiftHeld(dx: number, dz: number): void {
    for (const h of this.held) {
      h.pos.x -= dx;
      h.pos.z -= dz;
    }
    this.shiftVocals(dx, dz);
  }

  // ─────────────────────────────── primitives ───────────────────────────────
  private osc(v: Voice, d: AudioNode, t: number, type: OscillatorType, f0: number, f1: number, glide: number, amp: number, attack: number, tau: number, hold = 0): OscillatorNode {
    const ac = this.ac;
    const r = TAPE.cur;
    if (r !== 1) {
      f0 *= r;
      f1 *= r;
      glide /= r;
    }
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + Math.max(0.005, glide));
    const g = v.add(ac.createGain());
    const end = envelope(g.gain, t, amp, attack, hold, tau);
    o.connect(g);
    g.connect(d);
    v.src(o, t, end + 0.01);
    return o;
  }

  private thump(v: Voice, d: AudioNode, t: number, amp: number, f0 = 80, f1 = 40, tau = 0.1): void {
    this.osc(v, d, t, 'sine', f0, f1, tau * 1.3, amp, 0.002, tau);
  }

  private noise(v: Voice, d: AudioNode, t: number, color: NoiseColor, ftype: BiquadFilterType | null, f0: number, f1: number, q: number, amp: number, attack: number, tau: number, hold = 0, rate = 1): void {
    const buf = this.bank[color];
    if (!buf) return;
    const ac = this.ac;
    const r = TAPE.cur;
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate * r;
    let n: AudioNode = s;
    if (ftype) {
      const f = v.add(ac.createBiquadFilter());
      f.type = ftype;
      f.Q.value = q;
      f.frequency.setValueAtTime(f0 * r, t);
      if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(Math.max(10, f1 * r), t + (attack + hold + tau * 3) / r);
      n.connect(f);
      n = f;
    }
    const g = v.add(ac.createGain());
    const end = envelope(g.gain, t, amp, attack, hold, tau);
    n.connect(g);
    g.connect(d);
    v.src(s, t, end + 0.01, Math.random() * Math.max(0, buf.duration - 1));
  }

  /** Train of noise bursts on ONE source (rattles, bounces, flutter). */
  private grains(v: Voice, d: AudioNode, t: number, color: NoiseColor, ftype: BiquadFilterType, f: number, q: number, grains: Grain[]): void {
    const buf = this.bank[color];
    if (!buf || !grains.length) return;
    const ac = this.ac;
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    const r = TAPE.cur;
    s.playbackRate.value = r;
    const fl = v.add(ac.createBiquadFilter());
    fl.type = ftype;
    fl.frequency.value = f * r;
    fl.Q.value = q;
    const g = v.add(ac.createGain());
    g.gain.setValueAtTime(0, t);
    let end = t;
    for (const [dt, a, tau] of grains) {
      const tt = t + dt / r;
      g.gain.setTargetAtTime(a, tt, 0.0015 / r);
      g.gain.setTargetAtTime(0, tt + 0.006 / r, tau / r);
      end = Math.max(end, tt + (0.006 + tau * 7) / r);
    }
    s.connect(fl);
    fl.connect(g);
    g.connect(d);
    v.src(s, t, end + 0.01, Math.random() * Math.max(0, buf.duration - 1));
  }

  /** Modal ring: inharmonic sine partials. */
  private partials(v: Voice, d: AudioNode, t: number, f0: number, ratios: number[], amps: number[], taus: number[], amp: number): void {
    for (let k = 0; k < ratios.length; k++) {
      const f = f0 * ratios[k];
      if (f > 16000) continue;
      this.osc(v, d, t, 'sine', f, f, 0, amp * amps[k], 0.0008, taus[k]);
    }
  }

  private play(v: Voice, d: AudioNode, t: number, buf: AudioBuffer | null | undefined, rate: number, amp: number, lpHz = 0): boolean {
    if (!buf) return false;
    const ac = this.ac;
    if (TAPE.cur !== 1) {
      rate *= TAPE.cur;
      if (lpHz > 0) lpHz *= TAPE.cur;
    }
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.playbackRate.value = rate;
    let n: AudioNode = s;
    if (lpHz > 0 && lpHz < 16000) {
      const f = v.add(ac.createBiquadFilter());
      f.type = 'lowpass';
      f.frequency.value = lpHz;
      f.Q.value = 0.5;
      n.connect(f);
      n = f;
    }
    const g = v.add(ac.createGain());
    g.gain.value = amp;
    n.connect(g);
    g.connect(d);
    v.src(s, t, t + buf.duration / rate + 0.02);
    return true;
  }

  // ─────────────────────────────── materials ───────────────────────────────
  private metal(v: Voice, d: AudioNode, t: number, s: number, amp: number, f0 = rnd(240, 540) - s * 90): void {
    this.thump(v, d, t, amp * 0.85, 95, 45, 0.06 + 0.08 * s);
    const k = 0.5 + s;
    this.partials(v, d, t, f0, [1, 2.41, 3.93, 5.62], [1, 0.6, 0.4, 0.25], [0.32 * k, 0.2 * k, 0.13 * k, 0.08 * k], amp * 0.16);
    this.noise(v, d, t, 'white', 'bandpass', 2600, 1800, 0.9, amp * 0.5, 0.001, 0.03 + 0.06 * s);
  }

  private plastic(v: Voice, d: AudioNode, t: number, s: number, amp: number): void {
    this.noise(v, d, t, 'white', 'bandpass', 1300, 1000, 1.6, amp * 0.95, 0.001, 0.035 + 0.03 * s);
    this.osc(v, d, t, 'triangle', 240, 150, 0.06, amp * 0.5, 0.002, 0.045);
    this.noise(v, d, t, 'white', 'highpass', 3500, 3500, 0.7, amp * 0.35, 0.0005, 0.01);
  }

  private wood(v: Voice, d: AudioNode, t: number, s: number, amp: number): void {
    this.noise(v, d, t, 'white', 'bandpass', 430, 430, 9, amp * 2.4, 0.001, 0.09 + 0.05 * s);
    this.noise(v, d, t, 'white', 'bandpass', 1150, 1150, 7, amp * 1.1, 0.001, 0.06);
    this.thump(v, d, t, amp * 0.5, 130, 75, 0.05);
  }

  private concrete(v: Voice, d: AudioNode, t: number, s: number, amp: number): void {
    this.thump(v, d, t, amp, 75, 38, 0.1 + 0.1 * s);
    this.noise(v, d, t, 'brown', 'lowpass', 700, 300, 0.7, amp * 0.9, 0.002, 0.08 + 0.05 * s);
    this.noise(v, d, t, 'white', 'bandpass', 1800, 1400, 0.7, amp * 0.3, 0.001, 0.035);
  }

  private foliage(v: Voice, d: AudioNode, t: number, amp: number): void {
    const g: Grain[] = [];
    let tt = 0;
    for (let k = 0; k < 6; k++) {
      g.push([tt, amp * 0.5 * (1 - k * 0.12), rnd(0.03, 0.07)]);
      tt += rnd(0.03, 0.08);
    }
    this.grains(v, d, t, 'white', 'bandpass', rnd(2600, 3800), 0.7, g);
    this.thump(v, d, t, amp * 0.35, 100, 60, 0.05);
  }

  private flesh(v: Voice, d: AudioNode, t: number, amp: number): void {
    this.thump(v, d, t, amp * 0.9, 120, 65, 0.07);
    this.noise(v, d, t, 'brown', 'lowpass', 800, 400, 0.7, amp * 0.7, 0.002, 0.05);
  }

  private soft(v: Voice, d: AudioNode, t: number, amp: number, hiss: number): void {
    this.thump(v, d, t, amp * 0.6, 85, 50, 0.07);
    this.noise(v, d, t, 'pink', 'lowpass', 900, 500, 0.7, amp * 0.6, 0.003, 0.09);
    this.noise(v, d, t, 'white', 'highpass', hiss, hiss, 0.7, amp * 0.25, 0.01, 0.15);
  }

  private water(v: Voice, d: AudioNode, t: number, s: number, amp: number): void {
    this.noise(v, d, t, 'pink', 'bandpass', 900, 320, 0.9, amp * 1.1, 0.004, 0.22 + 0.15 * s);
    this.noise(v, d, t, 'white', 'highpass', 3000, 2000, 0.7, amp * 0.4, 0.01, 0.2);
  }

  private glassHit(v: Voice, d: AudioNode, t: number, s: number, amp: number): void {
    if (s > 0.35 && this.play(v, d, t, pick(this.bank.glass), rnd(0.9, 1.15), amp * 0.9)) return;
    this.partials(v, d, t, rnd(3000, 5500), [1, 1.48, 2.1], [1, 0.6, 0.35], [0.05, 0.035, 0.02], amp * 0.35);
    this.noise(v, d, t, 'white', 'highpass', 4000, 4000, 0.7, amp * 0.3, 0.0005, 0.015);
  }

  // ─────────────────────────────── game events ───────────────────────────────
  impact(e: GameEvents['impact']): void {
    const C = CONFIG.audio.impacts;
    const s = clamp(Number.isFinite(e.strength) ? e.strength : 0, 0, 1);
    if (s < C.minStrength) return;
    const now = this.now;
    if (now - this.lastImpactT < C.cooldownMs / 1000 && s < this.lastImpactS * 1.5) return;
    this.lastImpactT = now;
    this.lastImpactS = s;
    const amp = C.level * (0.12 + 0.88 * Math.pow(s, 0.85));
    const v = this.voice('sfx', 3 + s * 5, e.position, { send: 0.08 + s * 0.22 });
    if (!v) return;
    this.count('impact');
    const t = now + 0.004;
    const d = v.out;
    const m = e.material;
    switch (m) {
      case 'metal':
        this.metal(v, d, t, s, amp);
        break;
      case 'glass':
        this.glassHit(v, d, t, s, amp);
        this.thump(v, d, t, amp * 0.5, 90, 50, 0.06);
        break;
      case 'plastic':
        this.plastic(v, d, t, s, amp);
        break;
      case 'wood':
        this.wood(v, d, t, s, amp);
        break;
      case 'foliage':
        this.foliage(v, d, t, amp);
        break;
      case 'flesh':
        this.flesh(v, d, t, amp);
        break;
      case 'sand':
        this.soft(v, d, t, amp, 2800);
        break;
      case 'grass':
        this.soft(v, d, t, amp, 1800);
        break;
      case 'water':
        this.water(v, d, t, s, amp);
        break;
      default:
        this.concrete(v, d, t, s, amp);
    }
    // our own body crumpling on hard hits
    if (s > C.crunchFrom && m !== 'foliage' && m !== 'flesh' && m !== 'water' && m !== 'sand' && m !== 'grass') {
      this.play(v, d, t, pick(this.bank.crunch), rnd(0.85, 1.15) - s * 0.12, amp * Math.min(1, (s - C.crunchFrom) * 1.8 + 0.25), 2500 + s * 11000);
    }
  }

  propHit(e: GameEvents['propHit']): void {
    const C = CONFIG.audio.impacts;
    const now = this.now;
    if (now - this.lastPropT < 0.035) return;
    this.lastPropT = now;
    const s = clamp(e.speed / 14, 0.1, 1);
    const amp = C.propLevel * (0.25 + 0.75 * s);
    const v = this.voice('sfx', 4, e.position, { send: 0.12 });
    if (!v) return;
    this.count('prop');
    const t = now + 0.003;
    const d = v.out;
    switch (e.kind) {
      case 'cone':
        this.osc(v, d, t, 'sine', 330, 210, 0.07, amp * 0.8, 0.002, 0.07);
        this.noise(v, d, t, 'white', 'bandpass', 900, 700, 3, amp * 0.9, 0.001, 0.05);
        this.grains(v, d, t + 0.16, 'white', 'bandpass', 850, 2.5, [[0, amp * 0.4, 0.03], [0.14, amp * 0.22, 0.025], [0.24, amp * 0.1, 0.02]]);
        break;
      case 'bin':
        this.thump(v, d, t, amp * 0.7, 110, 60, 0.08);
        this.partials(v, d, t, rnd(170, 210), [1, 1.73, 2.9, 4.2], [1, 0.7, 0.5, 0.3], [0.25, 0.18, 0.12, 0.08], amp * 0.3);
        this.grains(v, d, t + 0.05, 'white', 'bandpass', 2200, 1.5, [[0, amp * 0.3, 0.02], [0.07, amp * 0.25, 0.02], [0.15, amp * 0.2, 0.02], [0.26, amp * 0.12, 0.02], [0.4, amp * 0.06, 0.02]]);
        break;
      case 'barrier':
        this.plastic(v, d, t, s, amp);
        this.wood(v, d, t + 0.01, s, amp * 0.6);
        this.grains(v, d, t + 0.2, 'white', 'bandpass', 1400, 2, [[0, amp * 0.3, 0.03], [0.17, amp * 0.15, 0.03]]);
        break;
      case 'bench':
        this.thump(v, d, t, amp, 65, 38, 0.12);
        this.wood(v, d, t, s, amp * 0.8);
        this.partials(v, d, t, rnd(500, 700), [1, 2.7, 4.4], [1, 0.5, 0.3], [0.2, 0.12, 0.08], amp * 0.15);
        break;
      case 'hydrant':
        this.thump(v, d, t, amp, 80, 45, 0.1);
        this.partials(v, d, t, rnd(140, 170), [1, 2.7, 5.1], [1, 0.5, 0.3], [0.3, 0.2, 0.1], amp * 0.3);
        break;
      case 'sign':
        this.partials(v, d, t, rnd(200, 260), [1, 1.58, 2.24, 3.1], [1, 0.8, 0.5, 0.3], [0.6, 0.45, 0.3, 0.2], amp * 0.25);
        this.noise(v, d, t, 'white', 'bandpass', 2000, 1500, 1, amp * 0.3, 0.001, 0.02);
        break;
      case 'streetlight':
      case 'trafficLight':
        this.partials(v, d, t, rnd(100, 125), [1, 2.76, 5.4, 8.9], [1, 0.6, 0.35, 0.2], [0.9, 0.5, 0.3, 0.15], amp * 0.35);
        this.thump(v, d, t, amp * 0.6, 80, 45, 0.1);
        break;
      case 'palm':
      case 'tree':
        this.foliage(v, d, t, amp);
        this.wood(v, d, t, s, amp * 0.5);
        break;
      case 'busStop':
        this.metal(v, d, t, s, amp * 0.7);
        this.glassHit(v, d, t, s, amp * 0.6);
        break;
      default:
        this.plastic(v, d, t, s, amp);
    }
  }

  parkedCarHit(e: GameEvents['parkedCarHit']): void {
    const C = CONFIG.audio.impacts;
    const now = this.now;
    if (now - this.lastParkedT < 0.08) return;
    this.lastParkedT = now;
    const s = clamp(e.speed / 12, 0.08, 1);
    const amp = C.parkedLevel * (0.2 + 0.8 * s);
    const v = this.voice('sfx', 6, e.position, { send: 0.15 + s * 0.15 });
    if (v) {
      this.count('parked');
      const t = now + 0.003;
      const d = v.out;
      this.thump(v, d, t, amp, 85, 40, 0.1 + 0.08 * s);
      if (s > 0.2) this.play(v, d, t, pick(this.bank.crunch), rnd(0.8, 1.05), amp * (0.4 + 0.6 * s), 2000 + 10000 * s);
      const k = 0.5 + s;
      this.partials(v, d, t, rnd(150, 260), [1, 2.2, 3.4, 4.9], [1, 0.6, 0.35, 0.2], [0.4 * k, 0.25 * k, 0.15 * k, 0.1 * k], amp * 0.12);
      this.noise(v, d, t, 'white', 'bandpass', 2400, 1600, 0.8, amp * 0.4, 0.001, 0.04);
    }
    if (e.speed >= C.alarmMinSpeed && now - this.lastAlarmT > C.alarmCooldown && Math.random() < C.alarmChance) this.alarm(e.position);
  }

  glassBreak(e: GameEvents['glassBreak']): void {
    const C = CONFIG.audio.impacts;
    const now = this.now;
    if (now - this.lastGlassT < 0.06) return;
    this.lastGlassT = now;
    const v = this.voice('sfx', 6, e.position, { send: 0.15 });
    if (!v) return;
    this.count('glass');
    const t = now + 0.003;
    const d = v.out;
    if (e.shattered) {
      if (!this.play(v, d, t, pick(this.bank.glass), rnd(0.9, 1.12), C.glassLevel)) this.glassHit(v, d, t, 0.2, C.glassLevel);
    } else {
      this.noise(v, d, t, 'white', 'highpass', 2500, 2500, 0.7, C.glassLevel * 0.5, 0.0003, 0.012);
      this.partials(v, d, t + 0.01, rnd(3500, 6000), [1, 1.37, 1.93], [1, 0.6, 0.4], [0.04, 0.03, 0.02], C.glassLevel * 0.3);
    }
  }

  partDetached(e: GameEvents['partDetached']): void {
    const amp = CONFIG.audio.impacts.partLevel;
    const v = this.voice('sfx', 5, e.position, { send: 0.15 });
    if (!v) return;
    this.count('part');
    const t = this.now + 0.003;
    const d = v.out;
    const p = (e.part || '').toLowerCase();
    if (p.includes('wheel') || p.includes('tyre') || p.includes('tire')) {
      for (let k = 0; k < WHEEL_T.length; k++) this.thump(v, d, t + WHEEL_T[k], amp * WHEEL_A[k], 140, 80, 0.06);
      this.partials(v, d, t, rnd(600, 900), [1, 2.4, 3.9], [1, 0.6, 0.3], [0.15, 0.1, 0.06], amp * 0.15);
    } else if (/bumper|spoiler|splitter|skirt|mirror|light|scoop/.test(p)) {
      this.plastic(v, d, t, 0.6, amp);
      this.grains(v, d, t + 0.22, 'white', 'bandpass', 1300, 1.6, [[0, amp * 0.45, 0.03], [0.16, amp * 0.25, 0.025], [0.27, amp * 0.12, 0.02]]);
    } else {
      this.partials(v, d, t, rnd(150, 240), [1, 1.5, 2.3, 3.4], [1, 0.7, 0.5, 0.3], [0.45, 0.35, 0.25, 0.15], amp * 0.22);
      this.noise(v, d, t, 'white', 'bandpass', 1800, 1200, 0.9, amp * 0.5, 0.001, 0.06);
      this.thump(v, d, t, amp * 0.6, 100, 55, 0.08);
      this.grains(v, d, t + 0.3, 'white', 'bandpass', 1500, 1.2, [[0, amp * 0.35, 0.05], [0.2, amp * 0.15, 0.04]]);
    }
  }

  /** Original car-alarm pattern: two-tone → sweeps → pulses. ref / maxDist: far alarms (traffic pileups). */
  alarm(pos: Vec3Like, ref = 10, maxDist?: number): void {
    if (this.noAlarms) {
      // Z13: a film take without --alarms: an audible car alarm is counted (and its cooldown runs, as when it plays)
      // but never voiced: no voice, no nodes, nothing in the mix
      this.listener.calc(pos, this.sp, ref, maxDist);
      if (this.sp.gain < 0.002) return;
      this.lastAlarmT = this.now;
      this.count('alarmLeftOut');
      return;
    }
    const C = CONFIG.audio.impacts;
    const v = this.voice('sfx', 4, pos, { send: 0.2, ref, maxDist });
    if (!v) return;
    this.lastAlarmT = this.now;
    this.count('alarm');
    const ac = this.ac;
    const t = this.now + 0.15;
    const dur = C.alarmSeconds;
    const L = C.alarmLevel;
    const o = ac.createOscillator();
    o.type = 'square';
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 0.9;
    const g = v.add(ac.createGain());
    const f = o.frequency;
    let tt = t;
    for (let i = 0; tt < t + dur * 0.4; i++, tt += 0.25) f.setValueAtTime(i % 2 ? 980 : 680, tt);
    for (; tt < t + dur * 0.7; tt += 0.18) {
      f.setValueAtTime(600, tt);
      f.linearRampToValueAtTime(1400, tt + 0.17);
    }
    f.setValueAtTime(1100, tt);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(L, t + 0.02);
    g.gain.setValueAtTime(L, tt);
    for (; tt < t + dur; tt += 0.125) {
      g.gain.setTargetAtTime(L, tt, 0.004);
      g.gain.setTargetAtTime(0, tt + 0.0625, 0.004);
    }
    g.gain.setTargetAtTime(0, t + dur, 0.01);
    o.connect(bp);
    bp.connect(g);
    g.connect(v.out);
    v.src(o, t, t + dur + 0.08);
  }

  explosion(pos: Vec3Like, force: number): void {
    const E = CONFIG.audio.explosion;
    const t = this.now + 0.008;
    const f = clamp(Number.isFinite(force) ? force : 1, 0.3, 2);
    const v = this.voice('sfx', 10, pos, { send: E.reverbSend, ref: 30 });
    if (v) {
      this.count('explosion');
      if (!this.play(v, v.out, t, pick(this.bank.boom), rnd(0.86, 1.0), E.boomLevel * (0.75 + 0.25 * f))) {
        this.thump(v, v.out, t, E.boomLevel, 110, 30, 0.5);
        this.noise(v, v.out, t, 'brown', 'lowpass', 2500, 150, 0.7, E.boomLevel, 0.003, 0.6);
      }
      this.osc(v, v.out, t, 'sine', 62, 32, 0.5, 0.5 * E.boomLevel, 0.003, 0.35);
    }
    const dv = this.voice('sfx', 7, pos, { send: 0.3, ref: 20 });
    if (dv) this.play(dv, dv.out, t + 0.14, pick(this.bank.debris), rnd(0.94, 1.08), E.debrisLevel);
  }

  startFire(pos: Vec3Like, level = CONFIG.audio.explosion.fireLevel, ref = 9, maxDist?: number): Held | null {
    const E = CONFIG.audio.explosion;
    const fire = this.bank.fire;
    if (!fire) return null;
    const h = this.holdVoice('sfx', 9, pos, { send: 0.1, ref, maxDist });
    if (!h) return null;
    this.count('fire');
    const ac = this.ac;
    const v = h.v;
    const t = this.now;
    const s = ac.createBufferSource();
    s.buffer = fire;
    s.loop = true;
    const g = v.add(ac.createGain());
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + E.fireFadeIn);
    s.connect(g);
    g.connect(v.out);
    v.src(s, t, t + 3600, Math.random() * fire.duration);
    v.end = t + 3600;
    return h;
  }

  /** Two-tone car horn (held). Frequencies per model. */
  horn(pos: Vec3Like, freqs: readonly number[]): Held | null {
    const h = this.holdVoice('sfx', 8, pos, { send: 0.14, gain: 1 });
    if (!h) return null;
    this.count('horn');
    const ac = this.ac;
    const v = h.v;
    const t = this.now + 0.003;
    const L = CONFIG.audio.horn.level;
    const shaper = v.add(ac.createWaveShaper());
    shaper.curve = this.hornCurve;
    const pre = v.add(ac.createGain());
    pre.gain.value = 0.55;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 0.6;
    const pk = v.add(ac.createBiquadFilter());
    pk.type = 'peaking';
    pk.frequency.value = 2400;
    pk.gain.value = 5;
    pk.Q.value = 1;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 4200;
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(L, t + 0.012);
    for (let i = 0; i < 2; i++) {
      const f = freqs[i] ?? 400 * (i ? 1.25 : 1);
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.detune.value = i ? 4 : -3;
      o.frequency.setValueAtTime(f * 0.94, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.04);
      o.connect(pre);
      v.src(o, t, t + 600);
    }
    pre.connect(shaper);
    shaper.connect(bp);
    bp.connect(pk);
    pk.connect(lp);
    lp.connect(env);
    env.connect(v.out);
    v.end = t + 600;
    return h;
  }

  /** Z13: film sound leaves people's vocals (screams, oofs) out unless the recorder asks for them. */
  noVocals = false;
  /** Z13: film sound leaves car alarms (every alarm() call) out unless the recorder asks for them (--alarms). */
  noAlarms = false;

  // T2 hook (FR-0034): a film take's event cues: the ignition WHOOMPH of a `fire_start`, the metal TEAR of a
  // `part_torn_off`. Both start on the event's own frame with their sharpest rise first (no suck-in, no travel delay)
  // and carry to the film camera (ref 45 m). `size` = the event's size (m); level 0..1 = how alone it is (a pile-up
  // lights ten fires a second: those get the body only, quieter, short and at a low priority: ≤ 0.5 s of a voice each,
  // never stealing a boom's).
  filmCue(kind: 'ignite' | 'tear', pos: Vec3Like, size: number, level: number): boolean {
    const m = clamp(level, 0.12, 1);
    const light = m < 0.6;
    const v = this.voice('sfx', light ? 5 : 9, pos, { send: light ? 0.15 : 0.3, ref: 45, maxDist: 2500 });
    if (!v) return false;
    this.count(kind === 'ignite' ? 'filmIgnite' : 'filmTear');
    const t = this.now + 0.003;
    const d = this.farLp(v, this.sp.dist);
    if (kind === 'ignite') {
      const k = clamp((size - 2) / 6, 0, 1);
      const a = (0.75 + 0.25 * k) * m;
      // the flame front: a dark rush that opens bright and falls, on a sub thump; then the flames' hiss
      this.noise(v, d, t, 'brown', 'lowpass', 1500 + 500 * k, 150, 0.7, a, 0.005, light ? 0.07 : 0.12 + 0.08 * k, light ? 0 : 0.02);
      this.thump(v, d, t, a * 0.7, 96, 36, light ? 0.06 : 0.12 + 0.06 * k);
      if (!light) this.noise(v, d, t + 0.012, 'white', 'highpass', 2400, 1600, 0.5, a * 0.13, 0.01, 0.12 + 0.1 * k);
    } else {
      const k = clamp((size - 1) / 4, 0, 1);
      const a = (0.7 + 0.3 * k) * m;
      // the crack of the mounts, the sheet ringing as it rips (stutter), a body thud
      this.noise(v, d, t, 'white', 'bandpass', 3000 - 600 * k, 1100, 2.2, a, 0.001, light ? 0.04 : 0.045 + 0.03 * k);
      this.thump(v, d, t, a * 0.55, 120 - 30 * k, 58, light ? 0.05 : 0.06 + 0.04 * k);
      if (!light) {
        this.partials(v, d, t, rnd(430, 620) * (1 - 0.3 * k), [1, 1.47, 2.09, 2.56, 3.9], [1, 0.7, 0.55, 0.4, 0.25], [0.2, 0.14, 0.11, 0.08, 0.05], a * 0.2);
        this.grains(v, d, t + 0.03, 'white', 'bandpass', 2600, 3.2, [[0, a * 0.5, 0.016], [0.045, a * 0.42, 0.014], [0.085, a * 0.34, 0.014], [0.14, a * 0.24, 0.02], [0.2, a * 0.14, 0.03]]);
      }
    }
    return true;
  }

  vocal(pos: Vec3Like, kind: VocalKind, delay = 0, gainMul = 1): void {
    if (this.noVocals) return;
    const N = CONFIG.audio.npc;
    const now = this.now;
    let active = 0;
    for (let i = this.vocalEnds.length - 1; i >= 0; i--) {
      if (this.vocalEnds[i] < now) this.vocalEnds.splice(i, 1);
      else active++;
    }
    if (active >= N.maxConcurrent) return;
    const spec = VOCALS[kind];
    const level = (kind === 'scream' || kind === 'eek' ? N.screamLevel : N.level) * spec.level * gainMul;
    const v = this.voice('sfx', 5, pos, { send: 0.16, ref: 6 });
    if (!v) return;
    this.count('vocal');
    const ac = this.ac;
    const female = Math.random() < 0.5;
    const f0 = female ? rnd(195, 255) : rnd(110, 150);
    const fs = female ? 1.16 : 1;
    const t = now + 0.01 + delay;
    const dur = spec.dur * rnd(0.9, 1.15);
    const src = ac.createOscillator();
    src.type = 'sawtooth';
    src.frequency.setValueAtTime(f0 * spec.p[0][1], t);
    for (let i = 1; i < spec.p.length; i++) src.frequency.linearRampToValueAtTime(f0 * spec.p[i][1], t + spec.p[i][0] * dur);
    if (spec.vib > 0) {
      const lfo = ac.createOscillator();
      lfo.frequency.value = spec.vibHz * rnd(0.9, 1.1);
      const lg = v.add(ac.createGain());
      lg.gain.value = f0 * spec.p[0][1] * spec.vib;
      lfo.connect(lg);
      lg.connect(src.frequency);
      v.src(lfo, t, t + dur + 0.05);
    }
    const sum = v.add(ac.createGain());
    const Q = VOCAL_Q, G = VOCAL_G;
    for (let k = 0; k < 3; k++) {
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = Q[k];
      const v0 = VOWELS[spec.v[0][1]];
      bp.frequency.setValueAtTime(v0[k] * fs, t);
      for (let i = 1; i < spec.v.length; i++) bp.frequency.linearRampToValueAtTime(VOWELS[spec.v[i][1]][k] * fs, t + spec.v[i][0] * dur);
      const g = v.add(ac.createGain());
      g.gain.value = G[k];
      src.connect(bp);
      bp.connect(g);
      g.connect(sum);
    }
    const env = v.add(ac.createGain());
    const rel = Math.min(0.12, dur * 0.4);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(level, t + 0.03);
    env.gain.linearRampToValueAtTime(level * 0.85, t + dur - rel);
    env.gain.linearRampToValueAtTime(0, t + dur);
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 3800;
    sum.connect(env);
    env.connect(lp);
    lp.connect(v.out);
    this.noise(v, v.out, t, 'white', 'bandpass', 1600 * fs, 1200 * fs, 1, level * spec.breath, 0.005, kind === 'oof' ? 0.07 : 0.035);
    v.src(src, t, t + dur + 0.05);
    this.vocalEnds.push(t + dur);
  }

  /**
   * T8-N05-b · a giggle: n aspirated "hee-hee-ha" syllables (falling pitch, formants sliding i → a), positional. Shares
   * the vocal cap with the screams (+1), so a powder cloud never drowns the mix.
   */
  giggle(pos: Vec3Like, n = 5, delay = 0, gainMul = 1): void {
    const N = CONFIG.audio.npc;
    const now = this.now;
    let active = 0;
    for (let i = this.vocalEnds.length - 1; i >= 0; i--) {
      if (this.vocalEnds[i] < now) this.vocalEnds.splice(i, 1);
      else active++;
    }
    if (active >= N.maxConcurrent + 1) return;
    const v = this.voice('sfx', 4, pos, { send: 0.18, ref: 7 });
    if (!v) return;
    this.count('giggle');
    const ac = this.ac;
    const female = Math.random() < 0.6;
    const f0 = female ? rnd(270, 350) : rnd(150, 205);
    const fs = female ? 1.18 : 1;
    const syl = rnd(0.1, 0.14);
    n = Math.max(2, Math.min(9, Math.round(n)));
    const t = now + 0.01 + delay;
    const dur = n * syl + 0.08;
    const level = N.level * 0.85 * gainMul;
    const src = ac.createOscillator();
    src.type = 'sawtooth';
    src.frequency.setValueAtTime(f0 * 1.3, t);
    for (let k = 0; k < n; k++) {
      const tk = t + k * syl;
      const p = f0 * (1.28 - (0.34 * k) / n);
      src.frequency.setValueAtTime(p * 1.08, tk);
      src.frequency.exponentialRampToValueAtTime(p * 0.9, tk + syl * 0.8);
    }
    const sum = v.add(ac.createGain());
    const vi = VOWELS.i, va = VOWELS[Math.random() < 0.5 ? 'a' : 'ae'];
    for (let k = 0; k < 3; k++) {
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = VOCAL_Q[k];
      bp.frequency.setValueAtTime(vi[k] * fs, t);
      bp.frequency.linearRampToValueAtTime(va[k] * fs, t + dur);
      const g = v.add(ac.createGain());
      g.gain.value = VOCAL_G[k];
      src.connect(bp);
      bp.connect(g);
      g.connect(sum);
    }
    // syllable pulses: voiced ~55 % then a breathy gap ("h" noise at each onset)
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    for (let k = 0; k < n; k++) {
      const tk = t + k * syl;
      const a = level * (1 - 0.07 * k);
      env.gain.setValueAtTime(0, tk);
      env.gain.linearRampToValueAtTime(a, tk + 0.018);
      env.gain.linearRampToValueAtTime(a * 0.55, tk + syl * 0.55);
      env.gain.linearRampToValueAtTime(0, tk + syl * 0.86);
      this.noise(v, v.out, tk, 'white', 'bandpass', 1900 * fs, 1500 * fs, 1, level * 0.32, 0.004, 0.028);
    }
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 4200;
    sum.connect(env);
    env.connect(lp);
    lp.connect(v.out);
    v.src(src, t, t + dur + 0.05);
    this.vocalEnds.push(t + dur);
  }

  npcStartled(e: GameEvents['npcStartled']): void {
    const now = this.now;
    if (now - this.lastStartleT < CONFIG.audio.npc.cooldownMs / 1000) return;
    this.lastStartleT = now;
    const n = Math.max(1, Math.min(Math.round(e.count) || 1, e.scream ? 3 : 2, CONFIG.audio.npc.maxConcurrent));
    for (let i = 0; i < n; i++) {
      const kind: VocalKind = e.scream ? pick(SCREAMS)! : pick(SHOUTS)!;
      const x = e.position.x + rnd(-2, 2), y = e.position.y + 1.6, z = e.position.z + rnd(-2, 2);
      const delay = i * rnd(0.05, 0.2);
      const gain = (i ? 0.8 : 1) * (e.level ?? 1);
      if (i === 0) {
        _vp.x = x;
        _vp.y = y;
        _vp.z = z;
        this.vocal(_vp, kind, delay, gain);
      } else if (this.vqN < this.vq.length) {
        const q = this.vq[(this.vqHead + this.vqN++) % this.vq.length];
        q.x = x;
        q.y = y;
        q.z = z;
        q.kind = kind;
        q.at = now + delay;
        q.gain = gain;
      }
    }
  }

  /** Once per frame (Audio.update): build at most one queued vocal (see `vq`). */
  tick(): void {
    if (this.vqN <= 0) return;
    const q = this.vq[this.vqHead];
    this.vqHead = (this.vqHead + 1) % this.vq.length;
    this.vqN--;
    _vp.x = q.x;
    _vp.y = q.y;
    _vp.z = q.z;
    this.vocal(_vp, q.kind, Math.max(0, q.at - this.now), q.gain);
  }

  /** Drop the queued vocals (back to the menu / garage). */
  clearQueued(): void {
    this.vqN = 0;
  }

  /** Floating origin: queued vocals keep their place. */
  private shiftVocals(dx: number, dz: number): void {
    for (const q of this.vq) {
      q.x -= dx;
      q.z -= dz;
    }
  }

  npcHit(e: GameEvents['npcHit']): void {
    const s = clamp(e.speed / 12, 0.2, 1);
    const v = this.voice('sfx', 5, e.position, { send: 0.1 });
    if (v) {
      this.count('npcHit');
      this.flesh(v, v.out, this.now + 0.003, CONFIG.audio.impacts.level * (0.3 + 0.5 * s));
    }
    this.vocal({ x: e.position.x, y: e.position.y + 1.2, z: e.position.z }, Math.random() < 0.6 ? 'oof' : 'ah', 0.02);
  }

  /** C03: a ragdoll slamming into something: a meaty thud (+ crunch on hard hits, a clang on metal), by speed. */
  ragdollThud(pos: Vec3Like, speed: number, material: string): void {
    const s = clamp(speed / 25, 0.15, 1.2);
    const v = this.voice('sfx', 4, pos, { send: 0.12, ref: 10 + 14 * s, maxDist: 700 });
    if (!v) return;
    this.count('ragdoll');
    const t = this.now + 0.003;
    const d = v.out;
    const a = CONFIG.audio.impacts.level * (0.32 + 0.55 * s);
    this.flesh(v, d, t, a);
    this.thump(v, d, t, a * 0.85, 72, 34, 0.11 + 0.1 * s);
    if (material === 'metal') this.noise(v, d, t, 'white', 'bandpass', rnd(1500, 2300), rnd(900, 1300), 6, a * 0.35, 0.002, 0.12);
    if (s > 0.6) this.play(v, d, t + 0.008, pick(this.bank.crunch), rnd(1.25, 1.55), a * 0.3 * s, 3200);
  }

  // ─────────────────────────────── car extras ───────────────────────────────
  starter(pos: Vec3Like): number {
    const v = this.voice('engine', 7, pos);
    if (!v) return 0.5;
    this.count('starter');
    const ac = this.ac;
    const t = this.now + 0.01;
    const dur = rnd(0.45, 0.6);
    const L = CONFIG.audio.engine.starterLevel;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(140, t);
    o.frequency.linearRampToValueAtTime(190, t + dur);
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 1100;
    lp.Q.value = 1.5;
    const am = v.add(ac.createGain());
    am.gain.value = 0.5;
    const lfo = ac.createOscillator();
    lfo.frequency.setValueAtTime(5, t);
    lfo.frequency.linearRampToValueAtTime(7.5, t + dur);
    const lg = v.add(ac.createGain());
    lg.gain.value = 0.45;
    lfo.connect(lg);
    lg.connect(am.gain);
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(L, t + 0.03);
    env.gain.setValueAtTime(L, t + dur - 0.06);
    env.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(lp);
    lp.connect(am);
    am.connect(env);
    env.connect(v.out);
    v.src(o, t, t + dur + 0.02);
    v.src(lfo, t, t + dur + 0.02);
    this.noise(v, v.out, t, 'white', 'bandpass', 2200, 2600, 4, L * 0.25, 0.02, dur * 0.3, dur * 0.5);
    return dur;
  }

  /** Exhaust pop / backfire (decel burble, upshift). */
  pop(at: number, amp: number, pos: Vec3Like): void {
    const v = this.voice('engine', 4, pos, { send: 0.2 });
    if (!v) return;
    this.count('pop');
    const a = amp * CONFIG.audio.engine.popLevel;
    const t = Math.max(at, this.now + 0.003);
    const d = v.out;
    this.noise(v, d, t, 'white', 'bandpass', rnd(350, 1000), rnd(250, 600), 1.2, a, 0.0008, rnd(0.012, 0.03));
    this.osc(v, d, t, 'sine', 115, 55, 0.04, a * 0.7, 0.001, 0.03);
    if (Math.random() < 0.6) this.noise(v, d, t, 'white', 'highpass', 3000, 3000, 0.7, a * 0.4, 0.0003, 0.004);
  }

  /** Turbo blow-off valve: "pssh" (or flutter "stu-tu-tu"). */
  blowoff(pos: Vec3Like, amount: number, flutter: boolean): void {
    const v = this.voice('engine', 5, pos);
    if (!v) return;
    this.count('blowoff');
    const a = CONFIG.audio.engine.blowoffLevel * clamp(amount, 0.2, 1);
    const t = this.now + 0.01;
    if (flutter) {
      const g: Grain[] = [];
      for (let k = 0; k < 6; k++) g.push([k * 0.045, a * (1 - k * 0.14), 0.016]);
      this.grains(v, v.out, t, 'white', 'bandpass', 2300, 2, g);
    } else {
      this.noise(v, v.out, t, 'white', 'bandpass', 3800, 1300, 1.4, a, 0.008, 0.14, 0.05);
    }
  }

  landing(pos: Vec3Like, s: number): void {
    const v = this.voice('sfx', 5, pos, { send: 0.08 });
    if (!v) return;
    this.count('landing');
    const t = this.now + 0.003;
    const d = v.out;
    const a = CONFIG.audio.impacts.level * s;
    this.thump(v, d, t, a * 0.9, 75, 40, 0.1 + 0.1 * s);
    this.noise(v, d, t, 'brown', 'lowpass', 500, 300, 0.7, a * 0.6, 0.002, 0.07);
    this.noise(v, d, t + 0.01, 'white', 'bandpass', 1400, 1400, 3, a * 0.25, 0.001, 0.02);
  }

  /** Soft shimmer when the car is respawned behind the fade. */
  respawn(): void {
    const v = this.voice('sfx', 6, null);
    if (!v) return;
    const t = this.now + 0.01;
    this.noise(v, v.out, t, 'pink', 'bandpass', 500, 3200, 1.2, 0.1, 0.28, 0.06);
    this.osc(v, v.out, t + 0.28, 'sine', 1568, 1568, 0, 0.05, 0.004, 0.2);
    this.osc(v, v.out, t + 0.33, 'sine', 2349, 2349, 0, 0.03, 0.004, 0.2);
  }

  // ─────────────────────────────── ambience one-shots ───────────────────────────────
  gull(pos: Vec3Like): void {
    const v = this.voice('ambience', 1, pos, { ref: 15, send: 0.15 });
    if (!v) return;
    this.count('gull');
    const ac = this.ac;
    const L = CONFIG.audio.ambience.birdLevel;
    const t = this.now + 0.02;
    const base = rnd(0.9, 1.15);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    const lfo = ac.createOscillator();
    lfo.frequency.value = rnd(22, 32);
    const lg = v.add(ac.createGain());
    lg.gain.value = 45 * base;
    lfo.connect(lg);
    lg.connect(o.frequency);
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1700 * base;
    bp.Q.value = 1.1;
    const hp = v.add(ac.createBiquadFilter());
    hp.type = 'highpass';
    hp.frequency.value = 700;
    const g = v.add(ac.createGain());
    g.gain.value = 0;
    const calls = 2 + Math.floor(Math.random() * 3);
    let tt = t;
    for (let c = 0; c < calls; c++) {
      const dur = rnd(0.26, 0.4) * (c === 0 ? 1.25 : 1);
      o.frequency.setValueAtTime(1150 * base, tt);
      o.frequency.linearRampToValueAtTime(1650 * base, tt + dur * 0.3);
      o.frequency.linearRampToValueAtTime(950 * base, tt + dur);
      g.gain.setValueAtTime(0, tt);
      g.gain.linearRampToValueAtTime(L, tt + 0.03);
      g.gain.linearRampToValueAtTime(L * 0.75, tt + dur - 0.08);
      g.gain.linearRampToValueAtTime(0, tt + dur);
      tt += dur + rnd(0.08, 0.22);
    }
    o.connect(bp);
    bp.connect(hp);
    hp.connect(g);
    g.connect(v.out);
    v.src(o, t, tt + 0.05);
    v.src(lfo, t, tt + 0.05);
  }

  songbird(pos: Vec3Like): void {
    const v = this.voice('ambience', 1, pos, { ref: 12, send: 0.1 });
    if (!v) return;
    this.count('songbird');
    const ac = this.ac;
    const L = CONFIG.audio.ambience.birdLevel * 0.6;
    const t = this.now + 0.02;
    const o = ac.createOscillator();
    o.type = 'sine';
    const g = v.add(ac.createGain());
    g.gain.value = 0;
    const notes = 3 + Math.floor(Math.random() * 6);
    const base = rnd(2600, 4200);
    const trill = Math.random() < 0.4;
    let tt = t;
    let f1 = base;
    let f2 = base * 1.2;
    for (let k = 0; k < notes; k++) {
      const dur = trill ? rnd(0.035, 0.05) : rnd(0.05, 0.11);
      if (!trill || k === 0) {
        f1 = base * rnd(0.85, 1.3);
        f2 = f1 * rnd(0.75, 1.4);
      }
      o.frequency.setValueAtTime(f1, tt);
      o.frequency.exponentialRampToValueAtTime(f2, tt + dur);
      g.gain.setValueAtTime(0, tt);
      g.gain.linearRampToValueAtTime(L, tt + dur * 0.25);
      g.gain.linearRampToValueAtTime(0, tt + dur);
      tt += dur + (trill ? 0.015 : rnd(0.02, 0.09));
    }
    o.connect(g);
    g.connect(v.out);
    v.src(o, t, tt + 0.05);
  }

  farHorn(pos: Vec3Like): void {
    const v = this.voice('ambience', 1, pos, { ref: 20, send: 0.5 });
    if (!v) return;
    this.count('farHorn');
    const ac = this.ac;
    const L = CONFIG.audio.ambience.farHornLevel;
    const t = this.now + 0.02;
    const f1 = rnd(330, 470);
    const f2 = f1 * pick([1.2, 1.25, 1.26, 1.33])!;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 1300;
    const g = v.add(ac.createGain());
    g.gain.value = 0;
    const honks = Math.random() < 0.4 ? 2 : 1;
    let tt = t;
    for (let k = 0; k < honks; k++) {
      const dur = honks === 2 ? rnd(0.12, 0.2) : rnd(0.3, 0.7);
      g.gain.setValueAtTime(0, tt);
      g.gain.linearRampToValueAtTime(L, tt + 0.015);
      g.gain.setValueAtTime(L, tt + dur);
      g.gain.linearRampToValueAtTime(0, tt + dur + 0.04);
      tt += dur + 0.12;
    }
    for (const f of [f1, f2]) {
      const o = ac.createOscillator();
      o.type = 'square';
      o.frequency.value = f;
      o.connect(lp);
      v.src(o, t, tt + 0.05);
    }
    lp.connect(g);
    g.connect(v.out);
  }

  /** A distant car passing by somewhere off-screen (doppler-ish sweep + pan). */
  passby(pos: Vec3Like, dir: number): void {
    const v = this.voice('ambience', 1, pos, { ref: 40, send: 0.2 });
    if (!v) return;
    this.count('passby');
    const ac = this.ac;
    const L = CONFIG.audio.ambience.passbyLevel;
    const t = this.now + 0.02;
    const dur = rnd(3.5, 5.5);
    if (v.panner) {
      v.panner.pan.setValueAtTime(-0.8 * dir, t);
      v.panner.pan.linearRampToValueAtTime(0.8 * dir, t + dur);
    }
    const s = this.bank.pink;
    if (s) {
      const src = ac.createBufferSource();
      src.buffer = s;
      src.loop = true;
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = 0.8;
      bp.frequency.setValueAtTime(780, t);
      bp.frequency.exponentialRampToValueAtTime(430, t + dur);
      const g = v.add(ac.createGain());
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(L, t + dur * 0.5);
      g.gain.linearRampToValueAtTime(0, t + dur);
      src.connect(bp);
      bp.connect(g);
      g.connect(v.out);
      v.src(src, t, t + dur + 0.05, Math.random() * (s.duration - 1));
    }
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(rnd(80, 95), t);
    o.frequency.exponentialRampToValueAtTime(rnd(58, 66), t + dur);
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 260;
    const g2 = v.add(ac.createGain());
    g2.gain.setValueAtTime(0, t);
    g2.gain.linearRampToValueAtTime(L * 0.6, t + dur * 0.5);
    g2.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(lp);
    lp.connect(g2);
    g2.connect(v.out);
    v.src(o, t, t + dur + 0.05);
  }

  // ─────────────────────────────── part 2: planes ───────────────────────────────
  /** Engine explosion: hard bang (crack + thump + short boom) and a metal rattle. */
  bang(pos: Vec3Like, radius: number): void {
    const P = CONFIG.audio.plane;
    const big = clamp(radius / 8, 0.4, 2);
    const v = this.voice('sfx', 9, pos, { send: 0.45, ref: 14 + radius * 2, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('bang');
    const t = this.now + 0.005;
    const d = v.out;
    const a = P.bangLevel;
    this.noise(v, d, t, 'white', 'highpass', 1600, 1600, 0.7, a * 0.9, 0.0004, 0.016);
    this.thump(v, d, t, a * 0.9, 130, 38, 0.16 * big);
    this.play(v, d, t, pick(this.bank.boom), rnd(1.25, 1.5) / Math.sqrt(big), a * 0.7, 9000);
    this.play(v, d, t + 0.06, pick(this.bank.debris), rnd(1.15, 1.35), a * 0.55);
    this.partials(v, d, t + 0.01, rnd(380, 600), [1, 2.31, 3.9, 5.3], [1, 0.6, 0.4, 0.25], [0.5, 0.3, 0.2, 0.12], a * 0.08);
  }

  /** Big layered boom (plane explosions): sub thump + crack + baked body + debris rattle, scaled by radius. */
  bigBoom(pos: Vec3Like, radius: number, kind: string): void {
    const P = CONFIG.audio.plane;
    const k = clamp(radius / 25, 0.3, 3);
    const sec = kind === 'secondary';
    const lvl = P.boomLevel * (sec ? 0.6 : 1);
    const far = CONFIG.audio.farMaxDistance;
    const v = this.voice('sfx', 10, pos, { send: 0.75, ref: 25 + radius * 1.5, maxDist: far });
    if (v) {
      this.count('bigBoom');
      const t = this.now + 0.005;
      const d = v.out;
      const rate = clamp(1.08 - 0.16 * k, 0.55, 1.05) * rnd(0.95, 1.05);
      if (!this.play(v, d, t, pick(this.bank.boom), rate, lvl)) this.noise(v, d, t, 'brown', 'lowpass', 2500, 120, 0.7, lvl, 0.003, 0.8);
      this.osc(v, d, t, 'sine', 55, 22, 0.9, lvl * 0.6, 0.004, 0.45 + 0.25 * k);
      this.noise(v, d, t, 'white', 'highpass', 1200, 1200, 0.7, lvl * 0.7, 0.0005, 0.02);
      if (k > 1.2) this.play(v, d, t + 0.18, pick(this.bank.boom), rate * 0.8, lvl * 0.45, 900);
    }
    const dv = this.voice('sfx', 8, pos, { send: 0.35, ref: 18 + radius, maxDist: 4000 });
    if (dv) {
      const dl = CONFIG.audio.explosion.debrisLevel * (sec ? 0.6 : 1);
      this.play(dv, dv.out, this.now + 0.16, pick(this.bank.debris), rnd(0.8, 0.95), dl);
      if (k > 1) this.play(dv, dv.out, this.now + 0.7, pick(this.bank.debris), rnd(0.75, 0.9), dl * 0.6);
    }
  }

  /** Metal tearing (airframe breakup). */
  tear(pos: Vec3Like, intensity: number): void {
    const v = this.voice('sfx', 8, pos, { send: 0.35, ref: 25, maxDist: 4000 });
    if (!v) return;
    this.count('tear');
    const s = clamp(intensity, 0.15, 1);
    const t = this.now + 0.005;
    const a = CONFIG.audio.plane.tearLevel * (0.4 + 0.6 * s);
    if (!this.play(v, v.out, t, pick(this.bank.tear), rnd(0.8, 1.1), a)) this.noise(v, v.out, t, 'white', 'bandpass', 2600, 1400, 6, a, 0.01, 0.4);
    this.play(v, v.out, t + 0.02, pick(this.bank.crunch), rnd(0.6, 0.8), a * 0.6, 4000);
    this.thump(v, v.out, t, a * 0.6, 90, 40, 0.15);
  }

  /** Sea impact: deep water roar + splash + falling spray. s = 0..1 */
  waterRoar(pos: Vec3Like, s: number): void {
    const v = this.voice('sfx', 9, pos, { send: 0.45, ref: 20 + 40 * s, maxDist: 5000 });
    if (!v) return;
    this.count('water');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.plane.waterLevel * (0.35 + 0.65 * s);
    this.thump(v, d, t, a * 0.9, 70, 28, 0.3 + 0.2 * s);
    this.noise(v, d, t, 'brown', 'lowpass', 900, 220, 0.7, a * 1.2, 0.01, 0.9 + 0.8 * s);
    this.noise(v, d, t, 'pink', 'bandpass', 1100, 300, 0.7, a * 0.9, 0.006, 0.5 + 0.4 * s);
    this.noise(v, d, t + 0.05, 'white', 'highpass', 2600, 1800, 0.6, a * 0.45, 0.05, 0.6 + 0.5 * s);
    const g: Grain[] = [];
    for (let k = 0; k < 14; k++) g.push([0.4 + k * rnd(0.06, 0.14), a * 0.25 * (1 - k / 16), rnd(0.03, 0.08)]);
    this.grains(v, d, t, 'white', 'bandpass', 1800, 0.8, g);
  }

  /** Heavy crash on land (plane / big piece): crunch + thump + debris. */
  heavyCrash(pos: Vec3Like, s: number): void {
    const v = this.voice('sfx', 9, pos, { send: 0.4, ref: 18 + 30 * s, maxDist: 4000 });
    if (!v) return;
    this.count('crash');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.35 + 0.6 * s);
    this.thump(v, d, t, a, 80, 30, 0.25 + 0.2 * s);
    this.play(v, d, t, pick(this.bank.crunch), rnd(0.55, 0.75), a * 0.9, 6000);
    this.noise(v, d, t, 'brown', 'lowpass', 1200, 250, 0.7, a * 0.9, 0.004, 0.35 + 0.3 * s);
    this.play(v, d, t + 0.1, pick(this.bank.debris), rnd(0.75, 0.9), a * 0.6);
  }

  /** Wheels meeting the runway: rubber chirp + puff (+ thump when hard). */
  touchdown(pos: Vec3Like, vs: number, hard: boolean): void {
    const v = this.voice('sfx', 6, pos, { send: 0.12, ref: 18, maxDist: 1500 });
    if (!v) return;
    this.count('touchdown');
    const t = this.now + 0.003;
    const d = v.out;
    const a = CONFIG.audio.plane.touchdownLevel;
    const s = clamp(Math.abs(vs) / 4, 0.2, 1.2);
    for (let k = 0; k < 2; k++) {
      const tt = t + k * rnd(0.05, 0.12);
      const m = k ? 0.7 : 1;
      this.osc(v, d, tt, 'sawtooth', rnd(1150, 1350), rnd(800, 950), 0.15, a * 0.3 * m, 0.004, 0.08);
      this.noise(v, d, tt, 'white', 'bandpass', 2200, 1500, 1.5, a * 0.5 * m, 0.003, 0.09);
    }
    this.thump(v, d, t, a * (hard ? 1.2 : 0.5) * s, 85, 40, hard ? 0.18 : 0.1);
    if (hard) this.noise(v, d, t + 0.01, 'white', 'bandpass', 1200, 900, 2, a * 0.5, 0.002, 0.05);
  }

  /** Gear collapse: sharp strut snap + metallic ring + clunk + grinding tail. */
  strutSnap(pos: Vec3Like): void {
    const v = this.voice('sfx', 8, pos, { send: 0.25, ref: 18, maxDist: 2000 });
    if (!v) return;
    this.count('snap');
    const t = this.now + 0.003;
    const d = v.out;
    const a = CONFIG.audio.plane.snapLevel;
    this.noise(v, d, t, 'white', 'highpass', 2000, 2000, 0.7, a, 0.0002, 0.007);
    this.partials(v, d, t, rnd(650, 800), [1, 2.3, 3.7, 5.1], [1, 0.6, 0.4, 0.25], [0.18, 0.12, 0.08, 0.05], a * 0.25);
    this.thump(v, d, t + 0.02, a * 0.8, 95, 45, 0.12);
    this.noise(v, d, t + 0.06, 'white', 'bandpass', 1500, 1100, 3, a * 0.4, 0.02, 0.4, 0.2);
  }

  /** Master caution: two-tone chime ('caution') or two groups of triple beeps ('warning'). Generic tones only. */
  caution(level: 'caution' | 'warning'): void {
    const v = this.voice('sfx', 8, null);
    if (!v) return;
    this.count('caution');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.plane.cautionLevel;
    if (level === 'caution') {
      this.partials(v, d, t, 1046, [1, 2, 3.01], [1, 0.35, 0.15], [0.45, 0.22, 0.12], a);
      this.partials(v, d, t + 0.33, 784, [1, 2, 3.01], [1, 0.35, 0.15], [0.55, 0.25, 0.12], a);
    } else {
      for (let gI = 0; gI < 2; gI++) {
        for (let k = 0; k < 3; k++) {
          const tt = t + gI * 0.62 + k * 0.15;
          this.osc(v, d, tt, 'triangle', 1250, 1250, 0, a * 0.9, 0.004, 0.012, 0.075);
          this.osc(v, d, tt, 'sine', 2500, 2500, 0, a * 0.25, 0.004, 0.012, 0.075);
        }
      }
    }
  }

  /** Short beep (out-of-map warning). */
  beep(freq: number, dur: number, gain = 1): void {
    const v = this.voice('sfx', 7, null);
    if (!v) return;
    this.count('beep');
    const t = this.now + 0.005;
    const a = CONFIG.audio.plane.beepLevel * gain;
    this.osc(v, v.out, t, 'triangle', freq, freq, 0, a, 0.005, 0.015, dur);
    this.osc(v, v.out, t, 'sine', freq * 2, freq * 2, 0, a * 0.3, 0.005, 0.015, dur);
  }

  /** Cockpit alarm "whoop" (explode-middle sequence). */
  alarmTone(): void {
    const v = this.voice('sfx', 7, null);
    if (!v) return;
    this.count('alarmTone');
    const t = this.now + 0.005;
    const a = CONFIG.audio.plane.alarmLevel;
    this.osc(v, v.out, t, 'triangle', 620, 980, 0.32, a, 0.01, 0.04, 0.3);
    this.osc(v, v.out, t, 'square', 620, 980, 0.32, a * 0.12, 0.01, 0.04, 0.3);
  }

  /** Stall warning horn (held; caller releases). */
  stallHorn(): Voice | null {
    const v = this.voice('sfx', 8, null);
    if (!v) return null;
    this.count('stall');
    const ac = this.ac;
    const t = this.now + 0.005;
    const a = CONFIG.audio.plane.stallLevel;
    const o = ac.createOscillator();
    o.type = 'square';
    o.frequency.value = 420;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 0.9;
    const trem = v.add(ac.createGain());
    trem.gain.value = 0.6;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 13;
    const lg = v.add(ac.createGain());
    lg.gain.value = 0.4;
    lfo.connect(lg);
    lg.connect(trem.gain);
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(a, t + 0.03);
    o.connect(bp);
    bp.connect(trem);
    trem.connect(env);
    env.connect(v.out);
    v.src(o, t, t + 600);
    v.src(lfo, t, t + 600);
    return v;
  }

  // ─────────────────────────────── part 3: weather, turbo, stunts ───────────────────────────────
  /** Thunder (ambience bus). The caller already delayed it by distance / 343 m/s. */
  thunder(pos: Vec3Like, intensity: number, dist: number): void {
    const W = CONFIG.audio.weather;
    const near = dist < W.nearThunder;
    const v = this.voice('ambience', 7, pos, { send: 0.4, ref: 300, maxDist: CONFIG.audio.farMaxDistance * 1.5 });
    if (!v) return;
    this.count('thunder');
    const t = this.now + 0.01;
    const a = W.thunderLevel * clamp(intensity, 0.2, 1.2);
    const buf = near ? this.bank.thunderNear : (this.bank.thunderFar ?? this.bank.thunderNear);
    if (!this.play(v, v.out, t, buf, rnd(0.85, 1.1), a, near ? 0 : 900)) this.noise(v, v.out, t, 'brown', 'lowpass', 300, 120, 0.7, a, 0.3, 2);
  }

  /** One wiper stroke: motor hum + rubber swish + end-stop thunk. */
  wiper(dur: number): void {
    const v = this.voice('sfx', 3, null);
    if (!v) return;
    this.count('wiper');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.weather.wiperLevel;
    this.osc(v, d, t, 'triangle', 95, 108, dur, a * 0.35, 0.04, 0.05, Math.max(0, dur - 0.08));
    this.noise(v, d, t, 'pink', 'bandpass', 1300, 2100, 1.4, a, dur * 0.4, dur * 0.25, dur * 0.2);
    this.thump(v, d, t + dur, a * 0.7, 140, 90, 0.03);
  }

  /** Turbo kick-in: rising whoosh + turbine spin-up chirp. */
  turboWhoosh(pos: Vec3Like): void {
    const v = this.voice('sfx', 6, pos, { send: 0.1 });
    if (!v) return;
    this.count('turboWhoosh');
    const t = this.now + 0.005;
    const a = CONFIG.audio.turbo.whoosh;
    this.noise(v, v.out, t, 'pink', 'bandpass', 350, 3400, 1.3, a, 0.35, 0.25, 0.15);
    this.osc(v, v.out, t, 'sine', 900, 4200, 0.6, a * 0.12, 0.2, 0.2, 0.25);
  }

  /** Barrel-roll whoosh sweeping across the stereo field. */
  rollWhoosh(pos: Vec3Like): void {
    const v = this.voice('sfx', 6, pos, { send: 0.12 }, true);
    if (!v) return;
    this.count('rollWhoosh');
    const t = this.now + 0.005;
    const a = CONFIG.audio.stunt.whoosh;
    const dir = Math.random() < 0.5 ? -1 : 1;
    if (v.panner) {
      v.panner.pan.setValueAtTime(-0.7 * dir, t);
      v.panner.pan.linearRampToValueAtTime(0.7 * dir, t + 0.7);
    }
    this.noise(v, v.out, t, 'pink', 'bandpass', 450, 1900, 1.2, a, 0.3, 0.18, 0.12);
    this.osc(v, v.out, t, 'sine', 130, 70, 0.6, a * 0.4, 0.2, 0.15, 0.15);
  }

  /** Landing slam after a jump (crash = crash landing). */
  slam(pos: Vec3Like, s: number, crash: boolean): void {
    const v = this.voice('sfx', 7, pos, { send: 0.15 });
    if (!v) return;
    this.count('slam');
    const t = this.now + 0.003;
    const d = v.out;
    const a = CONFIG.audio.stunt.slam * clamp(s, 0.3, 1.2);
    this.thump(v, d, t, a, 72, 32, 0.18);
    this.noise(v, d, t, 'brown', 'lowpass', 650, 300, 0.7, a * 0.8, 0.002, 0.1);
    this.noise(v, d, t + 0.01, 'white', 'bandpass', 900, 900, 2, a * 0.4, 0.001, 0.04);
    this.osc(v, d, t + 0.02, 'sawtooth', 1050, 760, 0.1, a * 0.08, 0.003, 0.06);
    if (crash) {
      this.play(v, d, t, pick(this.bank.crunch), rnd(0.8, 1), a * 0.8, 9000);
      this.partials(v, d, t + 0.03, rnd(3500, 5500), [1, 1.47, 2.1], [1, 0.6, 0.35], [0.05, 0.03, 0.02], a * 0.15);
    }
  }

  // ─────────────────────── traffic (F11 slice 1: R04 horn waves + pileups) ───────────────────────
  /**
   * One driver on the horn. kind 0 compact beep · 1 sedan two-tone · 2 van · 3 truck/bus air horn (a major chord
   * that swells up to pitch with a pneumatic hiss); pattern 0 tap · 1 double · 2 impatient stutter · 3 leaning on it;
   * pitch = this car's own multiplier. Returns the end time (ctx s), -1 when inaudible or refused by the voice cap.
   */
  trafficHorn(pos: Vec3Like, kind: number, pattern: number, pitch: number, level: number, ref: number, maxDist: number): number {
    const air = kind === 3;
    if (air && pattern === 2) pattern = 1; // truckers don't stutter
    const v = this.voice('sfx', air ? 3 : 2, pos, { send: 0.16, ref: air ? ref * 1.5 : ref, maxDist });
    if (!v) return -1;
    this.count('trafficHorn');
    const ac = this.ac;
    const t = this.now + 0.005;
    const L = level * (air ? 1.2 : kind === 0 ? 0.8 : 1);
    const pre = v.add(ac.createGain());
    pre.gain.value = air ? 0.32 : 0.5;
    const shaper = v.add(ac.createWaveShaper());
    shaper.curve = this.hornCurve;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = air ? 650 : kind === 0 ? 1700 : kind === 2 ? 950 : 1150;
    bp.Q.value = air ? 0.5 : kind === 0 ? 0.9 : 0.6;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = air ? 2800 : 4200;
    const env = v.add(ac.createGain());
    const g = env.gain;
    g.setValueAtTime(0, t);
    const atk = air ? 0.06 : 0.01;
    const rel = air ? 0.09 : 0.03;
    const honks = pattern === 1 ? 2 : pattern === 2 ? 3 + Math.floor(Math.random() * 3) : 1;
    let tt = t;
    for (let k = 0; k < honks; k++) {
      const on =
        pattern === 3 ? rnd(0.75, 1.5) * (air ? 1.35 : 1) : pattern === 2 ? rnd(0.06, 0.09) : pattern === 1 ? rnd(0.1, 0.16) * (air ? 1.8 : 1) : rnd(0.13, 0.24) * (air ? 2.2 : 1);
      g.setValueAtTime(0, tt);
      g.linearRampToValueAtTime(L, tt + atk);
      g.setValueAtTime(L, tt + on);
      g.linearRampToValueAtTime(0, tt + on + rel);
      tt += on + (pattern === 2 ? rnd(0.05, 0.07) : rnd(0.08, 0.13)) + (air ? 0.06 : 0);
    }
    const end = tt + 0.05;
    const base = (air ? rnd(160, 195) : kind === 0 ? rnd(470, 560) : kind === 2 ? rnd(290, 340) : rnd(350, 430)) * pitch;
    const r2 = kind === 0 ? 1.19 : kind === 2 ? 1.335 : pick([1.2, 1.25, 1.26])!;
    const n = air ? 3 : 2;
    for (let i = 0; i < n; i++) {
      const f = base * (i === 0 ? 1 : i === 1 ? r2 : 1.5);
      const o = ac.createOscillator();
      o.type = kind === 0 ? 'square' : 'sawtooth';
      o.detune.value = (i - 0.5) * 6 + rnd(-3, 3);
      // air horns swell up to pitch as the tank pressure hits the reeds; electric horns chirp in
      o.frequency.setValueAtTime(f * (air ? 0.82 : 0.96), t);
      o.frequency.exponentialRampToValueAtTime(f, t + (air ? 0.16 : 0.03));
      o.connect(pre);
      v.src(o, t, end);
    }
    if (air) this.noise(v, v.out, t, 'white', 'bandpass', 2400, 1600, 0.9, L * 0.18, 0.004, 0.06);
    pre.connect(shaper);
    shaper.connect(bp);
    bp.connect(lp);
    lp.connect(env);
    env.connect(v.out);
    return end;
  }

  /**
   * A wreck's horn stuck on (the driver slumped on the wheel): a steady two-tone drone that sags and cuts out as the
   * battery dies. Held: re-spatialized every frame while you drive past it.
   */
  stuckHorn(pos: Vec3Like, f1: number, f2: number, dur: number, level: number, ref: number, maxDist: number): Held | null {
    const h = this.holdVoice('sfx', 3, pos, { send: 0.2, ref, maxDist });
    if (!h) return null;
    this.count('stuckHorn');
    const ac = this.ac;
    const v = h.v;
    const t = this.now + 0.005;
    dur = Math.max(3, dur);
    const end = t + dur;
    const pre = v.add(ac.createGain());
    pre.gain.value = 0.55;
    const shaper = v.add(ac.createWaveShaper());
    shaper.curve = this.hornCurve;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 0.6;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 4000;
    const env = v.add(ac.createGain());
    const g = env.gain;
    // full drone, then the battery gives out: weaker, three dropouts, gone
    const fade = Math.min(1.6, dur * 0.35);
    const f0 = end - fade;
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(level, t + 0.02);
    g.setValueAtTime(level, f0);
    g.linearRampToValueAtTime(level * 0.7, f0 + fade * 0.3);
    const c1 = f0 + fade * 0.35;
    const c2 = f0 + fade * 0.62;
    const c3 = f0 + fade * 0.82;
    g.setValueAtTime(0, c1);
    g.setValueAtTime(level * 0.6, c1 + 0.06);
    g.setValueAtTime(0, c2);
    g.setValueAtTime(level * 0.45, c2 + 0.1);
    g.setValueAtTime(0, c3);
    g.setValueAtTime(level * 0.3, c3 + 0.14);
    g.linearRampToValueAtTime(0, end);
    for (let i = 0; i < 2; i++) {
      const f = i ? f2 : f1;
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.detune.value = i ? 4 : -3;
      o.frequency.setValueAtTime(f * 0.95, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.05);
      o.frequency.setValueAtTime(f, f0);
      o.frequency.exponentialRampToValueAtTime(f * 0.9, end);
      o.connect(pre);
      v.src(o, t, end + 0.03);
    }
    pre.connect(shaper);
    shaper.connect(bp);
    bp.connect(lp);
    lp.connect(env);
    env.connect(v.out);
    return h;
  }

  /**
   * A traffic crash heard from afar (R04 pileups are mostly 400–700 m away: you see it, then hear it): a heavy body
   * thump, the baked crunch pitched down, a metal ring, a sprinkle of glass; bigger pileups add a debris tail.
   * s = severity 0..1, far = 0..1 (far crashes are mostly reverb).
   */
  trafficCrash(pos: Vec3Like, s: number, far: number, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 4 + s * 3, pos, { send: 0.18 + 0.45 * far, ref: ref * (1 + s), maxDist });
    if (!v) return false;
    this.count('trafficCrash');
    const t = this.now + 0.004;
    const d = v.out;
    const a = level * (0.55 + 0.45 * s);
    this.thump(v, d, t, a, 74 - 18 * s, 30, 0.13 + 0.17 * s);
    if (!this.play(v, d, t, pick(this.bank.crunch), rnd(0.78, 0.95) - 0.16 * s, a * 0.85)) {
      this.noise(v, d, t, 'brown', 'lowpass', 1400, 300, 0.7, a * 0.8, 0.003, 0.12 + 0.1 * s);
    }
    const k = 1 + s;
    this.partials(v, d, t + 0.004, rnd(150, 260) - 50 * s, [1, 2.2, 3.4], [1, 0.55, 0.3], [0.3 * k, 0.2 * k, 0.12 * k], a * 0.1);
    const gr: Grain[] = [];
    let tt = rnd(0.04, 0.08);
    for (let i = 3 + Math.floor(s * 5); i > 0; i--) {
      gr.push([tt, a * rnd(0.12, 0.3), rnd(0.008, 0.02)]);
      tt += rnd(0.025, 0.09);
    }
    this.grains(v, d, t, 'white', 'bandpass', rnd(4200, 6200), 2.5, gr);
    if (s > 0.3) this.play(v, d, t + 0.09, pick(this.bank.debris), rnd(0.75, 0.9), a * 0.55 * s);
    return true;
  }

  // T4 hook (F04): an incoming meteor's roar (centred, rises for `seconds`, cut at the impact: the blast boom takes
  // over) and its sonic boom (a double crack + rumble tail). F11 may take both over.
  meteorRoar(seconds: number, gain: number, big: number): void {
    const v = this.voice('sfx', 8, null, { send: 0.3 });
    if (!v) return;
    this.count('meteorRoar');
    const t = this.now + 0.01, d = v.out, a = CONFIG.audio.plane.boomLevel * clamp(gain, 0.05, 1.2);
    this.noise(v, d, t, 'brown', 'lowpass', 80, 320 + 260 * big, 0.8, a * 0.9, seconds, 0.12);
    this.noise(v, d, t, 'pink', 'bandpass', 260, 1400, 1.1, a * 0.3, seconds, 0.08);
    this.osc(v, d, t, 'sine', 30, 46, seconds, a * 0.45 * (0.4 + big), seconds, 0.15);
  }

  meteorBoom(pos: Vec3Like, gain: number): void {
    const v = this.voice('sfx', 9, pos, { send: 0.6, ref: 220, maxDist: CONFIG.audio.farMaxDistance * 1.5 });
    if (!v) return;
    this.count('meteorBoom');
    const t = this.now + 0.005, d = v.out, a = CONFIG.audio.plane.bangLevel * clamp(gain, 0.1, 1.2);
    for (const dt of [0, 0.12]) {
      this.noise(v, d, t + dt, 'white', 'highpass', 900, 900, 0.7, a, 0.0005, 0.035);
      this.thump(v, d, t + dt, a, 75, 30, 0.13);
    }
    this.noise(v, d, t + 0.06, 'brown', 'lowpass', 420, 90, 0.7, a * 0.6, 0.05, 1.3);
  }

  // ─────────────────────── weapons (F11 slice 2: X01 weaponFired / weaponHit / weaponClick) ───────────────────────
  /**
   * One round: the baked gunshot (rifle calibre, or `heavy` = autocannon) at a jittered rate, or a live fallback in the
   * first seconds before the bakes land. far 0..1 = how much of it is the city answering (reverb send).
   */
  gunShot(pos: Vec3Like, level: number, ref: number, maxDist: number, prio: number, far: number, heavy: boolean): boolean {
    const v = this.voice('sfx', prio, pos, { send: 0.12 + 0.55 * far, ref, maxDist });
    if (!v) return false;
    this.count(heavy ? 'cannonShot' : 'gunShot');
    const t = this.now + 0.003;
    const d = v.out;
    if (!this.play(v, d, t, heavy ? this.bank.cannonShot : pick(this.bank.gunshot), rnd(0.93, 1.07), level)) {
      this.noise(v, d, t, 'white', 'highpass', 2200, 2200, 0.7, level * 0.8, 0.0003, heavy ? 0.006 : 0.004);
      this.noise(v, d, t, 'white', 'bandpass', heavy ? 650 : 1150, heavy ? 400 : 700, 1.2, level * 0.9, 0.0005, heavy ? 0.035 : 0.022);
      this.thump(v, d, t, level * 0.8, heavy ? 120 : 160, heavy ? 38 : 55, heavy ? 0.1 : 0.045);
    }
    return true;
  }

  /** Rocket / missile off the rail: a hard thump, the ignition spit and a motor roar that rises as it tears away. */
  rocketLaunch(pos: Vec3Like, level: number, ref: number, maxDist: number, prio: number, far: number): boolean {
    const v = this.voice('sfx', prio, pos, { send: 0.25 + 0.5 * far, ref, maxDist });
    if (!v) return false;
    this.count('rocketLaunch');
    const t = this.now + 0.003;
    const d = v.out;
    this.thump(v, d, t, level * 0.9, 95, 34, 0.12);
    this.noise(v, d, t, 'white', 'highpass', 3200, 2400, 0.7, level * 0.7, 0.0008, 0.035);
    this.noise(v, d, t + 0.012, 'pink', 'bandpass', 500, 2600, 0.7, level * 0.75, 0.03, 0.35, 0.18);
    this.noise(v, d, t + 0.02, 'brown', 'lowpass', 900, 300, 0.7, level * 0.6, 0.02, 0.4, 0.1);
    return true;
  }

  /** Grenade launcher / thrown charge: the hollow "thoonk" of a tube with its short ring. */
  launcherThump(pos: Vec3Like, level: number, ref: number, maxDist: number, prio: number, far: number): boolean {
    const v = this.voice('sfx', prio, pos, { send: 0.2 + 0.4 * far, ref, maxDist });
    if (!v) return false;
    this.count('launcherThump');
    const t = this.now + 0.003;
    const d = v.out;
    this.thump(v, d, t, level, 170, 55, 0.09);
    this.noise(v, d, t, 'white', 'bandpass', 900, 500, 1.2, level * 0.5, 0.0008, 0.03);
    this.partials(v, d, t, rnd(380, 460), [1, 2.76, 5.4], [1, 0.4, 0.15], [0.07, 0.04, 0.02], level * 0.12);
    return true;
  }

  /** Bomb released: the rack's mechanical clunk and the shackles' clack. */
  bombRelease(pos: Vec3Like, level: number, ref: number, maxDist: number, prio: number): boolean {
    const v = this.voice('sfx', prio, pos, { send: 0.2, ref, maxDist });
    if (!v) return false;
    this.count('bombRelease');
    const t = this.now + 0.003;
    const d = v.out;
    this.thump(v, d, t, level * 0.8, 120, 60, 0.05);
    this.noise(v, d, t, 'white', 'bandpass', 1800, 1500, 3, level * 0.6, 0.0005, 0.012);
    this.partials(v, d, t + 0.01, rnd(560, 680), [1, 2.4, 4.1], [1, 0.5, 0.25], [0.08, 0.05, 0.03], level * 0.14);
    return true;
  }

  /**
   * A round hitting. m: 0 metal (cars, planes, ships) · 1 concrete / brick · 2 ground · 3 water · 4 a body (a muffled
   * slap, no gore) · 5 props (plastic / wood). s 0..1 = heavier rounds ring longer.
   */
  bulletHit(pos: Vec3Like, m: number, level: number, ref: number, maxDist: number, s: number): boolean {
    const v = this.voice('sfx', 3, pos, { send: 0.18, ref, maxDist });
    if (!v) return false;
    this.count('bulletHit');
    const t = this.now + 0.002;
    const d = v.out;
    const a = level;
    switch (m) {
      case 0:
        this.partials(v, d, t, rnd(1700, 3400), [1, 1.53, 2.31], [1, 0.6, 0.35], [0.06 + 0.06 * s, 0.04, 0.025], a * 0.28);
        this.noise(v, d, t, 'white', 'highpass', 3800, 3800, 0.7, a * 0.45, 0.0003, 0.006);
        this.thump(v, d, t, a * 0.35 * (0.5 + s), 180, 90, 0.03);
        break;
      case 1:
        this.noise(v, d, t, 'white', 'bandpass', 2400, 1600, 1.1, a * 0.7, 0.0003, 0.008);
        this.noise(v, d, t + 0.003, 'pink', 'lowpass', 1500, 500, 0.7, a * 0.55, 0.002, 0.03 + 0.03 * s);
        this.thump(v, d, t, a * 0.3, 140, 70, 0.03);
        break;
      case 2:
        this.noise(v, d, t, 'brown', 'lowpass', 900, 300, 0.7, a * 0.8, 0.001, 0.035);
        this.thump(v, d, t, a * 0.45, 120, 55, 0.04);
        break;
      case 3:
        this.osc(v, d, t, 'sine', 1300, 420, 0.05, a * 0.35, 0.001, 0.03);
        this.noise(v, d, t + 0.004, 'white', 'highpass', 3200, 2200, 0.7, a * 0.35, 0.003, 0.05);
        break;
      case 4:
        this.thump(v, d, t, a * 0.6, 130, 70, 0.04);
        this.noise(v, d, t, 'pink', 'lowpass', 1100, 600, 0.7, a * 0.5, 0.001, 0.025);
        break;
      default:
        this.noise(v, d, t, 'white', 'bandpass', 1300, 1000, 1.6, a * 0.8, 0.0005, 0.02);
        this.osc(v, d, t, 'triangle', 340, 200, 0.04, a * 0.35, 0.001, 0.03);
    }
    return true;
  }

  /** The movie ricochet: a round tumbling off a hard surface, a whining glide with a fast wobble ("pee-yow"). */
  ricochet(pos: Vec3Like, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 4, pos, { send: 0.3, ref, maxDist });
    if (!v) return false;
    this.count('ricochet');
    const ac = this.ac;
    const t = this.now + 0.002;
    const dur = rnd(0.22, 0.42);
    const f0 = rnd(2600, 4200);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f0 * rnd(0.28, 0.45), t + dur);
    const lfo = ac.createOscillator();
    lfo.frequency.value = rnd(28, 55);
    const lg = v.add(ac.createGain());
    lg.gain.value = f0 * 0.025;
    lfo.connect(lg);
    lg.connect(o.frequency);
    const g = v.add(ac.createGain());
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level * 0.3, t + 0.012);
    g.gain.setTargetAtTime(0, t + dur * 0.45, dur * 0.25);
    o.connect(g);
    g.connect(v.out);
    v.src(o, t, t + dur + 0.12);
    v.src(lfo, t, t + dur + 0.12);
    this.noise(v, v.out, t, 'white', 'highpass', 4000, 4000, 0.7, level * 0.4, 0.0003, 0.006);
    return true;
  }

  /** A spent casing bouncing on the road. */
  casing(pos: Vec3Like, level: number): boolean {
    const v = this.voice('sfx', 2, pos, { send: 0.08, ref: 4, maxDist: 60 });
    if (!v) return false;
    this.count('casing');
    const t = this.now + 0.002;
    if (!this.play(v, v.out, t, pick(this.bank.brass), rnd(0.85, 1.25), level)) {
      this.partials(v, v.out, t, rnd(3800, 5200), [1, 1.52, 2.33], [1, 0.55, 0.3], [0.05, 0.035, 0.02], level * 0.3);
    }
    return true;
  }

  /** A round cracking past your head (the supersonic snap + its whizz). */
  bulletSnap(pos: Vec3Like, level: number): boolean {
    const v = this.voice('sfx', 5, pos, { send: 0.1, ref: 3, maxDist: 40 });
    if (!v) return false;
    this.count('bulletSnap');
    const t = this.now + 0.002;
    if (!this.play(v, v.out, t, this.bank.snap, rnd(0.9, 1.15), level)) {
      this.noise(v, v.out, t, 'white', 'highpass', 3000, 3000, 0.7, level * 0.9, 0.0002, 0.004);
      this.noise(v, v.out, t, 'white', 'bandpass', 4200, 1000, 2.5, level * 0.5, 0.002, 0.035);
    }
    return true;
  }

  /** A rocket tearing past: a roaring whoosh sweeping down through the band (Doppler). */
  rocketPass(pos: Vec3Like, level: number): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.22, ref: 10, maxDist: 140 });
    if (!v) return false;
    this.count('rocketPass');
    const t = this.now + 0.002;
    this.noise(v, v.out, t, 'pink', 'bandpass', 2600, 600, 0.8, level, 0.16, 0.2, 0.04);
    this.noise(v, v.out, t + 0.05, 'brown', 'lowpass', 500, 220, 0.7, level * 0.7, 0.12, 0.3);
    return true;
  }

  /** Electric hit: a crackle of sparks and a short mains buzz. */
  zap(pos: Vec3Like, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 4, pos, { send: 0.2, ref, maxDist });
    if (!v) return false;
    this.count('zap');
    const t = this.now + 0.002;
    const gr: Grain[] = [];
    let tt = 0;
    for (let k = 0; k < 8; k++) {
      gr.push([tt, level * rnd(0.25, 0.6), rnd(0.003, 0.01)]);
      tt += rnd(0.008, 0.03);
    }
    this.grains(v, v.out, t, 'white', 'highpass', 2200, 0.7, gr);
    this.osc(v, v.out, t, 'sawtooth', 120, 118, 0.1, level * 0.18, 0.004, 0.06, 0.05);
    return true;
  }

  /** Fire hit: a whoomp of flame catching. */
  flameCatch(pos: Vec3Like, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 4, pos, { send: 0.25, ref, maxDist });
    if (!v) return false;
    this.count('flameCatch');
    const t = this.now + 0.002;
    this.noise(v, v.out, t, 'pink', 'bandpass', 400, 1400, 0.7, level * 0.8, 0.04, 0.18);
    this.noise(v, v.out, t, 'brown', 'lowpass', 600, 300, 0.7, level * 0.6, 0.02, 0.22);
    return true;
  }

  /**
   * Weapon handling (centred: it is your gun). cat 0 gun · 1 launcher / explosive / air · 2 beam / weird.
   * switch: a bolt rack (gun), a heavy clunk + servo (launcher), a rising charge whine (beam) · empty: a dry click ·
   * reload: magazine out, slide, CLACK · overheat: a steam hiss and a double warning beep.
   */
  weaponClick(kind: 'switch' | 'empty' | 'reload' | 'overheat', cat: number, level: number): void {
    const v = this.voice('sfx', 7, null);
    if (!v) return;
    this.count('weaponClick');
    const t = this.now + 0.004;
    const d = v.out;
    const a = level;
    switch (kind) {
      case 'switch':
        if (cat === 2) {
          this.osc(v, d, t, 'sine', 300, 1400, 0.32, a * 0.22, 0.02, 0.08, 0.28);
          this.noise(v, d, t + 0.33, 'white', 'bandpass', 2600, 2600, 4, a * 0.4, 0.0005, 0.006);
        } else if (cat === 1) {
          this.thump(v, d, t, a * 0.6, 140, 70, 0.05);
          this.noise(v, d, t, 'white', 'bandpass', 900, 700, 2, a * 0.5, 0.0008, 0.02);
          this.osc(v, d, t + 0.06, 'sawtooth', 300, 620, 0.14, a * 0.05, 0.01, 0.05, 0.1);
          this.noise(v, d, t + 0.22, 'white', 'bandpass', 2000, 2000, 3, a * 0.45, 0.0005, 0.008);
        } else {
          this.noise(v, d, t, 'white', 'bandpass', 2200, 2200, 3, a * 0.6, 0.0005, 0.007);
          this.noise(v, d, t + 0.03, 'white', 'bandpass', 1400, 900, 2, a * 0.25, 0.004, 0.02);
          this.noise(v, d, t + 0.075, 'white', 'bandpass', 1600, 1600, 3, a * 0.75, 0.0005, 0.009);
          this.thump(v, d, t + 0.075, a * 0.3, 300, 200, 0.02);
        }
        break;
      case 'empty':
        this.noise(v, d, t, 'white', 'bandpass', 2800, 2800, 5, a * 0.7, 0.0003, 0.004);
        this.osc(v, d, t, 'triangle', 900, 700, 0.02, a * 0.08, 0.001, 0.01);
        break;
      case 'reload':
        this.noise(v, d, t, 'white', 'bandpass', 1900, 1900, 3, a * 0.45, 0.0005, 0.008);
        this.noise(v, d, t + 0.05, 'white', 'bandpass', 2600, 1200, 1.5, a * 0.2, 0.02, 0.03);
        this.noise(v, d, t + 0.14, 'white', 'bandpass', 1300, 1300, 3, a * 0.8, 0.0004, 0.01);
        this.thump(v, d, t + 0.14, a * 0.35, 260, 160, 0.025);
        this.partials(v, d, t + 0.14, rnd(1800, 2300), [1, 1.6, 2.4], [1, 0.5, 0.25], [0.03, 0.02, 0.012], a * 0.1);
        break;
      case 'overheat':
        this.noise(v, d, t, 'white', 'highpass', 3000, 5000, 0.7, a * 0.35, 0.02, 0.3);
        this.osc(v, d, t + 0.02, 'triangle', 1800, 1800, 0, a * 0.12, 0.003, 0.012, 0.05);
        this.osc(v, d, t + 0.13, 'triangle', 1800, 1800, 0, a * 0.12, 0.003, 0.012, 0.05);
        break;
    }
  }

  /**
   * H05 ki strings (centred: it is your power). take: a deep thrum swelling under a rising shimmer + a plucked string
   * bending down · snap: the string whips home (delay s after the impact): a crack, a falling whip, a low thump, the
   * string ringing down · lost: a soft falling twang (let go).
   */
  kiString(kind: 'take' | 'snap' | 'lost', level: number, delay = 0): void {
    const v = this.voice('sfx', 6, null);
    if (!v) return;
    this.count('kiString');
    const t = this.now + 0.004 + Math.max(0, delay);
    const d = v.out;
    const a = level;
    if (kind === 'take') {
      this.osc(v, d, t, 'sine', 52, 78, 0.5, a * 0.5, 0.12, 0.45, 0.25);
      this.osc(v, d, t, 'triangle', 104, 156, 0.5, a * 0.12, 0.1, 0.4, 0.2);
      this.noise(v, d, t, 'pink', 'bandpass', 700, 5200, 6, a * 0.22, 0.25, 0.35, 0.1);
      this.osc(v, d, t + 0.05, 'triangle', 330, 262, 0.35, a * 0.16, 0.003, 0.5);
      this.osc(v, d, t + 0.05, 'sine', 495, 393, 0.35, a * 0.08, 0.003, 0.35);
    } else if (kind === 'snap') {
      this.noise(v, d, t, 'white', 'highpass', 3500, 3500, 0.7, a * 0.9, 0.0005, 0.012);
      this.noise(v, d, t + 0.004, 'white', 'bandpass', 6500, 900, 3, a * 0.45, 0.002, 0.05);
      this.thump(v, d, t + 0.01, a * 0.55, 120, 45, 0.12);
      this.osc(v, d, t + 0.02, 'triangle', 660, 220, 0.25, a * 0.1, 0.002, 0.25);
    } else {
      this.osc(v, d, t, 'triangle', 300, 150, 0.4, a * 0.1, 0.004, 0.35);
      this.noise(v, d, t, 'pink', 'bandpass', 2500, 800, 4, a * 0.12, 0.01, 0.2);
    }
  }

  // ─────────────────────── H01 · the ki hero ───────────────────────
  /** A punch landing: a meaty low thud, a skin crack and a short ki zing (kick = heavier). power 0..1. */
  heroPunch(pos: Vec3Like, power: number, kick: boolean): void {
    const v = this.voice('sfx', 8, pos, { send: 0.22, ref: 14, maxDist: 900 });
    if (!v) return;
    this.count('heroPunch');
    const t = this.now + 0.003;
    const d = v.out;
    const a = 0.9 * clamp(0.55 + 0.45 * power, 0.3, 1.1) * (kick ? 1.15 : 1);
    this.thump(v, d, t, a, kick ? 95 : 120, kick ? 38 : 48, kick ? 0.13 : 0.09);
    this.noise(v, d, t, 'brown', 'lowpass', 1400, 400, 0.7, a * 0.9, 0.001, kick ? 0.12 : 0.07);
    this.noise(v, d, t, 'white', 'highpass', 2600, 2600, 0.7, a * 0.55, 0.0005, 0.018);
    this.osc(v, d, t + 0.005, 'triangle', kick ? 620 : 880, kick ? 300 : 420, 0.12, a * 0.09, 0.002, 0.1);
    this.play(v, d, t + 0.01, pick(this.bank.crunch), rnd(1.3, 1.6), a * 0.25 * power, 5000);
  }

  /** Take-off / dash: a crack of air, a rising whoosh and a sub punch. */
  heroCrack(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 8, pos, { send: 0.3, ref: 20, maxDist: 2500 });
    if (!v) return;
    this.count('heroCrack');
    const t = this.now + 0.003;
    const d = v.out;
    const a = clamp(0.5 + 0.5 * k, 0.3, 1.2);
    this.noise(v, d, t, 'white', 'highpass', 1800, 1800, 0.7, a * 0.85, 0.0004, 0.022);
    this.thump(v, d, t, a * 0.8, 90, 34, 0.16);
    this.noise(v, d, t + 0.01, 'pink', 'bandpass', 380, 2600, 1.4, a * 0.55, 0.06, 0.32, 0.05);
  }

  /** The sound barrier: the double crack of an N-wave, a rolling rumble under it. */
  sonicBoom(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 10, pos, { send: 0.7, ref: 60, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('sonicBoom');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.8 * k, 0.4, 1.3);
    for (let i = 0; i < 2; i++) {
      const ti = t + i * 0.11;
      this.noise(v, d, ti, 'white', 'highpass', 900, 900, 0.7, a, 0.0003, 0.03);
      this.noise(v, d, ti, 'brown', 'lowpass', 2200, 300, 0.7, a * 0.9, 0.001, 0.09);
      this.thump(v, d, ti, a * 0.9, 70, 26, 0.22);
    }
    this.noise(v, d, t + 0.18, 'brown', 'lowpass', 500, 120, 0.7, a * 0.6, 0.05, 1.2);
    this.play(v, d, t + 0.02, pick(this.bank.boom), rnd(1.4, 1.7), a * 0.45, 7000);
  }

  /** A superhero landing: the ground cracks, a deep boom, debris rain. speed m/s. */
  heroLand(pos: Vec3Like, speed: number): void {
    const s = clamp(speed / 300, 0.15, 1.6);
    const v = this.voice('sfx', 10, pos, { send: 0.6, ref: 25 + 40 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('heroLand');
    const t = this.now + 0.004;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.45 + 0.5 * s);
    this.thump(v, d, t, a, 75, 24, 0.3 + 0.25 * s);
    this.noise(v, d, t, 'white', 'highpass', 1500, 1500, 0.7, a * 0.6, 0.0005, 0.03);
    if (!this.play(v, d, t, pick(this.bank.boom), rnd(0.8, 1) / Math.sqrt(s + 0.3), a * 0.8)) this.noise(v, d, t, 'brown', 'lowpass', 1800, 150, 0.7, a, 0.003, 0.7);
    this.play(v, d, t + 0.02, pick(this.bank.crunch), rnd(0.55, 0.7), a * 0.7, 6000);
    this.play(v, d, t + 0.25, pick(this.bank.debris), rnd(0.8, 0.95), a * 0.55);
  }

  // ─────────────────────── H02 · ki blasts, Nova Beam, ground pound ───────────────────────
  /** A ki blast leaving the palm: a bright zap falling in pitch, an air crack and a soft thump. */
  kiBlast(pos: Vec3Like): void {
    const v = this.voice('sfx', 6, pos, { send: 0.25, ref: 12, maxDist: 700 });
    if (!v) return;
    this.count('kiBlast');
    const t = this.now + 0.003;
    const d = v.out;
    const p = rnd(0.92, 1.1);
    this.osc(v, d, t, 'sawtooth', 1500 * p, 420 * p, 0.12, 0.07, 0.002, 0.09);
    this.osc(v, d, t, 'sine', 900 * p, 260 * p, 0.14, 0.16, 0.002, 0.12);
    this.noise(v, d, t, 'white', 'bandpass', 5200, 1800, 1.2, 0.3, 0.001, 0.05);
    this.thump(v, d, t, 0.32, 150, 60, 0.07);
  }

  /**
   * The Nova Beam leaves his palms: a split-second inhale, then the crack of the air giving way, a whoosh opening
   * upward and a sub drop under it (c = charge 0..1).
   */
  novaRelease(pos: Vec3Like, c: number): void {
    const v = this.voice('sfx', 9, pos, { send: 0.45, ref: 30, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('novaRelease');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.6 + 0.6 * c, 0.5, 1.2);
    this.noise(v, d, t, 'white', 'highpass', 1400, 1400, 0.7, a * 0.9, 0.0005, 0.04);
    this.thump(v, d, t, a * 0.95, 85, 28, 0.3 + 0.2 * c);
    this.noise(v, d, t + 0.01, 'pink', 'bandpass', 260, 3800, 1.1, a * 0.7, 0.03, 0.5 + 0.3 * c, 0.1);
    this.osc(v, d, t, 'sine', 180, 42, 0.6, a * 0.5, 0.004, 0.5 + 0.3 * c);
    if (c > 0.6) this.play(v, d, t + 0.02, pick(this.bank.boom), rnd(1.3, 1.5), a * 0.5, 6000);
  }

  /** The ground pound: the fist meets the street (a crack + a deep boom), the slab rumble, debris coming down. */
  kiPound(pos: Vec3Like, k: number): void {
    const s = clamp(k, 0.2, 1.4);
    const v = this.voice('sfx', 10, pos, { send: 0.6, ref: 25 + 30 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('kiPound');
    const t = this.now + 0.004;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.55 + 0.45 * s);
    this.noise(v, d, t, 'white', 'highpass', 1700, 1700, 0.7, a * 0.7, 0.0004, 0.025);
    this.thump(v, d, t, a, 70, 22, 0.35 + 0.2 * s);
    if (!this.play(v, d, t, pick(this.bank.boom), rnd(0.85, 1) / Math.sqrt(s + 0.4), a * 0.85)) this.noise(v, d, t, 'brown', 'lowpass', 1600, 140, 0.7, a, 0.003, 0.7);
    this.play(v, d, t + 0.02, pick(this.bank.crunch), rnd(0.5, 0.65), a * 0.7, 5000);
    this.play(v, d, t + 0.3, pick(this.bank.debris), rnd(0.8, 0.95), a * 0.5);
  }

  /** T8-N04 · the earth tears: a long low rip rising in pitch (brown → pink sweep), crackles, a sub heave. k 0.3..1.5 (size). */
  groundTear(pos: Vec3Like, k: number): void {
    const s = clamp(k, 0.3, 1.5);
    const v = this.voice('sfx', 10, pos, { send: 0.65, ref: 40 + 40 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('groundTear');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.5 + 0.4 * s);
    const L = 1.6 + 0.8 * s;
    this.noise(v, d, t, 'brown', 'lowpass', 90, 420, 0.8, a, 0.25, L * 0.5, L * 0.4);
    this.noise(v, d, t + 0.1, 'pink', 'bandpass', 180, 1500, 2.2, a * 0.45, 0.6, L * 0.35, L * 0.3);
    this.osc(v, d, t, 'sine', 32, 48, L, a * 0.7, 0.3, L * 0.4, L * 0.3);
    for (let i = 0; i < 5; i++) this.noise(v, d, t + 0.15 + i * L * 0.16 + Math.random() * 0.1, 'white', 'highpass', 900 + 500 * i, 1200, 0.9, a * 0.35, 0.002, 0.05);
    this.play(v, d, t + 0.05, pick(this.bank.crunch), rnd(0.35, 0.45), a * 0.6, 3000);
    this.play(v, d, t + L * 0.6, pick(this.bank.debris), rnd(0.6, 0.75), a * 0.55);
  }

  /** T8-N04 · a city block thrown: a huge low whoosh (the air shoved aside), rock grinding in it. k 0.3..1.5. */
  slabWhoosh(pos: Vec3Like, k: number): void {
    const s = clamp(k, 0.3, 1.5);
    const v = this.voice('sfx', 8, pos, { send: 0.4, ref: 30 + 30 * s, maxDist: 3000 });
    if (!v) return;
    this.count('slabWhoosh');
    const t = this.now + 0.005;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.4 + 0.35 * s);
    this.noise(v, d, t, 'pink', 'bandpass', 160, 900, 1.1, a, 0.18, 0.7, 0.2);
    this.noise(v, d, t, 'brown', 'lowpass', 220, 90, 0.7, a * 0.8, 0.1, 0.9);
    this.play(v, d, t + 0.05, pick(this.bank.debris), rnd(0.45, 0.55), a * 0.4);
  }

  /** T8-N04 · a slab lands / shatters: the crunch of a thousand tons of rock, a sub drop, a long gravel tail. k 0.3..2. */
  slabCrunch(pos: Vec3Like, k: number): void {
    const s = clamp(k, 0.3, 2);
    const v = this.voice('sfx', 10, pos, { send: 0.75, ref: 50 + 50 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('slabCrunch');
    const t = this.now + 0.004;
    const d = this.farLp(v, this.sp.dist);
    const a = CONFIG.audio.plane.boomLevel * (0.6 + 0.3 * s);
    this.noise(v, d, t, 'white', 'highpass', 1200, 1200, 0.7, a * 0.6, 0.0005, 0.05);
    this.thump(v, d, t, a, 60, 20, 0.5 + 0.3 * s);
    this.play(v, d, t, pick(this.bank.boom), rnd(0.7, 0.85), a * 0.9);
    this.play(v, d, t + 0.01, pick(this.bank.crunch), rnd(0.4, 0.55), a * 0.85, 4000);
    this.play(v, d, t + 0.12, pick(this.bank.crunch), rnd(0.55, 0.7), a * 0.6, 3000);
    this.noise(v, d, t + 0.2, 'brown', 'lowpass', 300, 120, 0.7, a * 0.7, 0.2, 1.2 + s, 0.4);
    this.play(v, d, t + 0.5, pick(this.bank.debris), rnd(0.7, 0.85), a * 0.5);
  }

  /**
   * H06 · the hull gives way at altitude: the crack of the skin tearing, a pressure "pop" in your ears, then the roar of
   * the cabin air rushing out through the hole (a falling, howling band) with paper and debris rattling in it. k 0..1.2.
   */
  decompress(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 9, pos, { send: 0.3, ref: 18, maxDist: 1500 });
    if (!v) return;
    this.count('decompress');
    const t = this.now + 0.003;
    const d = v.out;
    const a = clamp(0.55 + 0.45 * k, 0.4, 1.2);
    this.noise(v, d, t, 'white', 'highpass', 2200, 2200, 0.7, a * 0.8, 0.0004, 0.03);
    this.thump(v, d, t, a * 0.95, 64, 22, 0.3);
    this.play(v, d, t + 0.005, pick(this.bank.crunch), rnd(0.7, 0.85), a * 0.6, 5000);
    // the rush: a band sweeping down (pressure falling), a howl on top, the brown body under it
    this.noise(v, d, t + 0.02, 'pink', 'bandpass', 2400, 420, 1.6, a * 0.9, 0.03, 1.1 + 0.5 * k, 0.15);
    this.noise(v, d, t + 0.02, 'white', 'bandpass', 900, 380, 9, a * 0.35, 0.05, 0.9, 0.2);
    this.noise(v, d, t + 0.01, 'brown', 'lowpass', 900, 160, 0.7, a * 0.8, 0.02, 1.0 + 0.4 * k, 0.1);
    this.play(v, d, t + 0.18, pick(this.bank.debris), rnd(1.1, 1.3), a * 0.35, 6000);
  }

  /**
   * C07 · a canopy opening: the pilot-chute rustle, the lines whipping out, then the SNAP of the inflation (a big
   * fabric crack + low whump) ~0.3–0.45 s later, a flutter settling. k 0..1 (formation canopies quieter).
   */
  canopySnap(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 7, pos, { send: 0.18, ref: 12, maxDist: 900 });
    if (!v) return;
    this.count('canopySnap');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.5 + 0.5 * k, 0.3, 1.1);
    this.noise(v, d, t, 'pink', 'bandpass', 900, 2600, 0.9, a * 0.35, 0.05, 0.25, 0.1); // the bag out, rustle
    this.noise(v, d, t + 0.12, 'white', 'bandpass', 3200, 1800, 1.4, a * 0.25, 0.02, 0.12); // lines whip
    const ts = t + 0.32 + Math.random() * 0.12;
    this.noise(v, d, ts, 'white', 'highpass', 1500, 900, 0.7, a * 0.9, 0.0006, 0.06); // SNAP
    this.thump(v, d, ts, a * 0.85, 95, 38, 0.16); // whump of the inflation
    this.noise(v, d, ts + 0.01, 'brown', 'lowpass', 500, 180, 0.7, a * 0.55, 0.004, 0.22);
    this.noise(v, d, ts + 0.08, 'pink', 'bandpass', 600, 380, 2.5, a * 0.22, 0.05, 0.7, 0.2, 1.6); // flutter settling
  }

  /** C07 · fabric flapping away (cut-away canopy) / the wingsuit cracking open (k smaller). */
  canopyFlap(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 6, pos, { send: 0.12 });
    if (!v) return;
    this.count('canopyFlap');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.4 + 0.5 * k, 0.3, 1);
    for (let i = 0; i < 4; i++) this.noise(v, d, t + i * (0.07 + 0.03 * Math.random()), 'white', 'bandpass', 1400 + 500 * Math.random(), 700, 1.2, a * (0.5 - i * 0.09), 0.002, 0.05);
    this.noise(v, d, t, 'pink', 'bandpass', 700, 300, 1.5, a * 0.3, 0.02, 0.5, 0.1);
  }

  /** C08 · an ejection seat's rocket: a cracking pop (the canopy cord), a short roaring burn and a hiss trailing off. */
  seatRocket(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 7, pos, { send: 0.3, ref: 14, maxDist: 1600 });
    if (!v) return;
    this.count('seatRocket');
    const t = this.now + 0.003;
    const d = v.out;
    const a = clamp(0.5 + 0.5 * k, 0.3, 1);
    this.noise(v, d, t, 'white', 'highpass', 2600, 2600, 0.7, a * 0.7, 0.001, 0.03);
    this.noise(v, d, t + 0.03, 'brown', 'lowpass', 900, 260, 0.8, a * 0.9, 0.02, 0.55);
    this.noise(v, d, t + 0.03, 'pink', 'bandpass', 1800, 500, 0.9, a * 0.55, 0.03, 0.5, 0.05);
    this.osc(v, d, t + 0.02, 'sawtooth', 70, 45, 0.5, a * 0.15, 0.01, 0.4, 0.1);
    this.noise(v, d, t + 0.4, 'white', 'bandpass', 3000, 1200, 1.2, a * 0.2, 0.05, 0.9);
  }

  /** C08 · a car door forced open from inside: a metal creak and a bang against its stop. */
  doorBurst(pos: Vec3Like): void {
    const v = this.voice('sfx', 5, pos, { send: 0.15, ref: 6, maxDist: 160 });
    if (!v) return;
    this.count('doorBurst');
    const t = this.now + 0.003;
    const d = v.out;
    this.osc(v, d, t, 'sawtooth', 340, 210, 0.18, 0.12, 0.02, 0.18, 0.08);
    this.noise(v, d, t, 'pink', 'bandpass', 1300, 800, 6, 0.25, 0.02, 0.16);
    this.noise(v, d, t + 0.2, 'brown', 'lowpass', 700, 300, 0.8, 0.6, 0.003, 0.12);
    this.noise(v, d, t + 0.2, 'white', 'bandpass', 2400, 1600, 2, 0.25, 0.002, 0.06);
  }

  /** FR-0004 · getting in: a door handle + the door opening, a door falling shut, a ladder rung, a canopy's motor, its latch. */
  boarding(kind: 'open' | 'shut' | 'rung' | 'canopy' | 'latch', pos: Vec3Like): void {
    const v = this.voice('sfx', 4, pos, { send: 0.12, ref: 5, maxDist: 120 });
    if (!v) return;
    this.count('boarding');
    const t = this.now + 0.003;
    const d = v.out;
    if (kind === 'open') {
      this.noise(v, d, t, 'white', 'bandpass', 2600, 1800, 3, 0.22, 0.002, 0.05);
      this.noise(v, d, t + 0.07, 'brown', 'lowpass', 620, 300, 0.8, 0.4, 0.003, 0.09);
      this.osc(v, d, t + 0.16, 'sawtooth', 230, 300, 0.3, 0.035, 0.05, 0.2, 0.1);
    } else if (kind === 'shut' || kind === 'latch') {
      const a = kind === 'shut' ? 0.75 : 0.45;
      this.noise(v, d, t, 'brown', 'lowpass', 520, 160, 0.8, a, 0.002, 0.16);
      this.noise(v, d, t + 0.015, 'white', 'bandpass', 2100, 1300, 2.5, a * 0.35, 0.002, 0.05);
    } else if (kind === 'rung') {
      this.osc(v, d, t, 'triangle', 520 + Math.random() * 90, 470, 0.05, 0.1, 0.002, 0.12);
      this.noise(v, d, t, 'white', 'bandpass', 3100, 2200, 3, 0.1, 0.002, 0.04);
    } else {
      this.osc(v, d, t, 'sawtooth', 150, 330, 0.35, 0.05, 0.06, 0.5, 0.5);
      this.noise(v, d, t, 'pink', 'bandpass', 1500, 2100, 4, 0.12, 0.08, 0.5, 0.5);
    }
  }

  /** Blink: a short reverse "fwip" and a glassy ping. */
  heroBlink(pos: Vec3Like): void {
    const v = this.voice('sfx', 7, pos, { send: 0.35, ref: 16, maxDist: 900 });
    if (!v) return;
    this.count('heroBlink');
    const t = this.now + 0.003;
    const d = v.out;
    this.noise(v, d, t, 'pink', 'bandpass', 4200, 700, 3, 0.4, 0.04, 0.06);
    this.osc(v, d, t + 0.05, 'sine', 1900, 2600, 0.08, 0.12, 0.002, 0.25);
    this.osc(v, d, t + 0.05, 'triangle', 950, 1300, 0.08, 0.06, 0.002, 0.18);
  }

  // ──────────── H03 rush combos ────────────
  /**
   * A combo hit: a meaty thud whose pitch climbs with the chain (n = 1, 2, 3…), a slap of air, a crunch; the uppercut
   * (heavy) adds a rising whoosh. Escalation is the point: by the 8th hit it rings.
   */
  comboHit(pos: Vec3Like, n: number, power: number, heavy: boolean): void {
    const v = this.voice('sfx', 8, pos, { send: 0.25, ref: 16, maxDist: 1000 });
    if (!v) return;
    this.count('comboHit');
    const t = this.now + 0.003;
    const d = v.out;
    const up = Math.pow(1.06, Math.min(24, Math.max(0, n - 1)));
    const a = clamp(0.55 + 0.45 * power, 0.35, 1.2) * (heavy ? 1.15 : 0.95);
    this.thump(v, d, t, a, (heavy ? 105 : 125) * up, (heavy ? 36 : 50) * up, heavy ? 0.15 : 0.085);
    this.noise(v, d, t, 'brown', 'lowpass', 1500 * up, 420, 0.7, a * 0.85, 0.001, heavy ? 0.14 : 0.07);
    this.noise(v, d, t, 'white', 'highpass', 2800, 2800, 0.7, a * 0.6, 0.0004, 0.02);
    this.osc(v, d, t + 0.004, 'triangle', 760 * up, 360 * up, 0.1, a * 0.08, 0.002, 0.09);
    this.play(v, d, t + 0.008, pick(this.bank.crunch), rnd(1.2, 1.5) * Math.min(1.5, up), a * 0.25 * power, 5200);
    if (heavy) this.noise(v, d, t + 0.02, 'pink', 'bandpass', 300, 2400, 1.3, a * 0.5, 0.04, 0.26, 0.04);
  }

  /** Storm Rush: one of 30 light blows (cheap: 2 nodes), slightly random pitch so the burst reads as a roll. */
  rushTick(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 5, pos, { send: 0.15, ref: 12, maxDist: 600 });
    if (!v) return;
    this.count('rushTick');
    const t = this.now + 0.002;
    const d = v.out;
    const a = clamp(0.35 + 0.4 * k, 0.2, 0.9);
    this.thump(v, d, t, a, rnd(140, 190), rnd(60, 80), 0.05);
    this.noise(v, d, t, 'white', 'bandpass', rnd(1800, 2600), 900, 1.2, a * 0.5, 0.0005, 0.025);
  }

  /** The hammer-fist meets the ground: a crack, a long sub boom, the street caving in, debris raining back. */
  comboHammer(pos: Vec3Like, k: number): void {
    const s = clamp(k, 0.3, 1.6);
    const v = this.voice('sfx', 11, pos, { send: 0.65, ref: 30 + 30 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('comboHammer');
    const t = this.now + 0.004;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.6 + 0.4 * s);
    this.noise(v, d, t, 'white', 'highpass', 1500, 1500, 0.7, a * 0.75, 0.0004, 0.03);
    this.thump(v, d, t, a * 1.05, 64, 18, 0.45 + 0.2 * s);
    this.osc(v, d, t, 'sine', 120, 30, 0.8, a * 0.55, 0.004, 0.7);
    if (!this.play(v, d, t, pick(this.bank.boom), rnd(0.75, 0.9), a * 0.9)) this.noise(v, d, t, 'brown', 'lowpass', 1400, 120, 0.7, a, 0.003, 0.9);
    this.play(v, d, t + 0.03, pick(this.bank.crunch), rnd(0.45, 0.6), a * 0.8, 4500);
    this.play(v, d, t + 0.35, pick(this.bank.debris), rnd(0.75, 0.9), a * 0.55);
  }

  // ──────────── H04 · Ascend forms ────────────
  /**
   * A transformation begins: he stops dead and the world holds its breath. A deep whump, the air sucked in (a pink
   * band sweeping down) and a glassy ping that hangs. k = form 0..1 (gold → violet: deeper).
   */
  formStart(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 8, pos, { send: 0.5, ref: 24, maxDist: 2500 });
    if (!v) return;
    this.count('formStart');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.7 + 0.3 * k, 0.5, 1.1);
    this.osc(v, d, t, 'sine', 78 - 14 * k, 28, 0.6, a * 0.8, 0.01, 0.5);
    this.noise(v, d, t, 'pink', 'bandpass', 3600, 380, 2.2, a * 0.35, 0.22, 0.25);
    this.osc(v, d, t + 0.02, 'sine', 1760 - 300 * k, 1760 - 300 * k, 0, a * 0.06, 0.003, 0.9);
    this.osc(v, d, t + 0.02, 'sine', 2637 - 450 * k, 2637 - 450 * k, 0, a * 0.03, 0.003, 0.6);
  }

  /**
   * The aura bursts out (k = form 0..1): Kestrel's shout (formant 'a' → 'o', a deep chest voice, cinematic only), the
   * air cracking, a long sub drop, the boom body, a ki shimmer ringing at the form's pitch, debris coming down.
   */
  formBurst(pos: Vec3Like, k: number, cinematic: boolean): void {
    const s = clamp(0.5 + k, 0.4, 1.6);
    const v = this.voice('sfx', 11, pos, { send: 0.6, ref: 30 + 30 * s, maxDist: CONFIG.audio.farMaxDistance });
    if (!v) return;
    this.count('formBurst');
    const ac = this.ac;
    const t = this.now + 0.004;
    const d = v.out;
    const a = CONFIG.audio.plane.boomLevel * (0.55 + 0.4 * s) * (cinematic ? 1 : 0.75);
    // the shout (starts a hair before the boom: he lets it out)
    const dur = cinematic ? 0.85 : 0.32;
    const f0 = 118 - 10 * k;
    const src = ac.createOscillator();
    src.type = 'sawtooth';
    src.frequency.setValueAtTime(f0 * 0.92, t);
    src.frequency.linearRampToValueAtTime(f0 * 1.28, t + dur * 0.25);
    src.frequency.linearRampToValueAtTime(f0 * 1.12, t + dur * 0.8);
    src.frequency.linearRampToValueAtTime(f0 * 0.95, t + dur);
    const sum = v.add(ac.createGain());
    for (let i = 0; i < 3; i++) {
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = VOCAL_Q[i];
      bp.frequency.setValueAtTime(VOWELS.a[i], t);
      bp.frequency.linearRampToValueAtTime(VOWELS.o[i], t + dur);
      const g = v.add(ac.createGain());
      g.gain.value = VOCAL_G[i];
      src.connect(bp);
      bp.connect(g);
      g.connect(sum);
    }
    const env = v.add(ac.createGain());
    const lv = (cinematic ? 0.5 : 0.35) * clamp(0.8 + 0.3 * k, 0.6, 1.2);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(lv, t + 0.04);
    env.gain.linearRampToValueAtTime(lv * 0.8, t + dur * 0.75);
    env.gain.linearRampToValueAtTime(0, t + dur);
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 3200;
    sum.connect(env);
    env.connect(lp);
    lp.connect(d);
    v.src(src, t, t + dur + 0.05);
    this.noise(v, d, t, 'white', 'bandpass', 1500, 900, 1, lv * 0.35, 0.01, dur * 0.4);
    // the release: crack, sub drop, boom, shimmer, debris
    const tb = t + (cinematic ? 0.06 : 0.02);
    this.noise(v, d, tb, 'white', 'highpass', 1300, 1300, 0.7, a * 0.75, 0.0004, 0.03);
    this.osc(v, d, tb, 'sine', 96, 22, 0.9 + 0.3 * k, a * 0.75, 0.004, 0.6 + 0.3 * k);
    if (!this.play(v, d, tb, pick(this.bank.boom), rnd(0.8, 0.92) / Math.sqrt(s), a * 0.85, 4500)) this.noise(v, d, tb, 'brown', 'lowpass', 1500, 130, 0.7, a, 0.003, 0.8);
    const fp = 440 * Math.pow(2, -k * 0.5);
    this.osc(v, d, tb + 0.01, 'triangle', fp * 2, fp * 2.02, 1, a * 0.05, 0.004, 1.1);
    this.osc(v, d, tb + 0.01, 'triangle', fp * 3, fp * 2.98, 1, a * 0.035, 0.004, 0.9);
    this.osc(v, d, tb + 0.01, 'sine', fp * 4.01, fp * 4.01, 0, a * 0.025, 0.004, 1.3);
    if (cinematic) this.play(v, d, tb + 0.35, pick(this.bank.debris), rnd(0.8, 0.95), a * 0.5);
  }

  /** Back to base: a falling sigh (pink band sinking) and a soft sine gliding down. */
  powerDown(pos: Vec3Like, k: number): void {
    const v = this.voice('sfx', 6, pos, { send: 0.3, ref: 14, maxDist: 600 });
    if (!v) return;
    this.count('powerDown');
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.5 + 0.3 * k, 0.4, 0.9);
    this.noise(v, d, t, 'pink', 'bandpass', 2400, 300, 2.4, a * 0.4, 0.03, 0.35, 0.15);
    this.osc(v, d, t, 'sine', 440 - 60 * k, 170, 0.55, a * 0.08, 0.01, 0.4);
    this.osc(v, d, t, 'triangle', 220 - 30 * k, 90, 0.55, a * 0.05, 0.01, 0.35);
  }

  // ──────────── creaks & giant falls (F11 slice 4: W04 giantFall / giantImpact, D03 collapse.*, D02) ────────────
  /**
   * The F11 far-sound filter: lowpass 9 kHz at 500 m → 300 Hz at 8 km (exponential), on top of the listener's own
   * air absorption (which stops at 2.2 kHz past 3 km). Returns the node a recipe connects into.
   */
  private farLp(v: Voice, dist: number): AudioNode {
    if (dist < 500) return v.out;
    const f = v.add(this.ac.createBiquadFilter());
    f.type = 'lowpass';
    f.Q.value = 0.5;
    f.frequency.value = farCutoff(dist);
    f.connect(v.out);
    return f;
  }

  /**
   * Water hits fire (fx.extinguish): a sizzling crackle that collapses into a long white hiss of steam, a soft wet
   * thud under it. sz ≈ fire size in metres (0.5 small patch … 9 nuke crater fire).
   */
  steamHiss(pos: Vec3Like, sz: number): boolean {
    const k = Math.min(1, Math.max(0, sz / 6));
    const v = this.voice('sfx', 3, pos, { send: 0.25 + 0.2 * k, ref: 6 + 10 * k, maxDist: 220 + 300 * k });
    if (!v) return false;
    this.count('steamHiss');
    const t = this.now + 0.005;
    const d = this.farLp(v, this.sp.dist);
    const a = 0.5 + 0.4 * k;
    // sizzle: bright crackly band, fast
    this.noise(v, d, t, 'white', 'bandpass', 5200, 3400, 1.4, a * 0.35, 0.01, 0.25, 0.05, 1.6);
    // the steam: a long highpassed hiss that drifts down as the plume rises
    this.noise(v, d, t + 0.04, 'white', 'highpass', 3800, 2200, 0.6, a * 0.42, 0.08, 0.9 + 1.2 * k, 0.25 + 0.4 * k);
    // body: a muffled wet whump of the boil-off
    this.noise(v, d, t, 'brown', 'lowpass', 600, 180, 0.7, a * 0.4, 0.02, 0.3 + 0.3 * k);
    return true;
  }

  /**
   * F11 slice 6 (D05 wildfire): a fire catching big / a fire whirl spinning up. The air is sucked in (a rising pink
   * rush), then the WHOOMP of the flame front (brown body bright → dark + a sub thump), then the flames tearing (hiss).
   * sz 0..1. `delay` s: scheduled late on the audio clock (distance / 343: no queue slot needed).
   */
  fireWhoomp(pos: Vec3Like, sz: number, level: number, ref: number, maxDist: number, delay = 0): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.35 + 0.25 * sz, ref, maxDist });
    if (!v) return false;
    this.count('fireWhoomp');
    const t = this.now + 0.005 + Math.max(0, Math.min(30, delay));
    const d = this.farLp(v, this.sp.dist);
    const a = level;
    this.noise(v, d, t, 'pink', 'bandpass', 260, 1300 + 900 * sz, 0.9, a * 0.32, 0.22 + 0.25 * sz, 0.1);
    const t1 = t + 0.2 + 0.25 * sz;
    this.noise(v, d, t1, 'brown', 'lowpass', 1500 + 600 * sz, 150, 0.7, a, 0.025, 0.45 + 0.9 * sz, 0.08 + 0.2 * sz);
    this.thump(v, d, t1, a * (0.45 + 0.45 * sz), 72, 30, 0.22 + 0.35 * sz);
    this.noise(v, d, t1 + 0.06, 'white', 'highpass', 2600, 1700, 0.5, a * 0.16, 0.06, 0.5 + 0.8 * sz, 0.2 * sz);
    return true;
  }

  // ─────────────────────────────── Y10 fireworks ───────────────────────────────
  // Every recipe takes `delay` (s): scheduled late on the audio clock (distance / 343: no queue slot needed).

  /** Y10: a mortar fires: the deep tube THUMP + a short powder hiss as the shell leaves. */
  fwLaunch(pos: Vec3Like, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', 3, pos, { send: 0.45, ref, maxDist });
    if (!v) return false;
    this.count('fwLaunch');
    const t = this.now + 0.004 + Math.max(0, Math.min(20, delay));
    const d = this.farLp(v, this.sp.dist);
    this.thump(v, d, t, level, rnd(105, 135), 38, 0.13);
    this.noise(v, d, t, 'brown', 'lowpass', 900, 220, 0.7, level * 0.6, 0.002, 0.07);
    this.noise(v, d, t + 0.01, 'pink', 'highpass', 1400, 3800, 0.6, level * 0.18, 0.02, 0.18);
    return true;
  }

  /** Y10: a whistling shell climbing (a rising glide that wavers), `dur` s. */
  fwWhistle(pos: Vec3Like, dur: number, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', 2, pos, { send: 0.5, ref, maxDist });
    if (!v) return false;
    this.count('fwWhistle');
    const t = this.now + 0.004 + Math.max(0, Math.min(20, delay));
    const d = this.farLp(v, this.sp.dist);
    const f0 = rnd(700, 950);
    this.osc(v, d, t, 'triangle', f0, f0 * rnd(2.4, 3.1), dur, level * 0.22, 0.08, 0.12, dur);
    this.osc(v, d, t, 'sine', f0 * 2.01, f0 * 6, dur, level * 0.05, 0.1, 0.1, dur);
    this.noise(v, d, t, 'white', 'bandpass', 2400, 5200, 3, level * 0.06, 0.1, 0.1, dur);
    return true;
  }

  /**
   * Y10: a shell bursts: the BOOM (sharp crack + baked body + sub thump), its echo off the city a beat later, and for
   * k ≥ 1.4 (salutes) a white-hot report that rattles. sz 0.5..2.
   */
  fwBoom(pos: Vec3Like, sz: number, salute: boolean, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', salute ? 7 : 5, pos, { send: 0.7, ref, maxDist });
    if (!v) return false;
    this.count('fwBoom');
    const t = this.now + 0.004 + Math.max(0, Math.min(20, delay));
    const d = this.farLp(v, this.sp.dist);
    const a = level * (salute ? 1.35 : 1);
    this.noise(v, d, t, 'white', 'highpass', salute ? 1200 : 1800, 1500, 0.7, a * (salute ? 0.95 : 0.55), 0.0004, salute ? 0.03 : 0.018);
    if (!this.play(v, d, t, pick(this.bank.boom), rnd(1.05, 1.35) / Math.sqrt(sz), a * 0.75, salute ? 12000 : 7000)) {
      this.noise(v, d, t, 'brown', 'lowpass', 2200, 140, 0.7, a, 0.003, 0.5);
    }
    this.thump(v, d, t, a * 0.7, salute ? 95 : 70, 28, 0.2 + 0.15 * sz);
    // the city answers: a softer, darker copy
    const echo = t + rnd(0.45, 1.1);
    if (!this.play(v, d, echo, pick(this.bank.boom), rnd(0.8, 1.0), a * 0.28, 900)) this.noise(v, d, echo, 'brown', 'lowpass', 600, 120, 0.7, a * 0.3, 0.01, 0.6);
    if (salute) this.noise(v, d, t + 0.02, 'white', 'bandpass', 3200, 1800, 1.2, a * 0.2, 0.005, 0.35);
    return true;
  }

  /** Y10: crackle: a fizzing run of `n` tiny pops spread over `spread` s (one voice). */
  fwCrackle(pos: Vec3Like, n: number, spread: number, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', 2, pos, { send: 0.5, ref, maxDist });
    if (!v) return false;
    this.count('fwCrackle');
    const t = this.now + 0.004 + Math.max(0, Math.min(20, delay));
    const d = this.farLp(v, this.sp.dist);
    const m = Math.max(4, Math.min(48, Math.round(n)));
    const g: Grain[] = [];
    for (let k = 0; k < m; k++) g.push([Math.random() * Math.random() * spread, level * rnd(0.25, 1), rnd(0.002, 0.007)]);
    this.grains(v, d, t, 'white', 'highpass', rnd(1800, 3200), 0.8, g);
    this.noise(v, d, t, 'white', 'bandpass', 5200, 3000, 0.9, level * 0.07, 0.05, spread * 0.4, spread * 0.3);
    return true;
  }

  /**
   * A structure / giant gives way at its base. sz 0..1 (≈ log size: 20 m chimney → 0, 3 km titan → 1): bigger = deeper
   * and longer. Wood / bone splinter in an accelerating run of cracks before the trunk lets go; soft (giant mushrooms)
   * rips and gives; metal shears with a ping and a shriek; stone / concrete / crystal / ice fracture and grind.
   */
  structCrack(pos: Vec3Like, mat: CreakMat, sz: number, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 9, pos, { send: 0.55 + 0.25 * sz, ref, maxDist });
    if (!v) return false;
    this.count('structCrack');
    const t = this.now + 0.005;
    const d = this.farLp(v, this.sp.dist);
    const fk = 1.25 - 0.8 * sz;
    const a = level;
    if (mat === 'wood' || mat === 'bone') {
      const g: Grain[] = [];
      let tt = 0;
      let gap = 0.16 + 0.2 * sz;
      const n = 6 + Math.round(5 * sz);
      for (let k = 0; k < n; k++) {
        g.push([tt, a * rnd(0.25, 0.55) * (0.6 + (0.4 * k) / n), rnd(0.012, 0.035) * (1 + sz)]);
        tt += gap * rnd(0.6, 1.3);
        gap *= 0.78;
      }
      this.grains(v, d, t, 'white', 'bandpass', 1300 * fk, 1.1, g);
      const T = t + tt; // the trunk lets go
      this.noise(v, d, T, 'white', 'highpass', 1100, 1100, 0.7, a * 0.8, 0.0005, 0.025 + 0.03 * sz);
      this.noise(v, d, T, 'white', 'bandpass', 260 * fk, 120 * fk, 2.5, a * 1.4, 0.002, 0.25 + 0.45 * sz);
      this.thump(v, d, T, a, 90 * fk, 28, 0.3 + 0.6 * sz);
      this.play(v, d, T, pick(this.bank.crunch), rnd(0.45, 0.6) * (0.6 + 0.4 * fk), a * 0.8, 5000);
      if (mat === 'wood') this.play(v, d, T + 0.05, pick(this.bank.tear), rnd(0.3, 0.42), a * 0.3, 2500); // fibres ripping
    } else if (mat === 'soft') {
      const g: Grain[] = [];
      for (let k = 0; k < 10; k++) g.push([k * rnd(0.03, 0.06), a * 0.4 * (1 - k / 12), rnd(0.02, 0.05)]);
      this.grains(v, d, t, 'pink', 'bandpass', 700 * fk, 1.5, g);
      this.noise(v, d, t, 'pink', 'bandpass', 300 * fk, 1100 * fk, 1.8, a * 0.9, 0.08, 0.35 + 0.3 * sz, 0.3);
      this.thump(v, d, t + 0.25, a * 0.8, 70 * fk, 30, 0.35 + 0.4 * sz);
      this.noise(v, d, t + 0.2, 'brown', 'lowpass', 500, 160, 0.7, a * 0.7, 0.02, 0.4 + 0.5 * sz);
    } else if (mat === 'metal') {
      this.partials(v, d, t, rnd(500, 800) * fk, [1, 2.76, 5.4, 8.9], [1, 0.5, 0.3, 0.15], [0.6, 0.35, 0.2, 0.1], a * 0.2);
      if (!this.play(v, d, t + 0.04, pick(this.bank.tear), rnd(0.55, 0.8) * fk, a * 0.9)) this.noise(v, d, t + 0.04, 'white', 'bandpass', 2600, 1400, 6, a * 0.6, 0.01, 0.4);
      this.thump(v, d, t, a * 0.8, 85 * fk, 30, 0.3 + 0.5 * sz);
      this.noise(v, d, t, 'white', 'highpass', 1800, 1800, 0.7, a * 0.6, 0.0005, 0.02);
    } else {
      const bright = mat === 'crystal' || mat === 'ice' ? 1.8 : 1;
      this.noise(v, d, t, 'white', 'highpass', 1400 * bright, 1400 * bright, 0.7, a * 0.9, 0.0004, 0.02 + 0.02 * sz);
      this.thump(v, d, t, a, 75 * fk, 24, 0.35 + 0.6 * sz);
      if (!this.play(v, d, t, pick(this.bank.boom), rnd(0.55, 0.7) * (0.7 + 0.3 * fk), a * 0.7, 2500)) this.noise(v, d, t, 'brown', 'lowpass', 1500, 150, 0.7, a * 0.8, 0.004, 0.6);
      const g: Grain[] = [];
      let tt = 0.04;
      for (let k = 0; k < 9; k++) {
        g.push([tt, a * rnd(0.15, 0.4), rnd(0.01, 0.03)]);
        tt += rnd(0.03, 0.12) * (1 + sz);
      }
      this.grains(v, d, t, 'white', 'bandpass', 2200 * fk * bright, 0.9, g);
      this.noise(v, d, t + 0.05, 'brown', 'lowpass', 420 * fk, 140, 0.7, a * 0.7, 0.05, 0.6 + 0.9 * sz);
      if (bright > 1) this.partials(v, d, t, rnd(1800, 2600), [1, 1.53, 2.27, 3.1], [1, 0.7, 0.45, 0.3], [0.9, 0.6, 0.4, 0.3], a * 0.12);
    }
    return true;
  }

  /**
   * One grain of a landing that rolls along the trunk (each grain is heard when the wave from ITS point arrives).
   * `first` = the nearest point: the hard crack on top. Shatters (crystal / ice / bone) are mostly glass and clatter.
   */
  structImpact(pos: Vec3Like, mat: CreakMat, sz: number, level: number, ref: number, maxDist: number, first: boolean): boolean {
    const v = this.voice('sfx', first ? 10 : 9, pos, { send: 0.5 + 0.3 * sz, ref, maxDist });
    if (!v) return false;
    this.count('structImpact');
    const t = this.now + 0.005;
    const d = this.farLp(v, this.sp.dist);
    const fk = 1.25 - 0.8 * sz;
    const a = level;
    if (first) this.noise(v, d, t, 'white', 'highpass', 1000, 1000, 0.7, a * 0.7, 0.0005, 0.03);
    this.thump(v, d, t, a, 70 * fk, 22, 0.35 + 0.9 * sz);
    if (!this.play(v, d, t, pick(this.bank.boom), rnd(0.5, 0.65) * (0.65 + 0.35 * fk), a * 0.85, 1800 + 3000 * fk)) this.noise(v, d, t, 'brown', 'lowpass', 1500, 120, 0.7, a, 0.004, 0.9);
    switch (mat) {
      case 'wood':
      case 'bone': {
        this.play(v, d, t + 0.01, pick(this.bank.crunch), rnd(0.4, 0.55), a * 0.75, 4500);
        const g: Grain[] = [];
        let tt = 0.03;
        for (let k = 0; k < 12; k++) {
          g.push([tt, a * rnd(0.12, 0.35) * (1 - k / 14), rnd(0.01, 0.03)]);
          tt += rnd(0.04, 0.14) * (1 + sz);
        }
        this.grains(v, d, t, 'white', 'bandpass', (mat === 'bone' ? 2400 : 1500) * fk, 1, g);
        break;
      }
      case 'soft':
        this.noise(v, d, t, 'pink', 'lowpass', 600, 180, 0.7, a * 0.9, 0.01, 0.5 + 0.4 * sz);
        this.noise(v, d, t + 0.08, 'pink', 'bandpass', 1400, 380, 2, a * 0.4, 0.03, 0.25 + 0.2 * sz);
        break;
      case 'metal':
        this.play(v, d, t, pick(this.bank.crunch), rnd(0.55, 0.75), a * 0.8, 6000);
        this.partials(v, d, t, rnd(180, 320) * fk, [1, 2.41, 3.93, 5.62], [1, 0.6, 0.4, 0.25], [1.2, 0.8, 0.5, 0.3], a * 0.12);
        break;
      case 'crystal':
      case 'ice':
        this.play(v, d, t, pick(this.bank.glass), rnd(0.55, 0.8), a * 0.8);
        this.play(v, d, t + rnd(0.08, 0.2), pick(this.bank.glass), rnd(0.9, 1.3), a * 0.5);
        this.partials(v, d, t, rnd(1500, 2400) * (mat === 'ice' ? 0.7 : 1), [1, 1.48, 2.1, 2.93], [1, 0.6, 0.4, 0.25], [1.4, 1, 0.7, 0.5], a * 0.1);
        break;
      default:
        this.play(v, d, t + 0.03, pick(this.bank.debris), rnd(0.6, 0.75), a * 0.7);
        this.noise(v, d, t, 'brown', 'lowpass', 700 * fk, 150, 0.7, a * 0.8, 0.01, 0.6 + 0.8 * sz);
    }
    return true;
  }

  /** The sub layer under a landing: a 55 → 24 Hz sweep and brown rumble under 80 Hz (3 slow swells when long). */
  subRumble(pos: Vec3Like, seconds: number, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 10, pos, { send: 0.2, ref, maxDist });
    if (!v) return false;
    this.count('subRumble');
    const t = this.now + 0.01;
    const d = v.out;
    const S = Math.max(0.6, seconds);
    this.osc(v, d, t, 'sine', 55, 24, S * 0.7, level * 0.8, 0.04, S * 0.22, S * 0.12);
    this.noise(v, d, t, 'brown', 'lowpass', 80, 80, 0.7, level * 0.9, 0.08, S * 0.22, S * 0.1);
    if (S > 3) for (let k = 0; k < 3; k++) this.noise(v, d, t + S * (0.25 + 0.22 * k), 'brown', 'lowpass', 160, 110, 0.7, level * 0.45 * (1 - 0.2 * k), S * 0.08, S * 0.1);
    return true;
  }

  /**
   * Everything settling after a landing: a long low rumble, baked debris landing sparser and sparser, branches snapping
   * (wood) / gravel trickling (stone), a glass shower when the canopy carried a town (`glass`).
   */
  debrisTail(pos: Vec3Like, mat: CreakMat, sz: number, seconds: number, level: number, ref: number, maxDist: number, glass: boolean): boolean {
    const v = this.voice('sfx', 7, pos, { send: 0.55, ref, maxDist });
    if (!v) return false;
    this.count('debrisTail');
    const t = this.now + 0.05;
    const d = this.farLp(v, this.sp.dist);
    const S = Math.max(1, seconds);
    const a = level;
    this.noise(v, d, t, 'brown', 'lowpass', 380, 120, 0.7, a * 0.8, 0.3, S * 0.25, S * 0.15);
    const n = 3 + Math.round(4 * sz);
    for (let k = 0; k < n; k++) this.play(v, d, t + S * 0.5 * Math.pow(k / n, 1.4) + rnd(0, 0.2), pick(this.bank.debris), rnd(0.55, 0.9), a * rnd(0.35, 0.6) * (1 - k / (n + 2)));
    const g: Grain[] = [];
    let tt = rnd(0.2, 0.5);
    const wood = mat === 'wood' || mat === 'bone';
    for (let k = 0; k < 14 && tt < S * 0.8; k++) {
      g.push([tt, a * rnd(0.1, 0.3) * (1 - k / 16), rnd(0.008, 0.025) * (wood ? 1.5 : 1)]);
      tt += rnd(0.1, 0.5) * (1 + sz);
    }
    this.grains(v, d, t, 'white', 'bandpass', wood ? 1700 : mat === 'soft' ? 800 : 2600, wood ? 1.4 : 0.9, g);
    if (glass) for (let k = 0; k < 4; k++) this.play(v, d, t + rnd(0.2, S * 0.4), pick(this.bank.glass), rnd(0.8, 1.4), a * 0.35);
    return true;
  }

  // ──────────── ships (F11 slice 5: T7 SH02 shipImpact / ships.horn / shipTelegraph) ────────────
  /**
   * A hull hits something hard. k 0..1 = the hit (log energy), sz 0..1 = the hull (jet ski → supertanker), other:
   * 0 = the world (pier, rocks, a shore), 1 = another hull (two steel boxes ring), 2 = small stuff (cars, debris).
   * The hull BOOMS (a thump + the inharmonic ring of an empty steel box: lower and longer the bigger she is), plates
   * crumple (baked crunch slowed down), hard hits tear steel and pop rivets, the bow wave slaps back; `groan` adds the
   * girder's groan (AI / thrown ships: the one you drive has SH02's own).
   */
  shipHit(pos: Vec3Like, k: number, sz: number, other: number, level: number, ref: number, maxDist: number, groan: boolean): boolean {
    const v = this.voice('sfx', 9, pos, { send: 0.4 + 0.35 * sz, ref, maxDist });
    if (!v) return false;
    this.count('shipHit');
    const t = this.now + 0.005;
    const d = this.farLp(v, this.sp.dist);
    const a = level * (0.3 + 0.7 * k);
    const fk = 1.35 - 0.85 * sz;
    const ring = 0.6 + 1.6 * sz;
    this.thump(v, d, t, a, 75 * fk, 20, 0.2 + 0.7 * sz + 0.35 * k);
    this.noise(v, d, t, 'brown', 'lowpass', 1100 * fk, 110, 0.7, a * 0.75, 0.003, 0.25 + 0.5 * sz + 0.3 * k);
    if (other !== 2) {
      const f0 = rnd(52, 74) * fk;
      this.partials(v, d, t, f0, HULL_R, HULL_A, [1.6 * ring, 1.1 * ring, 0.75 * ring, 0.5 * ring, 0.32 * ring], a * 0.2);
      // the other hull answers a semitone or four away
      if (other === 1) this.partials(v, d, t + rnd(0.01, 0.04), f0 * rnd(1.22, 1.48), HULL_R, HULL_A, [1.3 * ring, 0.9 * ring, 0.6 * ring, 0.4 * ring, 0.25 * ring], a * 0.15);
    }
    this.play(v, d, t, pick(this.bank.crunch), rnd(0.3, 0.42) * (0.75 + 0.25 * fk), a * (0.45 + 0.55 * k), 2200 + 4000 * fk);
    if (other === 0) this.play(v, d, t + 0.02, pick(this.bank.debris), rnd(0.45, 0.6), a * 0.45);
    if (k > 0.45 && !this.play(v, d, t + 0.06, pick(this.bank.tear), rnd(0.32, 0.5) * fk, a * 0.9 * (k - 0.3))) {
      this.noise(v, d, t + 0.06, 'white', 'bandpass', 2200 * fk, 1100 * fk, 5, a * 0.5 * (k - 0.3), 0.02, 0.5 + 0.5 * sz);
    }
    if (k > 0.3) {
      // rivets popping along the seams
      const g: Grain[] = [];
      let tt = rnd(0.08, 0.2);
      const n = 4 + Math.round(10 * k);
      for (let i = 0; i < n; i++) {
        g.push([tt, a * rnd(0.1, 0.3), rnd(0.004, 0.012)]);
        tt += rnd(0.04, 0.22) * (1 + sz);
      }
      this.grains(v, d, t, 'white', 'bandpass', rnd(2600, 3800), 2.2, g);
    }
    // the bow wave slapping back against her
    this.noise(v, d, t + 0.07, 'pink', 'bandpass', 800, 260, 0.8, a * 0.35 * (0.4 + sz), 0.04, 0.45 + 0.9 * sz);
    if (groan && k > 0.3) {
      const bp = v.add(this.ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.frequency.value = 170 * fk;
      bp.Q.value = 2.2;
      bp.connect(d);
      const dur = 1.2 + 1.6 * k;
      this.osc(v, bp, t + 0.05, 'sawtooth', 96 * fk, 34 * fk, dur, a * 0.55, 0.04, dur * 0.45, dur * 0.2);
      this.osc(v, bp, t + 0.05, 'sawtooth', 103 * fk, 39 * fk, dur, a * 0.45, 0.05, dur * 0.45, dur * 0.2);
    }
    return true;
  }

  /** The engine room answers the telegraph: its repeater bell, duller (below decks), `n` rings from `at` (ctx time). */
  shipBell(pos: Vec3Like, at: number, n: number, level: number, ref: number): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.35, ref, maxDist: 2500 });
    if (!v) return false;
    this.count('shipBell');
    const ac = this.ac;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 2400;
    lp.Q.value = 0.7;
    lp.connect(this.farLp(v, this.sp.dist));
    // the answering handle clunks into its notch, then the bell
    this.noise(v, lp, at - 0.08, 'white', 'bandpass', 1800, 1800, 3, level * 0.25, 0.001, 0.02);
    for (let i = 0; i < n; i++) this.partials(v, lp, at + i * 0.21, 880, BELL_R, BELL_A, BELL_T, level * 0.22);
    return true;
  }

  /**
   * A big slow diesel starts / reverses: compressed air blasts into the cylinders, the engine turns over and fires
   * (chuffs speeding up), a rumble swells as she takes the load. k 0..1 = the order's size, sz = the hull.
   */
  shipAirStart(pos: Vec3Like, at: number, k: number, sz: number, level: number, ref: number): boolean {
    const v = this.voice('sfx', 7, pos, { send: 0.3, ref, maxDist: 3000 });
    if (!v) return false;
    this.count('shipAirStart');
    const d = this.farLp(v, this.sp.dist);
    const a = level;
    this.noise(v, d, at, 'white', 'highpass', 1400, 2600, 0.7, a * 0.55, 0.004, 0.22, 0.3);
    this.noise(v, d, at, 'pink', 'bandpass', 700, 400, 1, a * 0.3, 0.01, 0.3, 0.25);
    const g: Grain[] = [];
    let tt = 0.55;
    let gap = 0.42 * (0.8 + 0.4 * sz);
    for (let i = 0; i < 7; i++) {
      g.push([tt, a * (0.5 + 0.08 * i), 0.05 + 0.03 * sz]);
      this.thump(v, d, at + tt, a * 0.6, 58 * (1.2 - 0.4 * sz), 34, 0.1 + 0.05 * sz);
      tt += gap;
      gap *= 0.8;
    }
    this.grains(v, d, at, 'brown', 'lowpass', 320, 0.8, g);
    this.noise(v, d, at + tt, 'brown', 'lowpass', 160, 110, 0.7, a * 0.7 * (0.5 + 0.5 * k), 0.5, 1.1, 0.6);
    return true;
  }

  /** More revs: the turbochargers spool up (a rising whine over rushing air), the rumble swells with it. k = the step. */
  shipSpool(pos: Vec3Like, at: number, k: number, sz: number, level: number, ref: number): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.3, ref, maxDist: 2500 });
    if (!v) return false;
    this.count('shipSpool');
    const d = this.farLp(v, this.sp.dist);
    const a = level;
    const w = 1 + 0.6 * k;
    const fk = 1.15 - 0.3 * sz;
    this.osc(v, d, at, 'sine', 480 * fk, (1500 + 900 * k) * fk, 2.4 * w, a * 0.12, 0.4, 1.1 * w, 1.2 * w);
    this.osc(v, d, at, 'triangle', 240 * fk, (760 + 450 * k) * fk, 2.4 * w, a * 0.06, 0.5, 1 * w, 1 * w);
    this.noise(v, d, at, 'pink', 'bandpass', 700, 2400, 1.4, a * 0.22, 0.6, 0.9 * w, 1 * w);
    this.noise(v, d, at + 0.2, 'brown', 'lowpass', 140, 140, 0.7, a * 0.55 * k, 0.8, 1.2, 0.8);
    return true;
  }

  /** STOP: the fuel rack slams shut (a hiss), the engine runs down (chuffs slowing), the rumble dies away. */
  shipWindDown(pos: Vec3Like, at: number, k: number, sz: number, level: number, ref: number): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.3, ref, maxDist: 2500 });
    if (!v) return false;
    this.count('shipWindDown');
    const d = this.farLp(v, this.sp.dist);
    const a = level;
    this.noise(v, d, at, 'white', 'highpass', 2000, 1200, 0.7, a * 0.3, 0.003, 0.15, 0.1);
    const g: Grain[] = [];
    let tt = 0.15;
    let gap = 0.18 * (0.8 + 0.4 * sz);
    for (let i = 0; i < 6; i++) {
      g.push([tt, a * 0.45 * (1 - i / 7) * (0.5 + 0.5 * k), 0.06]);
      tt += gap;
      gap *= 1.3;
    }
    this.grains(v, d, at, 'brown', 'lowpass', 280, 0.8, g);
    this.noise(v, d, at, 'brown', 'lowpass', 170, 70, 0.7, a * 0.5 * k, 0.05, 1.4);
    return true;
  }

  /**
   * Crash stop: the shaft clunks into reverse and the screws thrash astern (a cavitation roar beating with the
   * blades), the whole hull shudders for `seconds`.
   */
  shipCavitation(pos: Vec3Like, at: number, seconds: number, sz: number, level: number, ref: number): boolean {
    const v = this.voice('sfx', 8, pos, { send: 0.35, ref, maxDist: 3500 });
    if (!v) return false;
    this.count('shipCavitation');
    const ac = this.ac;
    const d = this.farLp(v, this.sp.dist);
    const a = level;
    const S = Math.max(1.5, seconds);
    this.thump(v, d, at, a * 0.9, 70, 28, 0.35);
    this.partials(v, d, at, 140 * (1.2 - 0.4 * sz), CLUNK_R, CLUNK_A, CLUNK_T, a * 0.18);
    // the blade beat: one LFO on the gain the roar runs through (0.2 … 1)
    const trem = v.add(ac.createGain());
    trem.gain.value = 0.6;
    trem.connect(d);
    const lfo = ac.createOscillator();
    lfo.type = 'triangle';
    lfo.frequency.setValueAtTime(5.5, at);
    lfo.frequency.linearRampToValueAtTime(8.5, at + S);
    const lg = v.add(ac.createGain());
    lg.gain.value = 0.4;
    lfo.connect(lg);
    lg.connect(trem.gain);
    v.src(lfo, at, at + S * 1.6 + 1);
    this.noise(v, trem, at + 0.25, 'pink', 'bandpass', 260, 520, 0.9, a * 0.8, 0.6, S * 0.3, S * 0.5);
    this.noise(v, trem, at + 0.25, 'brown', 'lowpass', 120, 90, 0.7, a * 0.9, 0.5, S * 0.3, S * 0.5);
    this.osc(v, trem, at + 0.3, 'sine', 31, 26, S, a * 0.5, 0.6, S * 0.3, S * 0.4);
    return true;
  }

  /**
   * A ship's horn coming back off a cliff, a hillside or the city (F11 echo): SH01's horn voicing (two saws + a square
   * octave, lowpass 7 f) dulled to `cutoff`, `count` blasts of `dur` s from `at` (ctx time), at `gain` (the caller's
   * path loss: the voice itself does not attenuate), panned from where it bounced.
   */
  hornEcho(pos: Vec3Like, f: number, dur: number, count: number, gain: number, cutoff: number, at: number): boolean {
    const v = this.voice('sfx', 6, pos, { send: 0.85, ref: 1e5, maxDist: 1e6, gain });
    if (!v) return false;
    this.count('hornEcho');
    const ac = this.ac;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.Q.value = 0.6;
    lp.frequency.value = Math.max(200, Math.min(f * 7, cutoff));
    lp.connect(v.out);
    for (let k = 0; k < count; k++) {
      const s = at + k * (dur + 0.9);
      const g = v.add(ac.createGain());
      // the echo smears the attack and the release
      g.gain.setValueAtTime(0, s);
      g.gain.linearRampToValueAtTime(0.5, s + 0.3);
      g.gain.setValueAtTime(0.5, s + dur);
      g.gain.linearRampToValueAtTime(0, s + dur + 0.9);
      g.connect(lp);
      for (let i = 0; i < 3; i++) {
        const o = ac.createOscillator();
        o.type = i === 2 ? 'square' : 'sawtooth';
        o.frequency.value = f * (i === 0 ? 1 : i === 1 ? 1.006 : 2);
        const og = v.add(ac.createGain());
        og.gain.value = i === 0 ? 0.55 : i === 1 ? 0.45 : 0.18;
        o.connect(og);
        og.connect(g);
        v.src(o, s, s + dur + 1);
      }
    }
    return true;
  }

  // ─────────────────────────────── UI ───────────────────────────────
  // ─────────────────────────────── F11 core mix ───────────────────────────────
  /**
   * F11 sub layer (LFE) under a blast: a sine sweeping 55 → 28 Hz + brown noise lowpassed at 80 Hz, `seconds` long.
   * nuke = the 3-stage roll: a crack, the body, then a rolling tail with 3 slow swells. Far ones lose highs (farLp).
   */
  subLayer(pos: Vec3Like, seconds: number, level: number, ref: number, maxDist: number, nuke: boolean): boolean {
    const v = this.voice('sfx', 10, pos, { send: 0.15, ref, maxDist });
    if (!v) return false;
    this.count('subLayer');
    const t = this.now + 0.01;
    const d = this.farLp(v, this.sp.dist);
    const S = Math.max(0.3, seconds);
    if (!nuke) {
      this.osc(v, d, t, 'sine', 55, 28, S * 0.8, level, 0.01, S * 0.18, S * 0.15);
      this.noise(v, d, t, 'brown', 'lowpass', 80, 80, 0.7, level * 0.9, 0.02, S * 0.17, S * 0.12);
      return true;
    }
    // crack (the front itself) → body (the fireball's roar, 30 % of it) → the rolling tail with 3 slow swells
    this.noise(v, d, t, 'white', 'highpass', 700, 700, 0.7, level * 0.5, 0.0005, 0.04);
    this.thump(v, d, t, level, 70, 24, 0.5);
    this.osc(v, d, t + 0.05, 'sine', 48, 26, S * 0.3, level * 0.9, 0.15, S * 0.1, S * 0.18);
    this.noise(v, d, t + 0.05, 'brown', 'lowpass', 220, 70, 0.7, level, 0.2, S * 0.1, S * 0.2);
    for (let k = 0; k < 3; k++) {
      const at = t + S * (0.3 + 0.2 * k);
      this.noise(v, d, at, 'brown', 'lowpass', 140 - 20 * k, 70, 0.7, level * (0.75 - 0.15 * k), S * 0.07, S * 0.07, S * 0.03);
      this.osc(v, d, at, 'sine', 36 - 3 * k, 27, S * 0.15, level * (0.5 - 0.1 * k), S * 0.07, S * 0.06, S * 0.02);
    }
    return true;
  }

  /** F11 ear ringing: a thin 4.1 kHz whine (+ a slow beat partner) over the muffled world, fading over `seconds`. */
  earRing(hz: number, level: number, seconds: number): void {
    const v = this.voice('ui', 9, null, { raw: true });
    if (!v) return;
    this.count('earRing');
    const t = this.now + 0.02;
    const tau = Math.max(0.2, seconds / 4);
    this.osc(v, v.out, t, 'sine', hz, hz * 0.985, seconds, level, 0.03, tau, 0.15);
    this.osc(v, v.out, t, 'sine', hz * 1.004, hz * 0.99, seconds, level * 0.45, 0.06, tau * 0.8, 0.1);
  }

  /**
   * F11 glass rain: `n` tiny tinkles (glass bake grains at random offsets, pitched up) falling around the listener over
   * ~`spread` s, on 3 voices (left, right, above) of priority 4 (the first to be dropped).
   */
  glassRain(n: number, level: number, spread: number): void {
    const L = this.listener;
    const ac = this.ac;
    const per = Math.ceil(n / 3);
    for (let s = 0; s < 3; s++) {
      const side = s === 0 ? -1 : s === 1 ? 1 : 0;
      _vp.x = L.pos.x + L.right.x * side * 7 + L.fwd.x * (s === 2 ? 4 : -1);
      _vp.y = L.pos.y + 3 + (s === 2 ? 4 : 0);
      _vp.z = L.pos.z + L.right.z * side * 7 + L.fwd.z * (s === 2 ? 4 : -1);
      const v = this.voice('sfx', 4, _vp, { send: 0.3, ref: 10 }, true);
      if (!v) continue;
      this.count('glassRain');
      const hp = v.add(ac.createBiquadFilter());
      hp.type = 'highpass';
      hp.frequency.value = 2200;
      hp.connect(v.out);
      const t0 = this.now + 0.01;
      for (let i = 0; i < per; i++) {
        // sparse first, a shower in the middle, the last stragglers late
        const u = Math.random();
        const at = t0 + spread * (0.5 - 0.5 * Math.cos(Math.PI * u)) + Math.random() * 0.05;
        const amp = level * rnd(0.25, 1) * (1 - 0.5 * u);
        const buf = pick(this.bank.glass);
        if (buf) {
          const src = ac.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = rnd(1.3, 2.6);
          const g = v.add(ac.createGain());
          g.gain.setValueAtTime(0, at);
          g.gain.linearRampToValueAtTime(amp, at + 0.002);
          g.gain.setTargetAtTime(0, at + 0.004, rnd(0.015, 0.045));
          src.connect(g);
          g.connect(hp);
          v.src(src, at, at + 0.25, Math.random() * Math.max(0, buf.duration - 0.3));
        } else this.osc(v, hp, at, 'sine', rnd(3500, 7500), rnd(3400, 7000), 0.05, amp * 0.3, 0.0008, rnd(0.02, 0.05));
      }
    }
  }

  /** F11 slow motion: a reverse swell into it (noise rising as it sweeps down, a sub drop); freeze = deeper, longer. */
  slowSwell(level: number, freeze: boolean): void {
    const v = this.voice('ui', 8, null, { raw: true, send: 0.5 });
    if (!v) return;
    this.count('slowSwell');
    const ac = this.ac;
    const t = this.now + 0.01;
    const dur = freeze ? 0.8 : 0.6;
    const buf = this.bank.pink ?? this.bank.white;
    if (buf) {
      const s = ac.createBufferSource();
      s.buffer = buf;
      s.loop = true;
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(3000, t);
      bp.frequency.exponentialRampToValueAtTime(160, t + dur);
      const g = v.add(ac.createGain());
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(level, t + dur * 0.85); // reversed: it grows, then stops dead
      g.gain.linearRampToValueAtTime(0, t + dur + 0.04);
      s.connect(bp).connect(g).connect(v.out);
      v.src(s, t, t + dur + 0.06, Math.random() * Math.max(0, buf.duration - 1));
    }
    this.osc(v, v.out, t, 'sine', 120, freeze ? 26 : 32, dur, level * 1.1, 0.03, 0.35, dur * 0.6);
  }

  /** F11 slow motion ends: a rising swish and a click (time snaps back). */
  slowSnap(level: number): void {
    const v = this.voice('ui', 8, null, { raw: true });
    if (!v) return;
    this.count('slowSnap');
    const t = this.now + 0.01;
    this.noise(v, v.out, t, 'white', 'bandpass', 240, 4200, 0.9, level * 0.7, 0.24, 0.05);
    this.osc(v, v.out, t + 0.27, 'triangle', 1800, 520, 0.06, level * 0.5, 0.001, 0.02);
    this.thump(v, v.out, t + 0.27, level * 0.6, 90, 45, 0.08);
  }

  /** F11 heartbeat under deep slow motion: lub-dub, two low thumps. */
  heartbeat(level: number): void {
    const v = this.voice('ui', 7, null, { raw: true });
    if (!v) return;
    this.count('heartbeat');
    const t = this.now + 0.01;
    this.thump(v, v.out, t, level, 92, 52, 0.09);
    this.noise(v, v.out, t, 'brown', 'lowpass', 140, 90, 0.7, level * 0.5, 0.004, 0.05);
    this.thump(v, v.out, t + 0.26, level * 0.7, 78, 44, 0.08);
  }

  /** F11 big-moment hit (until F14 has stingers): a low brass stab on D (root + fifth + octave) over a timpani roll-off. */
  /** H09: one stroke of the fight drums (taiko-like: a low membrane, a slap on the downbeat). Centred, not stretched. */
  fightDrum(level: number, accent: boolean): void {
    const v = this.voice('sfx', 3, null, { raw: true, send: 0.35 });
    if (!v) return;
    this.count('fightDrum');
    const t = this.now + 0.01;
    const a = level * (accent ? 1 : 0.6);
    this.osc(v, v.out, t, 'sine', accent ? 74 : 90, accent ? 46 : 60, 0.18, a * 0.9, 0.003, accent ? 0.32 : 0.2);
    this.noise(v, v.out, t, 'brown', 'lowpass', 600, 180, 0.7, a * 0.5, 0.002, 0.08);
    if (accent) this.noise(v, v.out, t, 'white', 'bandpass', 2200, 1600, 1.2, a * 0.06, 0.001, 0.04);
  }

  bigHit(level: number): void {
    const v = this.voice('sfx', 9, null, { raw: true, send: 0.9 });
    if (!v) return;
    this.count('bigHit');
    const ac = this.ac;
    const t = this.now + 0.02;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.Q.value = 2;
    lp.frequency.setValueAtTime(260, t);
    lp.frequency.exponentialRampToValueAtTime(1700, t + 0.09);
    lp.frequency.exponentialRampToValueAtTime(380, t + 1.4);
    lp.connect(v.out);
    const notes = [73.42, 73.6, 110, 146.83, 146.4];
    for (let i = 0; i < notes.length; i++) this.osc(v, lp, t, 'sawtooth', notes[i] * 0.985, notes[i], 0.06, level * (i < 2 ? 0.3 : 0.2), 0.03, 0.45, 0.35);
    // timpani: pitched membrane + head noise, a second softer stroke
    this.osc(v, v.out, t, 'sine', 104, 96, 0.4, level * 0.9, 0.003, 0.55);
    this.osc(v, v.out, t, 'sine', 160, 150, 0.3, level * 0.3, 0.003, 0.25);
    this.noise(v, v.out, t, 'brown', 'lowpass', 900, 200, 0.7, level * 0.6, 0.002, 0.12);
    this.osc(v, v.out, t + 0.42, 'sine', 100, 94, 0.3, level * 0.45, 0.003, 0.4);
    // a cymbal wash rising out of it
    this.noise(v, v.out, t, 'white', 'highpass', 5200, 5200, 0.7, level * 0.12, 0.01, 0.9);
  }

  /**
   * F11 Doppler pass-by: a held whoosh that follows a fast mover (write held.pos every frame). Its pitch bends
   * 1.4 → 0.7 across the closest approach `tStar` s from now; loudest at tStar, gone ~2 s later.
   */
  dopplerPass(pos: Vec3Like, tStar: number, k: number, level: number): Held | null {
    const h = this.holdVoice('sfx', 6, pos, { send: 0.35, ref: 30, maxDist: 1200, gain: 1 });
    if (!h) return null;
    this.count('dopplerPass');
    const ac = this.ac;
    const v = h.v;
    const t = this.now + 0.01;
    const tc = t + Math.max(0.2, tStar);
    const end = tc + 2.2;
    const lay = (buf: AudioBuffer | null, f: number, q: number, amp: number): void => {
      if (!buf) return;
      const s = ac.createBufferSource();
      s.buffer = buf;
      s.loop = true;
      s.playbackRate.setValueAtTime(1.4, t);
      s.playbackRate.linearRampToValueAtTime(1.25, Math.max(t + 0.01, tc - 0.35));
      s.playbackRate.linearRampToValueAtTime(0.78, tc + 0.35);
      s.playbackRate.linearRampToValueAtTime(0.7, end);
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = q;
      bp.frequency.value = f;
      const g = v.add(ac.createGain());
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(amp, tc);
      g.gain.exponentialRampToValueAtTime(0.0001, end);
      s.connect(bp).connect(g).connect(v.out);
      v.src(s, t, end + 0.05, Math.random() * Math.max(0, buf.duration - 1));
    };
    lay(this.bank.pink, 900 + 500 * k, 0.8, level);
    lay(this.bank.brown, 160, 0.6, level * 0.8);
    return h;
  }

  // ─────────────────────────────── T6-N05 thin ice (IceSounds) ───────────────────────────────
  /**
   * A crack in lake ice. `iceAt` ≥ 0 = the listener stands on / near the sheet: the ice-borne wave arrives first
   * (iceAt s from now) as a dispersive chirp (high first, gliding down over `chirp` s: the whale song racing under
   * the sheet) + `echoes` lower copies off the shores + the slab flexing under your feet; then the air report at
   * `airAt` (a sharp crack, a short pew, the deep boom). k 0.3..1.5.
   */
  iceBoom(pos: Vec3Like, k: number, iceAt: number, airAt: number, chirp: number, echoes: number, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 7, pos, { send: 0.55 + 0.2 * Math.min(1, k), ref, maxDist });
    if (!v) return false;
    this.count('iceBoom');
    const d = this.farLp(v, this.sp.dist);
    const a = level * Math.min(1.3, k);
    if (iceAt >= 0) {
      const t = this.now + 0.005 + Math.min(10, iceAt);
      const dur = chirp;
      const f0 = rnd(2600, 4400);
      this.osc(v, d, t, 'sine', f0, rnd(85, 140), dur, a * 0.26, 0.005, dur * 0.4, dur * 0.3);
      this.osc(v, d, t + 0.012, 'sine', f0 * 0.51, rnd(55, 85), dur * 1.1, a * 0.17, 0.01, dur * 0.45, dur * 0.3);
      this.osc(v, d, t, 'triangle', f0 * 1.48, 380, dur * 0.45, a * 0.045, 0.003, dur * 0.18);
      let te = t;
      for (let e = 1; e <= echoes; e++) {
        te += dur * 0.45 + rnd(0.12, 0.4);
        const fe = f0 * Math.pow(0.72, e) * rnd(0.9, 1.1);
        this.osc(v, d, te, 'sine', fe, rnd(60, 95), dur * (1 + 0.4 * e), a * 0.13 * Math.pow(0.62, e - 1), 0.02, dur * 0.5, dur * 0.2);
      }
      this.thump(v, d, t, a * 0.55, 46, 22, 0.45 + 0.4 * Math.min(1, k));
      this.noise(v, d, t, 'white', 'bandpass', 5200, 2400, 2.5, a * 0.07, 0.001, dur * 0.25);
    }
    const ta = this.now + 0.005 + Math.min(12, airAt);
    this.noise(v, d, ta, 'white', 'highpass', 3000, 3000, 0.7, a * 0.34, 0.0004, 0.018 + 0.012 * Math.min(1, k));
    this.osc(v, d, ta, 'sine', rnd(1500, 2300), rnd(170, 260), 0.5, a * 0.15, 0.004, 0.24);
    this.thump(v, d, ta, a * 0.6, 72, 30, 0.35 + 0.35 * Math.min(1, k));
    this.noise(v, d, ta + 0.02, 'brown', 'lowpass', 520, 120, 0.7, a * 0.32, 0.01, 0.55 + 0.4 * Math.min(1, k));
    return true;
  }

  /** A crack tip racing on: a tiny dispersive "pew" (delay s from now; shorter on the ice). */
  icePing(pos: Vec3Like, delay: number, level: number, ref: number, maxDist: number): boolean {
    const v = this.voice('sfx', 2, pos, { send: 0.5, ref, maxDist });
    if (!v) return false;
    this.count('icePing');
    const d = this.farLp(v, this.sp.dist);
    const t = this.now + 0.004 + Math.min(6, delay);
    const f0 = rnd(3000, 6500);
    const g = rnd(0.12, 0.26);
    this.osc(v, d, t, 'sine', f0, f0 * rnd(0.22, 0.38), g, level * 0.2, 0.002, g * 0.35, g * 0.2);
    this.noise(v, d, t, 'white', 'bandpass', 6200, 6200, 4, level * 0.07, 0.001, 0.018);
    return true;
  }

  /** Floes knocking together after a break: `n` icy clinks over `spread` s + the slosh of black water. */
  iceClink(pos: Vec3Like, n: number, spread: number, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', 3, pos, { send: 0.45, ref, maxDist });
    if (!v) return false;
    this.count('iceClink');
    const d = this.farLp(v, this.sp.dist);
    const t = this.now + 0.004 + Math.min(6, delay);
    const m = Math.max(3, Math.min(14, Math.round(n)));
    const g: Grain[] = [];
    for (let k = 0; k < m; k++) g.push([Math.random() * spread, level * rnd(0.15, 0.5), rnd(0.008, 0.025)]);
    this.grains(v, d, t, 'white', 'bandpass', rnd(1500, 2400), 2, g);
    this.partials(v, d, t + rnd(0, 0.3), rnd(1100, 1700), [1, 2.32, 3.87], [1, 0.5, 0.28], [0.14, 0.08, 0.05], level * 0.09);
    this.noise(v, d, t, 'brown', 'lowpass', 520, 260, 0.7, level * 0.35, 0.15, 0.6, spread * 0.5);
    return true;
  }

  /**
   * Something goes through the ice: the splash, the gulp of black water, bubbles glugging up. `under` = the listener
   * went in (centred, no pan: the muffle is CineMix.muffle): plus the dull knocks of slabs bumping overhead.
   */
  icePlunge(pos: Vec3Like | null, k: number, under: boolean, level: number, ref: number, maxDist: number, delay: number): boolean {
    const v = this.voice('sfx', under ? 9 : 6, pos, { send: 0.5, ref, maxDist, raw: under });
    if (!v) return false;
    this.count('icePlunge');
    const d = pos ? this.farLp(v, this.sp.dist) : v.out;
    const t = this.now + 0.005 + Math.min(8, delay);
    const a = level * Math.min(1.3, 0.5 + 0.5 * k);
    this.noise(v, d, t, 'white', 'bandpass', 1500, 500, 0.8, a * 0.55, 0.003, 0.22);
    this.noise(v, d, t, 'brown', 'lowpass', 1000, 180, 0.7, a * 0.7, 0.004, 0.5 + 0.3 * k);
    this.thump(v, d, t, a * 0.7, 62, 26, 0.45);
    this.osc(v, d, t + 0.08, 'sine', 140, 48, 0.35, a * 0.35, 0.02, 0.22); // the gulp
    const n = under ? 14 : 7;
    for (let i = 0; i < n; i++) {
      const tt = t + 0.25 + Math.random() * (under ? 1.9 : 1.1);
      const f = rnd(170, 520);
      this.osc(v, d, tt, 'sine', f, f * rnd(1.6, 2.4), 0.06, a * rnd(0.06, 0.16), 0.003, 0.035);
    }
    if (under) {
      const g: Grain[] = [];
      for (let i = 0; i < 5; i++) g.push([0.5 + Math.random() * 1.6, a * rnd(0.3, 0.6), rnd(0.04, 0.08)]);
      this.grains(v, d, t, 'brown', 'lowpass', 260, 0.7, g);
    }
    return true;
  }

  ui(kind: 'click' | 'confirm' | 'back' | 'toggle'): void {
    const v = this.voice('ui', 9, null);
    if (!v) return;
    this.count('ui');
    const t = this.now + 0.004;
    const L = CONFIG.audio.ui.level;
    const d = v.out;
    switch (kind) {
      case 'click':
        this.osc(v, d, t, 'sine', 1250, 880, 0.035, 0.32 * L, 0.002, 0.022);
        this.osc(v, d, t, 'triangle', 2500, 1800, 0.02, 0.05 * L, 0.001, 0.008);
        break;
      case 'confirm':
        this.osc(v, d, t, 'triangle', 784, 784, 0, 0.26 * L, 0.004, 0.07, 0.03);
        this.osc(v, d, t + 0.075, 'triangle', 1175, 1175, 0, 0.26 * L, 0.004, 0.12, 0.03);
        this.osc(v, d, t + 0.075, 'sine', 587, 587, 0, 0.1 * L, 0.004, 0.12);
        break;
      case 'back':
        this.osc(v, d, t, 'triangle', 880, 880, 0, 0.22 * L, 0.004, 0.05, 0.02);
        this.osc(v, d, t + 0.065, 'triangle', 622, 622, 0, 0.22 * L, 0.004, 0.08, 0.02);
        break;
      case 'toggle':
        this.osc(v, d, t, 'sine', 1046, 1046, 0, 0.22 * L, 0.002, 0.025);
        this.osc(v, d, t + 0.04, 'sine', 1568, 1568, 0, 0.18 * L, 0.002, 0.03);
        break;
    }
  }

  // ─────────────────────────────── T8-N03 · the circus ───────────────────────────────
  /** The human cannon: a deep black-powder BOOM, a sharp crack and a rolling tail. k 0..1 (powder). */
  circusBoom(pos: Vec3Like, k: number, delay = 0): void {
    const v = this.voice('sfx', 8, pos, { send: 0.35, ref: 30, maxDist: 2600 });
    if (!v) return;
    this.count('circusBoom');
    const t = this.now + 0.004 + delay;
    const d = this.farLp(v, this.sp.dist);
    const a = clamp(0.6 + 0.5 * k, 0.5, 1.1);
    this.thump(v, d, t, a * 1.1, 70, 26, 0.32);
    this.noise(v, d, t, 'white', 'highpass', 1800, 900, 0.7, a * 0.8, 0.0006, 0.05);
    this.noise(v, d, t, 'brown', 'lowpass', 600, 120, 0.7, a * 1.2, 0.003, 0.5);
    this.noise(v, d, t + 0.05, 'pink', 'lowpass', 900, 200, 0.6, a * 0.45, 0.05, 1.1, 0.2);
  }

  /** Circus one-shots (all procedural): kind picks the recipe, k = strength 0..1. */
  circusFx(kind: 'whoomp' | 'rip' | 'crack' | 'snap' | 'collapse' | 'flap' | 'clang' | 'boing' | 'cymbal', pos: Vec3Like, k: number): void {
    const big = kind === 'collapse' || kind === 'clang';
    const v = this.voice('sfx', big ? 7 : 5, pos, { send: 0.2, ref: big ? 25 : 12, maxDist: big ? 1800 : 900 });
    if (!v) return;
    this.count(`circus.${kind}`);
    const t = this.now + 0.004;
    const d = v.out;
    const a = clamp(0.35 + 0.65 * k, 0.2, 1.1);
    switch (kind) {
      case 'whoomp': // canvas catching fire: a rising breathy roar
        this.noise(v, d, t, 'pink', 'bandpass', 250, 1100, 0.8, a * 0.9, 0.08, 0.5, 0.15);
        this.noise(v, d, t, 'brown', 'lowpass', 300, 160, 0.7, a * 0.8, 0.03, 0.6);
        break;
      case 'rip': { // canvas tearing: a fast ragged train of grains
        const g: Grain[] = [];
        for (let i = 0; i < 14; i++) g.push([i * 0.022 + Math.random() * 0.01, a * (0.4 + Math.random() * 0.6), 0.012]);
        this.grains(v, d, t, 'white', 'bandpass', 2400, 1.1, g);
        this.noise(v, d, t, 'pink', 'bandpass', 900, 600, 1.2, a * 0.35, 0.01, 0.18);
        break;
      }
      case 'crack': // a king pole splitting
        this.wood(v, d, t, 1, a * 0.9);
        this.noise(v, d, t + 0.02, 'white', 'highpass', 2500, 1500, 0.7, a * 0.6, 0.0006, 0.04);
        this.noise(v, d, t + 0.05, 'brown', 'lowpass', 400, 150, 0.7, a * 0.7, 0.02, 0.4);
        break;
      case 'snap': // a guy rope parting: the snap and the twang
        this.noise(v, d, t, 'white', 'highpass', 3000, 2000, 0.7, a * 0.9, 0.0004, 0.025);
        this.osc(v, d, t, 'triangle', 220 + Math.random() * 60, 70, 0.25, a * 0.35, 0.002, 0.18);
        break;
      case 'collapse': { // the canvas coming down: a long soft WHUMP, fabric flutter, wood groans
        this.noise(v, d, t, 'brown', 'lowpass', 260, 90, 0.7, a * 1.2, 0.3, 1.4, 0.4);
        const g: Grain[] = [];
        for (let i = 0; i < 18; i++) g.push([i * 0.09 + Math.random() * 0.04, a * (0.3 + Math.random() * 0.4), 0.03]);
        this.grains(v, d, t, 'pink', 'bandpass', 700, 0.9, g);
        this.osc(v, d, t + 0.4, 'sawtooth', 70, 48, 1.2, a * 0.12, 0.2, 0.6);
        break;
      }
      case 'flap': { // the canvas bellying in a jet's wake
        const g: Grain[] = [];
        for (let i = 0; i < 6; i++) g.push([i * (0.07 + Math.random() * 0.03), a * (0.5 - i * 0.06), 0.03]);
        this.grains(v, d, t, 'pink', 'bandpass', 600, 1, g);
        break;
      }
      case 'clang': // the Globe / the wheel off its mount: steel ring
        this.metal(v, d, t, 1, a * 1.1, 180);
        this.partials(v, d, t, 140, [1, 2.76, 5.4, 8.9], [1, 0.5, 0.3, 0.15], [1.4, 0.9, 0.5, 0.3], a * 0.22);
        break;
      case 'boing': // the landing net
        this.osc(v, d, t, 'sine', 90, 210, 0.16, a * 0.5, 0.004, 0.22, 0.06);
        this.osc(v, d, t + 0.14, 'sine', 210, 150, 0.2, a * 0.2, 0.01, 0.2);
        this.thump(v, d, t, a * 0.5, 80, 45, 0.08);
        break;
      case 'cymbal':
        this.noise(v, d, t, 'white', 'highpass', 5200, 4000, 0.6, a * 0.55, 0.001, 0.9);
        this.partials(v, d, t, 420, [1, 1.47, 2.09, 2.83, 3.71], [1, 0.8, 0.6, 0.4, 0.3], [0.8, 0.7, 0.6, 0.5, 0.4], a * 0.06);
        break;
    }
  }

  /** A snare roll of `dur` s, building up (the drum roll before the cannon). */
  circusRoll(pos: Vec3Like, dur: number): void {
    const v = this.voice('sfx', 5, pos, { send: 0.2, ref: 14, maxDist: 700 });
    if (!v) return;
    this.count('circusRoll');
    const t = this.now + 0.004;
    const g: Grain[] = [];
    const n = Math.min(90, Math.floor(dur * 24));
    for (let i = 0; i < n; i++) g.push([i / 24 + Math.random() * 0.006, 0.15 + 0.6 * (i / n), 0.018]);
    this.grains(v, v.out, t, 'white', 'bandpass', 2200, 0.8, g);
  }

  /**
   * One beat of the circus band (one voice): tuba on the downbeats, a cornet + calliope chord stab on the off-beats,
   * two calliope melody eighths, snare / bass drum. t = audio time; freqs in Hz (0 = rest); pitch scales everything
   * (the wheezing calliope slides down); breath adds the leaking-bellows hiss.
   */
  circusBeat(pos: Vec3Like, t: number, beat: number, bass: number, c1: number, c2: number, m1: number, m2: number, pitch: number, amp: number, breath: number, solo: boolean): void {
    const v = this.voice('sfx', 3, pos, { send: 0.25, ref: 26, maxDist: 650, gain: amp });
    if (!v) return;
    this.count('circusBeat');
    const d = v.out;
    const q = 60 / 140 / Math.max(0.3, pitch);
    const p = pitch;
    if (!solo) {
      const down = beat % 2 === 0;
      if (down && bass) {
        this.osc(v, d, t, 'triangle', bass * p, bass * p, 0, 0.42, 0.012, 0.14, q * 0.35);
        this.osc(v, d, t, 'sine', bass * p * 0.5, bass * p * 0.5, 0, 0.3, 0.01, 0.12, q * 0.3);
        this.thump(v, d, t, 0.35, 85, 42, 0.09);
      } else {
        if (c1) this.osc(v, d, t, 'sawtooth', c1 * p, c1 * p, 0, 0.07, 0.006, 0.07, q * 0.2);
        if (c2) this.osc(v, d, t, 'sawtooth', c2 * p, c2 * p, 0, 0.06, 0.006, 0.07, q * 0.2);
        this.noise(v, d, t, 'white', 'bandpass', 2000, 1800, 0.9, 0.22, 0.001, 0.06);
      }
    }
    // the calliope: square + an octave sine, slightly sharp pipes
    if (m1) {
      this.osc(v, d, t, 'square', m1 * p * 1.003, m1 * p, 0.02, 0.06, 0.008, 0.1, q * 0.3);
      this.osc(v, d, t, 'sine', m1 * p * 2, m1 * p * 2, 0, 0.05, 0.006, 0.1, q * 0.3);
    }
    if (m2) {
      const t2 = t + q * 0.5;
      this.osc(v, d, t2, 'square', m2 * p * 1.003, m2 * p, 0.02, 0.06, 0.008, 0.1, q * 0.25);
      this.osc(v, d, t2, 'sine', m2 * p * 2, m2 * p * 2, 0, 0.05, 0.006, 0.1, q * 0.25);
    }
    if (breath > 0.01) this.noise(v, d, t, 'pink', 'bandpass', 900, 500, 1.4, 0.12 * breath, 0.05, q * 0.6);
  }

  /** The Globe's bikes: a held two-stroke buzz (3 detuned saws through a lowpass); set rate with the returned params. */
  circusEngines(pos: Vec3Like): { h: Held; f: AudioParam[] } | null {
    const h = this.holdVoice('sfx', 6, pos, { send: 0.15, ref: 12, maxDist: 600 });
    if (!h) return null;
    this.count('circusEngines');
    const ac = this.ac;
    const v = h.v;
    const t = this.now;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 1400;
    lp.Q.value = 2;
    lp.connect(v.out);
    const f: AudioParam[] = [];
    for (let i = 0; i < 3; i++) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 95 + i * 7;
      const g = v.add(ac.createGain());
      g.gain.value = 0.09;
      o.connect(g);
      g.connect(lp);
      v.src(o, t, t + 3600);
      f.push(o.frequency);
    }
    v.end = t + 3600;
    return { h, f };
  }

  // ─────────────────────────────── T8-N02 · the balloon parade ───────────────────────────────
  /**
   * One beat of the marching band (one voice, every section inside): g = section gains (0 snare · 1 bass drum ·
   * 2 cymbals · 3 tubas · 4 trumpets · 5 trombones · 6 glockenspiel · 7 the twirler's whistle), jit = per-section
   * timing offsets (s: the band drifts out of time without its drums). q = beat length (s); m1 / m2 = the melody's two
   * eighths (Hz, 0 = rest); bass = the tuba note; c1..c3 = the trombone chord; crash = a cymbal crash on this beat.
   */
  paradeBeat(pos: Vec3Like, t: number, q: number, beat: number, m1: number, m2: number, bass: number, c1: number, c2: number, c3: number,
    g: Float32Array, jit: Float32Array, crash: boolean, whistle: boolean, level: number, maxDist: number): void {
    const v = this.voice('sfx', 3, pos, { send: 0.28, ref: 38, maxDist, gain: level });
    if (!v) return;
    this.count('paradeBeat');
    const ac = this.ac;
    const d = v.out;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 2600;
    lp.Q.value = 0.6;
    lp.connect(d);
    const down = beat === 0 || beat === 2;
    // bass drum on 1 and 3
    if (g[1] > 0 && down) {
      const tt = t + jit[1];
      this.thump(v, d, tt, 0.6 * g[1], 95, 44, 0.17);
      this.noise(v, d, tt, 'brown', 'lowpass', 220, 120, 0.7, 0.35 * g[1], 0.002, 0.12);
    }
    // snare: backbeat + ghost eighths, a little roll into the phrase
    if (g[0] > 0) {
      const tt = t + jit[0];
      const a = (down ? 0.22 : 0.42) * g[0];
      this.noise(v, d, tt, 'white', 'bandpass', 2000, 1700, 0.9, a, 0.001, 0.07);
      this.osc(v, d, tt, 'triangle', 210, 160, 0.04, a * 0.35, 0.001, 0.05);
      this.noise(v, d, tt + q * 0.5, 'white', 'bandpass', 2100, 1800, 0.9, 0.12 * g[0], 0.001, 0.045);
      if (beat === 3) this.noise(v, d, tt + q * 0.75, 'white', 'bandpass', 2100, 1800, 0.9, 0.16 * g[0], 0.001, 0.04);
    }
    // cymbals
    if (g[2] > 0 && crash) {
      const tt = t + jit[2];
      this.noise(v, d, tt, 'white', 'highpass', 5200, 4000, 0.6, 0.4 * g[2], 0.001, 1.1);
      this.partials(v, d, tt, 420, [1, 1.47, 2.09, 2.83], [1, 0.8, 0.6, 0.4], [0.9, 0.7, 0.6, 0.5], 0.05 * g[2]);
    }
    // tubas: oom on the downbeats
    if (g[3] > 0 && bass && down) {
      const tt = t + jit[3];
      this.osc(v, lp, tt, 'triangle', bass, bass, 0, 0.5 * g[3], 0.02, 0.16, q * 0.45);
      this.osc(v, lp, tt, 'sawtooth', bass, bass, 0, 0.08 * g[3], 0.03, 0.12, q * 0.4);
    }
    // trombones: pah on 2 and 4
    if (g[5] > 0 && !down) {
      const tt = t + jit[5];
      for (const f of [c1, c2, c3]) if (f) this.osc(v, lp, tt, 'sawtooth', f, f, 0, 0.07 * g[5], 0.015, 0.09, q * 0.28);
    }
    // trumpets: the tune
    if (g[4] > 0) {
      const tt = t + jit[4];
      if (m1) {
        this.osc(v, lp, tt, 'sawtooth', m1 * 0.985, m1, 0.03, 0.1 * g[4], 0.012, 0.09, q * 0.32);
        this.osc(v, lp, tt, 'square', m1, m1, 0, 0.035 * g[4], 0.012, 0.08, q * 0.3);
      }
      if (m2) {
        const t2 = tt + q * 0.5;
        this.osc(v, lp, t2, 'sawtooth', m2 * 0.985, m2, 0.03, 0.09 * g[4], 0.012, 0.08, q * 0.28);
        this.osc(v, lp, t2, 'square', m2, m2, 0, 0.03 * g[4], 0.012, 0.07, q * 0.26);
      }
    }
    // glockenspiel: the tune two octaves up, on the beat
    if (g[6] > 0 && m1) {
      const tt = t + jit[6];
      this.osc(v, d, tt, 'sine', m1 * 4, m1 * 4, 0, 0.08 * g[6], 0.001, 0.32);
      this.osc(v, d, tt, 'sine', m1 * 4 * 2.76, m1 * 4 * 2.76, 0, 0.02 * g[6], 0.001, 0.09);
    }
    // the twirler's whistle: two shrill trills before a phrase
    if (g[7] > 0 && whistle) {
      const tt = t + jit[7];
      for (let i = 0; i < 2; i++) {
        const o = this.osc(v, d, tt + i * q * 0.5, 'sine', 2900, 2900, 0, 0.12 * g[7], 0.004, 0.12, q * 0.25);
        o.frequency.setValueAtTime(2900, tt + i * q * 0.5);
        o.frequency.linearRampToValueAtTime(3150, tt + i * q * 0.5 + 0.03);
        o.frequency.linearRampToValueAtTime(2850, tt + i * q * 0.5 + 0.06);
        o.frequency.linearRampToValueAtTime(3150, tt + i * q * 0.5 + 0.09);
      }
    }
  }

  /**
   * T8-N05 · one 16th of the colour-festival groove (original, 124 BPM): four-on-the-floor kick, claps on 2 / 4,
   * offbeat hats + bass, a bright detuned synth hook (f = its note Hz, 0 = rest) over chord tones, and on `drop`
   * (the first 16th of a drop bar) a sub boom + a noise burst; `riser` = 0..1 of the bar before the drop (a sweep).
   */
  festivalStep(pos: Vec3Like, t: number, q: number, step: number, hook: number, bass: number, chord: readonly number[], drop: boolean, riser: number, level: number, maxDist: number): void {
    const v = this.voice('sfx', 3, pos, { send: 0.2, ref: 45, maxDist, gain: level });
    if (!v) return;
    this.count('festivalStep');
    const d = v.out;
    const ac = this.ac;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 3200;
    lp.Q.value = 0.8;
    lp.connect(d);
    const s16 = step % 16;
    if (s16 % 4 === 0) {
      this.thump(v, d, t, 0.85, 130, 46, 0.15);
      this.noise(v, d, t, 'white', 'highpass', 3000, 2000, 0.7, 0.06, 0.001, 0.012);
    }
    if (s16 === 4 || s16 === 12) {
      for (let k = 0; k < 3; k++) this.noise(v, d, t + k * 0.011, 'white', 'bandpass', 1400, 1250, 1.2, 0.2, 0.001, 0.05);
      this.noise(v, d, t + 0.033, 'pink', 'bandpass', 1300, 1000, 0.9, 0.14, 0.002, 0.16);
    }
    if (s16 % 4 === 2) {
      this.noise(v, d, t, 'white', 'highpass', 8500, 7000, 0.7, 0.07, 0.001, 0.035);
      if (bass) {
        this.osc(v, lp, t, 'sawtooth', bass, bass, 0, 0.16, 0.004, 0.08, q * 0.9);
        this.osc(v, lp, t, 'sine', bass, bass, 0, 0.22, 0.004, 0.1, q * 0.9);
      }
    } else if (s16 % 2 === 1) this.noise(v, d, t, 'white', 'highpass', 9500, 8000, 0.7, 0.025, 0.001, 0.02);
    if (hook) {
      this.osc(v, lp, t, 'square', hook, hook, 0, 0.05, 0.004, 0.07, q * 0.7);
      this.osc(v, lp, t, 'sawtooth', hook * 1.006, hook * 1.006, 0, 0.045, 0.004, 0.07, q * 0.7);
      this.osc(v, lp, t, 'sawtooth', hook * 2, hook * 2, 0, 0.012, 0.004, 0.05, q * 0.5);
    }
    if (s16 === 0) for (const f of chord) if (f) this.osc(v, lp, t, 'sawtooth', f, f, 0, 0.022, 0.08, 0.9, q * 12);
    if (riser > 0 && s16 % 2 === 0) this.noise(v, d, t, 'white', 'bandpass', 600 + 6000 * riser, 800 + 6400 * riser, 2, 0.03 + 0.12 * riser, 0.01, q * 1.6);
    if (drop) {
      this.thump(v, d, t, 1.1, 90, 28, 0.6);
      this.noise(v, d, t, 'brown', 'lowpass', 400, 90, 0.7, 0.5, 0.003, 0.9);
      this.noise(v, d, t, 'white', 'highpass', 4000, 2500, 0.6, 0.22, 0.002, 1.2);
    }
  }

  /** Parade one-shots (procedural): k = strength 0..1(+). */
  paradeFx(kind: 'pop' | 'bigpop' | 'flap' | 'snap' | 'gasp' | 'cannon' | 'erupt' | 'puff' | 'squeak' | 'cheer' | 'thud', pos: Vec3Like, k: number, delay = 0): void {
    const big = kind === 'bigpop' || kind === 'pop' || kind === 'gasp' || kind === 'cheer';
    const v = this.voice('sfx', big ? 8 : 5, pos, { send: 0.3, ref: big ? 40 : 16, maxDist: big ? 2400 : 900 });
    if (!v) return;
    this.count(`parade.${kind}`);
    const t = this.now + 0.004 + delay;
    const d = v.out;
    const a = clamp(0.35 + 0.65 * k, 0.2, 1.3);
    switch (kind) {
      case 'pop': // a deep rubbery BANG
        this.thump(v, d, t, a * 1.1, 120, 32, 0.22);
        this.noise(v, d, t, 'white', 'highpass', 2200, 900, 0.7, a * 0.7, 0.0005, 0.04);
        this.noise(v, d, t, 'brown', 'lowpass', 700, 140, 0.7, a * 0.9, 0.003, 0.45);
        this.osc(v, d, t + 0.01, 'sine', 180, 60, 0.3, a * 0.3, 0.003, 0.2);
        break;
      case 'bigpop': // Puff: the biggest bang of the parade, with a long confetti hiss
        this.thump(v, d, t, a * 1.3, 140, 26, 0.35);
        this.noise(v, d, t, 'white', 'highpass', 2600, 800, 0.7, a * 0.9, 0.0005, 0.05);
        this.noise(v, d, t, 'brown', 'lowpass', 900, 90, 0.7, a * 1.2, 0.004, 0.9);
        this.noise(v, d, t + 0.08, 'pink', 'bandpass', 3500, 1800, 0.8, a * 0.22, 0.2, 2.5, 1.5);
        break;
      case 'flap': { // an empty skin flapping as it falls
        const g: Grain[] = [];
        for (let i = 0; i < 10; i++) g.push([i * (0.08 + Math.random() * 0.05), a * (0.6 - i * 0.04), 0.03]);
        this.grains(v, d, t, 'pink', 'bandpass', 420, 1.1, g);
        this.osc(v, d, t, 'sawtooth', 70, 50, 0.8, a * 0.06, 0.05, 0.5);
        break;
      }
      case 'snap': // a rope out of someone's hands
        this.noise(v, d, t, 'white', 'highpass', 3000, 2000, 0.7, a * 0.7, 0.0004, 0.025);
        this.osc(v, d, t, 'triangle', 260, 90, 0.2, a * 0.25, 0.002, 0.15);
        break;
      case 'gasp': // the crowd's gasp
        this.noise(v, d, t, 'pink', 'bandpass', 900, 520, 1.6, a * 0.5, 0.12, 0.9, 0.2);
        this.noise(v, d, t, 'white', 'bandpass', 2600, 1800, 2, a * 0.12, 0.1, 0.6, 0.1);
        break;
      case 'cheer':
        this.noise(v, d, t, 'pink', 'bandpass', 1200, 1500, 1.2, a * 0.35, 0.25, 1.6, 0.8);
        break;
      case 'cannon': // a confetti cannon: a soft thump and a paper whoosh
        this.thump(v, d, t, a * 0.6, 110, 55, 0.1);
        this.noise(v, d, t, 'pink', 'bandpass', 1800, 3800, 0.8, a * 0.45, 0.01, 0.45);
        break;
      case 'erupt': // the papier-mache volcano: a glittery whoosh for seconds
        this.noise(v, d, t, 'brown', 'lowpass', 400, 200, 0.7, a * 0.8, 0.05, 1.2, 0.5);
        this.noise(v, d, t, 'white', 'bandpass', 5000, 7000, 1.2, a * 0.2, 0.2, 2.5, 3);
        break;
      case 'puff': // Puff swelling up: a rising rubber squeal
        this.osc(v, d, t, 'sawtooth', 90, 260, 0.6, a * 0.12, 0.04, 0.3, 0.3);
        this.noise(v, d, t, 'pink', 'bandpass', 500, 1400, 1.4, a * 0.3, 0.05, 0.4, 0.3);
        break;
      case 'squeak': // a rubber squeak (a balloon against a wall)
        this.osc(v, d, t, 'triangle', 380 + Math.random() * 200, 220, 0.12, a * 0.25, 0.005, 0.12);
        break;
      case 'thud':
        this.thump(v, d, t, a * 0.5, 80, 40, 0.12);
        break;
    }
  }

  /** A hole hissing (held): set `f` (filter Hz) and `g` (0..1) every frame, stop() when empty. */
  paradeHiss(pos: Vec3Like): { h: Held; f: AudioParam; g: AudioParam } | null {
    const h = this.holdVoice('sfx', 5, pos, { send: 0.15, ref: 20, maxDist: 900 });
    if (!h) return null;
    const buf = this.bank.white;
    if (!buf) {
      h.stop(0);
      return null;
    }
    this.count('paradeHiss');
    const ac = this.ac;
    const v = h.v;
    const t = this.now;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 3000;
    bp.Q.value = 0.9;
    const g = v.add(ac.createGain());
    g.gain.value = 0;
    bp.connect(g);
    g.connect(v.out);
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.connect(bp);
    v.src(s, t, t + 3600);
    v.end = t + 3600;
    return { h, f: bp.frequency, g: g.gain };
  }

  // ─────────────── T8-N09 Thousand-Way (the sky record) ───────────────
  /** T8-N09 · a held loop at pos: 'drone' = the jump ships' props (brown rumble + two beating saws), 'wind' = the
   *  freefall roar (pink noise band). Drive g (gain) / f (filter) / r (rate) yourself; stop via h.stop(). */
  skyHeld(kind: 'drone' | 'wind', pos: Vec3Like): { h: Held; f: AudioParam; g: AudioParam; r: AudioParam | null } | null {
    const drone = kind === 'drone';
    const h = this.holdVoice('sfx', 4, pos, { send: drone ? 0.25 : 0.1, ref: drone ? 160 : 60, maxDist: drone ? 9000 : 4000 });
    if (!h) return null;
    const buf = drone ? this.bank.brown : this.bank.pink;
    if (!buf) {
      h.stop(0);
      return null;
    }
    this.count(`sky.${kind}`);
    const ac = this.ac;
    const v = h.v;
    const t = this.now;
    const f = v.add(ac.createBiquadFilter());
    f.type = drone ? 'lowpass' : 'bandpass';
    f.frequency.value = drone ? 260 : 900;
    f.Q.value = drone ? 0.8 : 0.6;
    const g = v.add(ac.createGain());
    g.gain.value = 0;
    f.connect(g);
    g.connect(v.out);
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.connect(f);
    v.src(s, t, t + 3600);
    let r: AudioParam | null = null;
    if (drone) {
      // prop blades: two detuned saws through the same lowpass (a slow beat = several ships)
      for (const hz of [92, 95.5]) {
        const o = ac.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = hz;
        const og = v.add(ac.createGain());
        og.gain.value = 0.18;
        o.connect(og);
        og.connect(f);
        v.src(o, t, t + 3600);
        r ??= o.frequency;
      }
    }
    v.end = t + 3600;
    return { h, f: f.frequency, g: g.gain, r };
  }

  /** T8-N09 one-shots: 'whoop' (hundreds of jumpers cheering out the doors), 'shutter' (the camera plane's big
   *  mechanical shutter), 'flutter' (a canopy wrap: fabric flogging), 'rip' (links tearing / the jet punching through). */
  skyRecordFx(kind: 'whoop' | 'shutter' | 'flutter' | 'rip', pos: Vec3Like, k: number, delay = 0): void {
    const far = kind === 'whoop' || kind === 'rip';
    const v = this.voice('sfx', far ? 7 : 6, pos, { send: 0.25, ref: far ? 60 : 20, maxDist: far ? 5000 : 1500 });
    if (!v) return;
    this.count(`sky.${kind}`);
    const t = this.now + 0.004 + delay;
    const d = v.out;
    const a = clamp(0.35 + 0.65 * k, 0.2, 1.3);
    switch (kind) {
      case 'whoop':
        // a crowd of voices sliding up: layered formant-ish noise bands + rising sines
        for (let i = 0; i < 6; i++) {
          const dt = i * 0.05 + Math.random() * 0.08;
          this.noise(v, d, t + dt, 'pink', 'bandpass', 700 + 250 * i, 1300 + 350 * i, 3.5, a * 0.16, 0.05, 0.5, 0.25);
          this.osc(v, d, t + dt, 'triangle', 320 + 60 * i + Math.random() * 40, 620 + 90 * i, 0.5, a * 0.035, 0.04, 0.35, 0.2);
        }
        break;
      case 'shutter':
        this.noise(v, d, t, 'white', 'highpass', 3200, 3000, 0.8, a * 0.8, 0.0005, 0.018);
        this.thump(v, d, t + 0.004, a * 0.4, 420, 160, 0.03);
        this.noise(v, d, t + 0.075, 'white', 'bandpass', 2400, 1900, 1.2, a * 0.6, 0.0008, 0.03);
        this.thump(v, d, t + 0.08, a * 0.3, 300, 120, 0.04);
        break;
      case 'flutter':
        for (let i = 0; i < 7; i++) this.noise(v, d, t + i * (0.05 + 0.03 * Math.random()), 'white', 'bandpass', 1100 + 600 * Math.random(), 600, 1.4, a * (0.55 - i * 0.06), 0.002, 0.045);
        this.noise(v, d, t, 'pink', 'bandpass', 500, 260, 1.3, a * 0.3, 0.03, 0.7, 0.2);
        break;
      case 'rip':
        this.noise(v, d, t, 'white', 'bandpass', 1800, 700, 0.9, a * 0.7, 0.003, 0.25, 0.1);
        this.noise(v, d, t, 'brown', 'lowpass', 600, 150, 0.7, a * 0.8, 0.01, 0.6);
        this.thump(v, d, t, a * 0.7, 90, 34, 0.25);
        break;
    }
  }
}
