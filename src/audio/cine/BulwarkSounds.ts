import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Sfx } from '../Sfx';
import { setSmooth, type Vec3Like } from '../Voices';

/**
 * T8-N10 · Bulwark sound (IAudio.cineBulwark): the shell's held tone (two detuned sines + a sung band of pink noise:
 * lower and rougher as integrity falls, a rising choral swell while it grows, bright and trembling in the last stand),
 * a "glass gong" per hit (a positioned ice ping + a bell partial stack pitched by size), lightning crackle on glass,
 * the inhale (a reversed cymbal swell), the release (sub drop + glass burst + glass rain when it shatters) and the
 * tinkle bed of the falling shards (positioned clink grains). The bed is built on first use (~0 CPU when silent).
 */
export class BulwarkSounds {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private oA: OscillatorNode | null = null;
  private oB: OscillatorNode | null = null;
  private gTone: GainNode | null = null;
  private gChoir: GainNode | null = null;
  private bpChoir: BiquadFilterNode | null = null;
  private built = false;
  private level = 0;
  private tinkleT = 0;
  stats = { raises: 0, hits: 0, inhales: 0, bursts: 0, drops: 0, tinkles: 0 };

  constructor(private ac: AudioContext, private mixer: Mixer, private sfx: Sfx, private bank: SfxBank) {}

  /** Per frame: level 0..1 (0 = silent), integrity 0..1, growing 0/1, the last stand. */
  hum(level: number, integrity: number, growing: number, lastStand: boolean): void {
    if (!this.built) {
      if (level <= 0) return;
      if (!this.build()) return;
    }
    if (level === 0 && this.level === 0) return;
    this.level = level;
    const ac = this.ac;
    const i = Math.max(0, Math.min(1, integrity));
    const base = lastStand ? 196 : 98 + 32 * i;
    setSmooth(ac, this.oA!.frequency, base, 0.4, 1);
    // the crack: the second voice drifts off the fifth (beating, rough)
    setSmooth(ac, this.oB!.frequency, base * 1.5 + (1 - i) * 9, 0.4, 1);
    setSmooth(ac, this.gTone!.gain, level * (0.05 + 0.04 * (1 - i) + (lastStand ? 0.05 : 0)), 0.15, 1e-3);
    setSmooth(ac, this.gChoir!.gain, level * (0.03 + 0.09 * growing + (lastStand ? 0.08 : 0)), 0.25, 1e-3);
    setSmooth(ac, this.bpChoir!.frequency, (lastStand ? 1300 : 620) + 500 * growing, 0.5, 1);
  }

  raise(pos: Vec3Like, k: number): void {
    this.stats.raises++;
    this.sfx.formStart(pos, Math.min(1.5, 0.6 + k * 0.5));
    this.sfx.slabWhoosh(pos, Math.min(1.5, 0.5 + k * 0.5));
  }

  /** The shell closed at full size: a clear ring. */
  full(pos: Vec3Like, k: number): void {
    this.sfx.icePing(pos, 0, 1, 200, 8000);
    this.gong(0.6, 0.7 + 0.2 * Math.min(1, k));
  }

  /** A hit on the shell: glass gong pitched by size (big = lower), lightning = crackle. */
  hit(pos: Vec3Like, k: number, kind: string): void {
    this.stats.hits++;
    if (kind === 'bolt') this.sfx.zap(pos, 1.2, 120, 9000);
    this.sfx.icePing(pos, 0, 0.6 + 0.4 * Math.min(1, k), 150, 7000);
    this.gong(0.25 + 0.35 * Math.min(1.5, k), 1.6 - 0.6 * Math.min(1.5, k));
    if (k > 1) this.sfx.subRumble(pos, 1.2 + k, 0.4 * k, 120, 8000);
  }

