import type { GameContext } from '../../game/contracts';

/**
 * Y01 · the cannon's tiny synth on the game's AudioContext (no assets): the breech SLAM, the hydraulic GROAN while the
 * barrel swings, the countdown KLAXON, the BOOM (sub thump + noise crack + rumble tail) and the incoming WHISTLE.
 * One-shots stop themselves; the groan is one held voice whose gain follows the barrel's motion.
 */
export class CannonSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private groan: { osc: OscillatorNode; osc2: OscillatorNode; g: GainNode } | null = null;
  private whistle: { osc: OscillatorNode; g: GainNode } | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.groan = null;
      this.whistle = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.85;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Camera distance gain (0..1). */
  near(x: number, y: number, z: number, ref = 60): number {
    const c = this.ctx.engine.camera.position;
    const dx = x - c.x, dy = y - c.y, dz = z - c.z;
    return 1 / (1 + Math.sqrt(dx * dx + dy * dy + dz * dz) / ref);
  }

  private noiseHit(t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number): void {
    const a = this.ac!;
    const src = a.createBufferSource();
    src.buffer = this.noise;
    const f = a.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(this.out!);
    src.start(t);
    src.stop(t + dur + 0.05);
  }

  private tone(t: number, dur: number, type: OscillatorType, f0: number, f1: number, peak: number, attack = 0.005): void {
    const a = this.ac!;
    const o = a.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.out!);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  /** The breech door slams shut (metal clang + latch). */
  slam(k: number): void {
    if (!this.ready() || k < 0.02) return;
    const t = this.ac!.currentTime;
    this.noiseHit(t, 0.35, 'bandpass', 900, 300, 2, 0.9 * k);
    this.tone(t, 0.6, 'triangle', 190, 120, 0.5 * k);
    this.tone(t + 0.02, 0.9, 'sine', 523, 510, 0.18 * k);
    this.noiseHit(t + 0.22, 0.08, 'highpass', 3000, 2500, 1, 0.35 * k);
  }

  /** Hydraulic groan while the barrel moves (motion 0..1, called every frame). */
  groaning(motion: number, k: number): void {
    if (!this.ready()) return;
    const a = this.ac!;
    if (!this.groan) {
      const osc = a.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 52;
      const osc2 = a.createOscillator();
      osc2.type = 'square';
      osc2.frequency.value = 77;
      const f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 420;
      const g = a.createGain();
      g.gain.value = 0;
      osc.connect(f);
      osc2.connect(f);
      f.connect(g).connect(this.out!);
      osc.start();
      osc2.start();
      this.groan = { osc, osc2, g };
    }
    const t = a.currentTime;
    const m = Math.min(1, motion);
    this.groan.g.gain.setTargetAtTime(0.16 * m * k, t, 0.08);
    this.groan.osc.frequency.setTargetAtTime(46 + 20 * m, t, 0.2);
    this.groan.osc2.frequency.setTargetAtTime(70 + 31 * m + Math.sin(t * 7) * 4, t, 0.1);
  }

  /** One klaxon blare (n = 3, 2, 1). */
  klaxon(n: number, k: number): void {
    if (!this.ready() || k < 0.02) return;
    const t = this.ac!.currentTime;
    const f = n === 1 ? 660 : 520;
    this.tone(t, 0.38, 'square', f, f * 0.98, 0.22 * k, 0.02);
    this.tone(t, 0.38, 'sawtooth', f * 1.5, f * 1.47, 0.1 * k, 0.02);
  }

  /** THE BOOM. */
  boom(k: number): void {
    if (!this.ready() || k < 0.01) return;
    const t = this.ac!.currentTime;
    this.tone(t, 1.6, 'sine', 70, 24, 1.0 * k, 0.004);
    this.noiseHit(t, 0.25, 'highpass', 2400, 900, 0.7, 1.0 * k);
    this.noiseHit(t, 2.6, 'lowpass', 900, 60, 0.8, 0.8 * k);
    this.noiseHit(t + 0.12, 3.5, 'lowpass', 300, 40, 0.5, 0.45 * k);
  }

  /** Incoming whistle (falling pitch) over the last seconds; 0 = off. */
  incoming(on01: number): void {
    if (!this.ready()) return;
    const a = this.ac!;
    if (on01 <= 0) {
      if (this.whistle) this.whistle.g.gain.setTargetAtTime(0, a.currentTime, 0.05);
      return;
    }
    if (!this.whistle) {
      const osc = a.createOscillator();
      osc.type = 'sine';
      const g = a.createGain();
      g.gain.value = 0;
      osc.connect(g).connect(this.out!);
      osc.start();
      this.whistle = { osc, g };
    }
    const t = a.currentTime;
    this.whistle.osc.frequency.setTargetAtTime(1500 - 1100 * on01, t, 0.05);
    this.whistle.g.gain.setTargetAtTime(0.12 * on01, t, 0.05);
  }

  dispose(): void {
    try {
      this.groan?.osc.stop();
      this.groan?.osc2.stop();
      this.whistle?.osc.stop();
    } catch {
      /* already stopped */
    }
    this.groan = null;
    this.whistle = null;
    this.out?.disconnect();
    this.out = null;
    this.ac = null;
  }
}
