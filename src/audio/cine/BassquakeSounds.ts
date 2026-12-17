import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Listener, Vec3Like } from '../Voices';

const SOUND = 343;

/** What the sound needs from the festival's set clock (T8-N11 Set.ts implements it). */
export interface BassquakeClock {
  /** Set time (s) and seconds per beat. */
  readonly t: number;
  readonly spb: number;
  /** stopBars > 0 = the scratched stop (silence). */
  readonly stopBars: number;
  /** Committed bar info at set time ts (null = not committed yet). */
  phaseAt(ts: number): { phase: 'groove' | 'build' | 'drop' | 'off'; k: number; len: number; bar: number } | null;
}

/** A4 = 440 → MIDI → Hz. */
const mtof = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);
/** A minor: Am · F · C · G (roots, MIDI octave 3) and their triads (semitones above the root). */
const ROOTS = [57, 53, 48, 55];
const MINOR = [0, 3, 7];
const MAJOR = [0, 4, 7];
const QUAL = [MINOR, MAJOR, MAJOR, MAJOR];
/** The arp: 16 steps over the chord (indices into [root, 3rd, 5th, octave, 10th]). */
const ARP = [0, 2, 3, 2, 4, 3, 2, 3, 0, 2, 3, 4, 3, 2, 1, 2];
const LEAD = [12, -1, 12, -1, 15, -1, 14, 12, -1, 10, -1, 12, -1, -1, 7, -1];

/**
 * T8-N11 · Bassquake: the festival PA (IAudio.cineBassquake). An original 128 BPM house set scheduled a 16th at a time
 * 0.25 s ahead on the AudioContext clock from the feature's set clock (groove → build with a riser + snare roll → ONE
 * silent beat → the drop: sub-bass sweep, deep kicks, supersaw stabs), distance-delayed at the speed of sound and
 * low-passed with distance. The mono PA feeds 8 channels (6 hanging towers + 2 delay towers), each panned from the
 * listener and muted when its tower dies (the mix goes thin on that side). Plus the crowd roar (pink formant bed,
 * swelling on the drop), the scratched-record stop, PA feedback squeals, flame whooshes, CO2 hiss, confetti pops,
 * metal clangs / crashes / thuds of the wreck. Positions LOCAL, sent fresh every frame by the feature.
 */
export class BassquakeSounds {
  private built = false;
  private pa: GainNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private master: GainNode | null = null;
  private readonly chG: GainNode[] = [];
  private readonly chP: StereoPannerNode[] = [];
  private pad: { oscs: OscillatorNode[]; g: GainNode; f: BiquadFilterNode } | null = null;
  private roarG: GainNode | null = null;
  private roarF: BiquadFilterNode | null = null;
  private srcs: AudioScheduledSourceNode[] = [];
  private nodes: AudioNode[] = [];
  private clock: BassquakeClock | null = null;
  private nextStep = -1;
  private on = false;
  private fed = 0;
  private dist = 0;
  private stage = { x: 0, y: 0, z: 0 };
  /** Volume knob 1..11 and how many people are near the camera (roar). */
  private vol = 7;
  private hear = 0;
  private swell = 0;
  private lastScratch = -1;
  private panT = -1;
  readonly stats = { steps: 0, drops: 0, scratches: 0, squeals: 0, fx: 0 };

  constructor(
    private readonly ac: AudioContext,
    private readonly mixer: Mixer,
    private readonly listener: Listener,
    private readonly bank: SfxBank,
    private readonly panicCb: (dist: number, count: number) => void,
    private readonly cheerCb: (dist: number, count: number, seconds: number) => void,
  ) {}

