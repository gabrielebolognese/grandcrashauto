import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * E06 · the ice voice (generated WebAudio on the sfx bus): the CRACK like a gunshot rolling across the fjord (a
 * broadband snap + a low thump + 3 echoes off the far shore), the long groan of a leaning column, the ROAR of an
 * apartment block of ice entering the sea, and the crackle of a shelf breaking up. Delayed by distance (343 m/s),
 * darker and quieter far away.
 */

const SPEED = 343;

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x;
  const dy = c.y - p.y;
  const dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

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

function tone(ctx: GameContext, at: number, type: OscillatorType, f0: number, f1: number, dur: number, gain: number, lp: number, attack = 0.01): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  const f = ac.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = lp;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(f).connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

/** The gunshot crack (k 0.5..2 = how big). */
export function crackSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const d = dist(ctx, p);
  if (d > 9000) return;
  const at = d / SPEED;
  const v = Math.min(1, 0.9 * k) * fall(d, 1400);
  const lp = 9000 / (1 + d / 600);
  noise(ctx, at, 0.18, v * 0.9, 'highpass', Math.min(2400, lp * 0.3), 0.5, 0.002);
  noise(ctx, at, 0.5, v * 0.7, 'lowpass', Math.max(300, lp), 0.6, 0.002);
  tone(ctx, at, 'sine', 90, 38, 0.6, v * 0.8, 400, 0.004);
  // echoes off the far shore
  for (let e = 1; e <= 3; e++) noise(ctx, at + 0.45 * e + Math.random() * 0.2, 0.5, v * 0.35 * Math.pow(0.55, e), 'bandpass', 900 / e, 0.8, 0.01);
}

/** The long groan of a column starting to lean (dur s). */
export function groanSound(ctx: GameContext, p: THREE.Vector3, dur: number): void {
  const d = dist(ctx, p);
  if (d > 7000) return;
  const at = d / SPEED;
  const v = 0.55 * fall(d, 1600);
  tone(ctx, at, 'sawtooth', 62, 34, dur, v * 0.35, 220, 0.6);
  tone(ctx, at + 0.3, 'triangle', 140, 70, dur * 0.8, v * 0.25, 500, 0.4);
  noise(ctx, at, dur, v * 0.25, 'lowpass', 160, 0.6, 0.8);
}

/** The roar of the fall into the sea (size 0..1+). */
export function roarSound(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  if (d > 12000) return;
  const at = d / SPEED;
  const v = Math.min(1.1, 0.5 + size * 0.5) * fall(d, 2200);
  noise(ctx, at, 4.5 + size * 2, v, 'lowpass', 420 / (1 + d / 3000), 0.7, 0.05);
  noise(ctx, at + 0.05, 2.2, v * 0.6, 'bandpass', 1200, 0.5, 0.02);
  tone(ctx, at, 'sine', 55, 24, 3.5, v * 0.9, 200, 0.03);
}

/** A shelf breaking up: a crackle of n snaps spread over `span` s. */
export function crackleSound(ctx: GameContext, p: THREE.Vector3, n: number, span: number): void {
  const d = dist(ctx, p);
  if (d > 9000) return;
  const at = d / SPEED;
  const v = 0.6 * fall(d, 1800);
  for (let i = 0; i < n; i++) {
    const t = at + Math.random() * span;
    noise(ctx, t, 0.12 + Math.random() * 0.2, v * (0.4 + Math.random() * 0.6), 'highpass', 1500 + Math.random() * 2500, 0.6, 0.002);
    if (i % 3 === 0) tone(ctx, t, 'sine', 120 + Math.random() * 80, 40, 0.5, v * 0.5, 500, 0.004);
  }
  tone(ctx, at, 'sine', 48, 20, span + 2, v * 0.7, 180, 0.2);
}
