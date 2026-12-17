import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * B07 · The dust devil roar (synthesized, through the game's AudioContext + sfx bus, so the volume settings apply):
 * one looped noise voice = a low rumble (lowpass) + a whoosh (band-pass swept by an LFO at the vortex's turn rate),
 * panned toward the nearest devil and louder as it nears; `gust()` = a rising hiss + a thump when it grabs your car.
 * Nodes are built once on first need; the source stops after 3 s of silence and restarts when a devil comes near.
 */
export class DevilSound {
  private ac: AudioContext | null = null;
  private buf: AudioBuffer | null = null;
  private src: AudioBufferSourceNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private bp: BiquadFilterNode | null = null;
  private gLow: GainNode | null = null;
  private gHi: GainNode | null = null;
  private out: GainNode | null = null;
  private pan: StereoPannerNode | null = null;
  private lfo: OscillatorNode | null = null;
  private lfoAmt: GainNode | null = null;
  private quietT = 0;
  private dest: AudioNode | null = null;

  constructor(private readonly ctx: GameContext) {}

  private bus(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  /** 2 s of pink-ish noise (Kellet's economy filter): rumble AND hiss from one buffer. */
  private noise(ac: AudioContext): AudioBuffer {
    if (this.buf && this.buf.sampleRate === ac.sampleRate) return this.buf;
    const len = Math.floor(ac.sampleRate * 2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let s = 90127;
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < len; i++) {
      s = (s * 16807) % 2147483647;
      const w = (s / 2147483647) * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2;
    }
    this.buf = b;
    return b;
  }

  private build(ac: AudioContext, dest: AudioNode): void {
    if (this.ac === ac && this.out && this.dest === dest) return;
    this.dispose();
    this.ac = ac;
    this.dest = dest;
    this.lp = ac.createBiquadFilter();
    this.lp.type = 'lowpass';
    this.lp.frequency.value = 260;
    this.bp = ac.createBiquadFilter();
    this.bp.type = 'bandpass';
    this.bp.Q.value = 1.6;
    this.bp.frequency.value = 900;
    this.gLow = ac.createGain();
    this.gLow.gain.value = 1.4;
    this.gHi = ac.createGain();
    this.gHi.gain.value = 0.55;
    this.out = ac.createGain();
    this.out.gain.value = 0;
    this.pan = ac.createStereoPanner();
    this.lfo = ac.createOscillator();
    this.lfo.type = 'sine';
    this.lfo.frequency.value = 0.8;
    this.lfoAmt = ac.createGain();
    this.lfoAmt.gain.value = 520;
    this.lfo.connect(this.lfoAmt).connect(this.bp.frequency);
    this.lp.connect(this.gLow).connect(this.out);
    this.bp.connect(this.gHi).connect(this.out);
    this.out.connect(this.pan).connect(dest);
    this.lfo.start();
  }

  private startSrc(ac: AudioContext): void {
    if (this.src || !this.lp || !this.bp) return;
    const src = ac.createBufferSource();
    src.buffer = this.noise(ac);
    src.loop = true;
    src.connect(this.lp);
    src.connect(this.bp);
    src.start();
    this.src = src;
  }

  private stopSrc(): void {
    const s = this.src;
    if (!s) return;
    this.src = null;
    try {
      s.stop();
    } catch {
      /* already stopped */
    }
    s.disconnect();
  }

  /** Per frame: level 0..1 (0 = silent), pan −1..1, swirl rate (Hz), real dt. Only param ramps: no allocation. */
  set(level: number, pan: number, swirl: number, realDt: number): void {
    if (!CFG.devil.sound) level = 0;
    if (level <= 0.002) {
      if (!this.src) return;
      if (this.out && this.ac) this.out.gain.setTargetAtTime(0, this.ac.currentTime, 0.4);
      this.quietT += realDt;
      if (this.quietT > 3) this.stopSrc();
      return;
    }
    this.quietT = 0;
    const o = this.bus();
    if (!o) return;
    this.build(o.ac, o.dest);
    this.startSrc(o.ac);
    const t = o.ac.currentTime;
    this.out!.gain.setTargetAtTime(level * 0.55, t, 0.25);
    this.pan!.pan.setTargetAtTime(Math.max(-0.85, Math.min(0.85, pan)), t, 0.2);
    this.lfo!.frequency.setTargetAtTime(swirl, t, 0.5);
    // closer = brighter (more hiss, a deeper rumble)
    this.bp!.frequency.setTargetAtTime(700 + 700 * level, t, 0.3);
    this.lp!.frequency.setTargetAtTime(180 + 220 * level, t, 0.3);
  }

  /** The devil grabs your car: a rising hiss and a body thump. */
  gust(strength: number): void {
    const o = this.bus();
    if (!o || !CFG.devil.sound) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noise(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.9;
    bp.frequency.setValueAtTime(400, t);
    bp.frequency.exponentialRampToValueAtTime(2400, t + 0.9);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5 * strength, t + 0.25);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.3);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 1.4);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(70, t);
    osc.frequency.exponentialRampToValueAtTime(32, t + 0.5);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.6 * strength, t + 0.03);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + 0.65);
  }

  dispose(): void {
    this.stopSrc();
    try {
      this.lfo?.stop();
    } catch {
      /* not started */
    }
    for (const n of [this.lfo, this.lfoAmt, this.lp, this.bp, this.gLow, this.gHi, this.out, this.pan]) n?.disconnect();
    this.lfo = this.lfoAmt = null;
    this.lp = this.bp = null;
    this.gLow = this.gHi = this.out = null;
    this.pan = null;
    this.ac = null;
    this.dest = null;
  }
}