  private build(): boolean {
    const ac = this.ac;
    if (!this.bank.pink || !this.bank.white) return false;
    const out = this.mixer.buses.sfx.input;
    const master = ac.createGain();
    master.gain.value = 0;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 16000;
    lp.Q.value = 0.5;
    const pa = ac.createGain();
    pa.gain.value = 0.9;
    for (let k = 0; k < 8; k++) {
      const g = ac.createGain();
      g.gain.value = k < 6 ? 1 / 6 : 0.12;
      const p = ac.createStereoPanner();
      pa.connect(g).connect(p).connect(lp);
      this.chG.push(g);
      this.chP.push(p);
      this.nodes.push(g, p);
    }
    lp.connect(master).connect(out);
    // the pumping pad (side-chained by the kick)
    const pf = ac.createBiquadFilter();
    pf.type = 'lowpass';
    pf.frequency.value = 900;
    pf.Q.value = 2;
    const pg = ac.createGain();
    pg.gain.value = 0;
    const oscs: OscillatorNode[] = [];
    for (let i = 0; i < 3; i++) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = mtof(ROOTS[0] + MINOR[i]);
      o.detune.value = (i - 1) * 9;
      o.connect(pf);
      o.start();
      oscs.push(o);
      this.srcs.push(o);
    }
    pf.connect(pg).connect(pa);
    this.pad = { oscs, g: pg, f: pf };
    // the crowd roar (ambience bus: not through the PA)
    const pink = ac.createBufferSource();
    pink.buffer = this.bank.pink;
    pink.loop = true;
    pink.start(0, Math.random() * Math.max(0, this.bank.pink!.duration - 0.5));
    const rf = ac.createBiquadFilter();
    rf.type = 'bandpass';
    rf.frequency.value = 850;
    rf.Q.value = 1.4;
    const rg = ac.createGain();
    rg.gain.value = 0;
    pink.connect(rf).connect(rg).connect(this.mixer.buses.ambience.input);
    this.srcs.push(pink);
    this.nodes.push(lp, master, pa, pf, pg, rf, rg);
    this.roarG = rg;
    this.roarF = rf;
    this.master = master;
    this.lp = lp;
    this.pa = pa;
    this.built = true;
    return true;
  }

  /**
   * Every frame from the feature: the set clock (null = no festival), the stage (LOCAL), the 8 PA hang points (LOCAL),
   * the live tower mask, the volume knob and the people near the camera.
   */
  feed(clock: BassquakeClock | null, stage: Vec3Like, towers: readonly Vec3Like[], alive: number, vol: number, hear: number): void {
    this.clock = clock;
    this.on = !!clock;
    this.fed = 0.5;
    this.stage.x = stage.x;
    this.stage.y = stage.y;
    this.stage.z = stage.z;
    this.vol = vol;
    this.hear = hear;
    if (!this.built && clock && !this.build()) return;
    if (!this.built) return;
    const now = this.ac.currentTime;
    if (now - this.panT < 0.1) return;
    this.panT = now;
    const L = this.listener;
    // pan each channel by its angle from the listener's right
    const rx = L.right?.x ?? 1, rz = L.right?.z ?? 0;
    for (let k = 0; k < 8 && k < towers.length; k++) {
      const p = towers[k];
      const dx = p.x - L.pos.x, dz = p.z - L.pos.z;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      const pan = Math.max(-1, Math.min(1, ((dx * rx + dz * rz) / d) * Math.min(1, d / 25)));
      this.chP[k].pan.setTargetAtTime(pan, now, 0.08);
      const want = alive & (1 << k) ? (k < 6 ? 1 / 6 : 0.12) : 0;
      this.chG[k].gain.setTargetAtTime(want, now, want > 0 ? 0.3 : 0.05);
    }
  }

  private gainFor(d: number, range: number): number {
    const k = Math.max(0, 1 - d / range);
    return Math.pow(k, 1.3);
  }

  update(rdt: number, live: boolean): void {
    if (!this.built) return;
    this.fed -= rdt;
    const ac = this.ac;
    const now = ac.currentTime;
    const L = this.listener.pos;
    const dx = this.stage.x - L.x, dy = this.stage.y - L.y, dz = this.stage.z - L.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    this.dist = d;
    const active = this.on && this.fed > 0 && live;
    const g = active ? this.gainFor(d, 1500) * (0.35 + 0.06 * this.vol) : 0;
    this.master!.gain.setTargetAtTime(g, now, 0.25);
    this.lp!.frequency.setTargetAtTime(Math.max(260, 17000 * Math.exp(-d / 260)), now, 0.2);
    // roar ∝ people near, swelling on the drop
    this.swell = Math.max(0, this.swell - rdt * 0.35);
    const roar = active ? Math.min(1, Math.sqrt(this.hear / 3000)) * (0.25 + 0.75 * this.swell) * 0.5 : 0;
    this.roarG!.gain.setTargetAtTime(roar, now, 0.3);
    this.roarF!.frequency.setTargetAtTime(700 + 900 * this.swell, now, 0.3);
    const C = this.clock;
    if (!active || !C) {
      this.nextStep = -1;
      return;
    }
    const st = C.spb / 4;
    const off = now - C.t;
    const delay = d / SOUND;
    if (this.nextStep < 0 || this.nextStep * st < C.t - 0.1) this.nextStep = Math.ceil(C.t / st);
    let guard = 0;
    while (this.nextStep * st < C.t + 0.25 && guard++ < 16) {
      const ts = this.nextStep * st;
      const at = Math.max(now + 0.005, ts + off + delay);
      this.step(this.nextStep, ts, at, C);
      this.nextStep++;
    }
  }

  // ─────────────────────────────── the set ───────────────────────────────

  private step(n: number, ts: number, t: number, C: BassquakeClock): void {
    const info = C.phaseAt(ts);
    if (!info || C.stopBars > 0) return;
    const s16 = n % 16;
    const beat = s16 >> 2;
    const phase = info.phase;
    const k = info.k;
    const ch = info.bar & 3;
    const root = ROOTS[ch], q = QUAL[ch];
    const spb = C.spb;
    this.stats.steps++;
    const pa = this.pa!;
    // the silent beat: the last beat of the build
    if (phase === 'build' && k === info.len - 1 && beat === 3) {
      if (s16 === 12) this.reverseSwell(t, spb);
      return;
    }
    const drop = phase === 'drop';
    const build = phase === 'build';
    const bk = build ? k / info.len : 0;
    // pad: chord change on the bar, pumped by the kick
    if (s16 === 0 && this.pad) {
      for (let i = 0; i < 3; i++) this.pad.oscs[i].frequency.setTargetAtTime(mtof(root + q[i]), t, 0.05);
      this.pad.f.frequency.setTargetAtTime(build ? 600 + 3200 * bk : drop ? 2600 : 900, t, 0.5);
    }
    if (s16 % 4 === 0 && this.pad) {
      const g = this.pad.g.gain;
      const lvl = drop ? 0.09 : build ? 0.05 + 0.06 * bk : 0.05;
      g.cancelScheduledValues(t);
      g.setValueAtTime(0.004, t);
      g.linearRampToValueAtTime(lvl, t + spb * 0.6);
    }
    // KICK: quarter notes (the build's last bars roll 8ths / 16ths)
    let kick = s16 % 4 === 0;
    if (build && k >= info.len - 4) kick = s16 % 2 === 0;
    if (build && k >= info.len - 2) kick = true;
    if (kick) this.kick(pa, t, drop ? 1.25 : build ? 0.6 + 0.4 * bk : 1, drop);
    // SUB DROP on the first beat of the drop
    if (drop && k === 0 && s16 === 0) this.subDrop(pa, t);
    // hats: offbeat open hat, soft 16th closed hats
    if (!build || k < info.len - 2) {
      if (s16 % 4 === 2) this.hat(pa, t, 0.22, 0.12, 7000);
      else if (drop || phase === 'groove') this.hat(pa, t, 0.06, 0.025, 9500);
    }
    // clap on 2 and 4 (the build's snare roll accelerates)
    if (s16 === 4 || s16 === 12) this.clap(pa, t, drop ? 0.4 : 0.28);
    if (build && k >= info.len / 2) {
      const div = k >= info.len - 2 ? 1 : k >= info.len - 4 ? 2 : 4;
      if (s16 % div === 0) this.snare(pa, t, 0.08 + 0.2 * bk);
    }
    // bass: offbeat root (groove), rolling 8ths (drop)
    if (drop ? s16 % 2 === 0 && s16 % 4 !== 0 : s16 % 4 === 2) this.bass(pa, t, mtof(root - 24), drop ? 0.32 : 0.22, spb * (drop ? 0.4 : 0.45));
    // arp (16ths, louder in the build)
    if (!drop || k >= 2) {
      const a = ARP[s16];
      const semi = a === 3 ? 12 : a === 4 ? q[1] + 12 : q[a];
      this.pluck(pa, t, mtof(root + 12 + semi), drop ? 0.05 : build ? 0.04 + 0.05 * bk : 0.04);
    }
    // supersaw stabs on the drop's offbeats + the lead hook
    if (drop && (s16 % 4 === 2 || s16 === 3 || s16 === 11)) this.stab(pa, t, root + 12, q, 0.11, spb * 0.35);
    if ((drop || (phase === 'groove' && info.bar % 8 >= 4)) && LEAD[s16] >= 0) this.lead(pa, t, mtof(root + 12 + LEAD[s16]), drop ? 0.07 : 0.035, spb * 0.22);
    // the riser across the build's last 8 bars
    if (build && k === info.len - 8 && s16 === 0) this.riser(pa, t, spb * 4 * 8 - spb);
  }

  private osc(dst: AudioNode, type: OscillatorType, f0: number, f1: number, t: number, glide: number, amp: number, attack: number, decay: number): void {
    const ac = this.ac;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + glide);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(amp, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    o.connect(g).connect(dst);
    o.start(t);
    o.stop(t + attack + decay + 0.05);
    o.onended = () => g.disconnect();
  }

  private noise(dst: AudioNode, buf: AudioBuffer | null, type: BiquadFilterType, f: number, q: number, t: number, amp: number, attack: number, decay: number, f1 = f): void {
    if (!buf) return;
    const ac = this.ac;
    const s = ac.createBufferSource();
    s.buffer = buf;
    const fl = ac.createBiquadFilter();
    fl.type = type;
    fl.frequency.setValueAtTime(f, t);
    if (f1 !== f) fl.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + attack + decay);
    fl.Q.value = q;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(amp, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    s.connect(fl).connect(g).connect(dst);
    s.start(t, Math.random() * Math.max(0, buf.duration - attack - decay - 0.1));
    s.stop(t + attack + decay + 0.05);
    s.onended = () => {
      fl.disconnect();
      g.disconnect();
    };
  }

  private kick(dst: AudioNode, t: number, k: number, deep: boolean): void {
    this.osc(dst, 'sine', 150, deep ? 38 : 48, t, 0.09, 0.95 * k, 0.002, deep ? 0.45 : 0.28);
    this.osc(dst, 'triangle', 900, 120, t, 0.02, 0.25 * k, 0.001, 0.03);
  }
  private subDrop(dst: AudioNode, t: number): void {
    this.stats.drops++;
    this.osc(dst, 'sine', 62, 28, t, 2.2, 1.2, 0.01, 2.6);
    this.noise(dst, this.bank.brown, 'lowpass', 300, 0.7, t, 0.8, 0.005, 1.4, 60);
    this.noise(dst, this.bank.white, 'highpass', 5000, 0.6, t, 0.25, 0.002, 2.2, 2500);
  }
  private hat(dst: AudioNode, t: number, amp: number, decay: number, f: number): void {
    this.noise(dst, this.bank.white, 'highpass', f, 0.7, t, amp, 0.001, decay);
  }
  private clap(dst: AudioNode, t: number, amp: number): void {
    for (let i = 0; i < 3; i++) this.noise(dst, this.bank.white, 'bandpass', 1500, 1.1, t + i * 0.011, amp, 0.001, 0.05);
    this.noise(dst, this.bank.pink, 'bandpass', 1300, 0.9, t + 0.033, amp * 0.7, 0.002, 0.15);
  }
  private snare(dst: AudioNode, t: number, amp: number): void {
    this.noise(dst, this.bank.white, 'bandpass', 2200, 0.8, t, amp, 0.001, 0.08);
    this.osc(dst, 'triangle', 220, 170, t, 0.05, amp * 0.6, 0.001, 0.06);
  }
  private bass(dst: AudioNode, t: number, f: number, amp: number, len: number): void {
    this.osc(dst, 'sawtooth', f, f, t, 0, amp * 0.45, 0.004, len);
    this.osc(dst, 'sine', f, f, t, 0, amp, 0.004, len);
  }
  private pluck(dst: AudioNode, t: number, f: number, amp: number): void {
    this.osc(dst, 'square', f, f, t, 0, amp, 0.002, 0.09);
  }
  private lead(dst: AudioNode, t: number, f: number, amp: number, len: number): void {
    this.osc(dst, 'sawtooth', f, f, t, 0, amp, 0.004, len);
    this.osc(dst, 'sawtooth', f * 1.008, f * 1.008, t, 0, amp * 0.8, 0.004, len);
  }
  private stab(dst: AudioNode, t: number, root: number, q: readonly number[], amp: number, len: number): void {
    for (let i = 0; i < 3; i++) {
      const f = mtof(root + q[i]);
      this.osc(dst, 'sawtooth', f * 0.995, f * 0.995, t, 0, amp * 0.5, 0.003, len);
      this.osc(dst, 'sawtooth', f * 1.006, f * 1.006, t, 0, amp * 0.5, 0.003, len);
    }
  }
  private riser(dst: AudioNode, t: number, len: number): void {
    this.noise(dst, this.bank.white, 'bandpass', 400, 2.5, t, 0.22, len * 0.9, len * 0.1, 9000);
    this.osc(dst, 'sawtooth', 110, 880, t, len, 0.05, len * 0.9, len * 0.1);
  }
  private reverseSwell(t: number, spb: number): void {
    // the silent beat: nothing but a breath of reverse cymbal sucking into the drop
    this.noise(this.pa!, this.bank.white, 'highpass', 3000, 0.6, t, 0.16, spb * 0.95, 0.02, 9000);
  }

  // ─────────────────────────────── one-shots ───────────────────────────────

  private delayOf(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / SOUND;
  }
  private distTo(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** The drop arrived: the crowd roars. */
  dropRoar(): void {
    this.swell = 1;
    this.cheerCb(this.dist, 30, 3);
  }

  /** People struck / scattered near p: screams. */
  scream(p: Vec3Like, n: number): void {
    this.panicCb(this.distTo(p), Math.min(30, n));
  }

  /** The scratched record: the needle skids, the set stops. */
  scratch(): void {
    if (!this.built) return;
    const now = this.ac.currentTime;
    if (now - this.lastScratch < 1) return;
    this.lastScratch = now;
    this.stats.scratches++;
    const t = now + 0.01 + this.dist / SOUND;
    const dst = this.lp!;
    this.osc(dst, 'sawtooth', 420, 90, t, 0.18, 0.25, 0.005, 0.2);
    this.osc(dst, 'sawtooth', 120, 520, t + 0.2, 0.14, 0.22, 0.005, 0.16);
    this.osc(dst, 'sawtooth', 500, 60, t + 0.38, 0.35, 0.2, 0.005, 0.4);
    this.noise(dst, this.bank.white, 'bandpass', 2500, 1.5, t, 0.2, 0.005, 0.7, 600);
    this.panicCb(this.dist, 25);
  }

  /** One-shot effects at a LOCAL point. */
  fx(kind: 'squeal' | 'whoosh' | 'hiss' | 'pop' | 'clang' | 'crash' | 'thud', p: Vec3Like, k = 1): void {
    if (!this.built) return;
    const d = this.distTo(p);
    const g = this.gainFor(d, kind === 'squeal' || kind === 'crash' ? 1600 : 800);
    if (g <= 0.001) return;
    this.stats.fx++;
    const t = this.ac.currentTime + 0.01 + this.delayOf(p);
    const dst = this.mixer.buses.sfx.input;
    const a = g * Math.min(1.5, k);
    switch (kind) {
      case 'squeal':
        this.stats.squeals++;
        this.osc(dst, 'sine', 2300, 3100, t, 1.4, 0.16 * a, 0.08, 1.4);
        this.osc(dst, 'sine', 4600, 6200, t + 0.1, 1.2, 0.05 * a, 0.08, 1.2);
        break;
      case 'whoosh':
        this.noise(dst, this.bank.pink, 'bandpass', 500, 0.8, t, 0.35 * a, 0.03, 0.7, 180);
        this.noise(dst, this.bank.brown, 'lowpass', 300, 0.6, t, 0.4 * a, 0.02, 0.6);
        break;
      case 'hiss':
        this.noise(dst, this.bank.white, 'highpass', 2500, 0.5, t, 0.3 * a, 0.01, 1.1, 1200);
        break;
      case 'pop':
        this.osc(dst, 'sine', 180, 60, t, 0.12, 0.6 * a, 0.002, 0.18);
        this.noise(dst, this.bank.white, 'highpass', 1800, 0.6, t, 0.4 * a, 0.001, 0.1);
        this.noise(dst, this.bank.pink, 'bandpass', 4000, 0.8, t + 0.05, 0.08 * a, 0.2, 2.2, 2500);
        break;
      case 'clang':
        for (const f of [420, 1130, 1780, 2990]) this.osc(dst, 'sine', f, f * 0.98, t, 0.5, 0.12 * a, 0.001, 0.5);
        this.noise(dst, this.bank.white, 'bandpass', 3000, 1, t, 0.2 * a, 0.001, 0.05);
        break;
      case 'crash':
        this.noise(dst, this.bank.brown, 'lowpass', 900, 0.7, t, 0.9 * a, 0.003, 0.9, 150);
        this.noise(dst, this.bank.white, 'highpass', 2500, 0.6, t, 0.35 * a, 0.002, 0.6);
        for (const f of [310, 870, 1530]) this.osc(dst, 'sine', f, f * 0.95, t, 0.8, 0.08 * a, 0.001, 0.8);
        break;
      case 'thud':
        this.osc(dst, 'sine', 90, 34, t, 0.3, 0.9 * a, 0.003, 0.5);
        this.noise(dst, this.bank.brown, 'lowpass', 500, 0.7, t, 0.7 * a, 0.004, 0.8, 90);
        break;
    }
  }

  state(): Record<string, unknown> {
    return { on: this.on, dist: Math.round(this.dist), ...this.stats };
  }

  clear(): void {
    this.on = false;
    this.nextStep = -1;
    if (this.master) this.master.gain.setTargetAtTime(0, this.ac.currentTime, 0.05);
    if (this.roarG) this.roarG.gain.setTargetAtTime(0, this.ac.currentTime, 0.05);
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
      } catch {
        /* stopped */
      }
    }
    for (const n of this.nodes) n.disconnect();
    this.srcs.length = 0;
    this.nodes.length = 0;
    this.chG.length = 0;
    this.chP.length = 0;
    this.built = false;
  }
}
