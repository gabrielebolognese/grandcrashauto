import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N11 · tilt sounds, synthesized through the game's AudioContext + sfx bus: a low wooden GROAN while the tilt
 * moves (pitch ∝ rate), a metallic GRIND that rises with the number of sliding bodies, a creak when a tilt starts,
 * and on LEVEL a reversed whoosh into a deep THUD. The two loops exist only while something moves (stopped after
 * 3 s of silence); parameter changes go through setTargetAtTime (no per-frame allocations).
 */
export class TiltSound {
  private noise: AudioBuffer | null = null;
  private loop: {
    groanOsc: OscillatorNode;
    groanOsc2: OscillatorNode;
    groanGain: GainNode;
    groanLp: BiquadFilterNode;
    grindSrc: AudioBufferSourceNode;
    grindBp: BiquadFilterNode;
    grindGain: GainNode;
  } | null = null;
  private idle = 0;
  /** Loop parameters are re-aimed at 10 Hz (each setTargetAtTime is an automation event). */
  private setT = 0;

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
    const len = Math.floor(ac.sampleRate * 2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 61803;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** rateDeg = how fast the tilt moves (deg/s), sliding = awake bodies faster than 3 m/s, ang = the tilt (deg). */
  update(realDt: number, rateDeg: number, sliding: number, ang: number): void {
    const groan = Math.min(1, rateDeg / 90);
    const grind = ang > 4 ? Math.min(1, sliding / 50) : 0;
    if (groan < 0.02 && grind < 0.02) {
      if (!this.loop) return;
      this.idle += realDt;
      if (this.idle > 3) this.stopLoop();
      else if (this.setT > -1) {
        this.setT = -1; // once: fade both loops out
        this.setLoop(0, 0, rateDeg);
      }
      return;
    }
    this.idle = 0;
    if (!this.loop) this.startLoop();
    this.setT -= realDt;
    if (this.setT > 0) return;
    this.setT = 0.1;
    this.setLoop(groan, grind, rateDeg);
  }

  private startLoop(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const groanOsc = ac.createOscillator();
    groanOsc.type = 'sawtooth';
    groanOsc.frequency.value = 38;
    const groanOsc2 = ac.createOscillator();
    groanOsc2.type = 'triangle';
    groanOsc2.frequency.value = 57;
    const groanLp = ac.createBiquadFilter();
    groanLp.type = 'lowpass';
    groanLp.frequency.value = 220;
    groanLp.Q.value = 6;
    const groanGain = ac.createGain();
    groanGain.gain.value = 0.0001;
    groanOsc.connect(groanLp);
    groanOsc2.connect(groanLp);
    groanLp.connect(groanGain).connect(dest);
    const grindSrc = ac.createBufferSource();
    grindSrc.buffer = this.noiseBuf(ac);
    grindSrc.loop = true;
    const grindBp = ac.createBiquadFilter();
    grindBp.type = 'bandpass';
    grindBp.frequency.value = 900;
    grindBp.Q.value = 3.5;
    const grindGain = ac.createGain();
    grindGain.gain.value = 0.0001;
    grindSrc.connect(grindBp).connect(grindGain).connect(dest);
    groanOsc.start();
    groanOsc2.start();
    grindSrc.start();
    this.loop = { groanOsc, groanOsc2, groanGain, groanLp, grindSrc, grindBp, grindGain };
  }

  private setLoop(groan: number, grind: number, rateDeg: number): void {
    const l = this.loop;
    if (!l) return;
    const t = l.groanOsc.context.currentTime;
    l.groanGain.gain.setTargetAtTime(0.0001 + groan * 0.32, t, 0.12);
    l.groanOsc.frequency.setTargetAtTime(32 + Math.min(120, rateDeg) * 0.35, t, 0.2);
    l.groanOsc2.frequency.setTargetAtTime(49 + Math.min(120, rateDeg) * 0.5, t, 0.2);
    l.groanLp.frequency.setTargetAtTime(160 + groan * 380, t, 0.2);
    l.grindGain.gain.setTargetAtTime(0.0001 + grind * 0.22, t, 0.25);
    l.grindBp.frequency.setTargetAtTime(500 + grind * 1400, t, 0.3);
  }

  private stopLoop(): void {
    const l = this.loop;
    this.loop = null;
    if (!l) return;
    try {
      const t = l.groanOsc.context.currentTime;
      l.groanGain.gain.setTargetAtTime(0.0001, t, 0.05);
      l.grindGain.gain.setTargetAtTime(0.0001, t, 0.05);
      l.groanOsc.stop(t + 0.3);
      l.groanOsc2.stop(t + 0.3);
      l.grindSrc.stop(t + 0.3);
    } catch {
      /* already stopped */
    }
  }

  /** A tilt starts: a wooden creak (short noise grains through a resonant band). */
  creak(k: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t0 = ac.currentTime;
    for (let i = 0; i < 4; i++) {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 14;
      const f = 180 + i * 70 + Math.random() * 60;
      bp.frequency.setValueAtTime(f, t0 + i * 0.09);
      bp.frequency.exponentialRampToValueAtTime(f * 0.7, t0 + i * 0.09 + 0.22);
      const g = ac.createGain();
      const s = t0 + i * 0.09;
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(0.5 * k, s + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.25);
      src.connect(bp).connect(g).connect(dest);
      src.start(s, Math.random());
      src.stop(s + 0.3);
    }
  }

  /** LEVEL: a reversed whoosh (swelling noise) into a deep thud. */
  thud(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t0 = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    bp.frequency.setValueAtTime(220, t0);
    bp.frequency.exponentialRampToValueAtTime(2400, t0 + 0.85);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.45, t0 + 0.85);
    g.gain.linearRampToValueAtTime(0.0001, t0 + 0.9);
    src.connect(bp).connect(g).connect(dest);
    src.start(t0);
    src.stop(t0 + 0.95);
    const th = t0 + 0.88;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(78, th);
    osc.frequency.exponentialRampToValueAtTime(30, th + 0.7);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, th);
    og.gain.exponentialRampToValueAtTime(0.9, th + 0.015);
    og.gain.exponentialRampToValueAtTime(0.0001, th + 1.1);
    osc.connect(og).connect(dest);
    osc.start(th);
    osc.stop(th + 1.2);
  }

  dispose(): void {
    this.stopLoop();
  }
}
