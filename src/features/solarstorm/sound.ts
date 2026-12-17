import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T4-N05 · the storm's voice (generated WebAudio on the sfx bus): the radio dying into static, the static bed that
 * breathes with the storm, transformer bangs (a crack, a mains buzz, a thump), the crackle of a curtain on the wings,
 * the re-entry roar, the late double sonic boom, an engine cough. Distance-delayed (343 m/s) where it matters.
 */

const SPEED = 343;
let voices = 0;
let voiceT = 0;

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

/** ≤ 4 new voices per frame (the cascade can fire many nodes at once). */
function budget(ctx: GameContext): boolean {
  const t = ctx.engine.frame;
  if (t !== voiceT) {
    voiceT = t;
    voices = 0;
  }
  return ++voices <= 4;
}

function noise(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7, attack = 0.004, f1?: number): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + Math.max(0, at);
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  src.loop = true;
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (f1 !== undefined) f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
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
  const t = ac.currentTime + Math.max(0, at);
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

/** The flare: a deep whump under the white flash, then a rising shimmer. */
export function flareSound(ctx: GameContext): void {
  tone(ctx, 0, 'sine', 70, 30, 3.5, 0.35, 0.02);
  noise(ctx, 0, 2.5, 0.25, 'lowpass', 300, 0.7, 0.05);
  for (let i = 0; i < 4; i++) tone(ctx, 0.4 + i * 0.25, 'sine', 880 * (1 + i * 0.25), 1760 * (1 + i * 0.25), 2.5, 0.03, 0.6);
}

/** The radio dies: a squeal, a burst of hiss, chopped tuning noise. */
export function radioDies(ctx: GameContext): void {
  tone(ctx, 0, 'square', 1200, 3400, 0.5, 0.03, 0.01);
  noise(ctx, 0.05, 1.6, 0.3, 'bandpass', 2400, 0.6, 0.01);
  for (let i = 0; i < 6; i++) noise(ctx, 0.3 + i * 0.18 + Math.random() * 0.1, 0.12, 0.15, 'bandpass', 800 + Math.random() * 3000, 4, 0.002);
}

/** The static bed: one looping noise voice whose gain follows `set(level)`. */
export class StaticBed {
  private src: AudioBufferSourceNode | null = null;
  private g: GainNode | null = null;
  private f: BiquadFilterNode | null = null;
  private lvl = 0;
  private crackleT = 0;

  constructor(private readonly ctx: GameContext) {}

  set(level: number, dt: number): void {
    if (level > 0.01 && !this.src) this.start();
    const o = audioOut(this.ctx);
    if (!o || !this.g || !this.f) return;
    const t = o.ac.currentTime;
    if (Math.abs(level - this.lvl) > 0.01) {
      this.lvl = level;
      this.g.gain.setTargetAtTime(0.06 * level, t, 0.3);
    }
    // crackles riding on the bed (geomagnetic "whistlers")
    this.crackleT -= dt;
    if (level > 0.2 && this.crackleT <= 0) {
      this.crackleT = 0.4 + Math.random() * 2.5;
      if (Math.random() < 0.3) tone(this.ctx, 0, 'sine', 5200 + Math.random() * 2000, 600, 1.2, 0.012 * level, 0.02);
      else noise(this.ctx, 0, 0.08, 0.06 * level, 'highpass', 3000, 0.7, 0.002);
    }
    if (level <= 0.01 && this.src) this.stop();
  }

  private start(): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 1800;
    f.Q.value = 0.4;
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(f).connect(g).connect(dest);
    src.start();
    this.src = src;
    this.g = g;
    this.f = f;
    this.lvl = 0;
  }

  stop(): void {
    try {
      this.src?.stop();
    } catch {
      /* already stopped */
    }
    this.src?.disconnect();
    this.g?.disconnect();
    this.src = null;
    this.g = null;
    this.f = null;
    this.lvl = 0;
  }
}

/** A transformer blows: crack + mains buzz + a thump (≤ 4 per frame). */
export function transformerBang(ctx: GameContext, p: THREE.Vector3, big = false): void {
  const d = dist(ctx, p);
  if (d > 2500 || !budget(ctx)) return;
  const at = d / SPEED;
  const v = fall(d, big ? 500 : 260);
  noise(ctx, at, 0.25, 0.6 * v, 'highpass', 2500, 0.7, 0.001);
  noise(ctx, at, 0.9, 0.55 * v, 'lowpass', 500, 0.8, 0.002);
  tone(ctx, at, 'sawtooth', 120, 60, 0.6, 0.08 * v, 0.002);
  tone(ctx, at, 'sine', 80, 32, 0.9, 0.45 * v, 0.003);
  if (big) tone(ctx, at + 0.05, 'square', 60, 50, 1.4, 0.04 * v, 0.01);
}

/** The curtain on the wings: a sizzling crackle. */
export function crackle(ctx: GameContext, k = 1): void {
  for (let i = 0; i < 8; i++) noise(ctx, Math.random() * 0.5, 0.05 + Math.random() * 0.06, 0.25 * k, 'highpass', 2500 + Math.random() * 4000, 0.8, 0.001);
  noise(ctx, 0, 0.7, 0.12 * k, 'bandpass', 5000, 1.5, 0.01);
  tone(ctx, 0, 'sawtooth', 220, 180, 0.5, 0.03 * k, 0.01);
}

/** An engine coughs: three sputters. */
export function cough(ctx: GameContext): void {
  for (let i = 0; i < 3; i++) {
    noise(ctx, i * 0.22, 0.14, 0.35, 'lowpass', 400, 1, 0.003);
    tone(ctx, i * 0.22, 'sine', 90, 40, 0.15, 0.25, 0.003);
  }
}

/** A satellite / station piece roaring overhead (re-entry). */
export function reentryRoar(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  const v = fall(d, 2500 * size);
  noise(ctx, 0, 5, 0.35 * v, 'lowpass', 260, 0.7, 1.2, 120);
  noise(ctx, 0, 4, 0.15 * v, 'bandpass', 900, 0.8, 1.5, 300);
}

/** The double N-wave boom arriving late (call with the source point: delayed by distance). */
export function sonicBoom(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  if (at > 40) return;
  const v = Math.max(0.15, fall(d, 12000 * size));
  for (let k = 0; k < 2; k++) {
    noise(ctx, at + k * 0.16, 0.35, 0.7 * v, 'lowpass', 900, 0.7, 0.001);
    tone(ctx, at + k * 0.16, 'sine', 55, 30, 0.8, 0.5 * v, 0.001);
  }
}

/** Ground impact of a falling piece. */
export function impactSound(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1500 * size);
  noise(ctx, at, 2.5 + size, 0.9 * v, 'lowpass', 260, 0.8, 0.003);
  tone(ctx, at, 'sine', 50, 20, 2.5 + size, 0.8 * v, 0.003);
  noise(ctx, at, 1.2, 0.4 * v, 'highpass', 2200, 0.7, 0.002);
}

/** Grid restored: a rising mains hum and a chime. */
export function restoreSound(ctx: GameContext): void {
  tone(ctx, 0, 'sawtooth', 30, 60, 2.2, 0.04, 1.2);
  tone(ctx, 1.4, 'sine', 660, 662, 1.5, 0.05, 0.01);
  tone(ctx, 1.55, 'sine', 990, 992, 1.5, 0.04, 0.01);
}
