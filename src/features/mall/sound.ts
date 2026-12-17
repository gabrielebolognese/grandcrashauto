import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { MALL } from './config';

/**
 * T5-N05 · mall sounds: a tiny synth on the game's AudioContext (TODO(F11): the audio lane may take these over):
 * the lockdown siren (two-tone, low-passed when you are outside the building), bauble tinkles, structure crunches,
 * the shutter rumble, the escape whoosh, the door chime.
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class MallSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private siren: { o1: OscillatorNode; o2: OscillatorNode; g: GainNode; f: BiquadFilterNode } | null = null;
  private rumble: { src: AudioBufferSourceNode; g: GainNode } | null = null;
  private tinkT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!MALL.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.siren = null;
      this.rumble = null;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * MALL.volume;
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
    g.connect(p);
    p.connect(this.out!);
    setTimeout(() => {
      this.voices--;
      try {
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.2) * 1000);
    g.gain.value = 0;
    void gain;
    return g;
  }

  /** Glass bauble burst: a bright random-pitch ping (rate-limited). */
  tinkle(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (ac.currentTime - this.tinkT < 0.03) return;
    this.tinkT = ac.currentTime;
    const { gain, pan } = this.place(p, 25);
    const g = this.voice(gain, pan, 0.5);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.value = 2200 + Math.random() * 2600;
    o.connect(g);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35 * gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    o.start(t);
    o.stop(t + 0.45);
  }

  /** Concrete / steel crunch. */
  crunch(p: THREE.Vector3, k: number): void {
    if (!this.ready() || !this.noise) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(p, 120);
    const g = this.voice(gain, pan, 1.6);
    if (!g) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 500 + 900 * k;
    src.connect(f);
    f.connect(g);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9 * gain * (0.4 + k), t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    src.start(t);
    src.stop(t + 1.5);
  }

  /** Short airy whoosh (escape beat) / chime (doors). */
  chime(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(p, 30);
    const g = this.voice(gain, pan, 1.2);
    if (!g) return;
    const t = ac.currentTime;
    for (const [fq, dt] of [[880, 0], [1318, 0.18]] as const) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.value = fq;
      o.connect(g);
      o.start(t + dt);
      o.stop(t + dt + 0.9);
    }
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25 * gain, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.1);
  }

  /** The lockdown siren: level 0..1 (0 = off), inside = full band, outside = muffled. */
  setSiren(level: number, inside: boolean, t: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (level <= 0.001) {
      if (this.siren) {
        const s = this.siren;
        s.g.gain.setTargetAtTime(0, ac.currentTime, 0.15);
        setTimeout(() => {
          try {
            s.o1.stop();
            s.o2.stop();
            s.g.disconnect();
          } catch {
            /* gone */
          }
        }, 800);
        this.siren = null;
      }
      return;
    }
    if (!this.siren) {
      const o1 = ac.createOscillator(), o2 = ac.createOscillator();
      o1.type = 'square';
      o2.type = 'sawtooth';
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 2500;
      const g = ac.createGain();
      g.gain.value = 0;
      o1.connect(f);
      o2.connect(f);
      f.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      this.siren = { o1, o2, g, f };
    }
    const s = this.siren;
    const hi = Math.floor(t * 1.6) % 2 === 0;
    const fq = hi ? 960 : 720;
    s.o1.frequency.setTargetAtTime(fq, ac.currentTime, 0.02);
    s.o2.frequency.setTargetAtTime(fq * 1.005, ac.currentTime, 0.02);
    s.f.frequency.setTargetAtTime(inside ? 2600 : 520, ac.currentTime, 0.2);
    s.g.gain.setTargetAtTime(level * MALL.lockdown.sirenVolume * (inside ? 0.18 : 0.08), ac.currentTime, 0.1);
  }

  /** Rolling shutters: a low rumble while any is moving (level 0..1). */
  setRumble(level: number): void {
    if (!this.ready() || !this.noise) return;
    const ac = this.ac!;
    if (level <= 0.01) {
      if (this.rumble) {
        const r = this.rumble;
        r.g.gain.setTargetAtTime(0, ac.currentTime, 0.2);
        setTimeout(() => {
          try {
            r.src.stop();
            r.g.disconnect();
          } catch {
            /* gone */
          }
        }, 900);
        this.rumble = null;
      }
      return;
    }
    if (!this.rumble) {
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 180;
      f.Q.value = 0.8;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(f);
      f.connect(g);
      g.connect(this.out!);
      src.start();
      this.rumble = { src, g };
    }
    this.rumble.g.gain.setTargetAtTime(level * 0.35, ac.currentTime, 0.15);
  }

  dispose(): void {
    this.setSiren(0, false, 0);
    this.setRumble(0);
  }
}