  /** The inhale before the release: a reversed cymbal swell (0.35 s). */
  inhale(pos: Vec3Like, k: number): void {
    this.stats.inhales++;
    void pos;
    const ac = this.ac;
    const b = this.bank.pink;
    if (!b) return;
    try {
      const t = ac.currentTime + 0.01;
      const s = ac.createBufferSource();
      s.buffer = b;
      const hp = ac.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.setValueAtTime(1500, t);
      hp.frequency.exponentialRampToValueAtTime(5200, t + 0.36);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18 + 0.1 * Math.min(1, k), t + 0.34);
      g.gain.linearRampToValueAtTime(0, t + 0.37);
      s.connect(hp).connect(g).connect(this.mixer.buses.sfx.input);
      s.start(t, Math.random() * Math.max(0, b.duration - 0.6));
      s.stop(t + 0.4);
      s.onended = () => {
        s.disconnect();
        hp.disconnect();
        g.disconnect();
      };
    } catch {
      /* audio */
    }
  }

  burst(pos: Vec3Like, k: number, shatter: boolean): void {
    this.stats.bursts++;
    this.sfx.formBurst(pos, Math.min(1.5, 0.7 + k * 0.5), true);
    this.sfx.subRumble(pos, 3 + k * 2, 1, 200, 12000);
    if (shatter) {
      this.sfx.debrisTail(pos, 'crystal', Math.min(1.5, 0.6 + k), 4 + k * 2, 0.8, 120, 9000, true);
      this.sfx.glassRain(28, 0.8, 2.5);
    }
    this.gong(1, 0.55);
  }

  drop(pos: Vec3Like, k: number): void {
    this.stats.drops++;
    this.sfx.powerDown(pos, Math.min(1.5, 0.5 + k * 0.5));
  }

  /** The falling shard field: clink grains (≤ 7 / s while plates fly, fewer when they lie). */
  tinkle(pos: Vec3Like, airborne: number, dt: number): void {
    this.tinkleT -= dt;
    if (this.tinkleT > 0) return;
    this.tinkleT = airborne > 0 ? 0.14 + Math.random() * 0.1 : 0.5 + Math.random() * 0.5;
    this.stats.tinkles++;
    this.sfx.iceClink(pos, airborne > 0 ? 4 : 2, 0.4, 0.7, 60, 1500, 0);
  }

  /** A non-positional bell: partials 1, 2.76, 5.4 (a glass gong), decay by pitch. */
  private gong(level: number, pitch: number): void {
    const ac = this.ac;
    try {
      const t = ac.currentTime + 0.005;
      const f0 = 180 * pitch;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.09 * level, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 2.6);
      g.connect(this.mixer.buses.sfx.input);
      const os: OscillatorNode[] = [];
      for (const [m, a] of [[1, 1], [2.76, 0.5], [5.4, 0.25]] as const) {
        const o = ac.createOscillator();
        o.type = 'sine';
        o.frequency.value = f0 * m;
        const og = ac.createGain();
        og.gain.value = a;
        o.connect(og).connect(g);
        o.start(t);
        o.stop(t + 2.7);
        o.onended = () => {
          o.disconnect();
          og.disconnect();
        };
        os.push(o);
      }
      os[0].addEventListener('ended', () => g.disconnect());
    } catch {
      /* audio */
    }
  }

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink) return false;
    try {
      const out = ac.createGain();
      out.gain.value = 1;
      out.connect(this.mixer.buses.sfx.input);
      const gTone = ac.createGain();
      gTone.gain.value = 0;
      gTone.connect(out);
      const oA = ac.createOscillator();
      oA.type = 'sine';
      oA.frequency.value = 120;
      const oB = ac.createOscillator();
      oB.type = 'triangle';
      oB.frequency.value = 180;
      const gB = ac.createGain();
      gB.gain.value = 0.45;
      oA.connect(gTone);
      oB.connect(gB).connect(gTone);
      oA.start();
      oB.start();
      const s = ac.createBufferSource();
      s.buffer = bank.pink;
      s.loop = true;
      s.start(0, Math.random() * Math.max(0, bank.pink.duration - 0.5));
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 620;
      bp.Q.value = 7;
      const gChoir = ac.createGain();
      gChoir.gain.value = 0;
      s.connect(bp).connect(gChoir).connect(out);
      this.srcs.push(oA, oB, s);
      this.nodes.push(out, gTone, oA, oB, gB, s, bp, gChoir);
      this.oA = oA;
      this.oB = oB;
      this.gTone = gTone;
      this.gChoir = gChoir;
      this.bpChoir = bp;
      this.built = true;
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.srcs = [];
    this.built = false;
  }
}
