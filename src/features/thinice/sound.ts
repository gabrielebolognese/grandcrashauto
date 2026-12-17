import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N05 · the ice voice (generated WebAudio on the sfx bus): the signature BOOM of a crack racing under the sheet
 * (a long downward sine sweep with a metallic "pew" chirp on top, like a whale singing under your tyres: the real
 * sound of lake ice), the pings of crack tips, the crunch of a breaking tile. Delayed by distance (sound speed) and
 * darker far away. TODO(F11): F11 may voice the `thinice.*` events.
 */

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function sweep(ctx: GameContext, at: number, type: OscillatorType, f0: number, f1: number, dur: number, gain: number, lp: number): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.004) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
  const f = ac.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = lp;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.015);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(f).connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

function noise(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.004) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  src.connect(f).connect(g).connect(dest);
  src.start(t, Math.random() * 1.5);
  src.stop(t + dur + 0.05);
}

/** The whale-song boom of a crack starting (k 0..1+ = how big). */
export function boomSound(ctx: GameContext, p: THREE.Vector3, k: number): void {
  const d = dist(ctx, p);
  const a = Math.min(1, k) * Math.max(0.06, 1 - d / 1600);
  const delay = Math.min(1.5, d / 340);
  const lp = 6000 * Math.max(0.15, 1 - d / 1200);
  const f0 = 900 + Math.random() * 500;
  // the singing sweep (the "pew-oww" racing under the sheet)
  sweep(ctx, delay, 'sine', f0, 70 + Math.random() * 30, 1.4 + k * 0.6, 0.32 * a, lp);
  sweep(ctx, delay + 0.03, 'triangle', f0 * 2.2, 160, 0.9, 0.1 * a, lp);
  // the metallic ping on top
  sweep(ctx, delay, 'sine', 3400 + Math.random() * 800, 1300, 0.35, 0.12 * a, lp);
  // the deep thump of the slab flexing
  sweep(ctx, delay, 'sine', 55, 28, 1.1, 0.5 * a, 400);
  noise(ctx, delay, 0.25, 0.12 * a, 'highpass', 3500);
}

/** A crack tip racing on (a short ping). */
export function pingSound(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const a = Math.max(0, 1 - d / 700);
  if (a <= 0) return;
  const delay = Math.min(1, d / 340);
  sweep(ctx, delay, 'sine', 2400 + Math.random() * 1800, 600 + Math.random() * 300, 0.22, 0.07 * a, 8000);
  noise(ctx, delay, 0.08, 0.05 * a, 'bandpass', 5200, 3);
}

/** A tile breaking: the crunch + the slosh of black water. */
export function breakSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const d = dist(ctx, p);
  const a = Math.min(1.2, k) * Math.max(0.05, 1 - d / 900);
  const delay = Math.min(1.2, d / 340);
  noise(ctx, delay, 0.5, 0.42 * a, 'bandpass', 1800, 1.2);
  noise(ctx, delay + 0.02, 0.35, 0.3 * a, 'highpass', 5000);
  sweep(ctx, delay, 'sine', 90, 35, 0.7, 0.45 * a, 500);
  noise(ctx, delay + 0.15, 1.2, 0.22 * a, 'lowpass', 600);
}

/** The freeze: a rising shimmer of crystals spreading. */
export function freezeSound(ctx: GameContext): void {
  for (let i = 0; i < 9; i++) sweep(ctx, i * 0.28, 'sine', 1800 + i * 260 + Math.random() * 300, 3200 + i * 300, 0.5, 0.05, 9000);
  noise(ctx, 0, 2.8, 0.08, 'highpass', 6000);
}
