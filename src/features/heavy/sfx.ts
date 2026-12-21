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
  // T0 hook (Z13): a film take without --alarms leaves the car-alarm sound out (hazards and events stay)
  if (ctx.audio.carAlarmSound?.() === false) return;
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

interface Voice {
  ac: AudioContext;
  out: GainNode;
  o1: OscillatorNode;
  o2: OscillatorNode;
  lp: BiquadFilterNode;
  eg: GainNode;
  noise: AudioBufferSourceNode;
  bp: BiquadFilterNode;
  am: GainNode;
  lfo: OscillatorNode;
  tg: GainNode;
}

/**
 * V04 · The driven machine's voice: a low diesel drone (two detuned saws through a low-pass, pitch and growl with the
 * revs) and, on tracks, the clatter of the links (band-passed noise chopped by a square LFO at a rate that follows the
 * track speed). One voice, built when the machine is driven and the audio runs, faded out when you leave it.
 */
export class MachineSound {
  private v: Voice | null = null;
  private rev = 0;

  constructor(private ctx: GameContext) {}

  update(on: boolean, tracked: boolean, speedK: number, throttle: number, dt: number): void {
    if (!on) {
      this.stop();
      return;
    }
    let v = this.v;
    if (!v) {
      v = this.v = this.build();
      if (!v) return;
    }
    const { ac } = v;
    this.rev += (Math.min(1.2, Math.max(speedK, Math.abs(throttle) * 0.55)) - this.rev) * Math.min(1, dt * 3);
    const r = this.rev;
    const t = ac.currentTime;
    v.o1.frequency.setTargetAtTime(34 + 46 * r, t, 0.12);
    v.o2.frequency.setTargetAtTime(34.7 + 47 * r, t, 0.12);
    v.lp.frequency.setTargetAtTime(170 + 520 * r, t, 0.12);
    v.eg.gain.setTargetAtTime(0.11 + 0.1 * r, t, 0.15);
    const clank = tracked ? Math.min(1, speedK * 1.6) : 0;
    v.tg.gain.setTargetAtTime(0.13 * clank, t, 0.1);
    v.lfo.frequency.setTargetAtTime(2 + 22 * speedK, t, 0.1);
  }

  private build(): Voice | null {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const out = ac.createGain();
    out.gain.value = 0;
    out.gain.setTargetAtTime(1, ac.currentTime, 0.3);
    out.connect(dest);
    // drone
    const o1 = ac.createOscillator();
    o1.type = 'sawtooth';
    const o2 = ac.createOscillator();
    o2.type = 'sawtooth';
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 1.5;
    const eg = ac.createGain();
    eg.gain.value = 0.1;
    o1.connect(lp);
    o2.connect(lp);
    lp.connect(eg);
    eg.connect(out);
    // track clatter: noise → band-pass → AM (square LFO) → level
    const noise = ac.createBufferSource();
    noise.buffer = noiseBuffer(ac);
    noise.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1300;
    bp.Q.value = 1.1;
    const am = ac.createGain();
    am.gain.value = 0.5;
    const lfo = ac.createOscillator();
    lfo.type = 'square';
    lfo.frequency.value = 4;
    const depth = ac.createGain();
    depth.gain.value = 0.5;
    lfo.connect(depth);
    depth.connect(am.gain);
    const tg = ac.createGain();
    tg.gain.value = 0;
    noise.connect(bp);
    bp.connect(am);
    am.connect(tg);
    tg.connect(out);
    o1.start();
    o2.start();
    noise.start();
    lfo.start();
    return { ac, out, o1, o2, lp, eg, noise, bp, am, lfo, tg };
  }

  stop(): void {
    const v = this.v;
    if (!v) return;
    this.v = null;
    const t = v.ac.currentTime;
    v.out.gain.setTargetAtTime(0, t, 0.25);
    for (const n of [v.o1, v.o2, v.noise, v.lfo]) n.stop(t + 1.2);
    setTimeout(() => v.out.disconnect(), 1500);
  }
}
