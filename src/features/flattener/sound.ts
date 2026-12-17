import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N10 · Flattener sounds (WebAudio, no assets, silent until audio runs): the brass steam whistle (a chord of
 * detuned pipes + breath), steam chuffs (noise bursts, rate by speed), the pancaked car's squeaky-toy horn and the
 * "PFOOMP" of pumping back up. The diesel drone + clatter is V04's MachineSound.
 */

function gainAt(ctx: GameContext, at: THREE.Vector3 | null, ref: number): number {
  if (!at) return 1;
  return 1 / (1 + ctx.engine.camera.position.distanceTo(at) / ref);
}

/** The steam whistle: ~1.6 s (big = the Flattener's deep chord, small = the Tamper's toot). */
export function whistle(ctx: GameContext, at: THREE.Vector3 | null, big: boolean, dur = 1.6): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const g0 = (big ? 0.3 : 0.2) * gainAt(ctx, at, big ? 500 : 120);
  if (g0 < 0.01) return;
  const t = ac.currentTime + 0.02;
  const out = ac.createGain();
  out.gain.setValueAtTime(0, t);
  out.gain.linearRampToValueAtTime(g0, t + 0.08);
  out.gain.setValueAtTime(g0, t + dur - 0.25);
  out.gain.exponentialRampToValueAtTime(0.001, t + dur);
  out.connect(dest);
  const base = big ? 196 : 523;
  const chord = big ? [1, 1.26, 1.5, 2.0] : [1, 1.19];
  for (const r of chord) {
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    const f = base * r;
    // the pipe sags in pitch as the steam drops
    osc.frequency.setValueAtTime(f * 0.94, t);
    osc.frequency.linearRampToValueAtTime(f, t + 0.12);
    osc.frequency.setValueAtTime(f, t + dur - 0.3);
    osc.frequency.linearRampToValueAtTime(f * 0.9, t + dur);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f * 2;
    bp.Q.value = 3;
    const g = ac.createGain();
    g.gain.value = 0.5 / chord.length;
    osc.connect(bp);
    bp.connect(g);
    g.connect(out);
    osc.start(t);
    osc.stop(t + dur + 0.05);
  }
  // breath
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const hp = ac.createBiquadFilter();
  hp.type = 'bandpass';
  hp.frequency.value = big ? 900 : 2400;
  hp.Q.value = 1.2;
  const ng = ac.createGain();
  ng.gain.value = 0.25;
  n.connect(hp);
  hp.connect(ng);
  ng.connect(out);
  n.start(t, Math.random());
  n.stop(t + dur + 0.05);
}

/** One steam chuff (k 0..1). */
export function chuff(ctx: GameContext, at: THREE.Vector3 | null, k: number, big: boolean): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const g0 = 0.16 * k * gainAt(ctx, at, big ? 300 : 60);
  if (g0 < 0.006) return;
  const t = ac.currentTime + 0.01;
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(big ? 1400 : 2600, t);
  lp.frequency.exponentialRampToValueAtTime(big ? 300 : 700, t + 0.22);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(g0, t + 0.015);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.26);
  n.connect(lp);
  lp.connect(g);
  g.connect(dest);
  n.start(t, Math.random() * 1.5);
  n.stop(t + 0.3);
}

/** The pancaked car's horn: a squeaky toy (two quick chirps). */
export function squeak(ctx: GameContext): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime + 0.01;
  for (let i = 0; i < 2; i++) {
    const t0 = t + i * 0.11;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(1500, t0);
    osc.frequency.exponentialRampToValueAtTime(i ? 1100 : 2100, t0 + 0.08);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800;
    bp.Q.value = 4;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.16, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.1);
    osc.connect(bp);
    bp.connect(g);
    g.connect(dest);
    osc.start(t0);
    osc.stop(t0 + 0.12);
  }
}

/** PFOOMP: an inflating whoosh and a rubbery pop. */
export function pfoomp(ctx: GameContext): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime + 0.01;
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const bp = ac.createBiquadFilter();
  bp.type = 'bandpass';
  bp.Q.value = 2;
  bp.frequency.setValueAtTime(220, t);
  bp.frequency.exponentialRampToValueAtTime(1300, t + 0.3);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(0.35, t + 0.25);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
  n.connect(bp);
  bp.connect(g);
  g.connect(dest);
  n.start(t, Math.random());
  n.stop(t + 0.42);
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(110, t + 0.3);
  osc.frequency.exponentialRampToValueAtTime(320, t + 0.36);
  osc.frequency.exponentialRampToValueAtTime(70, t + 0.5);
  const og = ac.createGain();
  og.gain.setValueAtTime(0, t + 0.3);
  og.gain.linearRampToValueAtTime(0.5, t + 0.31);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.52);
  osc.connect(og);
  og.connect(dest);
  osc.start(t + 0.3);
  osc.stop(t + 0.55);
}
