import type { GameContext } from '../../game/contracts';
import { WC } from './config';

/**
 * T7-N08 · generated sounds on the game's AudioContext: three loops (the flare's wind-torn roar, the blowout's rising
 * gas hiss, the fire column's deep roar) whose gains follow the nearest field, and one-shots (steel groan, the
 * topple's splash, the snuff's whump) delayed by distance / 343 m/s (F11 rule).
 */
type Loop = { src: AudioBufferSourceNode; f: BiquadFilterNode; g: GainNode };

export class WildcatSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private flare: Loop | null = null;
  private hiss: Loop | null = null;
  private roar: Loop | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 3);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      let b = 0;
      for (let i = 0; i < len; i++) {
        // brown-ish noise (roars), the hiss gets a highpass on top
        b = (b + 0.02 * (Math.random() * 2 - 1)) / 1.02;
        d[i] = b * 3.2 + (Math.random() * 2 - 1) * 0.15;
      }
      this.flare = this.loop('lowpass', 420);
      this.hiss = this.loop('highpass', 2500);
      this.roar = this.loop('lowpass', 260);
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * WC.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private loop(type: BiquadFilterType, hz: number): Loop {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = hz;
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(f).connect(g).connect(this.out!);
    src.start();
    return { src, f, g };
  }

  /** every frame: loop levels 0..1 (already distance-attenuated by the caller), hiss pitch 0..1 */
  frame(flare: number, hiss: number, hissPitch: number, roar: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    this.flare!.g.gain.setTargetAtTime(flare * 0.35, t, 0.2);
    this.hiss!.g.gain.setTargetAtTime(hiss * 0.5, t, 0.1);
    this.hiss!.f.frequency.setTargetAtTime(1800 + hissPitch * 4500, t, 0.2);
    this.roar!.g.gain.setTargetAtTime(roar * 0.9, t, 0.3);
  }

  /** a one-shot at distance d (m): kind groan | splash | whump */
  shot(kind: 'groan' | 'splash' | 'whump', d: number, vol = 1): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const t0 = ac.currentTime + Math.min(6, d / 343);
    const att = vol / (1 + d / 600);
    const g = ac.createGain();
    g.connect(this.out!);
    if (kind === 'groan') {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(70, t0);
      o.frequency.exponentialRampToValueAtTime(34, t0 + 3.5);
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 300;
      f.Q.value = 6;
      g.gain.setValueAtTime(0, t0);
      g.gain.linearRampToValueAtTime(0.5 * att, t0 + 0.6);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 4);
      o.connect(f).connect(g);
      o.start(t0);
      o.stop(t0 + 4.1);
      return;
    }
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = kind === 'splash' ? 900 : 160;
    const dur = kind === 'splash' ? 5 : 2.5;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(1.1 * att, t0 + 0.05);
    g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(f).connect(g);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + dur + 0.1);
  }

  dispose(): void {
    for (const l of [this.flare, this.hiss, this.roar]) {
      if (!l) continue;
      try {
        l.src.stop();
      } catch {
        /* already stopped */
      }
      l.g.disconnect();
    }
    this.flare = this.hiss = this.roar = null;
    this.out?.disconnect();
    this.out = null;
    this.ac = null;
  }
}
