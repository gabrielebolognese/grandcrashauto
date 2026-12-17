import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T4-N02 · the Maw's voice (generated WebAudio on the sfx bus): a roar bed by distance (low-passed noise + a 40 Hz
 * rumble whose pitch follows the spin), a spray hiss when you are on the wall, a drain gurgle; one-shots for the throat
 * gulp, the Blowhole boom + falling-water tail, a hull's creak. One-shots are delayed by distance (343 m/s).
 */

const SPEED = 343;

function dist(ctx: GameContext, p: THREE.Vector3): number {
  const c = ctx.engine.camera.position;
  const dx = c.x - p.x, dy = c.y - p.y, dz = c.z - p.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
const fall = (d: number, ref: number): number => 1 / (1 + (d / ref) * (d / ref));

function noise(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7, attack = 0.01, f1 = 0): void {
  const o = audioOut(ctx);
  if (!o || gain < 0.003) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  src.loop = true;
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (f1 > 0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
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
  if (!o || gain < 0.003) return;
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

/** The throat swallows something (size m). */
export function gulp(ctx: GameContext, p: THREE.Vector3, size: number): void {
  const d = dist(ctx, p);
  const v = fall(d, 700) * Math.min(1, 0.35 + size / 40);
  const at = d / SPEED;
  tone(ctx, at, 'sine', 110, 38, 1.1, 0.5 * v, 0.02);
  noise(ctx, at, 1.4, 0.35 * v, 'lowpass', 900, 1.2, 0.02, 180);
}

/** The Blowhole erupts (big = a cataclysm column). */
export function blowholeBoom(ctx: GameContext, p: THREE.Vector3, big: boolean): void {
  const d = dist(ctx, p);
  const v = fall(d, big ? 2600 : 1500);
  const at = d / SPEED;
  tone(ctx, at, 'sine', 62, 24, 2.4, 0.85 * v, 0.004);
  noise(ctx, at, 1.6, 0.7 * v, 'lowpass', 700, 0.7, 0.004);
  // the column comes down: a long hiss of falling water
  noise(ctx, at + 3.5, 7, 0.32 * v, 'bandpass', 2400, 0.5, 1.2);
  noise(ctx, at + 4, 6, 0.25 * v, 'lowpass', 500, 0.6, 1.5);
}

/** A ship's hull groans as it heels into the ring / settles on the mud. */
export function creak(ctx: GameContext, p: THREE.Vector3): void {
  const d = dist(ctx, p);
  const v = fall(d, 900);
  const at = d / SPEED;
  const f = 70 + Math.random() * 60;
  tone(ctx, at, 'sawtooth', f, f * 0.7, 2.2, 0.16 * v, 0.4);
  tone(ctx, at + 0.2, 'triangle', f * 2.03, f * 1.5, 1.8, 0.07 * v, 0.5);
}

/** The camera dives into the throat (you were swallowed): a falling roar + bubbles. */
export function dive(ctx: GameContext): void {
  noise(ctx, 0, 2.2, 0.6, 'lowpass', 1800, 0.8, 0.05, 120);
  tone(ctx, 0, 'sine', 90, 30, 2.2, 0.5, 0.1);
  for (let i = 0; i < 8; i++) tone(ctx, 0.15 + i * 0.22, 'sine', 500 + Math.random() * 700, 1400 + Math.random() * 900, 0.12, 0.06, 0.005);
}

/** Persistent bed: roar + rumble + spray hiss + drain gurgle. */
export class MawVoice {
  private ac: AudioContext | null = null;
  private roarF: BiquadFilterNode | null = null;
  private roarG: GainNode | null = null;
  private rumble: OscillatorNode | null = null;
  private rumbleG: GainNode | null = null;
  private hissG: GainNode | null = null;
  private gurgleF: BiquadFilterNode | null = null;
  private gurgleG: GainNode | null = null;
  private srcs: AudioScheduledSourceNode[] = [];
  private failed = false;
  private last = -1;

  constructor(private ctx: GameContext) {}

  private ensure(): boolean {
    if (this.ac) return true;
    if (this.failed) return false;
    const o = audioOut(this.ctx);
    if (!o) return false;
    try {
      const { ac, dest } = o;
      this.ac = ac;
      const loop = (type: BiquadFilterType, f: number, q: number): [BiquadFilterNode, GainNode] => {
        const s = ac.createBufferSource();
        s.buffer = noiseBuffer(ac);
        s.loop = true;
        const fl = ac.createBiquadFilter();
        fl.type = type;
        fl.frequency.value = f;
        fl.Q.value = q;
        const g = ac.createGain();
        g.gain.value = 0;
        s.connect(fl).connect(g).connect(dest);
        s.start(0, Math.random() * 1.5);
        this.srcs.push(s);
        return [fl, g];
      };
      [this.roarF, this.roarG] = loop('lowpass', 320, 0.9);
      const [, hg] = loop('highpass', 3200, 0.5);
      this.hissG = hg;
      [this.gurgleF, this.gurgleG] = loop('bandpass', 260, 6);
      const osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 40;
      const rg = ac.createGain();
      rg.gain.value = 0;
      osc.connect(rg).connect(dest);
      osc.start();
      this.rumble = osc;
      this.rumbleG = rg;
      this.srcs.push(osc);
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  /** roar 0..1 (spin × nearness), spin 0..1, hiss 0..1 (you on the wall), gurgle 0..1 (a lake draining near you). */
  set(roar: number, spin: number, hiss: number, gurgle: number): void {
    const sum = roar + hiss + gurgle;
    if (sum < 0.002 && this.last < 0.002) return;
    this.last = sum;
    if (!this.ensure() || !this.ac) return;
    const t = this.ac.currentTime;
    this.roarG!.gain.setTargetAtTime(Math.min(0.5, roar * 0.5), t, 0.25);
    this.roarF!.frequency.setTargetAtTime(180 + 420 * spin * roar, t, 0.3);
    this.rumbleG!.gain.setTargetAtTime(Math.min(0.35, roar * 0.35), t, 0.3);
    this.rumble!.frequency.setTargetAtTime(32 + 16 * spin, t, 0.4);
    this.hissG!.gain.setTargetAtTime(Math.min(0.18, hiss * 0.18), t, 0.15);
    this.gurgleG!.gain.setTargetAtTime(Math.min(0.25, gurgle * 0.25), t, 0.3);
    this.gurgleF!.frequency.setTargetAtTime(200 + 160 * Math.sin(t * 2.3) * Math.sin(t * 0.7), t, 0.08);
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* gone */
      }
    }
    this.srcs = [];
    this.roarG?.disconnect();
    this.rumbleG?.disconnect();
    this.hissG?.disconnect();
    this.gurgleG?.disconnect();
    this.ac = null;
  }
}
