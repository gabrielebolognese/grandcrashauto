import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * O03 · Egg sounds, synthesised on the game's AudioContext (sfx bus, duck-typed like Y04's UfoSound): the rubber
 * duck's squeak, the STRIKE crash (wood clatter + low thump), the UFO's rising power-up hum (3 s), domino clacks.
 * Distance gain from the camera (≈ 1 / (1 + d / 400)); one-shots only, no per-frame nodes.
 */
interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class EggSound {
  private noise: AudioBuffer | null = null;
  private hum: { g: GainNode; nodes: AudioScheduledSourceNode[] } | null = null;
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
    const len = Math.floor(ac.sampleRate * 1.2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let s = 12345;
    for (let i = 0; i < len; i++) {
      s = (s * 16807) % 2147483647;
      d[i] = (s / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private gainAt(at: THREE.Vector3): number {
    const c = this.ctx.engine.camera.position;
    const dx = at.x - c.x;
    const dy = at.y - c.y;
    const dz = at.z - c.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return 1 / (1 + d / 400);
  }

  play(kind: 'squeak' | 'strike' | 'hum' | 'humStop' | 'clack', at: THREE.Vector3, gain = 1, pitch = 1): void {
    if (kind === 'humStop') return this.stopHum();
    const o = this.out();
    if (!o) return;
    const v = gain * this.gainAt(at);
    if (v < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    if (kind === 'squeak') {
      // a rubber squeak: a nasal square wave bending up then down, through a band-pass
      const osc = ac.createOscillator();
      osc.type = 'square';
      const f = 520 * pitch;
      osc.frequency.setValueAtTime(f, t);
      osc.frequency.exponentialRampToValueAtTime(f * 1.9, t + 0.12);
      osc.frequency.exponentialRampToValueAtTime(f * 1.25, t + 0.42);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1400 * pitch;
      bp.Q.value = 2.5;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.5 * v, t + 0.03);
      g.gain.setValueAtTime(0.5 * v, t + 0.3);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      osc.connect(bp).connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + 0.55);
    } else if (kind === 'clack') {
      if (t - this.lastClack < 0.05) return;
      this.lastClack = t;
      this.knock(ac, dest, t, 900 * pitch, 0.06, 0.25 * v);
    } else if (kind === 'strike') {
      // the pin-deck crash: a dozen wooden knocks spread over 0.8 s on a low thump
      for (let i = 0; i < 14; i++) this.knock(ac, dest, t + Math.random() * 0.8, 180 + Math.random() * 380, 0.18, 0.5 * v);
      const sub = ac.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(70, t);
      sub.frequency.exponentialRampToValueAtTime(32, t + 0.9);
      const sg = ac.createGain();
      sg.gain.setValueAtTime(0.0001, t);
      sg.gain.exponentialRampToValueAtTime(0.8 * v, t + 0.02);
      sg.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
      sub.connect(sg).connect(dest);
      sub.start(t);
      sub.stop(t + 1.3);
    } else if (kind === 'hum') {
      // the UFO's power-up: detuned saws + a sub, pitch and filter rising for `pitch` × 3 s
      this.stopHum();
      const dur = 3 * pitch;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 6;
      lp.frequency.setValueAtTime(120, t);
      lp.frequency.exponentialRampToValueAtTime(3200, t + dur);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.35 * v, t + dur * 0.8);
      g.gain.setValueAtTime(0.35 * v, t + dur);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.15);
      lp.connect(g).connect(dest);
      const nodes: AudioScheduledSourceNode[] = [];
      for (const [f, det] of [[55, -9], [55, 8], [82.5, 0], [110, 4]] as [number, number][]) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.detune.value = det;
        osc.frequency.setValueAtTime(f, t);
        osc.frequency.exponentialRampToValueAtTime(f * 4, t + dur);
        osc.connect(lp);
        osc.start(t);
        osc.stop(t + dur + 0.2);
        nodes.push(osc);
      }
      // a strobing tremolo that speeds up
      const lfo = ac.createOscillator();
      lfo.frequency.setValueAtTime(3, t);
      lfo.frequency.exponentialRampToValueAtTime(28, t + dur);
      const lg = ac.createGain();
      lg.gain.value = 0.15 * v;
      lfo.connect(lg).connect(g.gain);
      lfo.start(t);
      lfo.stop(t + dur + 0.2);
      nodes.push(lfo);
      this.hum = { g, nodes };
    }
  }

  private knock(ac: AudioContext, dest: AudioNode, t: number, f: number, len: number, v: number): void {
    const n = ac.createBufferSource();
    n.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f;
    bp.Q.value = 6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(v, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    n.connect(bp).connect(g).connect(dest);
    n.start(t, Math.random() * 0.8);
    n.stop(t + len + 0.02);
  }

  private stopHum(): void {
    const h = this.hum;
    if (!h) return;
    this.hum = null;
    for (const n of h.nodes) {
      try {
        n.stop();
      } catch {
        /* already stopped */
      }
    }
  }

  dispose(): void {
    this.stopHum();
  }
}
