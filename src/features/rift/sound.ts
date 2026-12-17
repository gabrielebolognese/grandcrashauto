import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { RC } from './config';

/**
 * T4-N04 sound, synthesised on the game's AudioContext: a grinding rock bed (brown noise, low-pass that opens with
 * the widening), a falls roar (pink-ish noise, band-passed, hiss on top for the steam), and one-shots: the tear /
 * crunch through F11's ground voice when it exists, a deep magma boom (sine drop + noise burst) delayed by depth.
 */
export class RiftSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private grind: GainNode | null = null;
  private roar: GainNode | null = null;
  private hiss: GainNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private noise: AudioBuffer | null = null;
  private srcs: AudioBufferSourceNode[] = [];
  private gL = 0;
  private rL = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!RC.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) this.build(a);
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * RC.volume;
    return true;
  }

  private build(a: AudioContext): void {
    this.dispose();
    this.ac = a;
    this.out = a.createGain();
    this.out.connect(a.destination);
    const len = Math.floor(a.sampleRate * 4);
    const buf = a.createBuffer(1, len, a.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
      d[i] = last * 3.5;
    }
    const wbuf = a.createBuffer(1, len, a.sampleRate);
    const w = wbuf.getChannelData(0);
    let b0 = 0, b1 = 0;
    for (let i = 0; i < len; i++) {
      const r = Math.random() * 2 - 1;
      b0 = 0.99 * b0 + r * 0.1;
      b1 = 0.9 * b1 + r * 0.3;
      w[i] = (b0 + b1 + r * 0.2) * 0.5;
    }
    this.noise = wbuf;
    // grind: brown noise, low-pass opening with the widening
    this.lp = a.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.frequency.value = 80;
    this.grind = a.createGain();
    this.grind.gain.value = 0;
    const s1 = a.createBufferSource();
    s1.buffer = buf;
    s1.loop = true;
    s1.connect(this.lp);
    this.lp.connect(this.grind);
    this.grind.connect(this.out);
    // roar: the falls
    const bp = a.createBiquadFilter();
    bp.type = 'lowpass';
    bp.frequency.value = 700;
    this.roar = a.createGain();
    this.roar.gain.value = 0;
    const s2 = a.createBufferSource();
    s2.buffer = wbuf;
    s2.loop = true;
    s2.connect(bp);
    bp.connect(this.roar);
    this.roar.connect(this.out);
    // hiss: steam
    const hp = a.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3200;
    this.hiss = a.createGain();
    this.hiss.gain.value = 0;
    const s3 = a.createBufferSource();
    s3.buffer = wbuf;
    s3.loop = true;
    s3.playbackRate.value = 1.3;
    s3.connect(hp);
    hp.connect(this.hiss);
    this.hiss.connect(this.out);
    s1.start();
    s2.start(a.currentTime + 0.21);
    s3.start(a.currentTime + 0.43);
    this.srcs.push(s1, s2, s3);
  }

  /** Per frame: grind 0..1 (widening near the camera), roar 0..1 (falls near the camera). */
  update(grind: number, roar: number, dt: number): void {
    if (grind <= 0.001 && roar <= 0.001 && this.gL <= 0.001 && this.rL <= 0.001) return;
    if (!this.ready()) return;
    this.gL += (grind - this.gL) * Math.min(1, dt * 3);
    this.rL += (roar - this.rL) * Math.min(1, dt * 1.5);
    const t = this.ac!.currentTime;
    this.grind!.gain.setTargetAtTime(this.gL * 1.3, t, 0.06);
    this.lp!.frequency.setTargetAtTime(60 + 160 * this.gL * (0.7 + 0.3 * Math.random()), t, 0.08);
    this.roar!.gain.setTargetAtTime(this.rL * 0.9, t, 0.1);
    this.hiss!.gain.setTargetAtTime(this.rL * 0.12, t, 0.1);
  }

  tear(p: THREE.Vector3, k: number): void {
    this.ctx.audio.cineGround?.tear(p, k);
  }

  crunch(p: THREE.Vector3, k: number): void {
    this.ctx.audio.cineGround?.crunch(p, k);
  }

  /** A deep magma boom (delay = s, gain 0..1). */
  boom(delay: number, gain: number): void {
    if (gain < 0.02 || !this.ready()) return;
    const a = this.ac!;
    const t = a.currentTime + Math.max(0, delay);
    const o = a.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70, t);
    o.frequency.exponentialRampToValueAtTime(28, t + 1.4);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.min(1, gain), t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.8);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + 1.9);
    if (this.noise) {
      const n = a.createBufferSource();
      n.buffer = this.noise;
      const f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 400;
      const ng = a.createGain();
      ng.gain.setValueAtTime(Math.min(1, gain) * 0.6, t);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      n.connect(f);
      f.connect(ng);
      ng.connect(this.out!);
      n.start(t, Math.random() * 2);
      n.stop(t + 1);
    }
  }

  silence(): void {
    this.gL = this.rL = 0;
    if (this.ac && this.grind) {
      const t = this.ac.currentTime;
      this.grind.gain.setTargetAtTime(0, t, 0.05);
      this.roar!.gain.setTargetAtTime(0, t, 0.05);
      this.hiss!.gain.setTargetAtTime(0, t, 0.05);
    }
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
    this.srcs.length = 0;
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = this.grind = this.roar = this.hiss = this.lp = null;
    this.noise = null;
    this.ac = null;
  }
}
