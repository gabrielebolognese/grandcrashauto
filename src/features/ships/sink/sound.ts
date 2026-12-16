import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';

const _d = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * SH03 · sinking sounds on the game's AudioContext (no assets). Every sound is distance-attenuated, panned and DELAYED
 * by the distance (343 m/s).
 *  - groan: a deep steel groan sweeping down (the hull girder working), creak: a short high stress squeal,
 *  - tear: the break: a long tearing roar + rivets popping,
 *  - boom: a muffled underwater blast (boilers), roar: air rushing out as a hull goes under.
 * SH03-b: F11 voices `shipGroan` / `shipBreak` / `shipSink` through the mixer (T7 hook in src/audio/Audio.ts: slow-mo
 * stretch, ducking, wavefront delay); while F11's cine layer runs (`ctx.audio.cineCreaks`), groan / tear / roar here
 * stay quiet (creaks and the boilers' boom are still ours).
 */
export class SinkSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  /** F11's cine layer is live: it plays the ship events (Audio.ts hook). */
  private get f11(): boolean {
    return !!this.ctx.audio.cineCreaks;
  }

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.noise = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    this.out!.gain.value = lvl;
    return lvl > 0.001 && this.voices < 10;
  }

  private buf(): AudioBuffer {
    const ac = this.ac!;
    if (!this.noise) {
      const n = ac.sampleRate * 2;
      this.noise = ac.createBuffer(1, n, ac.sampleRate);
      const d = this.noise.getChannelData(0);
      let b = 0;
      for (let i = 0; i < n; i++) {
        // brown-ish noise: rumble
        b = (b + (Math.random() * 2 - 1) * 0.08) * 0.985;
        d[i] = b * 3;
      }
    }
    return this.noise;
  }

  /** gain (distance), pan, start time (delayed by the distance) */
  private place(pos: THREE.Vector3, ref: number): { g: number; pan: number; t: number } | null {
    const cam = this.ctx.engine.camera;
    const d = _d.copy(pos).sub(cam.position);
    const dist = d.length();
    const g = Math.min(1, ref / (ref + dist));
    if (g < 0.02) return null;
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.6 : 0;
    return { g, pan, t: this.ac!.currentTime + 0.03 + Math.min(4, dist / 343) };
  }

  private chain(pan: number): AudioNode {
    const p = this.ac!.createStereoPanner();
    p.pan.value = pan;
    p.connect(this.out!);
    return p;
  }

  private track(dur: number): void {
    this.voices++;
    setTimeout(() => this.voices--, (dur + 0.5) * 1000);
  }

  /** The hull girder working: k 0..1 (louder, lower and longer as it nears the break). */
  groan(pos: THREE.Vector3, k: number): void {
    if (this.f11 || !this.ready()) return;
    const P = this.place(pos, 900);
    if (!P) return;
    const ac = this.ac!;
    const t = P.t;
    const dur = 2.2 + k * 2.5;
    const out = this.chain(P.pan);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(140 - 40 * k, t);
    bp.frequency.exponentialRampToValueAtTime(60, t + dur);
    bp.Q.value = 3.5;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.5 * P.g * (0.4 + 0.6 * k), t + 0.4);
    g.gain.setValueAtTime(0.45 * P.g * (0.4 + 0.6 * k), t + dur * 0.6);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    bp.connect(g);
    g.connect(out);
    const f0 = 58 + Math.random() * 14;
    for (const m of [1, 1.013, 1.51]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0 * m, t);
      o.frequency.exponentialRampToValueAtTime(f0 * m * 0.62, t + dur);
      // a slow wobble: steel bending, not an engine
      const lfo = ac.createOscillator();
      lfo.frequency.value = 0.7 + Math.random() * 1.3;
      const lg = ac.createGain();
      lg.gain.value = f0 * m * 0.04;
      lfo.connect(lg);
      lg.connect(o.frequency);
      o.connect(bp);
      o.start(t);
      lfo.start(t);
      o.stop(t + dur + 0.05);
      lfo.stop(t + dur + 0.05);
    }
    this.track(dur);
  }

  /** A short stress squeal / rivet ping (the hull creaking between the groans). */
  creak(pos: THREE.Vector3, k: number): void {
    if (!this.ready()) return;
    const P = this.place(pos, 500);
    if (!P) return;
    const ac = this.ac!;
    const t = P.t;
    const dur = 0.5 + Math.random() * 0.5;
    const out = this.chain(P.pan);
    const o = ac.createOscillator();
    o.type = 'triangle';
    const f = 380 + Math.random() * 500;
    o.frequency.setValueAtTime(f, t);
    o.frequency.linearRampToValueAtTime(f * (0.8 + Math.random() * 0.3), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.08 * P.g * (0.5 + k), t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g);
    g.connect(out);
    o.start(t);
    o.stop(t + dur + 0.05);
    this.track(dur);
  }

  /** The hull tearing in two: a long roar + popping rivets (k = size 0..1). */
  tear(pos: THREE.Vector3, k: number): void {
    if (this.f11 || !this.ready()) return;
    const P = this.place(pos, 1500);
    if (!P) return;
    const ac = this.ac!;
    const t = P.t;
    const dur = 4 + 3 * k;
    const out = this.chain(P.pan);
    const src = ac.createBufferSource();
    src.buffer = this.buf();
    src.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(140, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.9 * P.g, t + 0.12);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(lp);
    lp.connect(g);
    g.connect(out);
    src.start(t);
    src.stop(t + dur + 0.1);
    // a screaming metal shriek sliding down under the roar
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(240, t);
    o.frequency.exponentialRampToValueAtTime(38, t + dur * 0.8);
    const og = ac.createGain();
    og.gain.setValueAtTime(0, t);
    og.gain.linearRampToValueAtTime(0.22 * P.g, t + 0.2);
    og.gain.exponentialRampToValueAtTime(0.001, t + dur * 0.8);
    const obp = ac.createBiquadFilter();
    obp.type = 'bandpass';
    obp.frequency.value = 220;
    obp.Q.value = 1.5;
    o.connect(obp);
    obp.connect(og);
    og.connect(out);
    o.start(t);
    o.stop(t + dur);
    // rivets
    for (let i = 0; i < 9; i++) {
      const tt = t + 0.1 + Math.random() * dur * 0.6;
      const p = ac.createOscillator();
      p.type = 'square';
      p.frequency.value = 900 + Math.random() * 1600;
      const pg = ac.createGain();
      pg.gain.setValueAtTime(0.05 * P.g, tt);
      pg.gain.exponentialRampToValueAtTime(0.0005, tt + 0.08);
      p.connect(pg);
      pg.connect(out);
      p.start(tt);
      p.stop(tt + 0.1);
    }
    this.track(dur);
  }

  /** A muffled underwater blast (the boilers), k 0..1. */
  boom(pos: THREE.Vector3, k: number): void {
    if (!this.ready()) return;
    const P = this.place(pos, 2500);
    if (!P) return;
    const ac = this.ac!;
    const t = P.t;
    const dur = 3.5;
    const out = this.chain(P.pan);
    const src = ac.createBufferSource();
    src.buffer = this.buf();
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 180;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(1.0 * P.g * (0.5 + k * 0.5), t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(lp);
    lp.connect(g);
    g.connect(out);
    src.start(t);
    src.stop(t + dur);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(55, t);
    o.frequency.exponentialRampToValueAtTime(24, t + 1.5);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.7 * P.g, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
    o.connect(og);
    og.connect(out);
    o.start(t);
    o.stop(t + 1.9);
    this.track(dur);
  }

  /** Air roaring out of a hull going under (a long low rush), k 0..1. */
  roar(pos: THREE.Vector3, k: number): void {
    if (this.f11 || !this.ready()) return;
    const P = this.place(pos, 1200);
    if (!P) return;
    const ac = this.ac!;
    const t = P.t;
    const dur = 6 + 4 * k;
    const out = this.chain(P.pan);
    const src = ac.createBufferSource();
    src.buffer = this.buf();
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(320, t);
    bp.frequency.linearRampToValueAtTime(120, t + dur);
    bp.Q.value = 0.8;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.55 * P.g, t + 1.2);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(bp);
    bp.connect(g);
    g.connect(out);
    src.start(t);
    src.stop(t + dur + 0.1);
    this.track(dur);
  }
}
