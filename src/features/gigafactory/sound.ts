import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N09 · Gigafactory voices (generated WebAudio on the sfx bus, silent until audio runs): servo whines in chords,
 * pneumatic hisses, weld crackle, press slams, the line klaxon when HAYWIRE starts, glass. Distance-attenuated from
 * the camera. TODO(F11): F11 may voice the `gigafactory.*` events instead.
 */

function near(ctx: GameContext, p: THREE.Vector3 | null, range = 300): number {
  if (!p) return 1;
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return Math.max(0, 1 - d / range) ** 1.5;
}

function burst(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7, attack = 0.004): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.005) return;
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
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  src.connect(f).connect(g).connect(dest);
  src.start(t, Math.random() * 1.5);
  src.stop(t + dur + 0.05);
}

function tone(ctx: GameContext, at: number, type: OscillatorType, f0: number, f1: number, dur: number, gain: number, attack = 0.01): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.005) return;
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

/** Robot servos: a chord of rising whines (k 0..1: haywire = louder, detuned). */
export function servoSound(ctx: GameContext, p: THREE.Vector3, k: number): void {
  const a = near(ctx, p, 220) * k;
  if (a < 0.01) return;
  const base = 340 + Math.random() * 120;
  const chord = k > 0.8 ? [1, 1.19, 1.41, 1.5] : [1, 1.26, 1.5];
  chord.forEach((m, i) => tone(ctx, i * 0.03, 'sawtooth', base * m, base * m * (1.3 + Math.random() * 0.3), 0.45, 0.025 * a, 0.08));
  burst(ctx, 0.35, 0.25, 0.06 * a, 'highpass', 5000, 0.8, 0.02); // pneumatic puff
}

/** Weld crackle at a tool tip. */
export function weldSound(ctx: GameContext, p: THREE.Vector3): void {
  const a = near(ctx, p, 140);
  burst(ctx, 0, 0.18, 0.12 * a, 'bandpass', 3600 + Math.random() * 1500, 6, 0.002);
  burst(ctx, 0.05, 0.12, 0.08 * a, 'highpass', 7000, 1, 0.002);
}

/** A gripper closing / a heavy steel clunk. */
export function clunkSound(ctx: GameContext, p: THREE.Vector3, k: number): void {
  const a = near(ctx, p, 260) * k;
  tone(ctx, 0, 'sine', 120, 45, 0.35, 0.4 * a);
  burst(ctx, 0, 0.25, 0.3 * a, 'bandpass', 1200, 2, 0.002);
}

/** A 1 200 t press bottoms out. */
export function pressSlam(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const a = near(ctx, p, 420) * k;
  tone(ctx, 0, 'sine', 64, 22, 1.0, 0.85 * a);
  burst(ctx, 0, 0.6, 0.55 * a, 'bandpass', 800, 1.2, 0.002);
  burst(ctx, 0.04, 0.5, 0.3 * a, 'highpass', 4500, 0.7, 0.002);
}

/** Pneumatic hiss (the hook grabs, the lift starts, the press rises). */
export function hiss(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const a = near(ctx, p, 200) * k;
  burst(ctx, 0, 0.6, 0.22 * a, 'highpass', 3000, 0.8, 0.04);
}

/** The line klaxon (HAYWIRE): three falling honks. */
export function klaxon(ctx: GameContext, p: THREE.Vector3): void {
  const a = Math.max(0.35, near(ctx, p, 900));
  for (let i = 0; i < 3; i++) {
    tone(ctx, i * 0.7, 'square', 520, 380, 0.55, 0.12 * a, 0.02);
    tone(ctx, i * 0.7, 'square', 780, 570, 0.55, 0.07 * a, 0.02);
  }
}

/** A sheet of glass lets go / smashes. */
export function glassSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const a = near(ctx, p, 300) * k;
  burst(ctx, 0, 0.5, 0.35 * a, 'highpass', 5200, 0.7, 0.002);
  burst(ctx, 0.03, 0.7, 0.2 * a, 'bandpass', 8000, 4, 0.002);
}

/** Paint spray (the booth's curtain). */
export function spraySound(ctx: GameContext, p: THREE.Vector3): void {
  const a = near(ctx, p, 120);
  burst(ctx, 0, 1.1, 0.16 * a, 'bandpass', 2400, 0.6, 0.15);
}

/** A deep steel groan (the silo leans). */
export function groanSound(ctx: GameContext, p: THREE.Vector3): void {
  const a = Math.max(0.3, near(ctx, p, 900));
  tone(ctx, 0, 'sawtooth', 55, 31, 2.6, 0.2 * a, 0.3);
  tone(ctx, 0.2, 'triangle', 82, 47, 2.4, 0.15 * a, 0.3);
  burst(ctx, 0.4, 2.0, 0.12 * a, 'lowpass', 400, 0.6, 0.3);
}

/** The swap station's chime + burst (the new car appears). */
export function chime(ctx: GameContext): void {
  [660, 830, 990, 1320].forEach((f, i) => tone(ctx, i * 0.07, 'triangle', f, f, 0.5, 0.08, 0.005));
}
