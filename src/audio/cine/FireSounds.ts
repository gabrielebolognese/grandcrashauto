import type { GameContext } from '../../game/contracts';
import type { SfxBank } from '../bakes';
import type { Held, Sfx } from '../Sfx';
import { setSmooth, type Listener, type Vec3Like } from '../Voices';
import { CINE } from './config';

const SLOTS = 3;
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** D05's FireWhirl fields we read (public on WildfireSystem.whirl; checked at runtime, absent = event position only). */
interface WhirlPeek {
  active: boolean;
  ax: number;
  az: number;
  y: number;
  strength: number;
  height: number;
}

interface Slot {
  h: Held | null;
  roarG: GainNode | null;
  roarLp: BiquadFilterNode | null;
  subG: GainNode | null;
  crackG: GainNode | null;
  crackBp: BiquadFilterNode | null;
  sapG: GainNode | null;
  sapBp: BiquadFilterNode | null;
  /** audio-clock time of the last 'wildfire.cluster' for this fire (< 0 = free) */
  seen: number;
  /** target (event) and current (smoothed) centre, LOCAL */
  tx: number;
  ty: number;
  tz: number;
  cx: number;
  cy: number;
  cz: number;
  int: number;
  cells: number;
  /** radius m (cells are 16 m) */
  R: number;
  level: number;
  ph: number;
  popAt: number;
  sapAt: number;
  trunkAt: number;
  retryAt: number;
}

export interface FireSoundStats {
  fires: number;
  voiced: number;
  pops: number;
  saps: number;
  trunks: number;
  whirls: number;
  whoomps: number;
  dropped: number;
}

/**
 * F11 slice 6 · wildfire (T6 ask, D05 events). The 3 nearest fires ('wildfire.cluster', 1 Hz) each get ONE held voice
 * placed on the fire's edge nearest the camera (inside the fire it is all around you): a breathing brown-noise roar
 * (louder, brighter in wind; a firestorm sub under huge fires), the baked burning bed, crackle and sap pops scheduled
 * ≤ 0.25 s ahead on the audio clock (no per-pop voices), and trunks splitting (`structCrack` wood) near you.
 * 'wildfire.whirl': a held vortex howl (two resonant bands swept by an audio-rate rotation LFO + a debris whoosh AM +
 * a low roar) that follows D05's whirl and dies gliding down; it spins up with a WHOOMP heard d / 343 s late.
 * 'wildfire.ignite' (≥ minCells at once: napalm, a fireball, a burning crown landing): a WHOOMP, token-bucketed.
 * Allocation-free per frame; slot positions are LOCAL and shifted on 'originShift'.
 */
export class FireSounds {
  private readonly slots: Slot[] = [];
  private wh: Held | null = null;
  private whBp1: BiquadFilterNode | null = null;
  private whBp2: BiquadFilterNode | null = null;
  private whLow: GainNode | null = null;
  private whOn = false;
  private whX = 0;
  private whY = 0;
  private whZ = 0;
  private whH = 45;
  private whS = 0;
  private whT = 0;
  /** a `sound whirl` test: D05's real whirl state is not read */
  private whTest = false;
  private tokens = 2;
  private tokT = 0;
  private readonly p: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly stats: FireSoundStats = { fires: 0, voiced: 0, pops: 0, saps: 0, trunks: 0, whirls: 0, whoomps: 0, dropped: 0 };

  constructor(
    private readonly ctx: GameContext,
    private readonly ac: AudioContext,
    private readonly sfx: Sfx,
    private readonly listener: Listener,
    private readonly bank: SfxBank,
  ) {
    for (let i = 0; i < SLOTS; i++) {
      this.slots.push({
        h: null, roarG: null, roarLp: null, subG: null, crackG: null, crackBp: null, sapG: null, sapBp: null,
        seen: -1, tx: 0, ty: 0, tz: 0, cx: 0, cy: 0, cz: 0, int: 0, cells: 0, R: 0, level: 0, ph: Math.random() * 50,
        popAt: 0, sapAt: 0, trunkAt: 0, retryAt: 0,
      });
    }
  }

  /** True while F11 voices the fire (D05 keeps its own fallback quiet then). */
  get active(): boolean {
    return CINE.fire.enabled;
  }

