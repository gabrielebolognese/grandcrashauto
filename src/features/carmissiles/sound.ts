import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { WCFG } from '../weapons/config';

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * X02 sounds: a tiny synth on the game's AudioContext (the private `ctx.audio.ac` X01's weapon synth reads): the rack's
 * hydraulic whine + CLACK, the bunker buster's deep launch roar and its falling DIVE SCREAM. Launch whooshes and the
 * blasts are X01's / F01's. Follows X01's sound switch + volume (CONFIG.features.weapons). TODO(F11): the audio lane
 * may take these over.
 */
export class MissileSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!WCFG.sound) return false;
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
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * WCFG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(pos: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 12) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = gain;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p);
    p.connect(this.out!);
    window.setTimeout(() => {
      this.voices--;
      try {
        g.disconnect();
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.15) * 1000);
    return g;
  }

  private noiseBurst(dest: AudioNode, t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number, attack: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(dest);
    src.start(t, Math.random() * 0.4, dur + 0.05);
  }

  private tone(dest: AudioNode, t: number, dur: number, f0: number, f1: number, peak: number, type: OscillatorType, attack = 0.004): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  /** The rack unfolding: a rising hydraulic whine (call at the start). */
  unfold(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime + 0.002;
    const { gain, pan } = this.place(pos, 14);
    const g = this.voice(gain * 0.55, pan, 0.6);
    if (!g) return;
    this.tone(g, t, 0.45, 160, 420, 0.35, 'sawtooth', 0.06);
    this.noiseBurst(g, t, 0.45, 'bandpass', 900, 2200, 4, 0.25, 0.05);
  }

  /** Locked up: a heavy metal CLACK. */
  clack(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime + 0.002;
    const { gain, pan } = this.place(pos, 14);
    const g = this.voice(gain * 0.8, pan, 0.35);
    if (!g) return;
    this.noiseBurst(g, t, 0.07, 'bandpass', 2600, 1400, 3, 0.9, 0.001);
    this.tone(g, t, 0.12, 320, 120, 0.7, 'square');
    this.noiseBurst(g, t + 0.05, 0.12, 'bandpass', 1600, 700, 5, 0.45, 0.002);
  }

  /** The bunker buster leaves the rack: a deep roar under the launch whoosh. */
  busterLaunch(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime + 0.002;
    const { gain, pan } = this.place(pos, 60);
    const g = this.voice(gain, pan, 1.8);
    if (!g) return;
    this.tone(g, t, 0.5, 70, 32, 0.9, 'sine');
    this.noiseBurst(g, t, 1.6, 'lowpass', 1400, 300, 0.8, 0.8, 0.03);
    this.noiseBurst(g, t + 0.02, 1.2, 'bandpass', 500, 2400, 0.7, 0.45, 0.08);
  }

  /** The dive: a falling scream that grows as it comes down (at the aim point, 'dur' s long). */
  dive(at: THREE.Vector3, dur: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime + 0.002;
    const { gain, pan } = this.place(at, 220);
    const g = this.voice(Math.max(0.25, gain), pan, dur + 0.2);
    if (!g) return;
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(1900, t);
    o.frequency.exponentialRampToValueAtTime(420, t + dur);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.setValueAtTime(1800, t);
    f.frequency.exponentialRampToValueAtTime(600, t + dur);
    f.Q.value = 2;
    const gg = ac.createGain();
    gg.gain.setValueAtTime(0.0001, t);
    gg.gain.exponentialRampToValueAtTime(0.25, t + dur * 0.6);
    gg.gain.exponentialRampToValueAtTime(0.6, t + dur);
    gg.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
    o.connect(f);
    f.connect(gg);
    gg.connect(g);
    o.start(t);
    o.stop(t + dur + 0.08);
    this.noiseBurst(g, t, dur, 'highpass', 2500, 900, 0.7, 0.35, dur * 0.7);
  }
}
