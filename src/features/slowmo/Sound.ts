import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * Minimal bullet-time sound (F08) until T8's F11 cinematic sound owns it: a deep whoosh on entry, a heartbeat that
 * thumps while time crawls (louder the slower it runs), a snap on exit. Plays through the game's own AudioContext and
 * sfx bus (respects the volume settings); silent when the audio isn't running.
 * TODO(F11): F11 reacts to the `slowmo` event and `engine.timeScale` (stretch, lowpass, heartbeat). This fallback
 * switches itself off as soon as CONFIG.features.cinesound exists.
 */
export class SlowMoSound {
  private noise: AudioBuffer | null = null;
  private beatT = 0.35;
  private dubT = -1;
  private depth = 0;
  /** Called on every heartbeat (lub: dub = false, dub 0.24 s later: dub = true), with or without audio (pad rumble). */
  onBeat: ((depth: number, dub: boolean) => void) | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (CONFIG.features.cinesound) return null; // F11 has it
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 1.2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 22222;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Whoosh down into slow motion (deeper and longer for a freeze). */
  enter(freeze: boolean): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const dur = freeze ? 0.75 : 0.6;
    // filtered noise swept down
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(2600, t);
    bp.frequency.exponentialRampToValueAtTime(140, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.42, t + 0.07);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + dur + 0.05);
    // sub drop
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(freeze ? 26 : 34, t + dur);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.55, t + 0.05);
    og.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.25);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + dur + 0.3);
    this.cleanup(src, [bp, g]);
    this.cleanup(osc, [og]);
    this.beatT = 0.45;
  }

  /** Snap back to real time: a rising swish and a click. */
  exit(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'bandpass';
    hp.Q.value = 0.9;
    hp.frequency.setValueAtTime(220, t);
    hp.frequency.exponentialRampToValueAtTime(3800, t + 0.32);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3, t + 0.26);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    src.connect(hp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 0.45);
    const click = ac.createOscillator();
    click.type = 'triangle';
    click.frequency.setValueAtTime(1800, t + 0.3);
    click.frequency.exponentialRampToValueAtTime(500, t + 0.36);
    const cg = ac.createGain();
    cg.gain.setValueAtTime(0.0001, t + 0.29);
    cg.gain.exponentialRampToValueAtTime(0.22, t + 0.3);
    cg.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
    click.connect(cg).connect(dest);
    click.start(t + 0.28);
    click.stop(t + 0.4);
    this.cleanup(src, [hp, g]);
    this.cleanup(click, [cg]);
  }

  /** Heartbeat while time crawls (eff < 0.5): ~64 bpm, lub-dub, louder the slower the world. */
  update(rdt: number, eff: number): void {
    const want = eff < 0.5 ? Math.min(1, (0.5 - eff) / 0.35) : 0;
    this.depth += (want - this.depth) * Math.min(1, rdt * 4);
    if (this.depth < 0.05) {
      this.beatT = 0.35;
      this.dubT = -1;
      return;
    }
    if (this.dubT >= 0 && (this.dubT -= rdt) < 0) this.onBeat?.(this.depth, true);
    this.beatT -= rdt;
    if (this.beatT > 0) return;
    this.beatT = 0.94;
    this.dubT = 0.24;
    this.onBeat?.(this.depth, false);
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    this.thump(ac, dest, t, 58, 0.5 * this.depth);
    this.thump(ac, dest, t + 0.24, 47, 0.32 * this.depth);
  }

  private thump(ac: AudioContext, dest: AudioNode, t: number, f: number, level: number): void {
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(f * 1.6, t);
    osc.frequency.exponentialRampToValueAtTime(f, t + 0.05);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, level), t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.24);
    this.cleanup(osc, [g]);
  }

  private cleanup(src: AudioScheduledSourceNode, nodes: AudioNode[]): void {
    src.onended = () => {
      try {
        src.disconnect();
        for (const n of nodes) n.disconnect();
      } catch {
        /* already gone */
      }
    };
  }

  dispose(): void {
    this.noise = null;
  }
}
