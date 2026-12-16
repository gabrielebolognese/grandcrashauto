import type { GameContext } from '../../game/contracts';
import type { PresetId } from './types';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * G09 · little synthesized cues through the game's AudioContext + sfx bus (volume settings apply; silent until the
 * audio runs): every preset lands with its own sound (Moon / Feather = an airy rising sweep, Heavy Metal = a deep
 * metal thud, Rubber World = a boing, Blockbuster = a riser into a boom, Glass City = a glass tinkle, Earth = a soft
 * chime), a gravity zone hums in (rising for lift zones) and collapses with a whump. A handful of nodes per cue.
 */
export class PhysicsSound {
  private noise: AudioBuffer | null = null;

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
    let seed = 90909;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** A tone: type, freq path [t, f]…, peak gain, attack, total length (s from t0). */
  private tone(ac: AudioContext, dest: AudioNode, t0: number, type: OscillatorType, path: [number, number][], peak: number, attack: number, len: number): OscillatorNode {
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(path[0][1], t0 + path[0][0]);
    for (let i = 1; i < path.length; i++) o.frequency.exponentialRampToValueAtTime(Math.max(1, path[i][1]), t0 + path[i][0]);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
    o.connect(g).connect(dest);
    o.start(t0);
    o.stop(t0 + len + 0.05);
    return o;
  }

  /** Band-passed noise swept from f0 to f1. */
  private sweep(ac: AudioContext, dest: AudioNode, t0: number, f0: number, f1: number, peak: number, len: number, q = 1.4): void {
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(f0, t0);
    bp.frequency.exponentialRampToValueAtTime(f1, t0 + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(peak, t0 + len * 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + len);
    src.connect(bp).connect(g).connect(dest);
    src.start(t0);
    src.stop(t0 + len + 0.05);
  }

  preset(id: PresetId): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      switch (id) {
        case 'moon':
        case 'feather':
          this.sweep(ac, dest, t, 260, 2600, 0.32, 1.1, 1.1);
          this.tone(ac, dest, t, 'sine', [[0, 330], [0.9, id === 'moon' ? 990 : 1320]], 0.12, 0.25, 1.2);
          break;
        case 'heavy':
          this.tone(ac, dest, t, 'sine', [[0, 95], [0.55, 28]], 0.6, 0.012, 0.9);
          this.tone(ac, dest, t, 'triangle', [[0, 210], [0.25, 150]], 0.22, 0.004, 0.45);
          this.sweep(ac, dest, t, 3200, 900, 0.18, 0.25, 0.8);
          break;
        case 'rubber': {
          // boing: a quick rise, then a wobbling fall (vibrato that dies away)
          const b = this.tone(ac, dest, t, 'sine', [[0, 150], [0.07, 560], [0.65, 210]], 0.38, 0.01, 0.75);
          const lfo = ac.createOscillator();
          lfo.frequency.value = 15;
          const lg = ac.createGain();
          lg.gain.setValueAtTime(70, t);
          lg.gain.exponentialRampToValueAtTime(2, t + 0.7);
          lfo.connect(lg).connect(b.frequency);
          lfo.start(t);
          lfo.stop(t + 0.8);
          break;
        }
        case 'blockbuster':
          this.sweep(ac, dest, t, 400, 3800, 0.22, 0.55, 2);
          this.tone(ac, dest, t + 0.5, 'sine', [[0, 70], [0.8, 26]], 0.7, 0.01, 1.1);
          this.sweep(ac, dest, t + 0.5, 1400, 120, 0.35, 0.9, 0.7);
          break;
        case 'glass':
          for (let i = 0; i < 6; i++) {
            const f = 2100 + ((i * 1777) % 3100);
            this.tone(ac, dest, t + i * 0.045 + (i % 2) * 0.012, 'sine', [[0, f], [0.3, f * 0.97]], 0.09, 0.003, 0.32);
          }
          break;
        default:
          this.tone(ac, dest, t, 'sine', [[0, 660], [0.4, 660]], 0.1, 0.01, 0.45);
          this.tone(ac, dest, t + 0.12, 'sine', [[0, 880], [0.5, 880]], 0.09, 0.01, 0.55);
      }
    } catch {
      /* audio graph refused: no cue */
    }
  }

  /** A zone hums in (lift zones rise in pitch, heavy ones sink). */
  zoneOn(scale: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const up = scale < 1;
      this.tone(ac, dest, t, 'sine', up ? [[0, 55], [0.9, 140]] : [[0, 120], [0.7, 38]], 0.4, 0.08, 1.1);
      this.sweep(ac, dest, t, up ? 200 : 1800, up ? 1800 : 200, 0.14, 0.9, 1.6);
    } catch {
      /* no cue */
    }
  }

  /** The bubble collapses: everything comes back down. */
  zoneOff(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      this.tone(ac, dest, t, 'sine', [[0, 150], [0.35, 36]], 0.5, 0.008, 0.6);
      this.sweep(ac, dest, t, 2200, 160, 0.2, 0.4, 1);
    } catch {
      /* no cue */
    }
  }
}
