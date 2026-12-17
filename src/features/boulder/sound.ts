import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const _d = new THREE.Vector3();
const _r = new THREE.Vector3();
const _pl = { g: 0, pan: 0, delay: 0 };

/**
 * Y03 · boulder sounds on the game's AudioContext (no assets): a continuous grinding rumble (looped brown noise →
 * low-pass, gain / cutoff follow the speed of the loudest boulder and its distance), thuds on landings (a sub drop +
 * a noise burst, delayed by the distance at 343 m/s) and a crunch for every building bowled over.
 */
export class BoulderSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private loop: AudioBufferSourceNode | null = null;
  private loopLp: BiquadFilterNode | null = null;
  private loopGain: GainNode | null = null;
  private loopPan: StereoPannerNode | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.stopLoop();
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.noise = null;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return true;
  }

  private buf(): AudioBuffer {
    const ac = this.ac!;
    if (!this.noise) {
      const n = ac.sampleRate * 3;
      this.noise = ac.createBuffer(1, n, ac.sampleRate);
      const d = this.noise.getChannelData(0);
      let b = 0;
      for (let i = 0; i < n; i++) {
        b = (b + (Math.random() * 2 - 1) * 0.09) * 0.982;
        // grinding: brown noise with sparse crackle
        d[i] = b * 3 + (Math.random() < 0.0015 ? (Math.random() * 2 - 1) * 0.6 : 0);
      }
    }
    return this.noise;
  }

  private place(pos: THREE.Vector3, ref: number): { g: number; pan: number; delay: number } {
    const cam = this.ctx.engine.camera;
    const d = _d.copy(pos).sub(cam.position);
    const dist = d.length();
    const g = Math.min(1, ref / (ref + dist));
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    _pl.g = g;
    _pl.pan = dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.6 : 0;
    _pl.delay = Math.min(4, dist / 343);
    return _pl;
  }

  /** Every frame: the rumble of the loudest moving boulder (pos LOCAL, null = none). */
  rumble(pos: THREE.Vector3 | null, speed: number, R: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!pos || speed < 0.3) {
      if (this.loopGain) this.loopGain.gain.setTargetAtTime(0, ac.currentTime, 0.4);
      return;
    }
    if (!this.loop) {
      const src = ac.createBufferSource();
      src.buffer = this.buf();
      src.loop = true;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 120;
      const g = ac.createGain();
      g.gain.value = 0;
      const p = ac.createStereoPanner();
      src.connect(lp).connect(g).connect(p).connect(this.out!);
      src.start();
      this.loop = src;
      this.loopLp = lp;
      this.loopGain = g;
      this.loopPan = p;
    }
    const pl = this.place(pos, R * 6);
    const k = Math.min(1, speed / 35);
    const t = ac.currentTime;
    this.loopGain!.gain.setTargetAtTime(pl.g * (0.25 + 1.1 * k), t, 0.25);
    this.loopLp!.frequency.setTargetAtTime(70 + 380 * k, t, 0.3);
    this.loop!.playbackRate.setTargetAtTime(0.6 + 0.6 * k, t, 0.3);
    this.loopPan!.pan.setTargetAtTime(pl.pan, t, 0.2);
  }

  /** A landing: k 0..1 (impact / drop), pos LOCAL. */
  thud(pos: THREE.Vector3, k: number, R: number): void {
    if (!this.ready() || this.voices > 6) return;
    const ac = this.ac!;
    const pl = this.place(pos, R * 10);
    if (pl.g < 0.02) return;
    const t0 = ac.currentTime + 0.02 + pl.delay;
    const dur = 1.4 + 1.6 * k;
    const p = ac.createStereoPanner();
    p.pan.value = pl.pan;
    p.connect(this.out!);
    // sub drop
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70, t0);
    o.frequency.exponentialRampToValueAtTime(24, t0 + dur * 0.8);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t0);
    og.gain.exponentialRampToValueAtTime(pl.g * (0.6 + 0.8 * k), t0 + 0.03);
    og.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(og).connect(p);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
    // crash of rock and earth
    const n = ac.createBufferSource();
    n.buffer = this.buf();
    n.playbackRate.value = 1.6;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1800, t0);
    lp.frequency.exponentialRampToValueAtTime(140, t0 + dur);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t0);
    ng.gain.exponentialRampToValueAtTime(pl.g * (0.5 + 0.7 * k), t0 + 0.02);
    ng.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    n.connect(lp).connect(ng).connect(p);
    n.start(t0, Math.random() * 2);
    n.stop(t0 + dur + 0.05);
    this.voices++;
    n.onended = () => {
      this.voices--;
      try {
        p.disconnect();
      } catch {
        /* gone */
      }
    };
  }

  /** A building bowled over (a short bright crunch on top of D02's own collapse). */
  crunch(pos: THREE.Vector3): void {
    if (!this.ready() || this.voices > 6) return;
    const ac = this.ac!;
    const pl = this.place(pos, 300);
    if (pl.g < 0.03) return;
    const t0 = ac.currentTime + 0.02 + pl.delay;
    const n = ac.createBufferSource();
    n.buffer = this.buf();
    n.playbackRate.value = 3.2;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 900;
    bp.Q.value = 0.7;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(pl.g * 0.8, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.7);
    const p = ac.createStereoPanner();
    p.pan.value = pl.pan;
    n.connect(bp).connect(g).connect(p).connect(this.out!);
    n.start(t0, Math.random() * 2);
    n.stop(t0 + 0.75);
    this.voices++;
    n.onended = () => {
      this.voices--;
      try {
        p.disconnect();
      } catch {
        /* gone */
      }
    };
  }

  private stopLoop(): void {
    try {
      this.loop?.stop();
      this.loop?.disconnect();
      this.loopLp?.disconnect();
      this.loopGain?.disconnect();
      this.loopPan?.disconnect();
    } catch {
      /* closed */
    }
    this.loop = null;
    this.loopLp = this.loopGain = null;
    this.loopPan = null;
  }

  dispose(): void {
    this.stopLoop();
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
    this.ac = null;
  }
}
