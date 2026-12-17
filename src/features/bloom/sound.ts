import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T4-N03 · the crystal voice (generated WebAudio on the sfx bus): seed whistle + impact, growth chimes (rate-limited),
 * the front's glassy crackle bed, the resonance chord (3 detuned oscillators + shimmer, pitch climbing with sing),
 * the shatter cascade and its tinkle rain, the crown spire's groan and crashes. Delayed by distance (343 m/s).
 */

const SPEED = 343;

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

function noise(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7, attack = 0.004): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  src.loop = true;
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  src.connect(f).connect(g).connect(dest);
  src.start(t, Math.random() * 1.5);
  src.stop(t + dur + 0.05);
}

function tone(ctx: GameContext, at: number, type: OscillatorType, f0: number, f1: number, dur: number, gain: number, attack = 0.005): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

/** The seed's falling whistle (seconds until impact). */
export function seedWhistle(ctx: GameContext, seconds: number): void {
  tone(ctx, 0, 'sine', 2400, 380, Math.max(0.5, seconds), 0.12, 0.6);
  tone(ctx, 0, 'triangle', 1800, 300, Math.max(0.5, seconds), 0.05, 0.8);
}

/** Seed impact: a glass boom + a violet ring tone. */
export function seedImpact(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 900);
  noise(ctx, at, 1.4, 0.8 * v, 'lowpass', 500, 0.7, 0.003);
  noise(ctx, at, 0.6, 0.6 * v, 'highpass', 3500, 0.6, 0.002);
  tone(ctx, at, 'sine', 70, 30, 1.6, 0.7 * v);
  tone(ctx, at + 0.05, 'sine', 1320, 1310, 3.5, 0.12 * v, 0.02);
  tone(ctx, at + 0.05, 'sine', 1980, 1975, 3, 0.07 * v, 0.02);
}

let chimeBudget = 0;
let chimeT = 0;
/** One growth chime (pitch by size; ≤ ~14 per second overall). */
export function chime(ctx: GameContext, p: THREE.Vector3, h: number, now: number): void {
  if (now - chimeT > 0.07) {
    chimeT = now;
    chimeBudget = 1;
  }
  if (chimeBudget <= 0) return;
  chimeBudget--;
  const d = dist(ctx, p);
  if (d > 700) return;
  const v = fall(d, 160) * 0.16;
  const f = 3200 / (1 + h * 0.08);
  const at = d / SPEED;
  tone(ctx, at, 'sine', f, f * 0.995, 0.9 + h * 0.01, v, 0.002);
  tone(ctx, at, 'triangle', f * 1.5, f * 1.49, 0.5, v * 0.4, 0.002);
  noise(ctx, at, 0.12, v * 1.4, 'highpass', 5000, 0.5, 0.001);
}

/** A spire snapping (k = size 0.3..2). */
export function snapSound(ctx: GameContext, p: THREE.Vector3, k: number): void {
  const d = dist(ctx, p);
  if (d > 2500) return;
  const at = d / SPEED;
  const v = Math.min(1, 0.5 * k) * fall(d, 400);
  noise(ctx, at, 0.25, v, 'highpass', 2600, 0.5, 0.001);
  noise(ctx, at, 0.7, v * 0.6, 'bandpass', 1400, 1.2, 0.002);
  tone(ctx, at, 'sine', 2600 / k, 2500 / k, 0.8, v * 0.25, 0.002);
}

/** The shatter cascade + tinkle rain around a point (k = intensity). */
export function shatterSound(ctx: GameContext, p: THREE.Vector3, k: number): void {
  const d = dist(ctx, p);
  if (d > 4000) return;
  const at = d / SPEED;
  const v = Math.min(1, k) * fall(d, 600);
  noise(ctx, at, 0.5, v * 0.9, 'highpass', 2000, 0.5, 0.001);
  noise(ctx, at, 1.2, v * 0.5, 'bandpass', 900, 0.9, 0.003);
  for (let i = 0; i < 5; i++) noise(ctx, at + 0.2 + i * 0.18 + Math.random() * 0.15, 0.25, v * 0.22, 'bandpass', 4000 + Math.random() * 4000, 4, 0.001);
}

