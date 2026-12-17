import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { SC } from './config';

/**
 * T4-N01 sound (Web Audio, synthesised on the game's AudioContext): a far rumble bed by distance, the eerie hush at
 * the core's edge, rain hiss + a hail rattle layer by density and stage, one-shot ticks / clacks / bangs (≤ 12 / s),
 * boulder thumps, the downburst roar (a filtered-noise sweep), the ride's wind (pitch by speed), ice creaks and the
 * hailstone's landing boom. Pre-rendered buffers; one-shots are tiny source nodes.
 */
export class SupercellSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private bed: GainNode | null = null;
  private hiss: GainNode | null = null;
  private rattle: GainNode | null = null;
  private wind: GainNode | null = null;
  private windBp: BiquadFilterNode | null = null;
  private noise: AudioBuffer | null = null;
  private clicks: AudioBuffer[] = [];
  private thud: AudioBuffer | null = null;
  private boom: AudioBuffer | null = null;
  private creakBuf: AudioBuffer | null = null;
  private srcs: AudioBufferSourceNode[] = [];
  private bedL = 0;
  private hissL = 0;
  private rattleL = 0;
  private windL = 0;
  private windWant = 0;
  private oneT = 0;
  private oneN = 0;
  private hush = 0;

  constructor(private readonly ctx: GameContext) {}

  private ready(): boolean {
    if (!SC.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) this.build(a);
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * SC.volume;
    return true;
  }

  private buf(a: AudioContext, seconds: number, fn: (t: number, i: number, sr: number) => number): AudioBuffer {
    const len = Math.max(1, Math.floor(a.sampleRate * seconds));
    const b = a.createBuffer(1, len, a.sampleRate);
    const d = b.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = fn(i / a.sampleRate, i, a.sampleRate);
    return b;
  }

  private build(a: AudioContext): void {
    this.dispose();
    this.ac = a;
    this.out = a.createGain();
    this.out.connect(a.destination);
    let last = 0;
    this.noise = this.buf(a, 4, () => Math.random() * 2 - 1);
    const brown = this.buf(a, 4, () => {
      last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
      return last * 3.5;
    });
    const loop = (b: AudioBuffer, rate: number, f: BiquadFilterType, freq: number, q: number): GainNode => {
      const s = a.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.playbackRate.value = rate;
      const fl = a.createBiquadFilter();
      fl.type = f;
      fl.frequency.value = freq;
      fl.Q.value = q;
      const g = a.createGain();
      g.gain.value = 0;
      s.connect(fl);
      fl.connect(g);
      g.connect(this.out!);
      s.start(a.currentTime + Math.random() * 0.3);
      this.srcs.push(s);
      if (f === 'bandpass' && freq === 600) this.windBp = fl;
      return g;
    };
    this.bed = loop(brown, 1, 'lowpass', 75, 0.7);
    this.hiss = loop(this.noise, 1, 'bandpass', 2800, 0.5);
    this.rattle = loop(this.noise, 1.3, 'highpass', 3800, 0.9);
    this.wind = loop(this.noise, 0.8, 'bandpass', 600, 0.8);
    // one-shots: pea tick, golf clack, baseball bang, boulder thud, the big boom, an ice creak
    this.clicks = [
      this.buf(a, 0.03, (t) => (Math.random() * 2 - 1) * Math.exp(-t * 260) * 0.5),
      this.buf(a, 0.06, (t) => ((Math.random() * 2 - 1) * 0.6 + Math.sin(t * 2 * Math.PI * 1900) * 0.5) * Math.exp(-t * 110) * 0.7),
      this.buf(a, 0.12, (t) => ((Math.random() * 2 - 1) * 0.5 + Math.sin(t * 2 * Math.PI * 620) * 0.7) * Math.exp(-t * 45) * 0.9),
      this.buf(a, 0.14, (t) => ((Math.random() * 2 - 1) * 0.4 + Math.sin(t * 2 * Math.PI * 340) * 0.8) * Math.exp(-t * 35)),
    ];
    this.thud = this.buf(a, 0.9, (t) => (Math.sin(t * 2 * Math.PI * (55 - 30 * t)) * 0.9 + (Math.random() * 2 - 1) * 0.35 * Math.exp(-t * 18)) * Math.exp(-t * 5));
    this.boom = this.buf(a, 3, (t) => (Math.sin(t * 2 * Math.PI * (38 - 14 * t)) + (Math.random() * 2 - 1) * 0.5 * Math.exp(-t * 3)) * Math.exp(-t * 1.6) * 0.9);
    this.creakBuf = this.buf(a, 1.4, (t) => Math.sin(2 * Math.PI * (180 * t + 40 * t * t) + Math.sin(t * 70) * 2) * 0.35 * Math.sin(Math.PI * Math.min(1, t / 1.4)));
  }

  private one(b: AudioBuffer | null, gain: number, rate = 1, delay = 0): void {
    if (!b || !this.ac || !this.out || gain < 0.01) return;
    const s = this.ac.createBufferSource();
    s.buffer = b;
    s.playbackRate.value = rate;
    const g = this.ac.createGain();
    g.gain.value = Math.min(1.5, gain);
    s.connect(g);
    g.connect(this.out);
    s.start(this.ac.currentTime + delay);
  }

  /** Per frame: far = 0..1 by distance, core = 0..1 under the core at the camera, stage 0..3 at the player. */
  update(far: number, core: number, stage: number, dt: number): void {
    this.oneT -= dt;
    if (this.oneT <= 0) {
      this.oneT = 0.1;
      this.oneN = 0;
    }
    // the eerie hush: the wind dies just outside the core
    const edge = core > 0.005 && core < 0.2 ? 1 : 0;
    this.hush += (edge - this.hush) * Math.min(1, dt * 0.8);
    const bedW = far * 0.55 * (1 - 0.8 * this.hush) + core * 0.35;
    const hissW = core * (0.25 + 0.1 * Math.min(3, stage));
    const rattleW = core * Math.min(1, 0.15 + stage * 0.3);
    if (bedW < 0.002 && this.bedL < 0.002 && hissW < 0.002 && this.hissL < 0.002 && this.windL < 0.002 && this.windWant < 0.002) return;
    if (!this.ready()) return;
    const k = Math.min(1, dt * 2);
    this.bedL += (bedW - this.bedL) * k;
    this.hissL += (hissW - this.hissL) * k;
    this.rattleL += (rattleW - this.rattleL) * k;
    this.windL += (this.windWant - this.windL) * Math.min(1, dt * 3);
    this.bed!.gain.value = this.bedL;
    this.hiss!.gain.value = this.hissL;
    this.rattle!.gain.value = this.rattleL * 0.35;
    this.wind!.gain.value = this.windL;
  }

  /** One hail hit (stage 0..3; surface 0 = ground / roof, 1 = metal / glass). Rate-limited. */
  hit(stage: number, surface: number, _p: THREE.Vector3): void {
    if (this.oneN >= 2 || !this.ac) return;
    this.oneN++;
    const i = Math.max(0, Math.min(3, stage | 0));
    this.one(this.clicks[i], (0.25 + 0.15 * i) * (surface ? 1.2 : 0.7), surface ? 1.15 + Math.random() * 0.3 : 0.8 + Math.random() * 0.2);
  }

  thump(_p: THREE.Vector3, size: number, d: number): void {
    if (!this.ready()) return;
    const g = Math.max(0, 1 - d / 700) * (0.6 + size * 0.4);
    this.one(this.thud, g, 1.1 - Math.min(0.4, size * 0.2), d / 343);
  }

  roar(_p: THREE.Vector3, d: number): void {
    if (!this.ready() || !this.ac || !this.noise) return;
    const a = this.ac;
    const g0 = Math.max(0, 1 - d / 12000);
    if (g0 < 0.02) return;
    const s = a.createBufferSource();
    s.buffer = this.noise;
    const f = a.createBiquadFilter();
    f.type = 'lowpass';
    const t0 = a.currentTime + d / 343;
    f.frequency.setValueAtTime(120, t0);
    f.frequency.linearRampToValueAtTime(900, t0 + 1.2);
    f.frequency.exponentialRampToValueAtTime(140, t0 + 6);
    const g = a.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(0.9 * g0, t0 + 0.6);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + 6.5);
    s.connect(f);
    f.connect(g);
    g.connect(this.out!);
    s.start(t0);
    s.stop(t0 + 7);
    this.one(this.thud, g0, 0.6, d / 343);
  }

  rideStart(): void {
    this.windWant = 0.4;
  }

  rideEnd(): void {
    this.windWant = 0;
  }

  ride(phase: string, speed: number, _dt: number): void {
    this.windWant = phase === 'impact' ? 0 : Math.min(1, 0.3 + speed / 900);
    if (this.windBp && this.ac) this.windBp.frequency.value = 300 + Math.min(2200, speed * 2.2);
  }

  creak(): void {
    if (!this.ready()) return;
    this.one(this.creakBuf, 0.6, 0.9);
    this.one(this.creakBuf, 0.45, 0.7, 0.8);
    this.one(this.creakBuf, 0.5, 1.2, 1.7);
  }

  fallStart(): void {
    if (!this.ready()) return;
    this.one(this.creakBuf, 0.7, 0.6);
  }

  impact(_p: THREE.Vector3): void {
    if (!this.ready()) return;
    this.one(this.boom, 1.2, 1);
    this.one(this.clicks[3], 1, 0.7, 0.05);
    this.one(this.clicks[2], 0.8, 1.3, 0.12);
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* already stopped */
      }
    }
    this.srcs.length = 0;
    this.out?.disconnect();
    this.out = null;
    this.ac = null;
  }
}
