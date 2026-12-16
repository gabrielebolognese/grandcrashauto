import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { WCFG } from './config';

/**
 * Weapon sounds: a tiny procedural synth (noise bursts, thumps, whooshes, lock tones) on the game's AudioContext,
 * positional by distance + stereo pan from the camera. TODO(F11): the audio lane can take over from the
 * weaponFired / weaponHit / lockTone events and set CONFIG.features.weapons.sound = false.
 */

type ShotKind = 'mg' | 'minigun' | 'cannon' | 'rocket' | 'launcher' | 'thump' | 'beam' | 'none';

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class WeaponSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private lastImpact = 0;
  private toneOsc: OscillatorNode | null = null;
  private toneGain: GainNode | null = null;
  private toneState: 'none' | 'seek' | 'lock' = 'none';
  private beamNodes: { src: AudioBufferSourceNode; g: GainNode; f: BiquadFilterNode } | null = null;

  constructor(private ctx: GameContext) {}

  /** The game's AudioContext once unlocked (shared), else null. */
  private ready(): boolean {
    if (!WCFG.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.6);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.toneOsc = null;
      this.beamNodes = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * WCFG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Distance gain + pan for a world position. */
  private place(pos: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private chain(gain: number, pan: number, t: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 28) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = 0;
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
    }, (dur + 0.1) * 1000 + (t - ac.currentTime) * 1000);
    void gain;
    return g;
  }

  private burst(dest: AudioNode, t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number, attack: number): void {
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
    src.start(t, Math.random() * 0.3, dur + 0.05);
  }

  private thump(dest: AudioNode, t: number, dur: number, f0: number, f1: number, peak: number, type: OscillatorType = 'sine'): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  shot(kind: ShotKind | undefined, pos: THREE.Vector3, power = 1): void {
    if (!kind || kind === 'none' || kind === 'beam' || !this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.002;
    const { gain, pan } = this.place(pos, kind === 'rocket' ? 40 : 25);
    const g = this.chain(gain, pan, t, 1);
    if (!g) return;
    g.gain.value = gain * power;
    switch (kind) {
      case 'mg':
        this.burst(g, t, 0.11, 'bandpass', 2400, 700, 0.9, 0.9, 0.002);
        this.thump(g, t, 0.09, 150, 55, 0.7);
        break;
      case 'minigun':
        this.burst(g, t, 0.05, 'bandpass', 3000, 1200, 1.1, 0.5, 0.001);
        this.thump(g, t, 0.05, 180, 80, 0.35);
        break;
      case 'cannon':
        this.burst(g, t, 0.09, 'bandpass', 1500, 500, 0.8, 0.9, 0.002);
        this.thump(g, t, 0.12, 110, 40, 0.9);
        break;
      case 'rocket':
        this.thump(g, t, 0.18, 90, 35, 0.9);
        this.burst(g, t, 0.06, 'highpass', 3000, 2000, 0.7, 0.6, 0.002);
        this.burst(g, t + 0.01, 0.9, 'bandpass', 600, 2600, 0.6, 0.55, 0.05);
        break;
      case 'launcher':
        this.thump(g, t, 0.14, 95, 45, 0.8, 'triangle');
        this.burst(g, t, 0.05, 'bandpass', 1800, 900, 2, 0.4, 0.002);
        break;
      case 'thump':
        this.thump(g, t, 0.16, 170, 55, 0.9);
        this.burst(g, t, 0.04, 'bandpass', 900, 400, 1.2, 0.5, 0.002);
        break;
    }
  }

  /** Bullet impact tick (metal ping / dull thud), at most ~30 a second. */
  impact(pos: THREE.Vector3, metal: boolean): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (ac.currentTime - this.lastImpact < 0.033) return;
    this.lastImpact = ac.currentTime;
    const { gain, pan } = this.place(pos, 12);
    if (gain < 0.03) return;
    const t = ac.currentTime + 0.002;
    const g = this.chain(gain, pan, t, 0.2);
    if (!g) return;
    g.gain.value = gain * 0.55;
    if (metal) {
      this.thump(g, t, 0.07, 2600 + Math.random() * 1800, 1800, 0.35, 'triangle');
      this.burst(g, t, 0.03, 'highpass', 4000, 3000, 0.7, 0.3, 0.001);
    } else this.burst(g, t, 0.06, 'lowpass', 900, 300, 0.7, 0.6, 0.002);
  }

  /** UI clicks: switching, empty, overheat. */
  click(kind: 'switch' | 'empty' | 'reload' | 'overheat'): void {
    this.ctx.events.emit('weaponClick', { kind }); // T8 hook (F11): F11 voices the clicks through the mixer (sound=false)
    if (!this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.002;
    const g = this.chain(1, 0, t, 0.4);
    if (!g) return;
    g.gain.value = 0.35;
    if (kind === 'switch') {
      this.thump(g, t, 0.05, 1400, 900, 0.4, 'square');
      this.thump(g, t + 0.06, 0.06, 900, 600, 0.35, 'square');
    } else if (kind === 'reload') {
      this.burst(g, t, 0.05, 'bandpass', 2000, 1500, 3, 0.5, 0.002);
      this.burst(g, t + 0.12, 0.06, 'bandpass', 1300, 900, 3, 0.6, 0.002);
    } else if (kind === 'overheat') this.burst(g, t, 0.35, 'highpass', 5000, 2500, 0.5, 0.35, 0.02);
    else this.thump(g, t, 0.04, 700, 600, 0.3, 'square');
  }

  private toneLevel = -1;

  /** Lock-on tone: seek = beeps that speed up as the lock fills (progress 0..1, X02), lock = steady high tone. */
  tone(state: 'none' | 'seek' | 'lock', progress = 0): void {
    const lvl = state === 'seek' ? Math.min(3, Math.floor(Math.max(0, progress) * 4)) : -1;
    if (state === this.toneState && lvl === this.toneLevel) return;
    this.toneState = state;
    this.toneLevel = lvl;
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.toneOsc) {
      this.toneOsc = ac.createOscillator();
      this.toneOsc.type = 'square';
      this.toneGain = ac.createGain();
      this.toneGain.gain.value = 0;
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 2400;
      this.toneOsc.connect(f);
      f.connect(this.toneGain);
      this.toneGain.connect(this.out!);
      this.toneOsc.start();
    }
    const t = ac.currentTime;
    const g = this.toneGain!.gain;
    g.cancelScheduledValues(t);
    this.toneOsc.frequency.setValueAtTime(state === 'lock' ? 1320 : 880, t);
    if (state === 'lock') g.setTargetAtTime(0.09, t, 0.01);
    else if (state === 'seek') {
      // 0.22 s between beeps at the start → 0.08 s just before the lock (the box is nearly full)
      const gap = [0.22, 0.16, 0.11, 0.08][Math.max(0, lvl)];
      const on = Math.min(0.09, gap * 0.45);
      this.toneOsc.frequency.setValueAtTime(880 + lvl * 70, t);
      g.setValueAtTime(0, t);
      for (let k = 0; k < 40; k++) {
        g.setValueAtTime(0.07, t + k * gap);
        g.setValueAtTime(0, t + k * gap + on);
      }
    } else g.setTargetAtTime(0, t, 0.02);
  }

  /** Continuous beam hum (Slice C); level 0 = off. */
  beam(level: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.beamNodes && level > 0) {
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 900;
      f.Q.value = 6;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(f);
      f.connect(g);
      g.connect(this.out!);
      src.start();
      this.beamNodes = { src, g, f };
    }
    if (this.beamNodes) {
      const t = ac.currentTime;
      this.beamNodes.g.gain.setTargetAtTime(level * 0.5, t, 0.04);
      this.beamNodes.f.frequency.setTargetAtTime(700 + level * 900, t, 0.05);
    }
  }

  dispose(): void {
    try {
      this.toneOsc?.stop();
      this.beamNodes?.src.stop();
      this.out?.disconnect();
    } catch {
      /* ignore */
    }
  }
}