  // ─────────────────────────────── events ───────────────────────────────
  onCluster(e: { position: Vec3Like; intensity: number; cells: number }): void {
    if (!CINE.fire.enabled) return;
    const now = this.ac.currentTime;
    const x = e.position.x, y = e.position.y, z = e.position.z;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    const cells = Math.max(1, e.cells || 1);
    const R = 9 * Math.sqrt(cells);
    let best: Slot | null = null;
    let bd = Infinity;
    for (const s of this.slots) {
      if (s.seen < 0) continue;
      const reach = Math.max(50, R + s.R);
      const d2 = (s.tx - x) ** 2 + (s.tz - z) ** 2;
      if (d2 < reach * reach && d2 < bd) {
        bd = d2;
        best = s;
      }
    }
    if (!best) {
      // a free slot, else the stalest (a fire that left the 3 nearest stops being refreshed)
      let stale = Infinity;
      for (const s of this.slots) {
        const age = s.seen < 0 ? -Infinity : s.seen;
        if (age < stale) {
          stale = age;
          best = s;
        }
      }
      if (!best) return;
      if (best.h) {
        best.h.stop(1.2);
        best.h = null;
      }
      best.cx = x;
      best.cy = y;
      best.cz = z;
      best.level = 0;
      best.popAt = best.sapAt = now;
      best.trunkAt = now + rnd(1, 4);
      best.retryAt = 0;
      this.stats.fires++;
    }
    best.seen = now;
    best.tx = x;
    best.ty = y;
    best.tz = z;
    best.int = clamp(e.intensity || 0, 0, 1);
    best.cells = cells;
    best.R = R;
  }

  onWhirl(e: { phase: 'start' | 'end'; position: Vec3Like }): void {
    if (!CINE.fire.enabled) return;
    if (e.phase === 'start') {
      this.whOn = true;
      this.whTest = false;
      this.whX = e.position.x;
      this.whY = e.position.y;
      this.whZ = e.position.z;
      this.whT = 0;
      this.stats.whirls++;
      const W = CINE.fire.whirl;
      if (W.whoomp > 0) this.whoomp(e.position, 0.9, W.whoomp * CINE.fire.ignite.level, W.ref, W.maxDist);
    } else this.whOn = false;
  }

  onIgnite(e: { position: Vec3Like; radius: number; cells: number; source: string }): void {
    const I = CINE.fire.ignite;
    if (!CINE.fire.enabled || e.cells < I.minCells) return;
    if (this.tokens < 1) {
      this.stats.dropped++;
      return;
    }
    this.tokens -= 1;
    const sz = clamp(Math.log2(e.cells / I.minCells) / 5, 0, 1);
    this.whoomp(e.position, sz, I.level, I.ref + 0.5 * e.radius, I.maxDist);
  }

