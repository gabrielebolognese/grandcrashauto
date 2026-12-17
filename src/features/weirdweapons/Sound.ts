import type { GameContext } from '../../game/contracts';

/**
 * X08 · the weird weapons' tiny synth on the game's AudioContext (no assets): a brass cannon WHUMP, an air-cannon
 * CHUNK for cars, the catapult's creak + THWACK, a soap-bubble bloop / pop and the size ray's rising (grow) or falling
 * (shrink) warble. One-shots only (nodes stop themselves); positional by a simple distance gain.
 */
export class WeirdSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.6);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.8;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Distance falloff from the camera (0..1). */
  private near(x: number, y: number, z: number): number {
    const c = this.ctx.engine.camera.position;
    const dx = x - c.x, dy = y - c.y, dz = z - c.z;
    return 1 / (1 + Math.sqrt(dx * dx + dy * dy + dz * dz) / 40);
  }

  private noiseHit(t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start(t);
    src.stop(t + dur + 0.05);
  }

  private tone(t: number, dur: number, type: OscillatorType, f0: number, f1: number, peak: number, attack = 0.01): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  /** kind: 'rag' brass whump · 'car' compressed-air chunk · 'cow' catapult creak + thwack. */
  launch(kind: 'rag' | 'car' | 'cow', x: number, y: number, z: number, power = 1): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    const k = this.near(x, y, z);
    if (kind === 'rag') {
      this.tone(t, 0.35, 'sine', 110 + power * 40, 38, 0.9 * k);
      this.noiseHit(t, 0.25, 'lowpass', 1800, 200, 0.7, 0.6 * k);
    } else if (kind === 'car') {
      this.noiseHit(t, 0.4, 'bandpass', 900, 120, 0.9, 0.9 * k);
      this.tone(t, 0.3, 'square', 70, 40, 0.25 * k);
    } else {
      this.tone(t, 0.25, 'sawtooth', 180, 140, 0.08 * k, 0.05);
      this.noiseHit(t + 0.18, 0.16, 'bandpass', 600, 300, 2, 0.8 * k);
      this.tone(t + 0.18, 0.2, 'sine', 90, 50, 0.6 * k);
    }
  }

  /** Soap bubble leaving the wand (bloop) or popping. */
  bubble(pop: boolean, x: number, y: number, z: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    const k = this.near(x, y, z);
    if (pop) {
      this.noiseHit(t, 0.07, 'highpass', 3000, 6000, 0.7, 0.5 * k);
      this.tone(t, 0.08, 'sine', 1600, 600, 0.25 * k, 0.003);
    } else this.tone(t, 0.12, 'sine', 300 + Math.random() * 120, 900, 0.12 * k, 0.02);
  }

  /** A body wrapped: a soft rising glissando. */
  wrap(x: number, y: number, z: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    const k = this.near(x, y, z);
    this.tone(t, 0.6, 'triangle', 300, 1100, 0.18 * k, 0.05);
  }

  /** The size ray's zap: grow rises, shrink falls (warbling). */
  zap(grow: boolean, x: number, y: number, z: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    const k = Math.max(0.35, this.near(x, y, z));
    for (let i = 0; i < 3; i++) this.tone(t + i * 0.12, 0.22, 'sawtooth', grow ? 220 * (1 + i * 0.5) : 900 / (1 + i * 0.5), grow ? 440 * (1 + i * 0.5) : 300 / (1 + i * 0.5), 0.07 * k, 0.02);
    this.tone(t, 0.6, 'sine', grow ? 80 : 400, grow ? 260 : 90, 0.25 * k, 0.04);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
    this.ac = null;
  }
}
