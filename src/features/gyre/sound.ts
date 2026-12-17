import type { GameContext } from '../../game/contracts';

/**
 * T7-N06 · the gunship's synth on the game's AudioContext: a turboprop drone (four props beating, a slow doppler
 * wobble from the orbit) while you sit at the sensor, the 25 mm buzz-saw (a noise bed gated while it fires), the 40 mm
 * thump, the 105 mm crack + body. Impacts arrive through F01 blasts (their own boom, distance-delayed).
 */
export class GyreSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private drone: { a: OscillatorNode; b: OscillatorNode; g: GainNode; f: BiquadFilterNode } | null = null;
  private buzz: { src: AudioBufferSourceNode; g: GainNode } | null = null;
  private buzzT = 0;
  private t = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.0);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.drone = null;
      this.buzz = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.5;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Every frame: on = the drone plays (sensor / wing views), firing = the gatling bed is open. */
  update(realDt: number, on: boolean, gatling: boolean): void {
    if (!this.ready()) return;
    const a = this.ac!;
    this.t += realDt;
    if (on && !this.drone) {
      const g = a.createGain();
      g.gain.value = 0;
      const f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 420;
      const o1 = a.createOscillator(), o2 = a.createOscillator();
      o1.type = 'sawtooth';
      o2.type = 'sawtooth';
      o1.frequency.value = 72;
      o2.frequency.value = 73.6;
      o1.connect(f);
      o2.connect(f);
      f.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      this.drone = { a: o1, b: o2, g, f };
    }
    if (this.drone) {
      const want = on ? 0.16 : 0;
      const g = this.drone.g.gain;
      g.value += (want - g.value) * Math.min(1, realDt * 2);
      // the orbit's slow doppler wobble
      const w = Math.sin(this.t * 0.4) * 1.5;
      this.drone.a.frequency.value = 72 + w;
      this.drone.b.frequency.value = 73.6 + w * 1.02;
      if (!on && g.value < 0.002) {
        try {
          this.drone.a.stop();
          this.drone.b.stop();
          this.drone.g.disconnect();
        } catch {
          /* stopped */
        }
        this.drone = null;
      }
    }
    // the 25 mm buzz-saw bed
    if (gatling) this.buzzT = 0.08;
    else this.buzzT -= realDt;
    const open = this.buzzT > 0;
    if (open && !this.buzz) {
      const src = a.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const bp = a.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 900;
      bp.Q.value = 0.9;
      const am = a.createGain();
      const lfo = a.createOscillator();
      lfo.frequency.value = 70;
      const lg = a.createGain();
      lg.gain.value = 0.5;
      lfo.connect(lg);
      lg.connect(am.gain);
      am.gain.value = 0.5;
      const g = a.createGain();
      g.gain.value = 0.35;
      src.connect(bp);
      bp.connect(am);
      am.connect(g);
      g.connect(this.out!);
      src.start();
      lfo.start();
      this.buzz = { src, g };
      src.onended = () => lfo.stop();
    } else if (!open && this.buzz) {
      const b = this.buzz;
      this.buzz = null;
      b.g.gain.setTargetAtTime(0, a.currentTime, 0.04);
      b.src.stop(a.currentTime + 0.25);
    }
  }

  /** One 40 mm (k 1) or 105 mm (k 2) round. */
  shot(k: 1 | 2): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const t = a.currentTime;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(k === 2 ? 70 : 110, t);
    o.frequency.exponentialRampToValueAtTime(k === 2 ? 28 : 45, t + (k === 2 ? 0.7 : 0.25));
    g.gain.setValueAtTime(k === 2 ? 0.9 : 0.5, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (k === 2 ? 1.1 : 0.32));
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + 1.2);
    // the crack
    const n = a.createBufferSource();
    n.buffer = this.noise;
    const hp = a.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = k === 2 ? 600 : 1200;
    const ng = a.createGain();
    ng.gain.setValueAtTime(k === 2 ? 0.7 : 0.35, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + (k === 2 ? 0.35 : 0.12));
    n.connect(hp);
    hp.connect(ng);
    ng.connect(this.out!);
    n.start(t, Math.random() * 0.5);
    n.stop(t + 0.4);
  }

  dispose(): void {
    try {
      this.drone?.a.stop();
      this.drone?.b.stop();
      this.buzz?.src.stop();
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.drone = null;
    this.buzz = null;
  }
}
