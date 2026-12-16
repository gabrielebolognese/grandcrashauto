import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N01 · Synthesized cues through the game's AudioContext + sfx bus (silent until the audio runs): the rift's deep
 * rumble, the whoosh of a force wall / firewall, fire crackle, a sinkhole thud. Throttled per kind, a few nodes each.
 */
export class WrathSound {
  private noise: AudioBuffer | null = null;
  private last: Record<string, number> = { rumble: 0, whoosh: 0, crackle: 0, thud: 0 };

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 1.5);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 9137;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** 1 near the camera, 0 beyond ~900 m (big sounds carry). */
  private near(p: THREE.Vector3): number {
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((c.x - p.x) ** 2 + (c.y - p.y) ** 2 + (c.z - p.z) ** 2);
    return Math.max(0, Math.min(1, 1 - (d - 30) / 870));
  }

  play(kind: 'rumble' | 'whoosh' | 'crackle' | 'thud', p: THREE.Vector3, k: number): void {
    const now = performance.now();
    const gap = kind === 'rumble' ? 420 : kind === 'crackle' ? 140 : kind === 'whoosh' ? 260 : 120;
    if (now - this.last[kind] < gap) return;
    const vol = this.near(p) * Math.max(0, Math.min(1.5, k));
    if (vol < 0.03) return;
    const o = this.out();
    if (!o) return;
    this.last[kind] = now;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      const f = ac.createBiquadFilter();
      const g = ac.createGain();
      src.connect(f).connect(g).connect(dest);
      let dur = 1;
      if (kind === 'rumble') {
        f.type = 'lowpass';
        f.frequency.setValueAtTime(90, t);
        f.Q.value = 0.8;
        dur = 1.4;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.9 * vol, t + 0.25);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      } else if (kind === 'whoosh') {
        f.type = 'bandpass';
        f.frequency.setValueAtTime(260, t);
        f.frequency.exponentialRampToValueAtTime(1400, t + 0.5);
        f.Q.value = 1.2;
        dur = 0.8;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.5 * vol, t + 0.18);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      } else if (kind === 'crackle') {
        f.type = 'highpass';
        f.frequency.setValueAtTime(1800 + Math.random() * 1500, t);
        dur = 0.16;
        g.gain.setValueAtTime(0.35 * vol, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      } else {
        f.type = 'lowpass';
        f.frequency.setValueAtTime(220, t);
        f.frequency.exponentialRampToValueAtTime(50, t + 0.6);
        dur = 0.9;
        g.gain.setValueAtTime(1.0 * vol, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      }
      src.start(t, Math.random() * 0.4);
      src.stop(t + dur + 0.05);
    } catch {
      /* audio is best effort */
    }
  }
}
