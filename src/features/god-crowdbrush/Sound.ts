import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * G05 · Little synthesized cues through the game's AudioContext + sfx bus (silent until the audio runs): the domino
 * "clack" of bodies (a knock + a thud, brighter and closer together as the chain speeds up), the soft pop of people
 * appearing along a stroke, and the brush opening / closing. A handful of nodes per cue, throttled.
 */
export class CrowdSound {
  private noise: AudioBuffer | null = null;
  private clackT = 0;
  private lastClack = 0;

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
    const len = Math.floor(ac.sampleRate * 0.5);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 4711;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Loudness by distance from the camera (1 at 10 m, fading to 0 by 220 m). */
  private near(x: number, y: number, z: number): number {
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((c.x - x) ** 2 + (c.y - y) ** 2 + (c.z - z) ** 2);
    return Math.max(0, Math.min(1, 1 - (d - 10) / 210));
  }

  /** One body of a domino row hitting the next (k = how far into the chain: the clack rises). */
  clack(x: number, y: number, z: number, k: number): void {
    const now = performance.now();
    if (now - this.lastClack < 34) return; // ≤ ~30 per second
    this.lastClack = now;
    const vol = this.near(x, y, z);
    if (vol <= 0.02) return;
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const rise = Math.min(1, k / 30);
    // the knock: band-passed noise, brighter as the chain runs
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 700 + rise * 900 + Math.random() * 120;
    bp.Q.value = 2.2;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.22 * vol * (0.7 + rise * 0.5), t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random() * 0.3, 0.12);
    // the body: a short low thud
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(130 + rise * 50, t);
    osc.frequency.exponentialRampToValueAtTime(55, t + 0.12);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.3 * vol, t + 0.01);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + 0.18);
    this.clackT = now;
  }

  /** People popping in along a new stroke (count → a little rising arpeggio of bloops). */
  pop(count: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const notes = Math.min(6, 2 + Math.floor(Math.log2(Math.max(1, count))));
    for (let k = 0; k < notes; k++) {
      const t = ac.currentTime + 0.01 + k * 0.07;
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      const f = 420 * Math.pow(1.26, k);
      osc.frequency.setValueAtTime(f * 0.8, t);
      osc.frequency.exponentialRampToValueAtTime(f, t + 0.05);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.07, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + 0.18);
    }
  }

  /** Brush on (rising) / off (falling): a soft filtered swish. */
  swish(open: boolean): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(open ? 500 : 2200, t);
    f.frequency.exponentialRampToValueAtTime(open ? 2400 : 450, t + 0.28);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.09, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    src.connect(f).connect(g).connect(dest);
    src.start(t, 0, 0.34);
  }

  /** The undo blip (a soft descending tick). */
  tick(up: boolean): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(up ? 520 : 760, t);
    osc.frequency.exponentialRampToValueAtTime(up ? 760 : 480, t + 0.08);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.06, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.14);
  }

  get lastClackAt(): number {
    return this.clackT;
  }
}
