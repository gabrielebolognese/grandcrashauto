import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T5-N12 · Zenith sounds: a tiny procedural synth on the game's AudioContext (parking / ports style). Cable snap
 * (a twanging glide + a crack), crunch (filtered noise, size = how low and long), the tower groan (detuned low
 * sines that bend), the elevator ding. Voices capped, distance-scaled, panned to the camera.
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class ZenSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.9;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(p: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(p).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 12 || gain < 0.004) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = 0;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p).connect(this.out!);
    setTimeout(() => {
      this.voices--;
      try {
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.3) * 1000);
    return g;
  }

  /** A damper cable lets go: crack + a long falling twang. */
  snap(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 400);
    const dur = 2.4;
    const g = this.voice(gain * 0.8, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(420, t);
    o.frequency.exponentialRampToValueAtTime(60, t + dur);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(3000, t);
    lp.frequency.exponentialRampToValueAtTime(300, t + dur);
    o.connect(lp).connect(g);
    const n = ac.createBufferSource();
    n.buffer = this.noise;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.9, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    n.connect(ng).connect(g);
    g.gain.setValueAtTime(0.6, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.start(t);
    o.stop(t + dur);
    n.start(t);
    n.stop(t + 0.15);
  }

  /** Concrete / glass crunch; size 0..1 (bigger = lower, longer); glass = brighter. */
  crunch(p: THREE.Vector3, size: number, glass = false): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 300 + size * 1500);
    const dur = 0.5 + size * 2.5;
    const g = this.voice(gain * (0.5 + size * 0.5), pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const n = ac.createBufferSource();
    n.buffer = this.noise;
    n.loop = true;
    n.playbackRate.value = glass ? 1.4 : 0.5 + (1 - size) * 0.4;
    const f = ac.createBiquadFilter();
    f.type = glass ? 'highpass' : 'lowpass';
    f.frequency.value = glass ? 2400 : 220 + (1 - size) * 900;
    n.connect(f).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.9, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    n.start(t);
    n.stop(t + dur);
    if (!glass && size > 0.4) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(55, t);
      o.frequency.exponentialRampToValueAtTime(28, t + dur);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.8, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
  }

  /** The tower groans (sway, a hinge, a joint): detuned low sines bending down. */
  groan(p: THREE.Vector3, dur: number, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 1500);
    const g = this.voice(gain * 0.7 * k, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    for (const [f0, f1] of [[72, 48], [75.5, 51], [146, 92]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.linearRampToValueAtTime(f0 * 1.06, t + dur * 0.3);
      o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      o.connect(g);
      o.start(t);
      o.stop(t + dur);
    }
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.35, t + dur * 0.25);
    g.gain.linearRampToValueAtTime(0.25, t + dur * 0.7);
    g.gain.linearRampToValueAtTime(0, t + dur);
  }

  /** Elevator arrival. */
  ding(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 30);
    const g = this.voice(gain * 0.5, pan, 1.8);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    for (const [f, at] of [[1318, 0], [988, 0.32]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const og = ac.createGain();
      og.gain.setValueAtTime(0, t + at);
      og.gain.linearRampToValueAtTime(0.5, t + at + 0.01);
      og.gain.exponentialRampToValueAtTime(0.001, t + at + 1.4);
      o.connect(og).connect(g);
      o.start(t + at);
      o.stop(t + at + 1.5);
    }
    g.gain.value = 1;
  }
}
