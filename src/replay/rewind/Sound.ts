import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N05 · Rewind sounds, generated in code through the game's AudioContext + sfx bus (volume settings apply; silent
 * when the audio isn't running): a pitched tape-scrub loop while rewinding (pitch and grain follow the speed), a
 * reversed boom for every blast crossed, a play-button clunk on the branch and a tick at the edge of time.
 */
export class RewindSound {
  private noise: AudioBuffer | null = null;
  private src: AudioBufferSourceNode | null = null;
  private bp: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;
  private wow: OscillatorNode | null = null;
  private wowGain: GainNode | null = null;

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
    let seed = 90210;
    let lp = 0;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      const w = (seed / 2147483647) * 2 - 1;
      lp += (w - lp) * 0.35;
      // tape grain: a flutter every ~20 ms
      d[i] = lp * (0.65 + 0.35 * Math.sin((i / ac.sampleRate) * 2 * Math.PI * 47));
    }
    this.noise = b;
    return b;
  }

  /** Start the scrub loop (a whir down as the tape grabs). */
  start(): void {
    this.stop(true);
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 2.2;
    bp.frequency.setValueAtTime(2400, t);
    bp.frequency.exponentialRampToValueAtTime(900, t + 0.25);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.32, t + 0.08);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    const wow = ac.createOscillator();
    wow.type = 'sawtooth';
    wow.frequency.setValueAtTime(70, t);
    const wg = ac.createGain();
    wg.gain.setValueAtTime(0.0001, t);
    wg.gain.exponentialRampToValueAtTime(0.06, t + 0.1);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 420;
    wow.connect(lp).connect(wg).connect(dest);
    wow.start(t);
    this.src = src;
    this.bp = bp;
    this.gain = g;
    this.wow = wow;
    this.wowGain = wg;
  }

  /** Per frame while rewinding: speed 0 (parked) … 4; negative = scrubbing forward. */
  update(speed: number): void {
    const ac = (this.ctx.audio as unknown as AudioInternals)?.ac;
    if (!ac || !this.src || !this.bp || !this.gain || !this.wow) return;
    const s = Math.abs(speed);
    const t = ac.currentTime;
    this.src.playbackRate.setTargetAtTime(0.35 + s * 0.45, t, 0.05);
    this.bp.frequency.setTargetAtTime(500 + s * 520, t, 0.06);
    this.gain.gain.setTargetAtTime(s < 0.02 ? 0.04 : 0.16 + Math.min(1, s / 4) * 0.2, t, 0.05);
    this.wow.frequency.setTargetAtTime(48 + s * 26 + (speed < 0 ? 30 : 0), t, 0.08);
  }

  stop(quick = false): void {
    const ac = (this.ctx.audio as unknown as AudioInternals)?.ac;
    const end = ac ? ac.currentTime + (quick ? 0.02 : 0.12) : 0;
    try {
      if (this.gain && ac) this.gain.gain.setTargetAtTime(0.0001, ac.currentTime, quick ? 0.005 : 0.03);
      if (this.wowGain && ac) this.wowGain.gain.setTargetAtTime(0.0001, ac.currentTime, quick ? 0.005 : 0.03);
      this.src?.stop(end + 0.05);
      this.wow?.stop(end + 0.05);
    } catch {
      /* already stopped */
    }
    this.src = null;
    this.bp = null;
    this.gain = null;
    this.wow = null;
    this.wowGain = null;
  }

  /** A blast crossed backwards: a reversed boom (swell up, cut). */
  reverseBoom(size: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const dur = 0.35 + Math.min(0.5, size / 80);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(300, t);
    lp.frequency.exponentialRampToValueAtTime(3200, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.7, t + dur);
    g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.03);
    src.connect(lp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + dur + 0.08);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(32, t);
    osc.frequency.exponentialRampToValueAtTime(95, t + dur);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.6, t + dur);
    og.gain.linearRampToValueAtTime(0.0001, t + dur + 0.03);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + dur + 0.08);
  }

  /** Release: the tape catches and plays (a clunk + a rising whir). */
  branch(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.09);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
    osc.connect(lp).connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.2);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.6;
    bp.frequency.setValueAtTime(300, t + 0.05);
    bp.frequency.exponentialRampToValueAtTime(2600, t + 0.45);
    const g2 = ac.createGain();
    g2.gain.setValueAtTime(0.0001, t + 0.05);
    g2.gain.exponentialRampToValueAtTime(0.22, t + 0.2);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    src.connect(bp).connect(g2).connect(dest);
    src.start(t + 0.05);
    src.stop(t + 0.55);
  }

  /** The edge of time (the oldest moment / a cut): a dry tick. */
  tick(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1800, t);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.08);
  }

  dispose(): void {
    this.stop(true);
  }
}
