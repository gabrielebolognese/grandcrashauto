import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T4-N06 · the sky's voice (generated WebAudio on the sfx bus): the frozen-lake crack (zinging descending "pews" +
 * a deep boom + long delayed echoes), the groan of a pane coming loose, the whoosh of a falling stadium of glass,
 * the shatter (a glass avalanche), the slice, the heal chime and the outside's silent pad. Delayed by distance.
 */

const SPEED = 343;

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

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

/** The sky cracks: a frozen-lake zing (descending pews), a boom, echoes rolling away for seconds. */
export function crackSound(ctx: GameContext, big: number): void {
  const g = 0.5 + 0.5 * big;
  tone(ctx, 0, 'sine', 3200, 180, 1.1, 0.16 * g, 0.002);
  tone(ctx, 0.04, 'triangle', 2600, 140, 1.4, 0.1 * g, 0.002);
  noise(ctx, 0, 0.5, 0.45 * g, 'highpass', 4000, 0.7, 0.001);
  noise(ctx, 0.02, 2.6, 0.5 * g, 'lowpass', 220, 0.8, 0.01);
  tone(ctx, 0.02, 'sine', 55, 28, 3, 0.55 * g, 0.01);
  // echoes off the dome
  for (let i = 1; i <= 5; i++) {
    const d = i * (0.55 + Math.random() * 0.25);
    const k = Math.pow(0.55, i) * g;
    tone(ctx, d, 'sine', 2800 - i * 300, 160, 1.2, 0.09 * k, 0.003);
    noise(ctx, d, 1.2, 0.25 * k, 'bandpass', 1600 - i * 200, 1.2, 0.003);
  }
}

/** Crack front ticks (spider-webbing): short high pings. */
export function crackTick(ctx: GameContext): void {
  const f = 2400 + Math.random() * 2200;
  tone(ctx, 0, 'sine', f, f * 0.55, 0.25, 0.035, 0.001);
}

/** A pane comes loose: a long glassy groan + a grinding creak. */
export function groanSound(ctx: GameContext, p: THREE.Vector3): void {
  const v = Math.max(0.25, fall(dist(ctx, p), 5000));
  tone(ctx, 0, 'sawtooth', 70, 42, 2.6, 0.08 * v, 0.4);
  tone(ctx, 0, 'sine', 900, 620, 2.2, 0.05 * v, 0.3);
  noise(ctx, 0, 2.2, 0.18 * v, 'bandpass', 700, 3, 0.25, 300);
}

/** The whoosh of a pane passing low overhead. */
export function whooshSound(ctx: GameContext, p: THREE.Vector3): void {
  const v = fall(dist(ctx, p), 600);
  noise(ctx, 0, 2.4, 0.5 * v, 'bandpass', 200, 0.8, 0.6, 900);
  tone(ctx, 0, 'sine', 90, 50, 2.4, 0.2 * v, 0.5);
}

/** Flat landing: a glass avalanche. */
export function shatterSound(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1400) * Math.min(1.4, 0.6 + size / 300);
  noise(ctx, at, 1.8, 0.9 * v, 'lowpass', 600, 0.7, 0.002);
  noise(ctx, at, 3.2, 0.7 * v, 'highpass', 3200, 0.6, 0.002);
  noise(ctx, at + 0.1, 4.5, 0.35 * v, 'bandpass', 6000, 1.5, 0.05);
  tone(ctx, at, 'sine', 60, 24, 2.2, 0.8 * v, 0.003);
  for (let i = 0; i < 7; i++) {
    const f = 1800 + Math.random() * 4500;
    tone(ctx, at + 0.15 + Math.random() * 2.5, 'sine', f, f * 0.98, 0.6, 0.05 * v, 0.002);
  }
}

/** Edge-first into a tower: a shriek + a deep crunch. */
export function sliceSound(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1600);
  tone(ctx, at, 'sawtooth', 1400, 300, 0.9, 0.12 * v, 0.003);
  noise(ctx, at, 2.6, 0.8 * v, 'lowpass', 380, 0.8, 0.004);
  noise(ctx, at, 1.4, 0.55 * v, 'highpass', 2800, 0.8, 0.002);
  tone(ctx, at, 'sine', 48, 22, 2.6, 0.7 * v, 0.004);
}

/** Planted upright: a thud + a ringing hum. */
export function plantSound(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const at = d / SPEED;
  const v = fall(d, 1200);
  noise(ctx, at, 1.6, 0.7 * v, 'lowpass', 300, 0.8, 0.003);
  tone(ctx, at, 'sine', 70, 30, 1.8, 0.7 * v, 0.003);
  tone(ctx, at + 0.05, 'sine', 523, 520, 4, 0.06 * v, 0.02);
  tone(ctx, at + 0.05, 'sine', 784, 781, 3.5, 0.04 * v, 0.02);
}

/** Heal / passing through the shell: a bright chime chord. */
export function chimeSound(ctx: GameContext, up = true): void {
  const base = up ? 523.25 : 392;
  const ch = [1, 1.25, 1.5, 2, 2.5];
  for (let i = 0; i < ch.length; i++) tone(ctx, i * 0.07, 'sine', base * ch[i], base * ch[i] * 1.002, 3.2, 0.06, 0.01);
  noise(ctx, 0, 1.5, 0.08, 'highpass', 7000, 0.6, 0.05);
}

/** Behind the sky: a slow, airless pad (a few seconds; re-triggered while outside). */
export function silencePad(ctx: GameContext): void {
  tone(ctx, 0, 'sine', 110, 110, 7, 0.05, 2.5);
  tone(ctx, 0, 'sine', 164.8, 164.6, 7, 0.035, 3);
  tone(ctx, 0, 'triangle', 220.5, 220, 7, 0.02, 3.5);
}
