import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { AB } from './config';

/**
 * T7-N04 · generated sounds on the game's AudioContext: the pump / reactor hum of your boat (follows the throttle),
 * the sonar PING (a long glassy note with its echo), hull CREAKS past test depth, the CRUSH, tube launches, torpedo
 * screws, the far groan of a ship breaking, muffled booms, the Leviathan decoy's WHALE SONG, depth charges. Booms /
 * shots pass through a low-pass that closes to ~400 Hz while the camera is under the water.
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class AbyssSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private hum: { o1: OscillatorNode; o2: OscillatorNode; n: AudioBufferSourceNode; nf: BiquadFilterNode; g: GainNode } | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.hum = null;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.lp = a.createBiquadFilter();
      this.lp.type = 'lowpass';
      this.lp.frequency.value = 20000;
      this.lp.connect(this.out);
      const len = Math.floor(a.sampleRate * 2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * AB.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Every frame: the world muffle (Hz) for booms + the hum of your boat (0 = off). */
  frame(muffleHz: number, hum: number, pitch: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    this.lp!.frequency.setTargetAtTime(muffleHz, ac.currentTime, 0.05);
    if (hum > 0.001 && !this.hum) {
      const g = ac.createGain();
      g.gain.value = 0;
      g.connect(this.out!);
      const o1 = ac.createOscillator();
      o1.type = 'sawtooth';
      o1.frequency.value = 46;
      const f1 = ac.createBiquadFilter();
      f1.type = 'lowpass';
      f1.frequency.value = 180;
      o1.connect(f1).connect(g);
      const o2 = ac.createOscillator();
      o2.type = 'sine';
      o2.frequency.value = 92;
      const g2 = ac.createGain();
      g2.gain.value = 0.4;
      o2.connect(g2).connect(g);
      const n = ac.createBufferSource();
      n.buffer = this.noise;
      n.loop = true;
      const nf = ac.createBiquadFilter();
      nf.type = 'bandpass';
      nf.frequency.value = 300;
      nf.Q.value = 0.8;
      const ng = ac.createGain();
      ng.gain.value = 0.25;
      n.connect(nf).connect(ng).connect(g);
      o1.start();
      o2.start();
      n.start();
      this.hum = { o1, o2, n, nf, g };
    }
    const h = this.hum;
    if (!h) return;
    const t = ac.currentTime;
    h.g.gain.setTargetAtTime(hum * 0.22, t, 0.3);
    h.o1.frequency.setTargetAtTime(40 + 22 * pitch, t, 0.5);
    h.o2.frequency.setTargetAtTime(80 + 44 * pitch, t, 0.5);
    h.nf.frequency.setTargetAtTime(200 + 500 * pitch, t, 0.5);
    if (hum <= 0.001) this.stopHum();
  }

  private stopHum(): void {
    const h = this.hum;
    if (!h) return;
    this.hum = null;
    const ac = this.ac!;
    h.g.gain.setTargetAtTime(0, ac.currentTime, 0.2);
    window.setTimeout(() => {
      try {
        h.o1.stop();
        h.o2.stop();
        h.n.stop();
        h.g.disconnect();
      } catch {
        /* gone */
      }
    }, 900);
  }

  private place(pos: THREE.Vector3 | null, ref: number): { gain: number; pan: number; dist: number } {
    if (!pos) return { gain: 1, pan: 0, dist: 0 };
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan, dist };
  }

  private voice(gain: number, pan: number, dur: number, delay: number, muffled: boolean): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 18) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = gain;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p);
    p.connect(muffled ? this.lp! : this.out!);
    window.setTimeout(() => {
      this.voices--;
      try {
        g.disconnect();
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (delay + dur + 0.3) * 1000);
    return g;
  }

  private tone(g: GainNode, t: number, type: OscillatorType, f0: number, f1: number, dur: number, peak: number, attack = 0.01): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + dur);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(peak, t + attack);
    e.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(e);
    e.connect(g);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  private noiseBurst(g: GainNode, t: number, dur: number, f0: number, f1: number, q: number, peak: number, type: BiquadFilterType = 'lowpass'): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const bp = ac.createBiquadFilter();
    bp.type = type;
    bp.Q.value = q;
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(peak, t + 0.015);
    e.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp);
    bp.connect(e);
    e.connect(g);
    src.start(t, Math.random() * 0.5, dur + 0.05);
  }

  /** Active sonar: a long glassy note + its echo. */
  ping(): void {
    if (!this.ready()) return;
    const g = this.voice(0.55, 0, 4.5, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    this.tone(g, t, 'sine', 1480, 1440, 2.4, 0.6, 0.004);
    this.tone(g, t, 'sine', 2960, 2900, 1.2, 0.12, 0.004);
    this.tone(g, t + 1.6, 'sine', 1460, 1430, 2.2, 0.18, 0.02);
  }

  /** A contact answering a ping (small, distant). */
  echo(delay: number): void {
    if (!this.ready()) return;
    const g = this.voice(0.25, (Math.random() - 0.5) * 0.8, 1.5, delay, false);
    if (!g) return;
    this.tone(g, this.ac!.currentTime + delay, 'sine', 1500, 1480, 1.1, 0.2, 0.01);
  }

  /** Hull creak past test depth (k 0..1 = how deep beyond). */
  creak(k: number): void {
    if (!this.ready()) return;
    const g = this.voice(0.4 + 0.4 * k, (Math.random() - 0.5) * 0.6, 2, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    const f = 140 + Math.random() * 120;
    this.tone(g, t, 'sawtooth', f, f * (0.6 + Math.random() * 0.2), 1.2 + Math.random() * 0.6, 0.18, 0.25);
    this.noiseBurst(g, t, 0.9, 900, 200, 6, 0.3, 'bandpass');
  }

  /** The crush: a deep implosion thud + tearing metal. */
  crush(): void {
    if (!this.ready()) return;
    const g = this.voice(1, 0, 4, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    this.tone(g, t, 'sine', 60, 18, 2.5, 1, 0.005);
    this.noiseBurst(g, t, 3.2, 3000, 60, 0.8, 0.9);
    this.noiseBurst(g, t + 0.15, 1.6, 1800, 300, 5, 0.4, 'bandpass');
  }

  /** A tube fires: the compressed-air thump + the water ram. */
  launch(pos: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 300);
    const g = this.voice(Math.min(1, gain * 1.2), pan, 1.5, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    this.tone(g, t, 'sine', 90, 30, 0.5, 0.8, 0.005);
    this.noiseBurst(g, t, 1.1, 1200, 150, 1.2, 0.5);
  }

  /** An explosion heard (muffled when the camera is under water): `big` 0..1. */
  boom(pos: THREE.Vector3, big: number): void {
    if (!this.ready()) return;
    const { gain, pan, dist } = this.place(pos, 600 + 2400 * big);
    if (gain < 0.02) return;
    const delay = Math.min(6, dist / 1480); // under water sound runs at ~1.5 km/s
    const g = this.voice(Math.min(1, gain * 1.4), pan, 3.5, delay, true);
    if (!g) return;
    const t = this.ac!.currentTime + delay + 0.01;
    this.tone(g, t, 'sine', 55 + 20 * (1 - big), 16, 2.2, 1, 0.006);
    this.noiseBurst(g, t, 2.6, 900, 40, 0.8, 0.9);
  }

  /** A hull bending: a long metallic howl (the keel break). */
  howl(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan, dist } = this.place(pos, 2500);
    const delay = Math.min(4, dist / 1480);
    const g = this.voice(Math.min(1, gain * 1.6), pan, 5, delay, false);
    if (!g) return;
    const t = this.ac!.currentTime + delay + 0.01;
    this.tone(g, t, 'sawtooth', 220, 70, 4.2, 0.22, 0.4);
    this.tone(g, t + 0.3, 'triangle', 330, 110, 3.6, 0.16, 0.5);
    this.noiseBurst(g, t + 1.4, 2.2, 2400, 300, 3, 0.35, 'bandpass');
  }

  /** The Leviathan decoy: a whale song (a few long glides). */
  whale(pos: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 1500);
    const g = this.voice(Math.min(0.8, gain * 1.2), pan, 7, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    const base = 160 + Math.random() * 80;
    this.tone(g, t, 'sine', base, base * 2.4, 2.4, 0.4, 0.6);
    this.tone(g, t + 2.2, 'sine', base * 2.6, base * 0.9, 2.6, 0.35, 0.4);
    this.tone(g, t + 4.6, 'triangle', base * 1.2, base * 1.9, 2, 0.2, 0.5);
  }

  /** Torpedo / depth-charge splash entry, the sinking click of a charge. */
  plop(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 200);
    if (gain < 0.05) return;
    const g = this.voice(gain, pan, 0.8, 0, false);
    if (!g) return;
    const t = this.ac!.currentTime + 0.01;
    this.noiseBurst(g, t, 0.5, 2500, 300, 1, 0.6);
  }

  dispose(): void {
    this.stopHum();
    try {
      this.out?.disconnect();
      this.lp?.disconnect();
    } catch {
      /* gone */
    }
  }
}