/** The crown spire: a deep groan, then (k-th piece) a crash. */
export function crownGroan(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1500);
  tone(ctx, at, 'sawtooth', 55, 38, 3.5, 0.22 * v, 0.6);
  tone(ctx, at, 'sine', 220, 150, 3.5, 0.12 * v, 0.4);
  noise(ctx, at, 3, 0.35 * v, 'bandpass', 700, 2.5, 0.8);
}

export function crownCrash(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1500);
  noise(ctx, at, 2.2, 0.9 * v, 'lowpass', 600, 0.7, 0.004);
  noise(ctx, at, 1.4, 0.7 * v, 'highpass', 2500, 0.5, 0.002);
  tone(ctx, at, 'sine', 60, 25, 2, 0.8 * v);
}

/**
 * Continuous voices: the front's crackle bed and the resonance chord. One set of nodes, created on first use,
 * levels set every frame (no allocation after creation).
 */
export class BloomVoices {
  private ac: AudioContext | null = null;
  private bedGain: GainNode | null = null;
  private bedFilter: BiquadFilterNode | null = null;
  private chordGain: GainNode | null = null;
  private shimmerGain: GainNode | null = null;
  private oscs: OscillatorNode[] = [];
  private srcs: AudioBufferSourceNode[] = [];
  private failed = false;

  constructor(private ctx: GameContext) {}

  private ensure(): boolean {
    if (this.ac) return true;
    if (this.failed) return false;
    const o = audioOut(this.ctx);
    if (!o) return false;
    try {
      const { ac, dest } = o;
      this.ac = ac;
      // crackle bed: band-passed noise, modulated by the caller
      const bed = ac.createBufferSource();
      bed.buffer = noiseBuffer(ac);
      bed.loop = true;
      this.bedFilter = ac.createBiquadFilter();
      this.bedFilter.type = 'bandpass';
      this.bedFilter.frequency.value = 1800;
      this.bedFilter.Q.value = 0.8;
      this.bedGain = ac.createGain();
      this.bedGain.gain.value = 0;
      bed.connect(this.bedFilter).connect(this.bedGain).connect(dest);
      bed.start();
      this.srcs.push(bed);
      // chord: 3 detuned oscillators
      this.chordGain = ac.createGain();
      this.chordGain.gain.value = 0;
      this.chordGain.connect(dest);
      const ratios = [1, 1.498, 2.003];
      for (const r of ratios) {
        const osc = ac.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = 220 * r;
        osc.connect(this.chordGain);
        osc.start();
        this.oscs.push(osc);
      }
      const sh = ac.createBufferSource();
      sh.buffer = noiseBuffer(ac);
      sh.loop = true;
      const shf = ac.createBiquadFilter();
      shf.type = 'highpass';
      shf.frequency.value = 6000;
      this.shimmerGain = ac.createGain();
      this.shimmerGain.gain.value = 0;
      sh.connect(shf).connect(this.shimmerGain).connect(dest);
      sh.start();
      this.srcs.push(sh);
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  /** bed 0..1 (front activity × nearness), sing 0..1 (loudest field × nearness), near 0..1 */
  set(bed: number, sing: number, singNear: number): void {
    if (bed < 0.002 && sing < 0.002 && !this.ac) return;
    if (!this.ensure() || !this.ac) return;
    const t = this.ac.currentTime;
    this.bedGain!.gain.setTargetAtTime(Math.min(0.35, bed * 0.35), t, 0.15);
    this.bedFilter!.frequency.setTargetAtTime(1400 + 1600 * bed, t, 0.2);
    const s = sing * singNear;
    this.chordGain!.gain.setTargetAtTime(Math.min(0.16, s * 0.16), t, 0.12);
    this.shimmerGain!.gain.setTargetAtTime(Math.min(0.1, s * s * 0.1), t, 0.12);
    const base = 180 + 260 * sing;
    const ratios = [1, 1.498, 2.003];
    for (let i = 0; i < this.oscs.length; i++) {
      this.oscs[i].frequency.setTargetAtTime(base * ratios[i] * (1 + (i - 1) * 0.004 * (1 + 3 * sing)), t, 0.1);
    }
  }

  dispose(): void {
    for (const o of this.oscs) {
      try {
        o.stop();
        o.disconnect();
      } catch {
        /* gone */
      }
    }
    for (const s of this.srcs) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* gone */
      }
    }
    this.oscs = [];
    this.srcs = [];
    this.bedGain?.disconnect();
    this.chordGain?.disconnect();
    this.shimmerGain?.disconnect();
    this.ac = null;
  }
}
