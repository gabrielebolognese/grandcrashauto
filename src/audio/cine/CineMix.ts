import * as THREE from 'three';
import type { GameEvents, GameState } from '../../core/events';
import type { GameContext } from '../../game/contracts';
import type { Mixer } from '../Mixer';
import type { Held, Sfx } from '../Sfx';
import { TAPE, type Listener, type Vec3Like } from '../Voices';
import { CINE } from './config';

/** Audio.later: run fn when the sound from pos reaches the listener (distance / 343 s). */
export type LaterFn = (pos: Vec3Like, fn: (pos: THREE.Vector3, dist: number) => void, maxDist?: number) => void;

type Tier = 'small' | 'medium' | 'huge' | 'nuke';
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const SIM: ReadonlySet<GameState> = new Set<GameState>(['driving', 'title', 'menu']);

interface Pass {
  id: number;
  held: Held;
  pos: THREE.Vector3;
}

/**
 * F11 · the cinematic mix (src/audio/cine): the sub layer under every F01 blast tier, the pressure duck + ear ringing +
 * glass rain of a close blast / a passing F02 front, the slow-motion tape stretch (TAPE: one-shots pitched + slowed,
 * world lowpass, reverb +6 dB, heartbeat, F08's whoosh / snap, engine loops sag), distance-delayed sonic booms with a
 * rumble tail and a shake, Doppler pass-bys of fast sky planes, big-moment musical hits, falling trees' crack.
 *
 * Writes `mixer.cine` (pressure gain, world cutoff cap, reverb send) and `TAPE` every frame; everything else is
 * one-shots through Sfx (pooled voices, priorities 4–10). Settings → Audio "Cinematic mix" (settings.cineMix) turns
 * all of it off, "Ear ringing" (settings.earRinging) only the ring. Main thread cost: a few multiplies per frame + a
 * 5 Hz sky-plane scan.
 */
export class CineMix {
  /** Smoothed effective time scale (1 = real time). */
  private s = 1;
  private beatT = 0;
  private slowOn = false;
  private slowFreeze = false;
  // pressure duck (ctx time)
  private duckAt = -1;
  /** T6-N05 ice: the listener went under (audio clock start, hold s, lowpass Hz, dB): see muffle() */
  private mufAt = -1;
  private mufHold = 0;
  private mufCut = 300;
  private mufDb = 6;
  private duckK = 0;
  private duckHold = 0;
  private ringUntil = -1;
  private rainAt = -1;
  private rainN = 0;
  private hitAt = -100;
  private treeTok = 2;
  // Doppler
  private readonly passes: Pass[] = [];
  private readonly cool = new Map<number, number>();
  private scanT = 0;
  private readonly rel = new THREE.Vector3();
  private readonly stats = { subs: 0, ducks: 0, rings: 0, rains: 0, booms: 0, passes: 0, hits: 0, trees: 0, slowmo: 0, beats: 0 };
  /** Last values written to the mixer (agent state). */
  private pressure = 1;
  private cutoff = 20000;

  constructor(
    private readonly ctx: GameContext,
    private readonly ac: AudioContext,
    private readonly mixer: Mixer,
    private readonly sfx: Sfx,
    private readonly listener: Listener,
    private readonly later: LaterFn,
    private readonly pending: () => number,
  ) {}

  /** Settings → Audio → Cinematic mix (default on). */
  get on(): boolean {
    return this.ctx.settings.values.cineMix !== false;
  }

  private get ear(): boolean {
    return this.ctx.settings.values.earRinging !== false;
  }

  private get phone(): boolean {
    return this.ctx.quality.isMobile;
  }

  // ─────────────────────────────── events ───────────────────────────────
  /** F01 blast: the sub layer (distance-delayed) + a pressure duck when it is close. camD = camera distance. */
  onBlast(e: GameEvents['blast'], camD: number): void {
    if (!this.on) return;
    const tier = e.tier as Tier;
    const S = CINE.sub;
    if (S.enabled) {
      const row = S[tier];
      if (row) {
        const ph = this.phone;
        const secs = row[0] * (ph ? S.phoneTail : 1);
        const lvl = row[1] * (ph ? S.phone : 1);
        const maxD = row[2];
        const nuke = tier === 'nuke';
        this.later(
          e.position,
          (p) => {
            if (this.sfx.subLayer(p, secs, lvl, S.ref * (1 + row[0]), maxD, nuke)) this.stats.subs++;
          },
          maxD,
        );
      }
    }
    const D = CINE.duck;
    if (!D.enabled) return;
    let k = 0;
    if (tier === 'nuke' && camD < D.nukeDist) k = 1;
    else if ((tier === 'huge' || tier === 'nuke') && camD < D.hugeDist) k = 0.6 + 0.4 * (1 - camD / D.hugeDist);
    else if (tier === 'medium' && camD < D.mediumDist) k = 0.45 + 0.35 * (1 - camD / D.mediumDist);
    if (k > 0) this.later(e.position, () => this.hit(k), D.nukeDist + 100);
  }

