import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N07 · Sever WebAudio one-shots (the game's sfx bus; silent until audio runs): the rising hiss of the wire across
 * the line, the deep stone groan during the beat, the grinding creak as the top starts to slide, the Wire Saw's whine
 * (a continuous voice with gain / pitch set each frame).
 */
export class SeverSound {
  private lastHiss = -9;
  private saw: { osc: OscillatorNode; osc2: OscillatorNode; g: GainNode; bp: BiquadFilterNode; src: AudioBufferSourceNode; ng: GainNode } | null = null;

  constructor(private ctx: GameContext) {}

  private gain(at: THREE.Vector3 | null, ref: number): number {
    if (!at) return 1;
    const d = this.ctx.engine.camera.position.distanceTo(at);
    return 1 / (1 + d / ref);
  }

  /** The wire across the line: a bright noise sweep rising in pitch + a thin sine ring. */
  hiss(at: THREE.Vector3 | null, k = 1): void {
    const now = this.ctx.engine.time;
    if (now - this.lastHiss < 0.08) return;
    this.lastHiss = now;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const g0 = 0.32 * k * Math.max(0.25, this.gain(at, 260));
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 4;
    bp.frequency.setValueAtTime(1800, t);
    bp.frequency.exponentialRampToValueAtTime(7800, t + 0.45);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(g0, t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 0.65);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(2600, t);
    osc.frequency.exponentialRampToValueAtTime(5200, t + 0.5);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.linearRampToValueAtTime(g0 * 0.25, t + 0.05);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + 0.95);
  }

  /** The beat: a deep stone groan as long as the hold (k ≈ size). */
  groan(at: THREE.Vector3 | null, k: number, secs: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const g0 = 0.5 * k * this.gain(at, 220);
    if (g0 < 0.01) return;
    const t = ac.currentTime + 0.15;
    const dur = Math.max(0.6, secs + 0.6);
    for (const [f0, f1, lvl] of [[38, 30, 1], [57, 41, 0.45]] as const) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f0, t);
      osc.frequency.linearRampToValueAtTime(f1, t + dur);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 140;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(g0 * lvl, t + dur * 0.6);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      osc.connect(lp).connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }
  }

  /** The top starts to move: a grinding stone-on-stone scrape. */
  creak(at: THREE.Vector3 | null, k: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const g0 = 0.45 * k * this.gain(at, 200);
    if (g0 < 0.01) return;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.playbackRate.setValueAtTime(0.35, t);
    src.playbackRate.linearRampToValueAtTime(0.8, t + 2.2);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 260;
    bp.Q.value = 1.4;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(g0, t + 0.6);
    g.gain.exponentialRampToValueAtTime(0.001, t + 2.6);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 2.7);
  }

  /** Wire Saw voice: level 0..1 (0 = silent), pitch 0..1 (wire load / overdrive). */
  sawVoice(level: number, pitch: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    if (!this.saw) {
      if (level <= 0.01) return;
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      const osc2 = ac.createOscillator();
      osc2.type = 'square';
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 2;
      const g = ac.createGain();
      g.gain.value = 0;
      osc.connect(bp);
      osc2.connect(bp);
      bp.connect(g).connect(dest);
      const src = ac.createBufferSource();
      src.buffer = noiseBuffer(ac);
      src.loop = true;
      const nb = ac.createBiquadFilter();
      nb.type = 'highpass';
      nb.frequency.value = 3000;
      const ng = ac.createGain();
      ng.gain.value = 0;
      src.connect(nb).connect(ng).connect(dest);
      osc.start();
      osc2.start();
      src.start();
      this.saw = { osc, osc2, g, bp, src, ng };
    }
    const s = this.saw;
    const t = ac.currentTime;
    const f = 90 + 160 * pitch;
    s.osc.frequency.setTargetAtTime(f, t, 0.08);
    s.osc2.frequency.setTargetAtTime(f * 1.51, t, 0.08);
    s.bp.frequency.setTargetAtTime(600 + 1400 * pitch, t, 0.08);
    s.g.gain.setTargetAtTime(0.09 * level, t, 0.1);
    s.ng.gain.setTargetAtTime(0.07 * level * pitch, t, 0.1);
  }

  stopSaw(): void {
    const s = this.saw;
    if (!s) return;
    this.saw = null;
    try {
      const t = s.g.context.currentTime;
      s.g.gain.setTargetAtTime(0, t, 0.05);
      s.ng.gain.setTargetAtTime(0, t, 0.05);
      s.osc.stop(t + 0.3);
      s.osc2.stop(t + 0.3);
      s.src.stop(t + 0.3);
    } catch {
      /* gone */
    }
  }

  dispose(): void {
    this.stopSaw();
  }
}
