import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

interface Voice {
  src: AudioBufferSourceNode;
  osc: OscillatorNode | null;
  f: BiquadFilterNode;
  g: GainNode;
  level: number;
}

/**
 * T6-N12 · Fuse WebAudio (sfx bus, silent until audio runs): the spool hum while laying, the knot "clack", the slow
 * fuse's fizz and the thermite roar (continuous voices: gain set every frame, stopped when silent), and detcord's
 * ripping crack rolling along the line (one-shots, rate-limited).
 */
export class FuseSound {
  private hum: Voice | null = null;
  private fizz: Voice | null = null;
  private roar: Voice | null = null;
  private lastCrack = -9;

  constructor(private ctx: GameContext) {}

  private dist(at: THREE.Vector3 | null, ref: number): number {
    if (!at) return 1;
    const d = this.ctx.engine.camera.position.distanceTo(at);
    return 1 / (1 + d / ref);
  }

  private voice(type: BiquadFilterType, freq: number, q: number, osc: OscillatorType | null, oscF: number): Voice | null {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(f).connect(g).connect(dest);
    let os: OscillatorNode | null = null;
    if (osc) {
      os = ac.createOscillator();
      os.type = osc;
      os.frequency.value = oscF;
      const og = ac.createGain();
      og.gain.value = 0.25;
      os.connect(og).connect(g);
      os.start();
    }
    src.start(0, Math.random());
    return { src, osc: os, f, g, level: 0 };
  }

  private set(v: Voice | null, level: number): void {
    if (!v) return;
    const o = audioOut(this.ctx);
    if (!o) return;
    if (Math.abs(level - v.level) < 0.004) return;
    v.level = level;
    v.g.gain.setTargetAtTime(level, o.ac.currentTime, 0.08);
  }

  /** Per frame: laying (0..1 speed), slow-fuse / thermite flame levels (0..1, distance-weighted by the caller). */
  frame(laying: number, slow: number, therm: number): void {
    if (laying > 0.01 && !this.hum) this.hum = this.voice('bandpass', 420, 3, 'triangle', 96);
    if (slow > 0.01 && !this.fizz) this.fizz = this.voice('highpass', 3800, 0.7, null, 0);
    if (therm > 0.01 && !this.roar) this.roar = this.voice('lowpass', 900, 0.8, 'sawtooth', 52);
    this.set(this.hum, 0.08 * laying);
    if (this.hum) this.hum.f.frequency.value = 320 + 260 * laying;
    this.set(this.fizz, 0.22 * slow);
    if (this.fizz) this.fizz.f.frequency.value = 3200 + Math.random() * 1600;
    this.set(this.roar, 0.3 * therm);
  }

  /** Detcord: a ripping crack (rolls when called repeatedly along the line). */
  crack(at: THREE.Vector3 | null, k = 1): void {
    const now = this.ctx.engine.time;
    if (now - this.lastCrack < 0.045) return;
    this.lastCrack = now;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const g0 = 0.55 * k * Math.max(0.15, this.dist(at, 300));
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(5200, t);
    lp.frequency.exponentialRampToValueAtTime(260, t + 0.35);
    const g = ac.createGain();
    g.gain.setValueAtTime(g0, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    src.connect(lp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 0.5);
    const th = ac.createOscillator();
    th.type = 'sine';
    th.frequency.setValueAtTime(90, t);
    th.frequency.exponentialRampToValueAtTime(34, t + 0.3);
    const tg = ac.createGain();
    tg.gain.setValueAtTime(g0 * 0.9, t);
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    th.connect(tg).connect(dest);
    th.start(t);
    th.stop(t + 0.4);
  }

  /** A knot tied (clack) or the end lit (a match strike: k < 0). */
  clack(lit = false): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = lit ? 2600 : 1400;
    bp.Q.value = lit ? 1.2 : 6;
    const g = ac.createGain();
    const d = lit ? 0.5 : 0.08;
    g.gain.setValueAtTime(lit ? 0.25 : 0.4, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + d);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + d + 0.05);
  }

  stopAll(): void {
    for (const v of [this.hum, this.fizz, this.roar]) {
      if (!v) continue;
      try {
        v.src.stop();
        v.osc?.stop();
        v.g.disconnect();
      } catch {
        /* stopped */
      }
    }
    this.hum = this.fizz = this.roar = null;
  }
}