  /** F02: the shock front passed the camera (strength 0..1). */
  front(strength: number): void {
    if (this.on && CINE.duck.enabled) this.hit(clamp(strength, 0, 1));
  }

  /** The air punched out of the mix: −12 dB world + lowpass for 0.4–1.5 s, the ear ring, glass raining after. */
  hit(k: number): void {
    const now = this.ac.currentTime;
    const D = CINE.duck;
    // a second front (an echo, another wave) never cuts a deeper duck short
    const left = this.duckLeft(now);
    if (k <= left) return;
    this.duckK = k;
    this.duckAt = now;
    this.duckHold = D.hold[0] + (D.hold[1] - D.hold[0]) * k;
    this.stats.ducks++;
    const R = CINE.ring;
    if (this.ear && k >= R.minK && now > this.ringUntil - 0.8) {
      this.ringUntil = now + R.seconds;
      this.sfx.earRing(R.hz, R.level * (0.5 + 0.5 * k), R.seconds * (0.7 + 0.3 * k));
      this.stats.rings++;
    }
    const G = CINE.glassRain;
    if (G.enabled && k >= G.minK) {
      const n = Math.round(G.min + (G.max - G.min) * k * (this.phone ? 0.5 : 1));
      if (this.rainAt < 0) this.rainAt = now + 1 + 2 * Math.random();
      this.rainN = Math.max(this.rainN, n);
    }
  }

  /**
   * T6-N05: the listener plunged through the ice: the world goes dark and muffled (lowpass `cutoff` Hz, −`db` dB)
   * for `seconds`, then surfaces over 0.7 s. No ear ring, no glass rain (that is hit()).
   */
  muffle(seconds: number, cutoff: number, db: number): void {
    if (!this.on) return;
    this.mufAt = this.ac.currentTime;
    this.mufHold = Math.max(0.1, seconds);
    this.mufCut = clamp(cutoff, 80, 8000);
    this.mufDb = clamp(db, 0, 24);
  }

  /** The duck depth still in force at `now` (0..1). */
  private duckLeft(now: number): number {
    if (this.duckAt < 0) return 0;
    const t = now - this.duckAt;
    if (t < this.duckHold) return this.duckK;
    const f = 1 - (t - this.duckHold) / Math.max(0.1, CINE.duck.recover);
    return f > 0 ? this.duckK * f * f : 0;
  }

  /** F08 bullet time switched on / off / to a freeze: the reverse swell in, the snap out. */
  onSlowmo(e: GameEvents['slowmo']): void {
    const St = CINE.stretch;
    if (!this.on || !St.enabled) {
      this.slowOn = e.on;
      return;
    }
    if (e.on && (!this.slowOn || e.freeze !== this.slowFreeze)) {
      this.sfx.slowSwell(St.whoosh, e.freeze);
      this.stats.slowmo++;
    } else if (!e.on && this.slowOn) this.sfx.slowSnap(St.whoosh);
    this.slowOn = e.on;
    this.slowFreeze = e.freeze;
  }

