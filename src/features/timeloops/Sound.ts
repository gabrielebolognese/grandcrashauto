import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N03 · synthesized cues through the game's AudioContext + sfx bus (silent until the audio runs): the reverse
 * whoosh of the rewind (a swelling, rising noise sweep that cuts dead), countdown pips, the GO chord, the zap of a past
 * self going real, the PARADOX tear (a crushed, detuned stutter).
 */
export class TimeLoopsSound {
  private noise: AudioBuffer | null = null;
  private lastKnock = 0;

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
    const len = Math.floor(ac.sampleRate * 1.2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 7741;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Reverse whoosh: noise swelling in (reverse envelope), band sweeping up, a tape-stop thud at the end. */
  rewind(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 2.2;
      bp.frequency.setValueAtTime(300, t);
      bp.frequency.exponentialRampToValueAtTime(5200, t + 0.5);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.55, t + 0.48);
      g.gain.linearRampToValueAtTime(0, t + 0.52);
      src.connect(bp).connect(g).connect(dest);
      src.start(t);
      src.stop(t + 0.6);
      // a falling tape tone under it
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(880, t);
      osc.frequency.exponentialRampToValueAtTime(55, t + 0.5);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 1400;
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.12, t + 0.3);
      og.gain.linearRampToValueAtTime(0, t + 0.52);
      osc.connect(lp).connect(og).connect(dest);
      osc.start(t);
      osc.stop(t + 0.55);
    } catch {
      /* audio not ready */
    }
  }

  beep(go: boolean): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const freqs = go ? [880, 1320, 1760] : [660];
      for (const f of freqs) {
        const osc = ac.createOscillator();
        osc.type = go ? 'square' : 'sine';
        osc.frequency.value = f;
        const g = ac.createGain();
        const len = go ? 0.5 : 0.16;
        g.gain.setValueAtTime(go ? 0.07 : 0.2, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + len);
        osc.connect(g).connect(dest);
        osc.start(t);
        osc.stop(t + len + 0.02);
      }
    } catch {
      /* audio not ready */
    }
  }

  /** A past self goes real: a short downward zap + glassy ping. */
  knock(at: THREE.Vector3): void {
    const now = performance.now();
    if (now - this.lastKnock < 180) return;
    this.lastKnock = now;
    const o = this.out();
    if (!o) return;
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((c.x - at.x) ** 2 + (c.y - at.y) ** 2 + (c.z - at.z) ** 2);
    const vol = Math.max(0.1, 1 - d / 120);
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(2400, t);
      osc.frequency.exponentialRampToValueAtTime(180, t + 0.22);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.22 * vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + 0.32);
    } catch {
      /* audio not ready */
    }
  }

  /** PARADOX: a stuttering, bit-crushed tear. */
  paradox(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      for (let i = 0; i < 6; i++) {
        const osc = ac.createOscillator();
        osc.type = 'square';
        osc.frequency.value = 90 + ((i * 137) % 400);
        osc.detune.value = (i % 2 ? 1 : -1) * 60;
        const g = ac.createGain();
        const s = t + i * 0.06;
        g.gain.setValueAtTime(0.09, s);
        g.gain.setValueAtTime(0, s + 0.035);
        osc.connect(g).connect(dest);
        osc.start(s);
        osc.stop(s + 0.05);
      }
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      const hp = ac.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 2500;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.25, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
      src.connect(hp).connect(g).connect(dest);
      src.start(t);
      src.stop(t + 0.5);
    } catch {
      /* audio not ready */
    }
  }
}
