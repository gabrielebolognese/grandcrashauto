import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { QC } from './config';

/**
 * F13 sound: a deep looping rumble bed (brown noise through a low-pass, plus a rattling grit band) whose level follows
 * the ground acceleration at the camera, and one-shots through F11's ground voice (tear / crunch) when it exists.
 * Built on first use on the game's AudioContext (the same private `ctx.audio.ac` the other T4 synths read).
 */
export class QuakeSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private bed: GainNode | null = null;
  private grit: GainNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private srcs: AudioBufferSourceNode[] = [];
  private level = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!QC.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) this.build(a);
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * QC.volume;
    return true;
  }

  private build(a: AudioContext): void {
    this.dispose();
    this.ac = a;
    this.out = a.createGain();
    this.out.connect(a.destination);
    // brown noise, 4 s loop
    const len = Math.floor(a.sampleRate * 4);
    const buf = a.createBuffer(1, len, a.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
      d[i] = last * 3.5;
    }
    this.lp = a.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.frequency.value = 90;
    this.bed = a.createGain();
    this.bed.gain.value = 0;
    const s1 = a.createBufferSource();
    s1.buffer = buf;
    s1.loop = true;
    s1.connect(this.lp);
    this.lp.connect(this.bed);
    this.bed.connect(this.out);
    // the rattle: the same noise band-passed higher, modulated by the shake itself
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 420;
    bp.Q.value = 0.8;
    this.grit = a.createGain();
    this.grit.gain.value = 0;
    const s2 = a.createBufferSource();
    s2.buffer = buf;
    s2.loop = true;
    s2.playbackRate.value = 1.7;
    s2.connect(bp);
    bp.connect(this.grit);
    this.grit.connect(this.out);
    s1.start();
    s2.start(a.currentTime + 0.37);
    this.srcs.push(s1, s2);
  }

  /** Per frame: k = acceleration (g) at the camera (0 = silent). */
  update(k: number, dt: number): void {
    const want = Math.min(1.4, k * 1.6);
    if (want <= 0.001 && this.level <= 0.001) return;
    if (!this.ready()) return;
    this.level += (want - this.level) * Math.min(1, dt * (want > this.level ? 4 : 1.5));
    const t = this.ac!.currentTime;
    this.bed!.gain.setTargetAtTime(this.level, t, 0.05);
    this.grit!.gain.setTargetAtTime(this.level * 0.22 * (0.6 + 0.4 * Math.random()), t, 0.04);
    this.lp!.frequency.setTargetAtTime(70 + 90 * Math.min(1, this.level), t, 0.1);
  }

  /** The ground tearing (crack fronts, a sinkhole collapse): F11's voice. */
  tear(p: THREE.Vector3, k: number): void {
    this.ctx.audio.cineGround?.tear(p, k);
  }

  crunch(p: THREE.Vector3, k: number): void {
    this.ctx.audio.cineGround?.crunch(p, k);
  }

  silence(): void {
    this.level = 0;
    if (this.bed && this.ac) {
      this.bed.gain.setTargetAtTime(0, this.ac.currentTime, 0.05);
      this.grit!.gain.setTargetAtTime(0, this.ac.currentTime, 0.05);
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
    this.out = this.bed = this.grit = this.lp = null;
    this.ac = null;
  }
}