  /** 'sonicBoom' (F15 jets, F04 meteors, the gravity gun): the double crack arrives d / 343 s late, a rumble, a shake. */
  onSonicBoom(e: { position: THREE.Vector3; velocity: THREE.Vector3; mach?: number }): void {
    const B = CINE.sonicBoom;
    if (!B.enabled) return;
    const v = e.velocity;
    const mach = e.mach ?? Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) / 343;
    const k = clamp(0.75 + 0.25 * mach, 0.7, 1.3) * B.level;
    this.later(
      e.position,
      (p, d) => {
        this.sfx.sonicBoom(p, k);
        this.stats.booms++;
        if (!this.on) return;
        this.sfx.subRumble(p, B.tail * (this.phone ? 0.6 : 1), B.tailLevel * (this.phone ? 0.5 : 1), 120, B.maxDist);
        const sh = B.shake * clamp(1 - d / 5000, 0.15, 1);
        if (sh > 0.02) this.ctx.cameraRig.shake(sh, 0.45);
      },
      B.maxDist,
    );
  }

  /** 'bigMoment' score > minScore: a musical hit (F14's stinger once it exists). */
  onBigMoment(e: { score: number; kind: string }): void {
    const H = CINE.hit;
    if (!this.on || !H.enabled || e.score <= H.minScore) return;
    const now = this.ac.currentTime;
    if (now - this.hitAt < H.gap) return;
    this.hitAt = now;
    // F14: the music answers with its own stinger (or swallows the moment into its drop) while it plays
    if (this.ctx.audio.music?.stinger('auto', e.score)) return;
    this.sfx.bigHit(H.level * clamp(0.7 + 0.15 * e.score, 0.8, 1.2));
    this.stats.hits++;
  }

  /** D01 'damage.destroyed': falling trees crack (titan trees deep and long). */
  onDestroyed(e: { kind: string; position: THREE.Vector3; size: number }): void {
    const T = CINE.trees;
    if (!this.on || !T.enabled || e.kind !== 'tree' || e.size < T.minSize || this.treeTok < 1) return;
    this.treeTok -= 1;
    const sz = clamp(e.size / 40, 0.15, 1);
    this.later(
      e.position,
      (p) => {
        if (this.sfx.structCrack(p, 'wood', sz, T.level, 15 + e.size, 2500 + e.size * 20)) this.stats.trees++;
      },
      2500 + e.size * 20,
    );
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(rdt: number, state: GameState): void {
    const now = this.ac.currentTime;
    const on = this.on;
    const St = CINE.stretch;
    // ── slow-motion stretch (effective time scale, smoothed in real time)
    const eff = on && St.enabled && SIM.has(state) ? clamp(this.ctx.engine.timeScale, 0, 1) : 1;
    this.s += (eff - this.s) * (1 - Math.exp(-rdt / Math.max(0.01, St.tau)));
    if (Math.abs(this.s - eff) < 1e-3) this.s = eff;
    const s = this.s;
    const rate = St.rate0 + (1 - St.rate0) * s;
    TAPE.rate = rate > 0.995 ? 1 : rate;
    TAPE.loop = St.loops ? TAPE.rate : 1;
    let cutoff = 20000;
    if (s < 0.97) cutoff = Math.min(20000, St.cutoff * Math.pow(20000 / St.cutoff, (Math.max(0.1, s) - 0.1) / 0.9));
    const send = Math.pow(10, (St.sendDb / 20) * clamp((1 - s) / 0.9, 0, 1));
    // heartbeat under deep slow motion (70 bpm lub-dub)
    if (s < St.heartBelow && state === 'driving') {
      this.beatT -= rdt;
      if (this.beatT <= 0) {
        this.beatT = 60 / Math.max(20, St.bpm);
        const depth = clamp((St.heartBelow - s) / (St.heartBelow * 0.5), 0.3, 1);
        this.sfx.heartbeat(St.heart * depth);
        this.stats.beats++;
      }
    } else this.beatT = 0.25;
    // ── pressure duck
    let pressure = 1;
    const k = on ? this.duckLeft(now) : 0;
    if (k > 0) {
      const D = CINE.duck;
      pressure = Math.pow(10, (-D.db * k) / 20);
      cutoff = Math.min(cutoff, 20000 * Math.pow(D.cutoff / 20000, k));
    } else if (this.duckAt >= 0 && now - this.duckAt > this.duckHold + CINE.duck.recover) this.duckAt = -1;
    if (this.mufAt >= 0) {
      const t = now - this.mufAt;
      const f = !on ? 0 : t < this.mufHold ? 1 : 1 - (t - this.mufHold) / 0.7;
      if (f > 0) {
        pressure *= Math.pow(10, (-this.mufDb * f) / 20);
        cutoff = Math.min(cutoff, 20000 * Math.pow(this.mufCut / 20000, f));
      } else this.mufAt = -1;
    }
    this.mixer.cine.pressure = pressure;
    this.mixer.cine.cutoff = cutoff;
    this.mixer.cine.send = send;
    this.pressure = pressure;
    this.cutoff = cutoff;
    // ── glass rain
    if (this.rainAt > 0 && now >= this.rainAt) {
      if (on && state === 'driving') {
        this.sfx.glassRain(this.rainN, CINE.glassRain.level, 2.2);
        this.stats.rains++;
      }
      this.rainAt = -1;
      this.rainN = 0;
    }
    this.treeTok = Math.min(2, this.treeTok + rdt * CINE.trees.perSecond);
    // ── Doppler pass-bys
    for (let i = this.passes.length - 1; i >= 0; i--) {
      const p = this.passes[i];
      if (p.held.dead) {
        this.passes.splice(i, 1);
        continue;
      }
      p.held.pos.copy(p.pos);
    }
    this.scanT -= rdt;
    if (this.scanT <= 0) {
      this.scanT = 0.2;
      if (on && state === 'driving') this.scan(now);
    }
  }

  /** 5 Hz: real sky planes on course to pass within `near` m in the next 3 s get a whoosh. */
  private scan(now: number): void {
    const P = CINE.doppler;
    const sky = this.ctx.skyTraffic;
    if (!P.enabled || !sky || this.passes.length >= P.max) return;
    const L = this.listener.pos;
    const planes = sky.all();
    for (let i = 0; i < planes.length && this.passes.length < P.max; i++) {
      const pl = planes[i];
      if (pl.down) continue;
      const v = pl.vel;
      const v2 = v.x * v.x + v.y * v.y + v.z * v.z;
      if (v2 < P.minSpeed * P.minSpeed) continue;
      const r = this.rel.set(pl.pos.x - L.x, pl.pos.y - L.y, pl.pos.z - L.z);
      const tStar = -(r.x * v.x + r.y * v.y + r.z * v.z) / v2;
      if (tStar < 0.3 || tStar > 3) continue;
      const mx = r.x + v.x * tStar;
      const my = r.y + v.y * tStar;
      const mz = r.z + v.z * tStar;
      if (mx * mx + my * my + mz * mz > P.near * P.near) continue;
      const c = this.cool.get(pl.id);
      if (c !== undefined && now < c) continue;
      this.cool.set(pl.id, now + 8);
      const h = this.sfx.dopplerPass(pl.pos, tStar, clamp(Math.sqrt(v2) / 300, 0, 1), P.level);
      if (!h) continue;
      this.passes.push({ id: pl.id, held: h, pos: pl.pos });
      this.stats.passes++;
    }
    if (this.cool.size > 64) for (const [id, t] of this.cool) if (now > t) this.cool.delete(id);
  }

  /** `mix test …`: one piece of the mix now (sub = a TIER sub layer 1 km ahead, arriving 2.9 s late). */
  test(kind: string, arg: string | undefined): string {
    const n = Number(arg);
    const St = CINE.stretch;
    switch (kind) {
      case 'sub': {
        const tier = (['small', 'medium', 'huge', 'nuke'].includes(arg ?? '') ? arg : 'huge') as Tier;
        const L = this.listener;
        const d = 1000;
        const pos = new THREE.Vector3(L.pos.x + L.fwd.x * d, L.pos.y, L.pos.z + L.fwd.z * d);
        const row = CINE.sub[tier];
        this.later(pos, (p) => this.sfx.subLayer(p, row[0], row[1], CINE.sub.ref * (1 + row[0]), Math.max(row[2], 2000), tier === 'nuke'), 5000);
        return `🔉 ${tier} sub layer 1 km ahead (arrives in ${(d / 343).toFixed(1)} s, ${row[0]} s long)`;
      }
      case 'duck':
      case 'ring':
      case 'rain': {
        const k = Number.isFinite(n) && n > 0 ? Math.min(1, n) : 0.9;
        if (kind === 'duck') this.hit(k);
        else if (kind === 'ring') this.sfx.earRing(CINE.ring.hz, CINE.ring.level, CINE.ring.seconds);
        else this.sfx.glassRain(Math.round(CINE.glassRain.min + (CINE.glassRain.max - CINE.glassRain.min) * k), CINE.glassRain.level, 2.2);
        return `👂 ${kind} ${k}`;
      }
      case 'hit':
        this.sfx.bigHit(CINE.hit.level);
        return '🥁 big-moment hit';
      case 'swell':
        this.sfx.slowSwell(St.whoosh, false);
        return 'slow-mo swell';
      case 'snap':
        this.sfx.slowSnap(St.whoosh);
        return 'slow-mo snap';
      case 'heart':
        this.sfx.heartbeat(St.heart);
        return '💓 heartbeat';
      default:
        return 'error: mix test sub|duck|ring|rain|hit|swell|snap|heart [tier|k]';
    }
  }

  /** Menus / garage / title: drop what is pending (voices fade on their own). */
  clear(): void {
    this.rainAt = -1;
    this.rainN = 0;
    this.duckAt = -1;
    this.mufAt = -1;
    for (const p of this.passes) p.held.stop(0.3);
    this.passes.length = 0;
  }

  /** gca.json().features.cinesound: pending = booms in flight to the listener. */
  state(): { on: boolean; earRinging: boolean; pending: number; duck: number; pressure: number; cutoff: number; stretch: number; rate: number; ringing: boolean; passes: number; counts: Record<string, number> } {
    const now = this.ac.currentTime;
    return {
      on: this.on,
      earRinging: this.ear,
      pending: this.pending(),
      duck: Math.round(this.duckLeft(now) * 100) / 100,
      pressure: Math.round(this.pressure * 1000) / 1000,
      cutoff: Math.round(this.cutoff),
      stretch: Math.round(this.s * 1000) / 1000,
      rate: Math.round(TAPE.rate * 1000) / 1000,
      ringing: now < this.ringUntil,
      passes: this.passes.length,
      counts: { ...this.stats },
    };
  }

  dispose(): void {
    this.clear();
    TAPE.rate = 1;
    TAPE.loop = 1;
    TAPE.cur = 1;
  }
}
