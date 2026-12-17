import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Sfx } from '../Sfx';
import { envelope, setSmooth, type Listener, type Vec3Like, type Voice } from '../Voices';

const SOUND = 343;

/**
 * T8-N12 · Clash sound (IAudio.cineClash): a battle of 8 000.
 *  - BED (ambience bus, built on first feed): the roar of the armies (pink noise through a formant bank, gain ∝ the
 *    soldiers within ~150 m of the camera, brighter and louder with the running ones) + the brown-noise rumble of
 *    the charge's feet; a `roar(k)` swell when the horn sends them;
 *  - the CLANG along the front: a token bucket of positioned metal grains (inharmonic partials + a noise tick) whose
 *    rate follows the melee exchanges, scattered along the front, distance-delayed;
 *  - shield BANGS (one bank per side, positioned at its front: a wooden thump + a metal slap), WAR HORNS (sawtooth
 *    pair through a lowpass, slow swell; the truce horn is a minor-third pair), arrow VOLLEYS (a rising whoosh at the
 *    archers) and their RAIN (a train of thuds where they land), the catapult creak + thump, arrow PINGS off your car
 *    (or the aura's zing), the IMPACT of the lines, bounces, and the champion cheer; screams go through the C04 bed.
 * Positions LOCAL (sent fresh by the feature: no shift needed).
 */
const RF = [650, 1100, 2400];

export class ClashSounds {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private roarG: GainNode | null = null;
  private roarF: BiquadFilterNode[] = [];
  private footG: GainNode | null = null;
  private built = false;
  private level = 0;
  private run = 0;
  private swell = 0;
  private fed = 0;
  private t = 0;
  private flutterT = 0;
  private clangTok = 0;
  private clangRate = 0;
  private pingTok = 6;
  private screamT = 0;
  private fx = 0;
  private fy = 0;
  private fz = 0;
  private readonly cp = { x: 0, y: 0, z: 0 };
  readonly stats = { bangs: 0, horns: 0, volleys: 0, rains: 0, clangs: 0, pings: 0, catapults: 0, impacts: 0 };

  constructor(
    private ac: AudioContext,
    private mixer: Mixer,
    private sfx: Sfx,
    private listener: Listener,
    private bank: SfxBank,
    private panicCb: (dist: number, count: number) => void,
    private cheerCb: (dist: number, count: number, seconds: number) => void,
  ) {}

