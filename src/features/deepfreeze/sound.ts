import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';
import { crackSound, crackleSound, groanSound } from '../ice/sound';

/**
 * T4-N09 · the voice of the cold (generated WebAudio on the sfx bus): the crackling roar of the frost front (a hiss
 * of diamond dust + fast ice ticks), shatter tinkles (high glassy pings over a crunch), deep ice booms (the sea sheet
 * settling), creaks, thaw drips, and E06's gunshot crack / groan for the big moments.
 */

const SPEED = 343;

function distTo(ctx: GameContext, x: number, y: number, z: number): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - x, dy = c.y - y, dz = c.z - z;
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

function ping(ctx: GameContext, at: number, f0: number, dur: number, gain: number): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(f0 * 0.97, t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0004, t + dur);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

function thump(ctx: GameContext, at: number, f0: number, f1: number, dur: number, gain: number): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

/** One burst of the front's roar (call ~3×/s while the front is near): k = 0..1 closeness. */
export function frontSound(ctx: GameContext, k: number): void {
  if (k < 0.02) return;
  noise(ctx, 0, 0.5, 0.22 * k, 'highpass', 4200, 0.4, 0.12);
  noise(ctx, 0, 0.45, 0.16 * k, 'bandpass', 900, 0.6, 0.1);
  const n = 2 + Math.floor(k * 5);
  for (let i = 0; i < n; i++) ping(ctx, Math.random() * 0.35, 2400 + Math.random() * 4200, 0.06, 0.05 * k);
}

/** A body shatters (k 0.5..2 = how big). */
export function shatterSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const d = distTo(ctx, p.x, p.y, p.z);
  if (d > 1200) return;
  const at = d / SPEED;
  const v = Math.min(1, 0.7 * k) * fall(d, 160);
  noise(ctx, at, 0.35, v * 0.75, 'highpass', 2600, 0.5, 0.002);
  noise(ctx, at, 0.25, v * 0.5, 'lowpass', 700, 0.7, 0.002);
  const n = 5 + Math.floor(k * 4);
  for (let i = 0; i < n; i++) ping(ctx, at + Math.random() * 0.4, 2800 + Math.random() * 5200, 0.12 + Math.random() * 0.25, v * 0.12);
}

/** A deep boom of the sea ice settling / a ridge forming. */
export function boomSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const d = distTo(ctx, p.x, p.y, p.z);
  if (d > 6000) return;
  const at = d / SPEED;
  const v = Math.min(1, 0.8 * k) * fall(d, 1500);
  thump(ctx, at, 70, 28, 1.6, v * 0.8);
  noise(ctx, at, 1.2, v * 0.3, 'lowpass', 260, 0.8, 0.03);
  // the whale-song sweep through the sheet
  thump(ctx, at + 0.15, 900, 180, 0.9, v * 0.06);
}

export function creakSound(ctx: GameContext, p: THREE.Vector3): void {
  groanSound(ctx, p, 1.6 + Math.random() * 1.4);
}

export function crack(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  crackSound(ctx, p, k);
}

export function crackles(ctx: GameContext, p: THREE.Vector3, n: number, span: number): void {
  crackleSound(ctx, p, n, span);
}

export function dripSound(ctx: GameContext): void {
  ping(ctx, Math.random() * 0.2, 900 + Math.random() * 900, 0.09, 0.03);
}
