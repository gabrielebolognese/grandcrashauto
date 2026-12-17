import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { TC } from './config';

/**
 * B21 · the giant room's sounds: one-shots on the game's AudioContext (the private `ctx.audio.ac` other T4 synths use),
 * all from one looping noise buffer + oscillators. Every one-shot arrives d / 343 s late (≤ 4 s), duller and quieter
 * with distance (air absorption):
 *  - clack: a giant domino tile hitting the next: a woody knock pitched down by size + a low body thump (a line of
 *    them = the slow thunder of clacks);
 *  - boom: a kilometre of wood landing on the floor (low rumble + crack);
 *  - chime: a struck bell (4 partials) — the grandfather clock's hours, a falling clock's last clang;
 *  - shatter: porcelain / glass bursting (hiss + bright pings); whoosh: a card fluttering by; crunch: a toy car crushed;
 *  - tick: the slow deep tick of a giant clock.
 * TODO(F11): the audio lane may take these over (same calls).
 */

const _rel = new THREE.Vector3();

export class TableSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private recent = 0;
  private recentT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      const b = a.createBuffer(1, len, a.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.noise = b;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * TC.soundVolume;
    return true;
  }

  /** Distance from the listener (camera) to a LOCAL point. */
  private dist(p: THREE.Vector3): number {
    return _rel.subVectors(p, this.ctx.engine.camera.position).length();
  }

  /** Common chain: [delay by distance] → lowpass (air) → gain → out. Returns the input node + start time, or null. */
  private chain(p: THREE.Vector3, loud: number, reach: number): { input: AudioNode; t: number; g: GainNode } | null {
    if (!this.ready()) return null;
    const d = this.dist(p);
    if (d > reach) return null;
    // throttle bursts (a collapse of 40 cards must not open 40 voices in one frame)
    const now = performance.now();
    if (now - this.recentT > 250) {
      this.recentT = now;
      this.recent = 0;
    }
    if (++this.recent > 6) return null;
    const ac = this.ac!;
    const t = ac.currentTime + Math.min(4, d / 343);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.max(300, 9000 / (1 + d / 900));
    const g = ac.createGain();
    g.gain.value = loud * Math.min(1, 700 / (d + 250));
    lp.connect(g);
    g.connect(this.out!);
    return { input: lp, t, g };
  }

  private noiseSrc(t: number, dur: number): AudioBufferSourceNode {
    const ac = this.ac!;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.start(t, Math.random() * 1.5);
    s.stop(t + dur);
    return s;
  }

  private env(g: GainNode, t: number, peak: number, attack: number, decay: number): void {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  private osc(dst: AudioNode, t: number, type: OscillatorType, f0: number, f1: number, peak: number, attack: number, decay: number): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + attack + decay);
    const g = ac.createGain();
    this.env(g, t, peak, attack, decay);
    o.connect(g);
    g.connect(dst);
    o.start(t);
    o.stop(t + attack + decay + 0.05);
  }

  private band(dst: AudioNode, t: number, type: BiquadFilterType, f: number, q: number, peak: number, attack: number, decay: number, f1 = f): void {
    const ac = this.ac!;
    const s = this.noiseSrc(t, attack + decay + 0.05);
    const bp = ac.createBiquadFilter();
    bp.type = type;
    bp.frequency.setValueAtTime(f, t);
    if (f1 !== f) bp.frequency.exponentialRampToValueAtTime(f1, t + attack + decay);
    bp.Q.value = q;
    const g = ac.createGain();
    this.env(g, t, peak, attack, decay);
    s.connect(bp);
    bp.connect(g);
    g.connect(dst);
  }

  /** A giant domino / wooden knock (size m: 120 for a domino). */
  clack(p: THREE.Vector3, size = 120): void {
    const c = this.chain(p, 1, 9000);
    if (!c) return;
    const k = Math.pow(120 / Math.max(20, size), 0.35);
    this.band(c.input, c.t, 'bandpass', 420 * k, 5, 0.9, 0.003, 0.28);
    this.osc(c.input, c.t, 'sine', 110 * k, 70 * k, 0.8, 0.004, 0.45);
    this.osc(c.input, c.t + 0.01, 'sine', 48, 34, 0.7, 0.01, 0.9);
    // the room answers: a soft late slap
    this.band(c.input, c.t + 0.18, 'bandpass', 300 * k, 3, 0.22, 0.01, 0.5);
  }

  /** A kilometre of wood (or a clock, a lamp) landing on the floor. */
  boom(p: THREE.Vector3, size = 1000): void {
    const c = this.chain(p, 1.2, 16000);
    if (!c) return;
    const big = Math.min(1.6, size / 1000);
    this.band(c.input, c.t, 'lowpass', 220, 0.7, 1.1 * big, 0.02, 2.2 + big);
    this.osc(c.input, c.t, 'sine', 44, 26, 1.0 * big, 0.02, 1.8 + big);
    this.band(c.input, c.t, 'bandpass', 900, 2, 0.5, 0.004, 0.35);
    this.band(c.input, c.t + 0.08, 'bandpass', 350, 1.5, 0.4, 0.01, 0.8);
  }

  /** A struck bell (f0 Hz). */
  chime(p: THREE.Vector3, f0 = 98, loud = 1): void {
    const c = this.chain(p, loud, 22000);
    if (!c) return;
    const parts = [1, 2.76, 5.4, 8.93];
    const amp = [0.7, 0.35, 0.18, 0.08];
    for (let i = 0; i < parts.length; i++) this.osc(c.input, c.t, 'sine', f0 * parts[i], f0 * parts[i] * 0.998, amp[i], 0.005, 4.5 / (1 + i * 0.6));
  }

  /** Porcelain / glass bursting. */
  shatter(p: THREE.Vector3, size = 200): void {
    const c = this.chain(p, 1, 9000);
    if (!c) return;
    this.band(c.input, c.t, 'highpass', 2600, 0.7, 0.8, 0.003, 0.7);
    this.band(c.input, c.t, 'lowpass', 300, 0.8, 0.6 * Math.min(1.5, size / 200), 0.01, 1.0);
    for (let i = 0; i < 7; i++) {
      const f = 2000 + Math.random() * 4500;
      this.osc(c.input, c.t + Math.random() * 0.5, 'sine', f, f * 0.97, 0.12, 0.002, 0.25 + Math.random() * 0.3);
    }
  }

  /** A card fluttering past / landing. */
  whoosh(p: THREE.Vector3): void {
    const c = this.chain(p, 0.5, 3500);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 380, 1.2, 0.5, 0.25, 1.1, 1100);
  }

  /** A toy car crushed (plastic crunch). */
  crunch(p: THREE.Vector3): void {
    const c = this.chain(p, 1, 8000);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 1400, 1.5, 0.9, 0.004, 0.4);
    this.band(c.input, c.t + 0.06, 'bandpass', 700, 2, 0.6, 0.004, 0.5);
    this.osc(c.input, c.t, 'square', 120, 60, 0.25, 0.003, 0.25);
    this.osc(c.input, c.t, 'sine', 55, 35, 0.8, 0.01, 0.8);
  }

  /** The slow deep tick of a giant clock (tock = the other swing, a touch lower). */
  tick(p: THREE.Vector3, tock: boolean): void {
    const c = this.chain(p, 0.8, 9000);
    if (!c) return;
    const f = tock ? 150 : 190;
    this.band(c.input, c.t, 'bandpass', f * 4, 8, 0.6, 0.002, 0.18);
    this.osc(c.input, c.t, 'triangle', f, f * 0.8, 0.5, 0.003, 0.5);
    this.osc(c.input, c.t, 'sine', 50, 40, 0.5, 0.01, 0.9);
  }

  /** A slosh / pour (coffee). */
  slosh(p: THREE.Vector3, k = 1): void {
    const c = this.chain(p, 0.9 * k, 9000);
    if (!c) return;
    this.band(c.input, c.t, 'lowpass', 500, 1, 0.9, 0.08, 2.4, 180);
    this.band(c.input, c.t + 0.15, 'bandpass', 1200, 0.8, 0.35, 0.2, 1.6, 400);
  }

  // ─────────────────────────────── the room's ambience ───────────────────────────────

  private bed: { src: AudioBufferSourceNode; g: GainNode } | null = null;
  private bedLv = 0;
  private creakT = 12;
  private murmurT = 30;
  private flyT = 90;

  /**
   * The room (presence 0..1 = B21 at the camera): room tone (a low hum of a big quiet house), floorboard creaks every
   * 18–40 s, muffled giant murmurs through the floor every 45–90 s (unintelligible), now and then a giant fly buzzing
   * past (insects 0.1). Ambience volume.
   */
  ambience(presence: number, realDt: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const s = this.ctx.settings.values;
    const vol = s.muted ? 0 : s.masterVolume * s.ambienceVolume * TC.soundVolume;
    this.bedLv += (presence - this.bedLv) * Math.min(1, realDt / 3);
    if (this.bedLv > 0.01 && !this.bed) {
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 140;
      lp.Q.value = 0.7;
      const hum = ac.createBiquadFilter();
      hum.type = 'peaking';
      hum.frequency.value = 55;
      hum.gain.value = 9;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(lp);
      lp.connect(hum);
      hum.connect(g);
      g.connect(ac.destination);
      src.start();
      this.bed = { src, g };
    }
    if (this.bed) {
      this.bed.g.gain.setTargetAtTime(0.22 * vol * this.bedLv, ac.currentTime, 0.3);
      if (this.bedLv < 0.005 && presence <= 0) {
        try {
          this.bed.src.stop();
        } catch {
          /* stopped */
        }
        this.bed.g.disconnect();
        this.bed = null;
      }
    }
    if (presence < 0.5 || vol <= 0) return;
    if ((this.creakT -= realDt) <= 0) {
      this.creakT = 18 + Math.random() * 22;
      this.creak(vol);
    }
    if ((this.murmurT -= realDt) <= 0) {
      this.murmurT = 45 + Math.random() * 45;
      this.murmur(vol);
    }
    if ((this.flyT -= realDt) <= 0) {
      this.flyT = 120 + Math.random() * 140;
      this.fly(vol);
    }
  }

  private ambOut(vol: number, pan: number): { dst: AudioNode; t: number } {
    const ac = this.ac!;
    const g = ac.createGain();
    g.gain.value = vol;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p);
    p.connect(ac.destination);
    return { dst: g, t: ac.currentTime + 0.05 };
  }

  /** A floorboard creak: a slow, resonant groan of wood somewhere in the room. */
  private creak(vol: number): void {
    const ac = this.ac!;
    const { dst, t } = this.ambOut(vol * 0.5, Math.random() * 1.6 - 0.8);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    const f = 70 + Math.random() * 60;
    o.frequency.setValueAtTime(f, t);
    o.frequency.linearRampToValueAtTime(f * (0.8 + Math.random() * 0.5), t + 1.1);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 400 + Math.random() * 500;
    bp.Q.value = 9;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35, t + 0.25);
    g.gain.linearRampToValueAtTime(0.2, t + 0.8);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    o.connect(bp);
    bp.connect(g);
    g.connect(dst);
    o.start(t);
    o.stop(t + 1.5);
    this.band(dst, t, 'bandpass', 2400, 3, 0.08, 0.02, 0.9);
  }

  /** Giants talking somewhere above the room, muffled through the floor: formant-filtered noise, unintelligible. */
  private murmur(vol: number): void {
    const ac = this.ac!;
    const { dst, t } = this.ambOut(vol * 0.42, Math.random() * 1.2 - 0.6);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 520;
    lp.connect(dst);
    const dur = 2.5 + Math.random() * 2.5;
    const syl = Math.floor(dur * 3.2);
    // a voiced source: a low buzz (a giant voice ~70 Hz) through two gliding formants
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(62 + Math.random() * 18, t);
    for (let k = 1; k <= 4; k++) o.frequency.linearRampToValueAtTime(58 + Math.random() * 26, t + (dur * k) / 4);
    const f1 = ac.createBiquadFilter();
    f1.type = 'bandpass';
    f1.Q.value = 6;
    const f2 = ac.createBiquadFilter();
    f2.type = 'bandpass';
    f2.Q.value = 7;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    for (let k = 0; k < syl; k++) {
      const ts = t + (k / syl) * dur;
      f1.frequency.setValueAtTime(260 + Math.random() * 380, ts);
      f2.frequency.setValueAtTime(700 + Math.random() * 700, ts);
      g.gain.linearRampToValueAtTime(0.5 + Math.random() * 0.4, ts + 0.08);
      g.gain.linearRampToValueAtTime(0.08, ts + (dur / syl) * 0.85);
    }
    g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.2);
    o.connect(f1);
    o.connect(f2);
    f1.connect(g);
    f2.connect(g);
    g.connect(lp);
    o.start(t);
    o.stop(t + dur + 0.3);
  }

  /** A giant fly buzzing past (left → right or back), a Doppler drop as it goes. */
  private fly(vol: number): void {
    const ac = this.ac!;
    const t = ac.currentTime + 0.05;
    const dur = 3.2 + Math.random() * 1.5;
    const from = Math.random() < 0.5 ? -1 : 1;
    const p = ac.createStereoPanner();
    p.pan.setValueAtTime(from * 0.95, t);
    p.pan.linearRampToValueAtTime(-from * 0.95, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3 * vol, t + dur * 0.45);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    const f = 150 + Math.random() * 40;
    o.frequency.setValueAtTime(f * 1.06, t);
    o.frequency.linearRampToValueAtTime(f, t + dur * 0.45);
    o.frequency.linearRampToValueAtTime(f * 0.9, t + dur);
    // wing-beat tremolo
    const trem = ac.createGain();
    trem.gain.value = 0.6;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 38;
    const lg = ac.createGain();
    lg.gain.value = 0.4;
    lfo.connect(lg);
    lg.connect(trem.gain);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 900;
    bp.Q.value = 1.2;
    o.connect(trem);
    trem.connect(bp);
    bp.connect(g);
    g.connect(p);
    p.connect(ac.destination);
    o.start(t);
    lfo.start(t);
    o.stop(t + dur + 0.05);
    lfo.stop(t + dur + 0.05);
  }

  dispose(): void {
    if (this.bed) {
      try {
        this.bed.src.stop();
      } catch {
        /* stopped */
      }
      this.bed.g.disconnect();
      this.bed = null;
    }
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
  }
}
