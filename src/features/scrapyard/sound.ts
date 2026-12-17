import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N01 · Scrapyard voices (generated WebAudio on the sfx bus, silent until audio runs): the metal crunch of a
 * toppling tower, the crusher's hydraulic hiss and its slam, the shredder's rotor grind (a loop: load bogs it down)
 * and the overload alarm. Distance-attenuated from the camera. TODO(F11): F11 may voice the `scrapyard.*` events.
 */

function near(ctx: GameContext, p: THREE.Vector3 | null, range = 320): number {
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

function thump(ctx: GameContext, at: number, f0: number, f1: number, dur: number, gain: number): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.005) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

/** Steel on steel: a falling tower of crushed cars (k 0..1). */
export function crunchSound(ctx: GameContext, p: THREE.Vector3 | null, k: number): void {
  const a = near(ctx, p) * k;
  thump(ctx, 0, 95, 32, 0.6, 0.55 * a);
  burst(ctx, 0, 0.35, 0.4 * a, 'bandpass', 1300 + Math.random() * 600, 2.5, 0.002);
  burst(ctx, 0.06 + Math.random() * 0.05, 0.5, 0.25 * a, 'bandpass', 3200, 5, 0.002);
  burst(ctx, 0.12, 0.9, 0.18 * a, 'lowpass', 700, 0.6, 0.01);
}

/** The crusher: a hydraulic hiss (down) or the release (up). */
export function hissSound(ctx: GameContext, p: THREE.Vector3, down: boolean): void {
  const a = near(ctx, p);
  burst(ctx, 0, down ? 0.75 : 0.45, (down ? 0.22 : 0.3) * a, 'highpass', down ? 2600 : 4200, 0.8, 0.05);
  thump(ctx, 0, down ? 60 : 90, down ? 42 : 70, down ? 0.7 : 0.35, 0.2 * a);
}

/** The platen bottoms out on a car: crunch + glass + a deep slam. */
export function slamSound(ctx: GameContext, p: THREE.Vector3, k = 1): void {
  const a = near(ctx, p) * k;
  thump(ctx, 0, 70, 26, 0.9, 0.8 * a);
  burst(ctx, 0, 0.5, 0.55 * a, 'bandpass', 900, 1.4, 0.002);
  burst(ctx, 0.02, 0.4, 0.35 * a, 'highpass', 5200, 0.7, 0.002);
  burst(ctx, 0.08, 0.6, 0.3 * a, 'bandpass', 2600, 4, 0.002);
}

/** Door slam (the crusher locks you in). */
export function doorSound(ctx: GameContext): void {
  thump(ctx, 0, 140, 60, 0.18, 0.4);
  burst(ctx, 0, 0.12, 0.3, 'bandpass', 1800, 1.5, 0.002);
}

/** Overload alarm beeps. */
export function alarmSound(ctx: GameContext, p: THREE.Vector3): void {
  const o = audioOut(ctx);
  if (!o) return;
  const a = near(ctx, p, 400);
  if (a < 0.01) return;
  const { ac, dest } = o;
  for (let i = 0; i < 3; i++) {
    const t = ac.currentTime + i * 0.22;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(i % 2 ? 880 : 660, t);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.09 * a, t + 0.01);
    g.gain.linearRampToValueAtTime(0, t + 0.16);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.2);
  }
}

/** The shredder's rotor grind: a loop (power 0 = silent, load 0..1 bogs the pitch down and adds the crunch). */
export class Grind {
  private n: { ac: AudioContext; src: AudioBufferSourceNode; bp: BiquadFilterNode; saw: OscillatorNode; sg: GainNode; g: GainNode } | null = null;

  constructor(private ctx: GameContext) {}

  set(power: number, load: number, p: THREE.Vector3): void {
    const o = audioOut(this.ctx);
    const a = power * near(this.ctx, p, 220);
    if (!o) {
      this.stop();
      return;
    }
    if (a <= 0.002 && !this.n) return;
    if (!this.n || this.n.ac !== o.ac) this.make(o.ac, o.dest);
    const n = this.n!;
    glide(n.saw.frequency, 46 - load * 16, n.ac, 0.15);
    glide(n.bp.frequency, 520 + load * 900, n.ac, 0.1);
    glide(n.sg.gain, 0.12 + load * 0.1, n.ac, 0.1);
    glide(n.g.gain, a * (0.16 + load * 0.3), n.ac, 0.08);
    if (a <= 0.002) this.stop();
  }

  private make(ac: AudioContext, dest: AudioNode): void {
    this.stop();
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    const saw = ac.createOscillator();
    saw.type = 'sawtooth';
    const sg = ac.createGain();
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(bp).connect(g);
    saw.connect(sg).connect(g);
    g.connect(dest);
    src.start();
    saw.start();
    this.n = { ac, src, bp, saw, sg, g };
  }

  stop(): void {
    const n = this.n;
    if (!n) return;
    try {
      n.src.stop();
      n.saw.stop();
    } catch {
      /* stopped */
    }
    n.g.disconnect();
    this.n = null;
  }
}