  private delay(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / SOUND;
  }

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.brown) return false;
    const pink = ac.createBufferSource();
    pink.buffer = bank.pink;
    pink.loop = true;
    pink.start(0, Math.random() * Math.max(0, bank.pink.duration - 0.5));
    const brown = ac.createBufferSource();
    brown.buffer = bank.brown;
    brown.loop = true;
    brown.start(0, Math.random() * Math.max(0, bank.brown.duration - 0.5));
    this.srcs.push(pink, brown);
    this.nodes.push(pink, brown);
    const out = this.mixer.buses.ambience.input;
    const rg = ac.createGain();
    rg.gain.value = 0;
    const qs = [4, 5, 6], gs = [1, 0.65, 0.3];
    for (let i = 0; i < 3; i++) {
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = RF[i];
      f.Q.value = qs[i];
      const fg = ac.createGain();
      fg.gain.value = gs[i];
      pink.connect(f).connect(fg).connect(rg);
      this.roarF.push(f);
      this.nodes.push(f, fg);
    }
    rg.connect(out);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 120;
    lp.Q.value = 0.8;
    const fg = ac.createGain();
    fg.gain.value = 0;
    brown.connect(lp).connect(fg).connect(out);
    this.nodes.push(rg, lp, fg);
    this.roarG = rg;
    this.footG = fg;
    this.built = true;
    return true;
  }

  /** Every frame: soldiers near the camera (weighted), the running ones, melee exchanges this frame, the front (LOCAL). */
  feed(near: number, running: number, clang: number, front: Vec3Like): void {
    this.level = Math.min(1.2, Math.sqrt(Math.max(0, near) / 2500));
    this.run = near > 1 ? Math.min(1, running / near) : 0;
    this.clangRate = this.clangRate * 0.9 + clang * 6;
    this.fx = front.x;
    this.fy = front.y;
    this.fz = front.z;
    this.fed = 0.5;
  }

  /** The charge roar swells (k ≈ 1). */
  roar(k: number): void {
    this.swell = Math.max(this.swell, k);
  }

  /** Shield bang of one side's front (level 0..1). */
  bang(p: Vec3Like, level: number): void {
    const v = this.sfx.voice('sfx', 2, p, { ref: 60, maxDist: 2500, send: 0.4, gain: 1.4 * level });
    if (!v) return;
    this.stats.bangs++;
    const t = this.sfx.now + this.delay(p);
    // the wooden thump of a thousand shields
    this.tone(v, t, 'sine', 95, 55, 0.12, 0.9, 0.002, 0.09);
    this.tone(v, t, 'triangle', 170, 120, 0.08, 0.35, 0.002, 0.06);
    // the slap: band noise, slightly smeared (not everyone hits at once)
    for (let k = 0; k < 3; k++) this.noise(v, t + k * 0.012 + Math.random() * 0.01, 'pink', 'bandpass', 420 + Math.random() * 200, 1.2, 0.5, 0.002, 0.05);
  }

  /** War horn: kind 0 muster · 1 warning · 2 charge · 3 the truce (truce = minor third, longer). */
  horn(p: Vec3Like, kind: number, truce: boolean): void {
    const v = this.sfx.voice('sfx', 3, p, { ref: 120, maxDist: 6000, send: 0.7, gain: 1.1 });
    if (!v) return;
    this.stats.horns++;
    const ac = this.ac;
    const t = this.sfx.now + this.delay(p) + 0.02;
    const f0 = truce ? 98 : kind === 2 ? 110 : 87;
    const dur = kind === 2 ? 2.6 : truce ? 3.4 : 2.2;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(380, t);
    lp.frequency.linearRampToValueAtTime(1400, t + 0.6);
    lp.frequency.linearRampToValueAtTime(900, t + dur);
    lp.Q.value = 2;
    const g = v.add(ac.createGain());
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.32, t + 0.45);
    g.gain.setValueAtTime(0.3, t + dur - 0.4);
    g.gain.linearRampToValueAtTime(0, t + dur);
    lp.connect(g);
    g.connect(v.out);
    const ratios = truce ? [1, 1.189] : kind === 2 ? [1, 1.5, 2] : [1, 1.5];
    for (const r of ratios) {
      for (const det of [-4, 4]) {
        const o = ac.createOscillator();
        o.type = 'sawtooth';
        o.frequency.setValueAtTime(f0 * r * 0.94, t);
        o.frequency.exponentialRampToValueAtTime(f0 * r, t + 0.35);
        o.detune.value = det;
        o.connect(lp);
        v.src(o, t, t + dur + 0.05);
      }
    }
    if (kind === 2) this.roar(1);
  }

  /** A volley leaves the bows: a rising, then hissing whoosh of n arrows. */
  volley(p: Vec3Like, n: number): void {
    const v = this.sfx.voice('sfx', 2, p, { ref: 50, maxDist: 2000, send: 0.3, gain: Math.min(1.4, 0.4 + n / 600) });
    if (!v) return;
    this.stats.volleys++;
    const t = this.sfx.now + this.delay(p);
    // the bow strings (a ragged thrum) then the cloud's hiss
    for (let k = 0; k < 6; k++) this.tone(v, t + k * 0.05 + Math.random() * 0.04, 'triangle', 160 + Math.random() * 60, 120, 0.05, 0.25, 0.001, 0.04);
    this.noise(v, t + 0.1, 'white', 'bandpass', 2400, 0.7, 0.55, 0.4, 0.6, 0.5, 1);
  }

  /** Arrows landing (n this frame) round a LOCAL point: a train of thuds and ticks. */
  rain(p: Vec3Like, n: number): void {
    if (n < 6) return;
    const v = this.sfx.voice('sfx', 1, p, { ref: 40, maxDist: 1200, send: 0.2, gain: Math.min(1.2, n / 120) });
    if (!v) return;
    this.stats.rains++;
    const t = this.sfx.now + this.delay(p);
    const k = Math.min(18, 4 + (n >> 4));
    for (let i = 0; i < k; i++) {
      const tt = t + Math.random() * 0.5;
      this.noise(v, tt, 'brown', 'lowpass', 300, 0.7, 0.5, 0.001, 0.025);
      if (Math.random() < 0.4) this.tone(v, tt, 'sine', 900 + Math.random() * 1500, 700, 0.02, 0.05, 0.001, 0.02);
    }
  }

  /** An arrow off your car (ping) or batted away by the aura (zing). */
  ping(p: Vec3Like, aura: boolean): void {
    if (this.pingTok < 1) return;
    this.pingTok--;
    const v = this.sfx.voice('sfx', 2, p, { ref: 6, maxDist: 300, gain: 0.8 });
    if (!v) return;
    this.stats.pings++;
    const t = this.sfx.now + 0.005;
    if (aura) {
      this.tone(v, t, 'sine', 1800, 3600, 0.12, 0.4, 0.001, 0.08);
      this.noise(v, t, 'white', 'highpass', 5000, 0.7, 0.25, 0.001, 0.04);
    } else {
      const f = 2300 + Math.random() * 900;
      this.tone(v, t, 'sine', f, f, 0, 0.45, 0.0008, 0.09);
      this.tone(v, t, 'sine', f * 1.51, f * 1.51, 0, 0.2, 0.0008, 0.05);
      this.noise(v, t, 'white', 'bandpass', 4000, 1, 0.3, 0.001, 0.015);
    }
  }

  /** A catapult looses: the creak of the windlass, the arm's thump on the crossbar (a human shot: a yell too). */
  catapult(p: Vec3Like, human: boolean): void {
    const v = this.sfx.voice('sfx', 2, p, { ref: 30, maxDist: 2000, send: 0.4, gain: 1.1 });
    if (!v) return;
    this.stats.catapults++;
    const ac = this.ac;
    const t = this.sfx.now + this.delay(p);
    // creak: a slow sawtooth through a resonant bandpass with a wobble
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(38, t);
    o.frequency.linearRampToValueAtTime(52, t + 0.3);
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 700;
    bp.Q.value = 6;
    const g = v.add(ac.createGain());
    envelope(g.gain, t, 0.35, 0.05, 0.2, 0.06);
    o.connect(bp).connect(g).connect(v.out);
    v.src(o, t, t + 0.6);
    this.tone(v, t + 0.32, 'sine', 70, 40, 0.15, 1, 0.002, 0.18);
    this.noise(v, t + 0.32, 'brown', 'lowpass', 500, 0.7, 0.6, 0.002, 0.12);
    this.noise(v, t + 0.34, 'pink', 'bandpass', 900, 0.6, 0.35, 0.05, 0.4, 0.1);
    if (human) this.panicCb(this.delay(p) * SOUND, 6);
  }

  /** The lines meet: a huge clash of metal + a thud that rolls along the front. */
  impact(p: Vec3Like): void {
    const v = this.sfx.voice('sfx', 3, p, { ref: 80, maxDist: 3000, send: 0.6, gain: 1.5 });
    if (!v) return;
    this.stats.impacts++;
    const t = this.sfx.now + this.delay(p);
    this.tone(v, t, 'sine', 80, 38, 0.3, 1, 0.003, 0.35);
    this.noise(v, t, 'brown', 'lowpass', 700, 0.7, 0.9, 0.004, 0.3);
    for (let k = 0; k < 14; k++) this.clink(v, t + Math.random() * 0.6, 0.5 + Math.random() * 0.4);
    this.panicCb(this.delay(p) * SOUND, 200);
  }

  /** A cork / snowball bounces. */
  bounce(p: Vec3Like): void {
    const v = this.sfx.voice('sfx', 1, p, { ref: 20, maxDist: 900, gain: 0.9 });
    if (!v) return;
    const t = this.sfx.now + this.delay(p);
    this.tone(v, t, 'sine', 220, 90, 0.08, 0.8, 0.002, 0.07);
    this.noise(v, t, 'pink', 'lowpass', 900, 0.7, 0.4, 0.002, 0.05);
  }

  /** People struck dist m away. */
  scream(dist: number, count: number): void {
    if (this.t < this.screamT) return;
    this.screamT = this.t + 0.25;
    this.panicCb(dist, Math.min(300, count * 6 + 10));
  }

  /** Both armies cheer you. */
  champion(p: Vec3Like): void {
    void p;
    this.cheerCb(0, 900, 9);
    this.roar(1.5);
  }

  // ─────────────────────────────── primitives ───────────────────────────────

  private tone(v: Voice, t: number, type: OscillatorType, f0: number, f1: number, glide: number, amp: number, attack: number, tau: number): void {
    const ac = this.ac;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + Math.max(0.005, glide));
    const g = v.add(ac.createGain());
    const end = envelope(g.gain, t, amp, attack, 0, tau);
    o.connect(g);
    g.connect(v.out);
    v.src(o, t, end + 0.01);
  }

  private noise(v: Voice, t: number, color: 'white' | 'pink' | 'brown', ftype: BiquadFilterType, f: number, q: number, amp: number, attack: number, tau: number, hold = 0, rate = 1): void {
    const buf = this.bank[color];
    if (!buf) return;
    const ac = this.ac;
    const s = ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    const fl = v.add(ac.createBiquadFilter());
    fl.type = ftype;
    fl.frequency.value = f;
    fl.Q.value = q;
    const g = v.add(ac.createGain());
    const end = envelope(g.gain, t, amp, attack, hold, tau);
    s.connect(fl);
    fl.connect(g);
    g.connect(v.out);
    v.src(s, t, end + 0.01, Math.random() * Math.max(0, buf.duration - 1));
  }

  /** One sword on shield: inharmonic partials + a tick. */
  private clink(v: Voice, t: number, amp: number): void {
    const f = 900 + Math.random() * 1700;
    this.tone(v, t, 'sine', f, f, 0, amp * 0.5, 0.0008, 0.12);
    this.tone(v, t, 'sine', f * 2.76, f * 2.76, 0, amp * 0.25, 0.0008, 0.06);
    this.tone(v, t, 'sine', f * 5.4, f * 5.4, 0, amp * 0.12, 0.0008, 0.03);
    this.noise(v, t, 'white', 'highpass', 3000, 0.7, amp * 0.35, 0.0005, 0.01);
  }

  /** rdt = real s; on = the world simulates. */
  update(rdt: number, on: boolean): void {
    this.fed -= rdt;
    this.t += rdt;
    this.pingTok = Math.min(6, this.pingTok + rdt * 12);
    if (this.fed <= 0 || !on) {
      this.level *= Math.exp(-rdt / 0.8);
      this.clangRate *= Math.exp(-rdt / 0.5);
    }
    this.swell *= Math.exp(-rdt / 3.5);
    // the clang along the front: a token bucket at the melee's rate (≤ 14 grains / s)
    if (on && this.fed > 0) {
      this.clangTok = Math.min(4, this.clangTok + rdt * Math.min(14, this.clangRate));
      while (this.clangTok >= 1) {
        this.clangTok--;
        const p = this.cp;
        p.x = this.fx + (Math.random() - 0.5) * 120;
        p.y = this.fy + 1.5;
        p.z = this.fz + (Math.random() - 0.5) * 120;
        const v = this.sfx.voice('sfx', 1, p, { ref: 25, maxDist: 900, send: 0.3, gain: 0.7 });
        if (!v) break;
        this.stats.clangs++;
        const t = this.sfx.now + this.delay(p);
        const k = 1 + ((Math.random() * 3) | 0);
        for (let i = 0; i < k; i++) this.clink(v, t + i * (0.08 + Math.random() * 0.1), 0.6 + Math.random() * 0.4);
      }
    }
    if (!this.built) {
      if (this.level < 0.02) return;
      if (!this.build()) return;
    }
    this.flutterT -= rdt;
    if (this.flutterT > 0) return;
    this.flutterT = 0.08 + Math.random() * 0.05;
    const ac = this.ac;
    const L = this.level;
    const sw = 1 + this.swell * 0.9;
    const wob = 0.85 + 0.15 * Math.sin(this.t * 1.3) + 0.08 * Math.sin(this.t * 3.7);
    setSmooth(ac, this.roarG!.gain, Math.min(0.5, L * 0.16 * (0.5 + 0.9 * this.run) * sw * wob), 0.12, 1e-4);
    const bright = 0.85 + 0.4 * this.run + 0.25 * this.swell;
    for (let i = 0; i < 3; i++) setSmooth(ac, this.roarF[i].frequency, RF[i] * bright * (0.93 + Math.random() * 0.14), 0.1, 1);
    const cad = Math.abs(Math.sin(this.t * Math.PI * 2.8));
    setSmooth(ac, this.footG!.gain, Math.min(0.6, L * 0.55 * (0.2 + 0.8 * this.run) * (0.6 + 0.4 * cad) * sw), 0.05, 1e-4);
  }

  state(): typeof this.stats & { level: number; run: number } {
    return { ...this.stats, level: Math.round(this.level * 100) / 100, run: Math.round(this.run * 100) / 100 };
  }

  clear(): void {
    this.level = 0;
    this.swell = 0;
    this.clangRate = 0;
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.srcs = [];
    this.roarF = [];
    this.built = false;
  }
}
