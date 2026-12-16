import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';

const _d = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * SH04-b · flight-deck sounds on the game's AudioContext (no assets), distance-attenuated, panned and delayed by the
 * distance (343 m/s) like SinkSound:
 *  - hookup: the hold-back bar clanks in + a steam hiss from the catapult track,
 *  - stroke: the shuttle's 2.5 s roar (steam + rising rush) ending in the water-brake THUMP,
 *  - trap: the arresting wire: a slam, the cable's falling whine as it pays out, tyre chirps,
 *  - cookoff: a crackling fuel fire flare-up (the blast itself is fx / F11's).
 */
export class DeckSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private white: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.white = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    this.out!.gain.value = lvl;
    return lvl > 0.001 && this.voices < 8;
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
    if (g < 0.03) return null;
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.6 : 0;
    return { g, pan, t: this.ac!.currentTime + 0.02 + Math.min(3, dist / 343) };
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

  /** noise burst through a filter with an attack / hold / release envelope */
  private hiss(out: AudioNode, t: number, dur: number, gain: number, type: BiquadFilterType, f0: number, f1: number, q = 0.8): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise();
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    f.Q.value = q;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + Math.min(0.08, dur * 0.2));
    g.gain.setValueAtTime(gain, t + dur * 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(out);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.05);
  }

  /** a low decaying sine knock (steel on steel / the water brake) */
  private thump(out: AudioNode, t: number, f0: number, dur: number, gain: number): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f0 * 0.45, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(out);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  hookup(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const P = this.place(pos, 220);
    if (!P) return;
    const out = this.chain(P.pan);
    this.thump(out, P.t, 140, 0.25, 0.5 * P.g);
    this.thump(out, P.t + 0.09, 220, 0.12, 0.25 * P.g);
    this.hiss(out, P.t + 0.15, 1.3, 0.22 * P.g, 'highpass', 3500, 2200);
    this.track(1.6);
  }

  stroke(pos: THREE.Vector3, seconds: number): void {
    if (!this.ready()) return;
    const P = this.place(pos, 400);
    if (!P) return;
    const out = this.chain(P.pan);
    const t = P.t;
    // the steam release, the rush rising with the shuttle's speed, the water-brake thump at the end
    this.thump(out, t, 90, 0.4, 0.7 * P.g);
    this.hiss(out, t, seconds, 0.45 * P.g, 'bandpass', 260, 2400, 0.7);
    this.hiss(out, t, seconds + 0.8, 0.3 * P.g, 'highpass', 2500, 5000);
    this.thump(out, t + seconds, 52, 1.1, 0.95 * P.g);
    this.hiss(out, t + seconds, 1.6, 0.4 * P.g, 'lowpass', 900, 160);
    this.track(seconds + 1.8);
  }

  trap(pos: THREE.Vector3, k: number): void {
    if (!this.ready()) return;
    const P = this.place(pos, 260);
    if (!P) return;
    const ac = this.ac!;
    const out = this.chain(P.pan);
    const t = P.t;
    this.thump(out, t, 75, 0.7, 0.9 * P.g);
    this.hiss(out, t, 0.35, 0.5 * P.g, 'bandpass', 1600, 900, 1.4); // tyre chirp
    // the cable paying out: a metallic whine falling as the jet slows
    const dur = 2.4;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 6;
    bp.frequency.setValueAtTime(1400, t);
    bp.frequency.exponentialRampToValueAtTime(260, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.32 * P.g * (0.6 + 0.4 * k), t + 0.1);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    bp.connect(g);
    g.connect(out);
    for (const m of [1, 1.5, 2.02]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(700 * m, t);
      o.frequency.exponentialRampToValueAtTime(140 * m, t + dur);
      o.connect(bp);
      o.start(t);
      o.stop(t + dur + 0.05);
    }
    this.hiss(out, t + 0.05, dur, 0.18 * P.g, 'highpass', 4000, 2000);
    this.track(dur + 0.4);
  }

  /** A tower going over: the crack, a long steel groan falling, the rumble of it coming down (k 0..1 = height). */
  topple(pos: THREE.Vector3, k: number): void {
    if (!this.ready()) return;
    const P = this.place(pos, 1500);
    if (!P) return;
    const ac = this.ac!;
    const out = this.chain(P.pan);
    const t = P.t;
    const dur = 3 + 4 * k;
    for (let i = 0; i < 5; i++) this.hiss(out, t + i * 0.07, 0.09, 0.5 * P.g, 'bandpass', 1800 - i * 200, 700, 1.6);
    this.thump(out, t, 48, 1.2, 0.8 * P.g);
    this.hiss(out, t + 0.3, dur, 0.55 * P.g, 'lowpass', 520, 70, 0.7);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 3;
    bp.frequency.setValueAtTime(220, t);
    bp.frequency.exponentialRampToValueAtTime(60, t + dur * 0.7);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.4 * P.g, t + 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.7);
    bp.connect(g);
    g.connect(out);
    for (const m of [1, 1.02, 1.5]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(70 * m, t);
      o.frequency.exponentialRampToValueAtTime(34 * m, t + dur * 0.7);
      o.connect(bp);
      o.start(t);
      o.stop(t + dur * 0.7 + 0.05);
    }
    this.thump(out, t + dur * 0.55, 38, 2, 0.9 * P.g);
    this.track(dur + 0.5);
  }

  cookoff(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const P = this.place(pos, 500);
    if (!P) return;
    const out = this.chain(P.pan);
    // fuel whoosh + ordnance crackle
    this.hiss(out, P.t, 1.8, 0.5 * P.g, 'lowpass', 1800, 200);
    for (let i = 0; i < 7; i++) this.hiss(out, P.t + 0.25 + i * (0.08 + Math.random() * 0.15), 0.06, 0.35 * P.g, 'bandpass', 2500 + Math.random() * 2000, 1500, 2);
    this.track(2);
  }
}
