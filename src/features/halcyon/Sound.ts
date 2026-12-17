import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const _d = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * T7-N02 · Halcyon sounds on the game's AudioContext (generated, no assets), distance-attenuated, panned and delayed
 * (343 m/s):
 *  - drone: twelve fans = two detuned saw pairs through a low-pass + a rushing noise bed, beating slower as pods die
 *    (one continuous voice for the nearest real Halcyon, updated at 10 Hz),
 *  - whine: a pod's fans spooling down (falling sine glide), tear: the strut letting go (metal shriek + thud),
 *  - groan: the long hull groan before it breaks, horn: a three-note fog-horn chord, trap / hook / stroke: deck work.
 */
export class HalcyonSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private white: AudioBuffer | null = null;
  private voices = 0;
  private drone: { o: OscillatorNode[]; g: GainNode; f: BiquadFilterNode; n: AudioBufferSourceNode; ng: GainNode; p: StereoPannerNode } | null = null;
  private level = 1;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.white = null;
      this.drone = null;
    }
    const s = this.ctx.settings.values;
    this.level = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    this.out!.gain.value = this.level;
    return this.level > 0.001;
  }

  private noise(): AudioBuffer {
    const ac = this.ac!;
    if (!this.white) {
      const n = ac.sampleRate * 2;
      this.white = ac.createBuffer(1, n, ac.sampleRate);
      const d = this.white.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    return this.white;
  }

  private place(pos: THREE.Vector3, ref: number): { g: number; pan: number; t: number } | null {
    const cam = this.ctx.engine.camera;
    const d = _d.copy(pos).sub(cam.position);
    const dist = d.length();
    const g = Math.min(1, ref / (ref + dist));
    if (g < 0.02) return null;
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.6 : 0;
    return { g, pan, t: this.ac!.currentTime + 0.02 + Math.min(4, dist / 343) };
  }

  private chain(pan: number): AudioNode {
    const p = this.ac!.createStereoPanner();
    p.pan.value = pan;
    p.connect(this.out!);
    return p;
  }

  private track(dur: number): void {
    this.voices++;
    setTimeout(() => this.voices--, (dur + 0.4) * 1000);
  }

  private hiss(out: AudioNode, t: number, dur: number, gain: number, type: BiquadFilterType, f0: number, f1: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise();
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + Math.min(0.08, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(out);
    src.start(t, Math.random());
    src.stop(t + dur + 0.05);
  }

  private tone(out: AudioNode, t: number, dur: number, gain: number, type: OscillatorType, f0: number, f1: number, attack = 0.05): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  /** The continuous fan drone of the nearest real Halcyon (null = silent). spool 0..6 summed over the pods. */
  updateDrone(pos: THREE.Vector3 | null, spool: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.drone) {
      if (!pos) return;
      const g = ac.createGain();
      g.gain.value = 0;
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 420;
      const p = ac.createStereoPanner();
      g.connect(f).connect(p).connect(this.out!);
      const o: OscillatorNode[] = [];
      for (const hz of [41, 41.7, 82.5, 83.9]) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = hz;
        osc.connect(g);
        osc.start();
        o.push(osc);
      }
      const n = ac.createBufferSource();
      n.buffer = this.noise();
      n.loop = true;
      const nf = ac.createBiquadFilter();
      nf.type = 'bandpass';
      nf.frequency.value = 700;
      nf.Q.value = 0.6;
      const ng = ac.createGain();
      ng.gain.value = 0;
      n.connect(nf).connect(ng).connect(p);
      n.start();
      this.drone = { o, g, f, n, ng, p };
    }
    const D = this.drone;
    const t = ac.currentTime;
    if (!pos || spool <= 0.01) {
      D.g.gain.setTargetAtTime(0, t, 0.4);
      D.ng.gain.setTargetAtTime(0, t, 0.4);
      return;
    }
    const pl = this.place(pos, 900);
    const k = pl ? pl.g : 0;
    const s = spool / 6;
    D.g.gain.setTargetAtTime(0.09 * k * s, t, 0.25);
    D.ng.gain.setTargetAtTime(0.06 * k * s, t, 0.25);
    D.p.pan.setTargetAtTime(pl ? pl.pan : 0, t, 0.2);
    // fewer fans = a slower beat, lower pitch
    const base = 34 + 9 * s;
    D.o[0].frequency.setTargetAtTime(base, t, 0.5);
    D.o[1].frequency.setTargetAtTime(base + 0.3 + 0.6 * s, t, 0.5);
    D.o[2].frequency.setTargetAtTime(base * 2.01, t, 0.5);
    D.o[3].frequency.setTargetAtTime(base * 2.01 + 1.4 * s, t, 0.5);
    D.f.frequency.setTargetAtTime(260 + 260 * s, t, 0.4);
  }

  whine(pos: THREE.Vector3): void {
    if (!this.ready() || this.voices > 8) return;
    const pl = this.place(pos, 1200);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.tone(out, pl.t, 3.2, 0.16 * pl.g, 'sawtooth', 620, 70, 0.02);
    this.tone(out, pl.t, 3.4, 0.12 * pl.g, 'sine', 1240, 120, 0.02);
    this.track(3.5);
  }

  tear(pos: THREE.Vector3): void {
    if (!this.ready() || this.voices > 8) return;
    const pl = this.place(pos, 1500);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.hiss(out, pl.t, 1.4, 0.5 * pl.g, 'bandpass', 2400, 600);
    this.tone(out, pl.t, 1.8, 0.3 * pl.g, 'square', 180, 40, 0.01);
    this.tone(out, pl.t + 0.05, 1.2, 0.5 * pl.g, 'sine', 70, 30, 0.01);
    this.track(1.9);
  }

  /** The hull groans (k = 0.5 a creak … 1 the long one before the split). */
  groan(pos: THREE.Vector3, k: number): void {
    if (!this.ready() || this.voices > 8) return;
    const pl = this.place(pos, 2500);
    if (!pl) return;
    const out = this.chain(pl.pan);
    const dur = 2 + 3 * k;
    this.tone(out, pl.t, dur, 0.3 * pl.g * k, 'sawtooth', 95, 38, 0.6);
    this.tone(out, pl.t + 0.4, dur * 0.8, 0.2 * pl.g * k, 'sawtooth', 61, 27, 0.8);
    this.hiss(out, pl.t, dur, 0.2 * pl.g * k, 'lowpass', 300, 80);
    this.track(dur);
  }

  /** The fog-horn chord: three low saws in a fifth + octave, 2.8 s. */
  horn(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const pl = this.place(pos, 4000);
    if (!pl) return;
    const out = this.chain(pl.pan);
    const f = this.ac!.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 900;
    f.connect(out);
    for (const hz of [87.3, 110, 130.8, 174.6]) {
      const o = this.ac!.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(hz * 0.97, pl.t);
      o.frequency.linearRampToValueAtTime(hz, pl.t + 0.35);
      const g = this.ac!.createGain();
      g.gain.setValueAtTime(0.0001, pl.t);
      g.gain.exponentialRampToValueAtTime(0.09 * pl.g, pl.t + 0.25);
      g.gain.setValueAtTime(0.09 * pl.g, pl.t + 2.4);
      g.gain.exponentialRampToValueAtTime(0.0001, pl.t + 3.2);
      o.connect(g).connect(f);
      o.start(pl.t);
      o.stop(pl.t + 3.3);
    }
    this.track(3.3);
  }

  trap(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const pl = this.place(pos, 400);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.tone(out, pl.t, 0.4, 0.4 * pl.g, 'square', 140, 60, 0.005);
    this.tone(out, pl.t + 0.05, 2.2, 0.15 * pl.g, 'sawtooth', 900, 120, 0.02);
    this.hiss(out, pl.t, 1.6, 0.2 * pl.g, 'highpass', 3000, 1200);
    this.track(2.3);
  }

  hook(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const pl = this.place(pos, 400);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.tone(out, pl.t, 0.25, 0.35 * pl.g, 'square', 220, 90, 0.005);
    this.hiss(out, pl.t + 0.1, 1.5, 0.18 * pl.g, 'highpass', 4000, 2000);
    this.track(1.6);
  }

  stroke(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const pl = this.place(pos, 600);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.hiss(out, pl.t, 2.6, 0.35 * pl.g, 'bandpass', 500, 2400);
    this.tone(out, pl.t + 2.4, 0.6, 0.5 * pl.g, 'sine', 80, 35, 0.01);
    this.track(3);
  }

  flak(pos: THREE.Vector3): void {
    if (!this.ready() || this.voices > 10) return;
    const pl = this.place(pos, 500);
    if (!pl) return;
    const out = this.chain(pl.pan);
    this.tone(out, pl.t, 0.35, 0.25 * pl.g, 'sine', 120, 40, 0.004);
    this.hiss(out, pl.t, 0.3, 0.2 * pl.g, 'lowpass', 1800, 300);
    this.track(0.4);
  }

  dispose(): void {
    const D = this.drone;
    if (D) {
      try {
        for (const o of D.o) o.stop();
        D.n.stop();
        D.g.disconnect();
        D.ng.disconnect();
      } catch {
        /* closed */
      }
    }
    this.drone = null;
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
  }
}
