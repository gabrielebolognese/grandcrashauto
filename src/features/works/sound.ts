import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T5-N06 · works sounds: a tiny procedural synth on the game's AudioContext (like the parking / ports synths;
 * TODO(F11): the audio lane may take these over): the tendon snap (a rifle-shot crack + a ringing steel ping + a low
 * thump), the girder seating (a deep thud), the Launcher's groan as it goes over (bending steel).
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class WorksSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  volume = 0.9;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * this.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(p: THREE.Vector3, ref: number): { gain: number; pan: number; delay: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(p).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    // sound travels: far cracks arrive late (≤ 1.5 s)
    return { gain: ref / (ref + dist), pan, delay: Math.min(1.5, dist / 343) };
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
    }, (dur + 1.9) * 1000);
    return g;
  }

  private noiseSrc(rate = 1): AudioBufferSourceNode {
    const s = this.ac!.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.playbackRate.value = rate;
    return s;
  }

  /** A post-tensioning tendon snapping: crack + ping + thump. */
  crack(p: THREE.Vector3, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan, delay } = this.place(p, 160);
    const dur = 1.3;
    const g = this.voice(gain * k, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + delay;
    const n = this.noiseSrc(1.6);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1800;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0, t);
    ng.gain.linearRampToValueAtTime(1, t + 0.003);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    n.connect(hp).connect(ng).connect(g);
    for (const [f, a] of [[2350 + Math.random() * 300, 0.25], [3710 + Math.random() * 400, 0.14]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(f, t);
      o.frequency.exponentialRampToValueAtTime(f * 0.82, t + 1.1);
      const og = ac.createGain();
      og.gain.setValueAtTime(a, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
      o.connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
    const b = ac.createOscillator();
    b.type = 'sine';
    b.frequency.setValueAtTime(110, t);
    b.frequency.exponentialRampToValueAtTime(38, t + 0.35);
    const bg = ac.createGain();
    bg.gain.setValueAtTime(0.9, t);
    bg.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    b.connect(bg).connect(g);
    g.gain.setValueAtTime(1, t);
    n.start(t, Math.random());
    n.stop(t + 0.2);
    b.start(t);
    b.stop(t + 0.5);
  }

  /** A 900 t girder seated on its caps (or a deep impact): k 0..2. */
  thud(p: THREE.Vector3, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan, delay } = this.place(p, 220);
    const dur = 1.6;
    const g = this.voice(gain * Math.min(1.5, k), pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + delay;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(64, t);
    o.frequency.exponentialRampToValueAtTime(28, t + 1.2);
    const og = ac.createGain();
    og.gain.setValueAtTime(1, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1.4);
    o.connect(og).connect(g);
    const n = this.noiseSrc(0.4);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(120, t + 0.8);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.7, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 1.0);
    n.connect(lp).connect(ng).connect(g);
    g.gain.setValueAtTime(1, t);
    o.start(t);
    o.stop(t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
  }

  /** Bending steel: the Launcher going over (≈ 3 s). */
  groan(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan, delay } = this.place(p, 260);
    const dur = 3.2;
    const g = this.voice(gain, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + delay;
    for (const [f0, f1, a] of [[92, 31, 0.5], [141, 47, 0.3], [233, 70, 0.16]] as [number, number, number][]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.linearRampToValueAtTime(f0 * 1.06, t + 0.7);
      o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 520;
      lp.Q.value = 6;
      const og = ac.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(a, t + 0.4);
      og.gain.setValueAtTime(a, t + dur - 0.8);
      og.gain.linearRampToValueAtTime(0, t + dur);
      o.connect(lp).connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
    g.gain.setValueAtTime(1, t);
  }
}
