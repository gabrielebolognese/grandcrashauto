import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * V04 · WebAudio one-shots for the heavy machines (the game's AudioContext + sfx bus, so the volume settings apply;
 * silent until audio runs). Distance from the camera attenuates (1 / (1 + d / ref)). No assets.
 */

function gainFor(ctx: GameContext, at: THREE.Vector3 | null, ref: number): number {
  if (!at) return 1;
  const d = ctx.engine.camera.position.distanceTo(at);
  return 1 / (1 + d / ref);
}

/** Metal crunch: a noise burst through a falling low-pass + a low thump (a car crushed flat). */
export function crunch(ctx: GameContext, at: THREE.Vector3 | null, k = 1): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const g0 = 0.55 * k * gainFor(ctx, at, 60);
  if (g0 < 0.01) return;
  const t = ac.currentTime + 0.01;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(2600, t);
  lp.frequency.exponentialRampToValueAtTime(260, t + 0.45);
  lp.Q.value = 4;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(g0, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
  src.connect(lp);
  lp.connect(g);
  g.connect(dest);
  src.start(t, Math.random() * 1.2);
  src.stop(t + 0.6);
  const o1 = ac.createOscillator();
  o1.type = 'sine';
  o1.frequency.setValueAtTime(95, t);
  o1.frequency.exponentialRampToValueAtTime(38, t + 0.3);
  const g1 = ac.createGain();
  g1.gain.setValueAtTime(0.7 * g0, t);
  g1.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
  o1.connect(g1);
  g1.connect(dest);
  o1.start(t);
  o1.stop(t + 0.4);
}

/** Ground quake: a long sub rumble + rattling debris noise (behemoth landings). */
export function rumble(ctx: GameContext, at: THREE.Vector3 | null, k = 1): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const g0 = 0.8 * k * gainFor(ctx, at, 120);
  if (g0 < 0.01) return;
  const t = ac.currentTime + 0.01;
  for (const [f0, f1, lvl] of [[48, 26, 1], [71, 33, 0.5]] as const) {
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(f1, t + 1.6);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(g0 * lvl, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
    osc.connect(lp);
    lp.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 1.9);
  }
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  const bp = ac.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 900;
  bp.Q.value = 0.7;
  const g = ac.createGain();
  g.gain.setValueAtTime(0.35 * g0, t + 0.05);
  g.gain.exponentialRampToValueAtTime(0.001, t + 1.4);
  src.connect(bp);
  bp.connect(g);
  g.connect(dest);
  src.start(t, Math.random());
  src.stop(t + 1.5);
}

/** Car alarms going off around a quake: a few detuned two-tone wails for `secs`. */
export function alarms(ctx: GameContext, at: THREE.Vector3 | null, n: number, secs = 6): void {
  const o = audioOut(ctx);
  if (!o || n <= 0) return;
  const { ac, dest } = o;
  const g0 = 0.07 * gainFor(ctx, at, 80);
  if (g0 < 0.004) return;
  const voices = Math.min(3, n);
  for (let v = 0; v < voices; v++) {
    const t = ac.currentTime + 0.15 + v * 0.37 + Math.random() * 0.2;
    const osc = ac.createOscillator();
    osc.type = v === 1 ? 'square' : 'triangle';
    const base = 820 + v * 140 + Math.random() * 60;
    // whoop-whoop: the pitch swings every 0.35 s
    const step = 0.18 + v * 0.05;
    for (let k = 0, tt = t; tt < t + secs; k++, tt += step) osc.frequency.setValueAtTime(k % 2 ? base * 1.35 : base, tt);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(g0, t + 0.05);
    g.gain.setValueAtTime(g0, t + secs - 0.4);
    g.gain.linearRampToValueAtTime(0, t + secs);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + secs + 0.05);
  }
}