  private whoomp(pos: Vec3Like, sz: number, level: number, ref: number, maxDist: number): void {
    const L = this.listener.pos;
    const d = Math.sqrt((pos.x - L.x) ** 2 + (pos.y - L.y) ** 2 + (pos.z - L.z) ** 2);
    if (d > maxDist) return;
    if (this.sfx.fireWhoomp(pos, sz, level, ref, maxDist, d / 343)) this.stats.whoomps++;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** live = the world simulates and is heard (driving / title / menu); otherwise the fires fade to silence. */
  update(rdt: number, live: boolean): void {
    const F = CINE.fire;
    if (!F.enabled) {
      this.clear();
      return;
    }
    const I = F.ignite;
    this.tokT += rdt;
    if (this.tokT > 0.1) {
      this.tokens = Math.min(I.burst, this.tokens + this.tokT * I.perSecond);
      this.tokT = 0;
    }
    const now = this.ac.currentTime;
    const L = this.listener.pos;
    const wv = this.ctx.env.wind;
    const wk = wv ? clamp(Math.sqrt(wv.x * wv.x + wv.z * wv.z) / F.windFull, 0, 1) : 0;
    const phone = this.ctx.quality.isMobile;
    const ks = 1 - Math.exp(-rdt / 1.2);
    let voiced = 0;
    for (const s of this.slots) {
      if (s.seen < 0) continue;
      if (now - s.seen > F.forget) {
        if (s.h) s.h.stop(1.8);
        s.h = null;
        s.seen = -1;
        continue;
      }
      s.cx += (s.tx - s.cx) * ks;
      s.cy += (s.ty - s.cy) * ks;
      s.cz += (s.tz - s.cz) * ks;
      // the edge of the fire nearest you (inside it: around you)
      const dx = L.x - s.cx, dz = L.z - s.cz;
      const dh = Math.sqrt(dx * dx + dz * dz);
      const edge = s.R * 0.75;
      let px: number, pz: number;
      if (dh > edge) {
        px = s.cx + (dx / dh) * edge;
        pz = s.cz + (dz / dh) * edge;
      } else {
        px = L.x;
        pz = L.z;
      }
      const py = s.cy;
      const dd = Math.sqrt((px - L.x) ** 2 + (py - L.y) ** 2 + (pz - L.z) ** 2);
      const size = clamp(Math.sqrt(s.cells) / F.fullCells, 0, 1);
      const target = live ? F.level * (0.3 + 0.7 * s.int) * (0.3 + 0.7 * size) : 0;
      const maxD = Math.min(F.maxDist, 1200 + 10 * s.R);
      if (!s.h) {
        if (target > 0.01 && dd < maxD * 0.95 && now >= s.retryAt) {
          this.p.x = px;
          this.p.y = py;
          this.p.z = pz;
          if (!this.start(s, this.p, F.ref + 0.5 * s.R, maxD)) s.retryAt = now + 1.5;
        }
        if (!s.h) continue;
      }
      const h = s.h;
      if (h.dead || dd > maxD) {
        if (!h.dead) h.stop(1);
        s.h = null;
        s.retryAt = now + 1;
        continue;
      }
      voiced++;
      h.pos.set(px, py, pz);
      s.level += (target - s.level) * Math.min(1, rdt * 1.5);
      h.base = s.level;
      // a fire breathes in gusts (two slow sines per fire) and roars brighter in wind
      s.ph += rdt;
      const br = 0.78 + 0.22 * Math.sin(s.ph * 1.3) * Math.sin(s.ph * 0.37 + 1) + 0.12 * wk * Math.sin(s.ph * 2.9 + 2);
      const inside = dh < edge ? 1 : 0;
      setSmooth(this.ac, s.roarG!.gain, F.roar * (0.3 + 0.7 * size) * br * (1 + 0.4 * wk) * (1 + 0.25 * inside), 0.25, 1e-3);
      setSmooth(this.ac, s.roarLp!.frequency, 140 + 620 * size * br * (0.7 + 0.3 * s.int) * (1 + 0.5 * wk + 0.6 * inside), 0.3, 1e-2);
      const storm = clamp((s.cells - F.storm.cells) / (3 * F.storm.cells), 0, 1);
      setSmooth(this.ac, s.subG!.gain, storm * F.storm.level * (phone ? F.phoneSub : 1) * (0.75 + 0.25 * Math.sin(s.ph * 0.9)), 0.4, 1e-3);
      this.pops(s, now, size);
      // trunks splitting near you (one-shot voices, rare)
      const T = F.trunk;
      if (live && size > 0.35 && dd < T.near && now >= s.trunkAt) {
        s.trunkAt = now + rnd(T.every[0], T.every[1]) / (0.5 + size);
        const a = Math.random() * Math.PI * 2, r = s.R * Math.sqrt(Math.random()) * 0.8;
        this.p.x = s.cx + Math.cos(a) * r;
        this.p.y = s.cy + rnd(2, 8);
        this.p.z = s.cz + Math.sin(a) * r;
        if (this.sfx.structCrack(this.p, 'wood', rnd(0.08, 0.3), T.level, 25, T.near * 2)) this.stats.trunks++;
      }
    }
    this.stats.voiced = voiced;
    this.updateWhirl(rdt, live);
  }

  /** Crackle + sap pops, scheduled up to 0.25 s ahead on two gains (≤ 12 events per frame each). */
  private pops(s: Slot, now: number, size: number): void {
    const F = CINE.fire;
    const C = F.crackle;
    const rate = C.rate * (0.25 + 0.75 * s.int) * (0.35 + 0.65 * size);
    if (s.popAt < now) s.popAt = now + 0.01;
    const g = s.crackG!.gain, f = s.crackBp!.frequency;
    for (let k = 0; k < 12 && s.popAt < now + 0.25; k++) {
      const a = C.level * (0.12 + 0.88 * Math.random() ** 3);
      g.setValueAtTime(a, s.popAt);
      g.setTargetAtTime(0, s.popAt + 0.002, rnd(0.003, 0.018));
      f.setValueAtTime(rnd(C.hzMin, C.hzMax), s.popAt);
      s.popAt += -Math.log(1 - Math.random() * 0.999) / rate;
      this.stats.pops++;
    }
    const S = F.sap;
    const srate = S.rate * (0.2 + 0.8 * s.int) * (0.3 + 0.7 * size);
    if (s.sapAt < now) s.sapAt = now + 0.01;
    const sg = s.sapG!.gain, sf = s.sapBp!.frequency;
    for (let k = 0; k < 12 && s.sapAt < now + 0.25; k++) {
      sg.setValueAtTime(S.level * rnd(0.35, 1), s.sapAt);
      sg.setTargetAtTime(0, s.sapAt + 0.003, rnd(0.02, 0.07));
      sf.setValueAtTime(rnd(240, 720), s.sapAt);
      s.sapAt += -Math.log(1 - Math.random() * 0.999) / srate;
      this.stats.saps++;
    }
  }

  private loop(buf: AudioBuffer, v: Held['v'], t: number, rate = 1): AudioBufferSourceNode {
    const s = this.ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    v.src(s, t, t + 3600, Math.random() * Math.max(0, buf.duration - 1));
    return s;
  }

  private start(s: Slot, pos: Vec3Like, ref: number, maxDist: number): boolean {
    const brown = this.bank.brown, white = this.bank.white;
    if (!brown || !white) return false;
    const h = this.sfx.holdVoice('sfx', 6, pos, { send: 0.3, ref, maxDist, gain: 0 });
    if (!h) return false;
    const ac = this.ac;
    const v = h.v;
    const t = this.sfx.now + 0.01;
    const F = CINE.fire;
    // roar: brown noise under a breathing lowpass
    const roarLp = v.add(ac.createBiquadFilter());
    roarLp.type = 'lowpass';
    roarLp.frequency.value = 300;
    roarLp.Q.value = 0.8;
    const roarG = v.add(ac.createGain());
    roarG.gain.value = 0;
    this.loop(brown, v, t, 0.9).connect(roarLp);
    roarLp.connect(roarG);
    roarG.connect(v.out);
    // firestorm sub: the same brown, slowed, under 70 Hz
    const subLp = v.add(ac.createBiquadFilter());
    subLp.type = 'lowpass';
    subLp.frequency.value = 70;
    subLp.Q.value = 1.1;
    const subG = v.add(ac.createGain());
    subG.gain.value = 0;
    this.loop(brown, v, t, 0.55).connect(subLp);
    subLp.connect(subG);
    subG.connect(v.out);
    // the burning bed (baked fire loop: crackle-rich roar)
    if (this.bank.fire) {
      const bedG = v.add(ac.createGain());
      bedG.gain.value = F.bed;
      this.loop(this.bank.fire, v, t, rnd(0.85, 1.1)).connect(bedG);
      bedG.connect(v.out);
    }
    // crackle + sap: white noise through bands, gated by scheduled pops
    const white1 = this.loop(white, v, t);
    const crackBp = v.add(ac.createBiquadFilter());
    crackBp.type = 'bandpass';
    crackBp.frequency.value = 3000;
    crackBp.Q.value = 1.4;
    const crackG = v.add(ac.createGain());
    crackG.gain.value = 0;
    white1.connect(crackBp);
    crackBp.connect(crackG);
    crackG.connect(v.out);
    const sapBp = v.add(ac.createBiquadFilter());
    sapBp.type = 'bandpass';
    sapBp.frequency.value = 450;
    sapBp.Q.value = 2.2;
    const sapG = v.add(ac.createGain());
    sapG.gain.value = 0;
    white1.connect(sapBp);
    sapBp.connect(sapG);
    sapG.connect(v.out);
    s.h = h;
    s.roarG = roarG;
    s.roarLp = roarLp;
    s.subG = subG;
    s.crackG = crackG;
    s.crackBp = crackBp;
    s.sapG = sapG;
    s.sapBp = sapBp;
    s.popAt = s.sapAt = t + 0.05;
    return true;
  }

  // ─────────────────────────────── the whirl ───────────────────────────────
  private updateWhirl(rdt: number, live: boolean): void {
    const W = CINE.fire.whirl;
    const peek = (this.ctx.fire as unknown as { whirl?: WhirlPeek } | undefined)?.whirl;
    const real = !this.whTest && !!peek && typeof peek.ax === 'number' && typeof peek.strength === 'number';
    if (real && this.whOn && !peek!.active) this.whOn = false;
    let strength: number;
    if (real && peek!.active) {
      const off = this.ctx.origin.offset;
      this.whX = peek!.ax - off.x;
      this.whY = peek!.y;
      this.whZ = peek!.az - off.z;
      this.whH = peek!.height || 45;
      strength = clamp(peek!.strength, 0, 1);
    } else {
      this.whT += rdt;
      strength = this.whOn ? Math.min(1, this.whT / 2.2) : 0;
    }
    this.whS += (strength - this.whS) * Math.min(1, rdt * 3);
    const L = this.listener.pos;
    const py = this.whY + this.whH * 0.3;
    const d = Math.sqrt((this.whX - L.x) ** 2 + (py - L.y) ** 2 + (this.whZ - L.z) ** 2);
    if (!this.wh) {
      if (!this.whOn || !live || d > W.maxDist * 0.95) return;
      this.p.x = this.whX;
      this.p.y = py;
      this.p.z = this.whZ;
      if (!this.startWhirl(this.p)) {
        this.whOn = false; // no retry storm: the next whirl tries again
        return;
      }
    }
    const h = this.wh!;
    if (h.dead || d > W.maxDist) {
      if (!h.dead) h.stop(1);
      this.wh = null;
      return;
    }
    h.pos.set(this.whX, py, this.whZ);
    h.base = live ? W.level * this.whS : 0;
    if (!this.whOn && this.whS < 0.02) {
      h.stop(0.5);
      this.wh = null;
      return;
    }
    // taller whirls howl lower; the howl rises with strength and sags as it dies
    const hz = (W.hz / Math.sqrt(Math.max(0.3, this.whH / 45))) * (0.6 + 0.5 * this.whS);
    setSmooth(this.ac, this.whBp1!.frequency, hz, 0.3, 1e-2);
    setSmooth(this.ac, this.whBp2!.frequency, hz * 1.52, 0.3, 1e-2);
    setSmooth(this.ac, this.whLow!.gain, 0.8 * this.whS, 0.3, 1e-3);
  }

  private startWhirl(pos: Vec3Like): boolean {
    const W = CINE.fire.whirl;
    const pink = this.bank.pink, brown = this.bank.brown;
    if (!pink || !brown) return false;
    const h = this.sfx.holdVoice('sfx', 7, pos, { send: 0.4, ref: W.ref, maxDist: W.maxDist, gain: 0 });
    if (!h) return false;
    const ac = this.ac;
    const v = h.v;
    const t = this.sfx.now + 0.01;
    const src = this.loop(pink, v, t);
    // the vortex whistle: two resonant bands, swept by the rotation (audio-rate LFO on their frequency)
    const bp1 = v.add(ac.createBiquadFilter());
    bp1.type = 'bandpass';
    bp1.frequency.value = W.hz;
    bp1.Q.value = 9;
    const bp2 = v.add(ac.createBiquadFilter());
    bp2.type = 'bandpass';
    bp2.frequency.value = W.hz * 1.52;
    bp2.Q.value = 12;
    const rot = ac.createOscillator();
    rot.type = 'sine';
    rot.frequency.value = rnd(0.7, 1.1);
    const rotD = v.add(ac.createGain());
    rotD.gain.value = W.hz * 0.18;
    rot.connect(rotD);
    rotD.connect(bp1.frequency);
    rotD.connect(bp2.frequency);
    v.src(rot, t, t + 3600);
    const howl = v.add(ac.createGain());
    howl.gain.value = 2.2;
    src.connect(bp1);
    src.connect(bp2);
    bp1.connect(howl);
    bp2.connect(howl);
    // debris whoosh: the howl's level swings with the rotation (AM, a bit faster than the sweep)
    const am = ac.createOscillator();
    am.type = 'sine';
    am.frequency.value = rnd(1.4, 2.0);
    const amD = v.add(ac.createGain());
    amD.gain.value = 0.35;
    const amG = v.add(ac.createGain());
    amG.gain.value = 0.65;
    am.connect(amD);
    amD.connect(amG.gain);
    v.src(am, t, t + 3600);
    howl.connect(amG);
    amG.connect(v.out);
    // low roar of the column
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 130;
    lp.Q.value = 0.9;
    const low = v.add(ac.createGain());
    low.gain.value = 0;
    this.loop(brown, v, t, 0.8).connect(lp);
    lp.connect(low);
    low.connect(v.out);
    this.wh = h;
    this.whBp1 = bp1;
    this.whBp2 = bp2;
    this.whLow = low;
    return true;
  }

  // ─────────────────────────────── plumbing ───────────────────────────────
  shift(dx: number, dz: number): void {
    for (const s of this.slots) {
      s.tx -= dx;
      s.tz -= dz;
      s.cx -= dx;
      s.cz -= dz;
    }
    this.whX -= dx;
    this.whZ -= dz;
  }

  clear(): void {
    for (const s of this.slots) {
      if (s.h) s.h.stop(0.4);
      s.h = null;
      s.seen = -1;
    }
    if (this.wh) this.wh.stop(0.4);
    this.wh = null;
    this.whOn = false;
    this.whS = 0;
  }

  /** `sound fire [DIST] [CELLS]`: a test fire DIST m ahead (audio only); `sound whirl [DIST]`. */
  test(kind: 'fire' | 'whirl' | 'whoomp', dist: number, cells: number): string {
    const cam = this.ctx.engine.camera;
    const L = this.listener.pos;
    const fx = -cam.matrixWorld.elements[8], fz = -cam.matrixWorld.elements[10];
    const fl = Math.sqrt(fx * fx + fz * fz) || 1;
    this.p.x = L.x + (fx / fl) * dist;
    this.p.z = L.z + (fz / fl) * dist;
    let gy = L.y - 1.6;
    try {
      const g = this.ctx.world.groundHeightAt(this.p.x, this.p.z);
      if (Number.isFinite(g)) gy = g;
    } catch {
      /* camera height */
    }
    this.p.y = gy + 2;
    if (kind === 'whirl') {
      this.onWhirl({ phase: 'start', position: this.p });
      this.whTest = true;
      return `🌪️ test whirl ${Math.round(dist)} m ahead (sound only; it howls until \`sound whirl off\` or a real whirl ends)`;
    }
    if (kind === 'whoomp') {
      this.onIgnite({ position: this.p, radius: 30, cells: Math.max(6, cells), source: 'test' });
      return `🔥 whoomp ${Math.round(dist)} m ahead (arrives in ${(dist / 343).toFixed(1)} s)`;
    }
    // a test fire is refreshed by hand: it fades after `forget` s like a real one (refresh it for 8 s)
    const pos = { x: this.p.x, y: this.p.y, z: this.p.z };
    const c = Math.max(1, cells);
    let n = 0;
    const tick = (): void => {
      this.onCluster({ position: pos, intensity: 0.9, cells: c });
      if (++n < 8) setTimeout(tick, 1000);
    };
    tick();
    return `🔥 test fire ${Math.round(dist)} m ahead (${c} cells, ~${Math.round(9 * Math.sqrt(c))} m radius, 8 s; sound only: light a real one with \`forest fire 300\` / \`fire ignite\`)`;
  }

  whirlOff(): void {
    this.whOn = false;
    this.whTest = false;
  }

  state(): FireSoundStats & { enabled: boolean; whirl: number; slots: number[] } {
    return { ...this.stats, enabled: CINE.fire.enabled, whirl: Math.round(this.whS * 100) / 100, slots: this.slots.map((s) => (s.seen < 0 ? 0 : s.cells)) };
  }
}
