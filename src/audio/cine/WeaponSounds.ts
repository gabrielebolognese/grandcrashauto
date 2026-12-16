import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameEvents } from '../../core/events';
import type { GameContext } from '../../game/contracts';
import type { HostKind, IWeapons, TargetKind, WeaponDef } from '../../features/weapons/types';
import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Held, Sfx } from '../Sfx';
import { keep, setSmooth, type Listener, type Vec3Like } from '../Voices';
import { CINE } from './config';
import { len2 } from '../../npc/nogc';

declare module '../../core/events' {
  interface GameEvents {
    /** X01 weapon handling, emitted by X01's WeaponSound.click (T8 hook) and voiced by F11 (src/audio/cine). */
    weaponClick: { kind: 'switch' | 'empty' | 'reload' | 'overheat' };
  }
}

const CAP = 128;
// queued sounds
const K_SHOT = 0;
const K_HIT = 1;
const K_RICO = 2;
const K_SNAP = 3;
const K_PASS = 4;
const K_CASING = 5;
const K_ZAP = 6;
const K_FLAME = 7;
// shot flavours (WeaponDef.sound)
const F_MG = 0;
const F_MINIGUN = 1;
const F_CANNON = 2;
const F_ROCKET = 3;
const F_LAUNCHER = 4;
const F_THUMP = 5;
const F_BEAM = 6;
const F_NONE = 7;
const FLAVOURS: Record<string, number> = { mg: F_MG, minigun: F_MINIGUN, cannon: F_CANNON, rocket: F_ROCKET, launcher: F_LAUNCHER, thump: F_THUMP, beam: F_BEAM, none: F_NONE };
// projectile families
const P_BULLET = 0;
const P_ROCKET = 1;
const P_THROWN = 2;
const P_DROPPED = 3;
const P_BEAM = 4;
// hit materials (Sfx.bulletHit)
const M_METAL = 0;
const M_HARD = 1;
const M_GROUND = 2;
const M_WATER = 3;
const M_FLESH = 4;
const M_PROP = 5;

const MAX_WHISTLES = 4;
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

interface Info {
  flavour: number;
  proj: number;
  /** m/s (hitscan: the tracer's speed) */
  speed: number;
  range: number;
  /** 0 gun · 1 launcher / explosive / air · 2 beam / weird / doomsday / tool */
  cat: number;
  /** 20+ rounds a second: the player's gets one looping voice */
  stream: boolean;
  /** 0..1: heavier rounds ring longer on metal */
  heavy: number;
  gravity: number;
  drag: number;
}

const UNKNOWN: Info = { flavour: F_MG, proj: P_BULLET, speed: 1000, range: 1500, cat: 0, stream: false, heavy: 0.2, gravity: 1, drag: 0 };

function infoOf(d: WeaponDef): Info {
  const p = d.projectile;
  const proj = p.kind === 'rocket' || p.kind === 'homing' ? P_ROCKET : p.kind === 'thrown' ? P_THROWN : p.kind === 'dropped' ? P_DROPPED : p.kind === 'beam' ? P_BEAM : P_BULLET;
  let flavour = d.sound ? (FLAVOURS[d.sound] ?? F_MG) : -1;
  if (flavour < 0) {
    if (proj === P_BEAM) flavour = F_BEAM;
    else if (proj === P_ROCKET) flavour = F_ROCKET;
    else if (proj === P_THROWN) flavour = F_THUMP;
    else if (proj === P_DROPPED) flavour = F_LAUNCHER;
    else flavour = d.fire.rate >= 20 ? F_MINIGUN : d.hit.radius >= 2 || d.category === 'doomsday' ? F_CANNON : F_MG;
  }
  const cat = d.category === 'gun' ? 0 : d.category === 'launcher' || d.category === 'explosive' || d.category === 'air' ? 1 : 2;
  return {
    flavour,
    proj,
    speed: Math.max(1, p.speed || 0),
    range: proj === P_BULLET ? (p.range ?? Math.max(300, (p.speed || 0) * (p.life || 2))) : Math.max(100, (p.speed || 0) * (p.life || 4)),
    cat,
    stream: proj === P_BULLET && d.fire.rate >= 20,
    heavy: Math.min(1, Math.max(0, (d.hit.impulse - 400) / 2000)),
    gravity: p.gravity ?? 1,
    drag: p.drag ?? 0,
  };
}

function materialOf(tk: TargetKind | 'ground' | 'water' | null): number {
  switch (tk) {
    case 'plane':
    case 'heli':
    case 'car':
    case 'truck':
    case 'ship':
      return M_METAL;
    case 'building':
    case 'structure':
      return M_HARD;
    case 'person':
    case 'animal':
    case 'creature':
      return M_FLESH;
    case 'prop':
      return M_PROP;
    case 'water':
      return M_WATER;
    default:
      return M_GROUND; // 'ground', and null = analytic terrain / water (checked by the caller)
  }
}

/** The player's minigun: a looping 40 rounds/s voice + the barrel motor whir, spinning up and down. */
interface Stream {
  h: Held;
  loopG: GainNode;
  whir: OscillatorNode;
  whir2: OscillatorNode;
  whirG: GainNode;
  firing: boolean;
  stopT: number;
}

/** A held drone whose level follows how recently it was fed (beam hum at the muzzle, sizzle at the burn). */
interface Drone {
  h: Held;
  lvl: GainNode;
}

/** The lock-on tone graph (persistent once made). */
interface ToneGraph {
  osc: OscillatorNode;
  lfo: OscillatorNode;
  depth: GainNode;
  am: GainNode;
  lvl: GainNode;
  nodes: AudioNode[];
}

/** A falling bomb's whistle: its position follows the ballistic prediction (drag + gravity) from the release. */
interface Whistle {
  h: Held | null;
  weapon: string;
  t0: number;
  T: number;
  ox: number;
  oy: number;
  oz: number;
  vx: number;
  vy: number;
  vz: number;
  k: number;
  g: number;
}

export interface WeaponSoundStats {
  shots: number;
  streams: number;
  hits: number;
  ricochets: number;
  snaps: number;
  passbys: number;
  casings: number;
  whistles: number;
  clicks: number;
  dropped: number;
}

/**
 * F11 slice 2 · weapon sounds for X01's events (T7 ask), through the mixer (compressor, limiter, reverb, state ducking)
 * and the voice pool (priorities: booms > your gun > other guns > hits > casings):
 * - weaponFired → the shot by flavour (baked rifle / autocannon rounds, rocket launch, launcher thoonk, bomb rack);
 *   other shooters are heard a beat late (distance / 343 m/s) and thinned to `farPerSecond`; YOUR minigun is one
 *   looping 40 rounds/s voice with the barrels whirring up and winding down after you let go; brass casings tinkle on
 *   the road behind a car / on-foot burst; rounds that pass within a few metres of the camera crack past it
 *   (supersonic snap), rockets tear past with a whoosh; dropped bombs whistle down along their predicted fall.
 * - weaponHit → metal tinks, concrete chips, dirt thups, water plips, ricochet whines; laser burns sizzle at the spot;
 *   electric zaps, flames catching. Explosions are F01's `blast` boom (not doubled here).
 * - lock tone (polled: ctx.weapons.lock + armed) → seeker beeps that speed up and rise with the lock, then a steady
 *   tone; weaponClick (switch / empty / reload / overheat) → gun handling.
 * While `CINE.weapons.enabled`, X01's fallback synth (CONFIG.features.weapons.sound) is switched off.
 * Allocation-free per event: pending sounds live in typed arrays, LOCAL coordinates (shifted on 'originShift').
 */
export class WeaponSounds {
  private readonly px = new Float32Array(CAP);
  private readonly py = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly at = new Float64Array(CAP);
  private readonly kind = new Uint8Array(CAP);
  private readonly pa = new Float32Array(CAP);
  private readonly pb = new Float32Array(CAP);
  private readonly pd = new Float32Array(CAP);
  private n = 0;
  private readonly p = { x: 0, y: 0, z: 0 };
  private readonly tmpV = new THREE.Vector3();
  private readonly infos = new Map<string, Info>();
  private defCount = -1;
  // token buckets (refilled per real second)
  private nearTokens = 8;
  private farTokens = 6;
  private hitTokens = 8;
  private snapTokens = 3;
  private ricoTokens = 2;
  private casingTokens = 4;
  private stream: Stream | null = null;
  private streamT = -100;
  private hum: Drone | null = null;
  private humT = -100;
  private sizzle: Drone | null = null;
  private sizzleT = -100;
  private readonly whistles: Whistle[] = [];
  private tone: ToneGraph | null = null;
  private toneState: 'none' | 'seek' | 'lock' = 'none';
  private stickT = -100;
  /** your last shot (twin mounts firing in the same step sound as one, louder round) */
  private mineT = -100;
  private mineF = -1;
  private fallbackOff: boolean | null = null;
  readonly stats: WeaponSoundStats = { shots: 0, streams: 0, hits: 0, ricochets: 0, snaps: 0, passbys: 0, casings: 0, whistles: 0, clicks: 0, dropped: 0 };

  constructor(
    private ctx: GameContext,
    private ac: AudioContext,
    private mixer: Mixer,
    private sfx: Sfx,
    private listener: Listener,
    private bank: SfxBank,
  ) {
    for (let i = 0; i < MAX_WHISTLES; i++) this.whistles.push({ h: null, weapon: '', t0: 0, T: 0, ox: 0, oy: 0, oz: 0, vx: 0, vy: 0, vz: 0, k: 0, g: 9.81 });
    this.syncFallback();
  }

  // ─────────────────────────────── events ───────────────────────────────
  /** 'weaponFired' (per shot, per mount; vectors are X01's temps: read now, never keep). */
  fired(e: GameEvents['weaponFired']): void {
    const W = CINE.weapons;
    if (!W.enabled) return;
    const info = this.info(e.weapon);
    if (info.flavour === F_NONE) return;
    const p = e.position;
    const now = this.sfx.now;
    const mine = this.isMine(e.host, p);
    if (info.proj === P_BULLET || info.proj === P_ROCKET) this.passby(e, info);
    if (info.flavour === F_BEAM || info.proj === P_BEAM) {
      this.humT = now;
      if (this.hum && !this.hum.h.dead) this.hum.h.pos.set(p.x, p.y, p.z);
      else this.hum = this.startHum(p);
      return;
    }
    if (mine && info.cat === 0 && info.proj === P_BULLET) this.casing(p, e.host);
    if (info.proj === P_DROPPED) this.startWhistle(e, info, mine);
    if (mine && info.stream && this.bank.minigun) {
      this.streamT = now;
      const s = this.stream;
      if (s && !s.h.dead) {
        s.h.pos.set(p.x, p.y, p.z);
        if (!s.firing) this.spin(s, true);
      } else this.stream = this.startStream(p);
      return;
    }
    if (mine) {
      // twin mounts in the same step = one round; a minigun before its loop is baked = 15 rounds a second
      const gap = now - this.mineT;
      if ((gap < 0.004 && this.mineF === info.flavour) || (info.stream && gap < 1 / 15) || this.nearTokens < 1) {
        this.stats.dropped++;
        return;
      }
      this.nearTokens -= 1;
      this.mineT = now;
      this.mineF = info.flavour;
      this.shot(info.flavour, p, true, 6, info.proj);
      return;
    }
    if (this.farTokens < 1) {
      this.stats.dropped++;
      return;
    }
    if (this.push(K_SHOT, p.x, p.y, p.z, info.flavour, info.proj, this.maxDist(info.flavour), 0) >= 0) this.farTokens -= 1;
  }

  /** 'weaponHit': where a round / projectile landed (explosions are F01's blast: only the bomb whistle stops here). */
  hit(e: GameEvents['weaponHit']): void {
    const W = CINE.weapons;
    if (!W.enabled) return;
    const p = e.position;
    const now = this.sfx.now;
    const H = W.hits;
    switch (e.kind) {
      case 'explosion':
        this.landed(e.weapon, p);
        return;
      case 'beam':
        this.sizzleT = now;
        if (this.sizzle && !this.sizzle.h.dead) this.sizzle.h.pos.set(p.x, p.y, p.z);
        else this.sizzle = this.startSizzle(p);
        return;
      case 'impact':
        // a sticky charge clamping on (X01 also clicks 'empty' right after: skipped)
        this.stickT = now;
        this.push(K_HIT, p.x, p.y, p.z, 6, 1, H.maxDist, 0);
        return;
      case 'electric':
        if (this.hitTokens >= 1 && this.push(K_ZAP, p.x, p.y, p.z, 0, 0, H.maxDist * 1.5, 0) >= 0) this.hitTokens -= 1;
        return;
      case 'fire':
        if (this.hitTokens >= 1 && this.push(K_FLAME, p.x, p.y, p.z, 0, 0, H.maxDist * 1.5, 0) >= 0) this.hitTokens -= 1;
        return;
    }
    let m = materialOf(e.targetKind);
    if ((e.targetKind === null || e.targetKind === 'water') && p.y < 3) {
      try {
        if (e.targetKind === 'water' || this.ctx.world.isDeepWater(p.x, p.z)) m = M_WATER;
      } catch {
        /* keep ground */
      }
    }
    if (this.hitTokens < 1) {
      this.stats.dropped++;
      return;
    }
    const info = this.info(e.weapon);
    if (this.push(K_HIT, p.x, p.y, p.z, m, info.heavy, H.maxDist, 0) < 0) return;
    this.hitTokens -= 1;
    const rico = e.kind === 'ricochet' ? 1 : m === M_METAL || m === M_HARD ? H.ricochet : m === M_GROUND ? H.ricochet * 0.3 : 0;
    if (rico > 0 && this.ricoTokens >= 1 && Math.random() < rico) {
      if (this.push(K_RICO, p.x, p.y + 0.3, p.z, 0, 0, H.maxDist * 1.3, rnd(0.005, 0.03)) >= 0) this.ricoTokens -= 1;
    }
  }

  /** 'weaponClick' (X01 hook): gun handling, centred. */
  click(kind: GameEvents['weaponClick']['kind']): void {
    const W = CINE.weapons;
    if (!W.enabled) return;
    if (kind === 'empty' && this.sfx.now - this.stickT < 0.06) return;
    const cur = this.ctx.weapons?.current;
    const cat = cur ? this.info(cur.id).cat : 0;
    this.sfx.weaponClick(kind, cat, W.clicks.level * W.level);
    this.stats.clicks++;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(now: number, rdt: number, playing: boolean): void {
    this.syncFallback();
    const W = CINE.weapons;
    const low = this.ctx.quality.level === 'low';
    this.nearTokens = Math.min(8, this.nearTokens + rdt * 40);
    this.farTokens = Math.min(6, this.farTokens + rdt * W.shot.farPerSecond * (low ? 0.5 : 1));
    this.hitTokens = Math.min(8, this.hitTokens + rdt * W.hits.perSecond * (low ? 0.5 : 1));
    this.snapTokens = Math.min(3, this.snapTokens + rdt * W.snaps.perSecond * (low ? 0.5 : 1));
    this.ricoTokens = Math.min(2, this.ricoTokens + rdt * 3);
    this.casingTokens = Math.min(4, this.casingTokens + rdt * (low ? 0 : W.casings.perSecond));
    for (let i = this.n - 1; i >= 0; i--) {
      if (now < this.at[i]) continue;
      try {
        this.play(i);
      } catch (err) {
        console.warn('[audio] weapon sound failed', err);
      }
      const last = --this.n;
      if (i !== last) {
        this.kind[i] = this.kind[last];
        this.px[i] = this.px[last];
        this.py[i] = this.py[last];
        this.pz[i] = this.pz[last];
        this.at[i] = this.at[last];
        this.pa[i] = this.pa[last];
        this.pb[i] = this.pb[last];
        this.pd[i] = this.pd[last];
      }
    }
    const ac = this.ac;
    const lvl = W.level;
    // the minigun loop: wind down when the rounds stop, let the voice go once the barrels are still
    const s = this.stream;
    if (s) {
      // the barrels wind down on the gun, not where the last round left
      const host = this.ctx.weapons?.host;
      if (host?.object && !s.h.dead) {
        const e = host.object.matrixWorld.elements;
        s.h.pos.set(e[12], e[13] + 0.6, e[14]);
      }
      if (s.h.dead) this.stream = null;
      else if (s.firing && (now - this.streamT > W.stream.idle || !playing)) {
        this.spin(s, false);
        s.stopT = now;
      } else if (!s.firing && now - s.stopT > W.stream.spinDown + 0.6) {
        s.h.stop(0.15);
        this.stream = null;
      }
    }
    // laser: the hum at the muzzle and the sizzle where it burns follow the beam's ticks
    this.drone(this.hum, now - this.humT < 0.12 && playing, W.beam.level * lvl, 0.03);
    if (this.hum && (this.hum.h.dead || now - this.humT > 1.5)) {
      if (!this.hum.h.dead) this.hum.h.stop(0.2);
      this.hum = null;
    }
    this.drone(this.sizzle, now - this.sizzleT < 0.15 && playing, W.beam.sizzle * lvl, 0.04);
    if (this.sizzle && (this.sizzle.h.dead || now - this.sizzleT > 1.5)) {
      if (!this.sizzle.h.dead) this.sizzle.h.stop(0.25);
      this.sizzle = null;
    }
    // falling bombs: the whistle rides the predicted fall
    for (const w of this.whistles) {
      if (!w.h) continue;
      const t = now - w.t0;
      if (w.h.dead || t > w.T + 0.25) {
        if (!w.h.dead) w.h.stop(0.05);
        w.h = null;
        continue;
      }
      this.fallAt(w, Math.max(0, t), w.h.pos);
    }
    this.updateTone(playing, ac);
  }

  /** Floating origin: queued positions + whistle launch points are LOCAL (held voices move with Sfx.shiftHeld). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    for (const w of this.whistles) {
      w.ox -= dx;
      w.oz -= dz;
    }
  }

  /** Menus / garage / dispose: nothing pending, every loop stops, the tone goes quiet. */
  clear(): void {
    this.n = 0;
    if (this.stream) {
      if (!this.stream.h.dead) this.stream.h.stop(0.1);
      this.stream = null;
    }
    for (const d of [this.hum, this.sizzle]) if (d && !d.h.dead) d.h.stop(0.1);
    this.hum = this.sizzle = null;
    for (const w of this.whistles) {
      if (w.h && !w.h.dead) w.h.stop(0.05);
      w.h = null;
    }
    if (this.tone) setSmooth(this.ac, this.tone.lvl.gain, 0, 0.02);
    this.toneState = 'none';
  }

  dispose(): void {
    this.clear();
    const t = this.tone;
    if (t) {
      try {
        t.osc.stop();
        t.lfo.stop();
      } catch {
        /* never started */
      }
      for (const nd of t.nodes) {
        try {
          nd.disconnect();
        } catch {
          /* gone */
        }
      }
      this.tone = null;
    }
  }

  state(): WeaponSoundStats & { pending: number; minigun: boolean; beam: boolean; whistling: number; tone: string; takeover: boolean } {
    let whistling = 0;
    for (const w of this.whistles) if (w.h && !w.h.dead) whistling++;
    return {
      ...this.stats,
      pending: this.n,
      minigun: !!this.stream?.firing,
      beam: !!this.hum,
      whistling,
      tone: this.toneState,
      takeover: this.fallbackOff === true,
    };
  }

  /** `sound gunfire|whistle|ricochet` (agent): the same sounds `dist` m ahead of the camera. */
  test(kind: string, n: number, dist: number): string {
    const L = this.listener;
    let fx = L.fwd.x;
    let fz = L.fwd.z;
    const len = len2(fx, fz);
    if (len < 1e-4) {
      fx = 0;
      fz = -1;
    } else {
      fx /= len;
      fz /= len;
    }
    const x = L.pos.x + fx * dist;
    const z = L.pos.z + fz * dist;
    const y = L.pos.y;
    const late = `heard ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late`;
    switch (kind) {
      case 'ricochet':
        this.push(K_HIT, x, y, z, M_HARD, 0.3, 1e9, 0);
        this.push(K_RICO, x, y + 0.3, z, 0, 0, 1e9, 0.01);
        return `a round hits a wall ${dist} m ahead and whines off it: ${late}`;
      case 'whistle': {
        const T = Math.max(2, Math.min(20, n || 5));
        const w = this.freeWhistle();
        if (!w) return 'error: every whistle slot is busy';
        // dropped now from high above a point `dist` ahead: it reaches the camera's height there in T s
        w.weapon = 'test';
        w.ox = x;
        w.oz = z;
        w.k = 0;
        w.g = 9.81;
        w.vx = w.vy = w.vz = 0;
        w.oy = y + 0.5 * 9.81 * T * T;
        this.whistleVoice(w, T);
        return w.h ? `a bomb whistling down for ${T} s onto a point ${dist} m ahead (no blast: add \`blast medium ahead ${dist}\`)` : 'error: no voice (cap)';
      }
      default: {
        // a burst from `dist` ahead, aimed a few metres past the camera: shots late, the rounds snap past first
        const m = Math.max(1, Math.min(40, n || 12));
        const S = CINE.weapons.snaps;
        for (let k = 0; k < m; k++) {
          const dt = k / 12;
          this.push(K_SHOT, x, y, z, F_MG, P_BULLET, 1e9, dt);
          this.push(K_SNAP, L.pos.x + rnd(-1, 1) * S.radius * 0.5, y + rnd(0.5, 2), L.pos.z + rnd(-1, 1) * S.radius * 0.5, 0, 0, 1e9, dt + dist / 1000);
        }
        return `${m} rounds of machine-gun fire from ${dist} m ahead, aimed past you: the rounds crack past first, the gunfire is ${late}`;
      }
    }
  }

  // ─────────────────────────────── internals ───────────────────────────────
  /** Switch X01's fallback synth off while F11 plays the weapons (and back on if F11's block is disabled). */
  private syncFallback(): void {
    const off = !!CINE.weapons.enabled;
    if (off === this.fallbackOff) return;
    const wc = CONFIG.features.weapons as { sound?: boolean } | undefined;
    if (!wc) return;
    wc.sound = !off;
    this.fallbackOff = off;
  }

  private info(id: string): Info {
    const defs = this.ctx.weapons?.defs;
    if (defs && defs.length !== this.defCount) {
      this.defCount = defs.length;
      this.infos.clear();
      for (const d of defs) if (d?.id) this.infos.set(d.id, infoOf(d));
    }
    return this.infos.get(id) ?? UNKNOWN;
  }

  /** Is this shot the player's (the host you control, mounts within reach of its root)? */
  private isMine(host: HostKind, p: Vec3Like): boolean {
    const h = this.ctx.weapons?.host;
    if (!h || h.kind !== host || !h.object) return false;
    const e = h.object.matrixWorld.elements;
    const dx = p.x - e[12];
    const dy = p.y - e[13];
    const dz = p.z - e[14];
    const r = host === 'plane' || host === 'jet' ? 45 : host === 'ship' ? 70 : 16;
    return dx * dx + dy * dy + dz * dz < r * r;
  }

  private maxDist(f: number): number {
    const m = CINE.weapons.shot.maxDist;
    return f === F_CANNON ? m * 1.4 : f === F_ROCKET ? m * 0.85 : f === F_LAUNCHER || f === F_THUMP ? m * 0.5 : m;
  }

  /** Rounds passing within a few metres of the camera crack past it; rockets tear past (straight-line prediction). */
  private passby(e: GameEvents['weaponFired'], info: Info): void {
    const W = CINE.weapons;
    const o = e.position;
    const d = e.dir;
    const dl = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
    if (dl < 1e-6) return;
    const L = this.listener.pos;
    const wx = L.x - o.x;
    const wy = L.y - o.y;
    const wz = L.z - o.z;
    const s = (wx * d.x + wy * d.y + wz * d.z) / dl;
    if (s < 15 || s > info.range) return;
    const perp2 = wx * wx + wy * wy + wz * wz - s * s;
    const rocket = info.proj === P_ROCKET;
    const R = rocket ? W.passby.radius : W.snaps.radius;
    if (perp2 > R * R) return;
    if (!rocket) {
      if (this.snapTokens < 1) return;
      this.snapTokens -= 1;
    }
    const k = s / dl;
    const delay = s / info.speed + Math.sqrt(Math.max(0, perp2)) / CONFIG.audio.speedOfSound - (rocket ? 0.2 : 0);
    // queued with its own delay: push() adds distance / 343 from the closest point, so take that back out
    const cx = o.x + d.x * k;
    const cy = o.y + d.y * k;
    const cz = o.z + d.z * k;
    const pd = Math.sqrt(Math.max(0, perp2));
    this.push(rocket ? K_PASS : K_SNAP, cx, cy, cz, 0, 0, 1e9, Math.max(0, delay - pd / CONFIG.audio.speedOfSound));
  }

  /** Brass from your gun tinkling on the road a beat later (ground hosts only: nothing to hear from a jet). */
  private casing(p: Vec3Like, host: HostKind): void {
    if (!(host === 'car' || host === 'truck' || host === 'foot' || host === 'hero' || host === 'turret')) return;
    if (this.casingTokens < 1) return;
    this.casingTokens -= 1;
    const C = CINE.weapons.casings;
    this.push(K_CASING, p.x + rnd(-0.7, 0.7), p.y - 0.9, p.z + rnd(-0.7, 0.7), 0, 0, 80, rnd(C.delay[0] ?? 0.28, C.delay[1] ?? 0.65));
  }

  /** Queue a sound for when its wave reaches the listener (+ extra s). Returns the distance, -1 when out of range / full. */
  private push(kind: number, x: number, y: number, z: number, a: number, b: number, maxDist: number, extra: number): number {
    const L = this.listener.pos;
    const dx = x - L.x;
    const dy = y - L.y;
    const dz = z - L.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(dist <= maxDist)) return -1;
    if (this.n >= CAP) {
      this.stats.dropped++;
      return -1;
    }
    const i = this.n++;
    this.kind[i] = kind;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.pa[i] = a;
    this.pb[i] = b;
    this.pd[i] = dist;
    this.at[i] = this.sfx.now + dist / CONFIG.audio.speedOfSound + extra;
    return dist;
  }

  private play(i: number): void {
    const p = this.p;
    p.x = this.px[i];
    p.y = this.py[i];
    p.z = this.pz[i];
    const W = CINE.weapons;
    const H = W.hits;
    const lvl = W.level;
    switch (this.kind[i]) {
      case K_SHOT:
        this.shot(this.pa[i], p, false, 4, this.pb[i], this.pd[i]);
        return;
      case K_HIT:
        if (this.pa[i] === 6) {
          // sticky charge clamping on: a heavy magnetic chunk
          if (this.sfx.bulletHit(p, M_METAL, H.level * lvl * 1.3, H.ref, H.maxDist, 1)) this.stats.hits++;
          return;
        }
        if (this.sfx.bulletHit(p, this.pa[i], H.level * lvl, H.ref, H.maxDist, this.pb[i])) this.stats.hits++;
        return;
      case K_RICO:
        if (this.sfx.ricochet(p, H.ricochetLevel * lvl, H.ref * 1.5, H.maxDist * 1.3)) this.stats.ricochets++;
        return;
      case K_SNAP:
        if (this.sfx.bulletSnap(p, W.snaps.level * lvl)) this.stats.snaps++;
        return;
      case K_PASS:
        if (this.sfx.rocketPass(p, W.passby.level * lvl)) this.stats.passbys++;
        return;
      case K_CASING:
        if (this.sfx.casing(p, W.casings.level * lvl)) this.stats.casings++;
        return;
      case K_ZAP:
        if (this.sfx.zap(p, H.level * lvl, H.ref, H.maxDist * 1.5)) this.stats.hits++;
        return;
      case K_FLAME:
        if (this.sfx.flameCatch(p, H.level * lvl, H.ref, H.maxDist * 1.5)) this.stats.hits++;
        return;
    }
  }

  /** One shot of a flavour (yours: now, prio 6; others: when the sound arrives, prio 4). */
  private shot(f: number, p: Vec3Like, mine: boolean, prio: number, proj: number, dist = 0): void {
    const W = CINE.weapons;
    const S = W.shot;
    const lvl = W.level;
    const far = mine ? 0 : Math.min(1, dist / 600);
    const md = this.maxDist(f);
    let ok = false;
    switch (f) {
      case F_MG:
        ok = this.sfx.gunShot(p, S.mg * lvl, S.ref, md, prio, far, false);
        break;
      case F_MINIGUN:
        ok = this.sfx.gunShot(p, S.minigun * lvl, S.ref, md, prio, far, false);
        break;
      case F_CANNON:
        ok = this.sfx.gunShot(p, S.cannon * lvl, S.ref * 1.4, md, prio + 1, far, true);
        break;
      case F_ROCKET:
        ok = this.sfx.rocketLaunch(p, S.rocket * lvl, S.ref, md, prio + 1, far);
        break;
      case F_LAUNCHER:
        ok = proj === P_DROPPED ? this.sfx.bombRelease(p, S.launcher * lvl, S.ref * 0.7, md, prio) : this.sfx.launcherThump(p, S.launcher * lvl, S.ref, md, prio, far);
        break;
      case F_THUMP:
        ok = this.sfx.launcherThump(p, S.thump * lvl, S.ref * 0.8, md, prio, far);
        break;
    }
    if (ok) this.stats.shots++;
  }

  // ── the minigun loop ──
  private startStream(p: Vec3Like): Stream | null {
    const buf = this.bank.minigun;
    if (!buf) return null;
    const h = this.sfx.holdVoice('sfx', 8, p, { send: 0.18, ref: CINE.weapons.shot.ref * 1.2, maxDist: CINE.weapons.shot.maxDist });
    if (!h) return null;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.003;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const loopG = v.add(ac.createGain());
    loopG.gain.value = 0;
    src.connect(loopG);
    loopG.connect(v.out);
    v.src(src, t, t + 3600, Math.random() * buf.duration);
    // the barrel motor: a saw + its octave through a lowpass
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    lp.Q.value = 0.9;
    const whir = ac.createOscillator();
    whir.type = 'sawtooth';
    whir.frequency.value = 60;
    const whir2 = ac.createOscillator();
    whir2.type = 'sine';
    whir2.frequency.value = 121;
    const whirG = v.add(ac.createGain());
    whirG.gain.value = 0;
    whir.connect(lp);
    whir2.connect(lp);
    lp.connect(whirG);
    whirG.connect(v.out);
    v.src(whir, t, t + 3600);
    v.src(whir2, t, t + 3600);
    v.end = t + 3600;
    const s: Stream = { h, loopG, whir, whir2, whirG, firing: false, stopT: -100 };
    this.stats.streams++;
    this.spin(s, true);
    return s;
  }

  private spin(s: Stream, on: boolean): void {
    const W = CINE.weapons;
    const S = W.stream;
    const t = this.ac.currentTime;
    const f = s.whir.frequency;
    const f2 = s.whir2.frequency;
    const g = s.loopG.gain;
    const wg = s.whirG.gain;
    hold(f, t);
    hold(f2, t);
    hold(g, t);
    hold(wg, t);
    if (on) {
      f.exponentialRampToValueAtTime(420, t + S.spinUp);
      f2.exponentialRampToValueAtTime(846, t + S.spinUp);
      g.setTargetAtTime(S.level * W.level, t, 0.008);
      wg.setTargetAtTime(S.whir * W.level, t, 0.05);
    } else {
      f.exponentialRampToValueAtTime(45, t + S.spinDown);
      f2.exponentialRampToValueAtTime(91, t + S.spinDown);
      g.setTargetAtTime(0, t, 0.012);
      wg.setTargetAtTime(0, t + S.spinDown * 0.35, S.spinDown * 0.3);
    }
    s.firing = on;
  }

  // ── laser drones ──
  /** The beam's electric drone at the muzzle: detuned saws through a resonant band, a 31 Hz flutter, a bright hiss. */
  private startHum(p: Vec3Like): Drone | null {
    const h = this.sfx.holdVoice('sfx', 7, p, { send: 0.25, ref: 10, maxDist: 500 });
    if (!h) return null;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.003;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 2.2;
    const trem = v.add(ac.createGain());
    trem.gain.value = 0.75;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 31;
    const lfoG = v.add(ac.createGain());
    lfoG.gain.value = 0.25;
    lfo.connect(lfoG);
    lfoG.connect(trem.gain);
    v.src(lfo, t, t + 3600);
    const fs = [110, 111.7, 220.4];
    for (let k = 0; k < 3; k++) {
      const o = ac.createOscillator();
      o.type = k < 2 ? 'sawtooth' : 'square';
      o.frequency.value = fs[k];
      o.connect(bp);
      v.src(o, t, t + 3600);
    }
    const lvl = v.add(ac.createGain());
    lvl.gain.value = 0;
    bp.connect(trem);
    trem.connect(lvl);
    const nb = this.bank.white;
    if (nb) {
      const ns = ac.createBufferSource();
      ns.buffer = nb;
      ns.loop = true;
      const hp = v.add(ac.createBiquadFilter());
      hp.type = 'highpass';
      hp.frequency.value = 5000;
      const ng = v.add(ac.createGain());
      ng.gain.value = 0.3;
      ns.connect(hp);
      hp.connect(ng);
      ng.connect(lvl);
      v.src(ns, t, t + 3600, Math.random() * Math.max(0, nb.duration - 1));
    }
    lvl.connect(v.out);
    // switching on: a rising charge whine
    const c = ac.createOscillator();
    c.type = 'sine';
    c.frequency.setValueAtTime(380, t);
    c.frequency.exponentialRampToValueAtTime(1700, t + 0.22);
    const cg = v.add(ac.createGain());
    cg.gain.setValueAtTime(0, t);
    cg.gain.linearRampToValueAtTime(0.5, t + 0.04);
    cg.gain.setTargetAtTime(0, t + 0.16, 0.05);
    c.connect(cg);
    cg.connect(lvl);
    v.src(c, t, t + 0.5);
    v.end = t + 3600;
    return { h, lvl };
  }

  /** Where the beam burns: frying noise with a ragged flutter + a low roar. */
  private startSizzle(p: Vec3Like): Drone | null {
    const nb = this.bank.white;
    const br = this.bank.brown;
    if (!nb) return null;
    const h = this.sfx.holdVoice('sfx', 5, p, { send: 0.2, ref: 6, maxDist: 260 });
    if (!h) return null;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.003;
    const ns = ac.createBufferSource();
    ns.buffer = nb;
    ns.loop = true;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.frequency.value = 3200;
    bp.Q.value = 0.9;
    const am = v.add(ac.createGain());
    am.gain.value = 0.55;
    for (const [hz, type, depth] of SIZZLE_LFOS) {
      const l = ac.createOscillator();
      l.type = type;
      l.frequency.value = hz * rnd(0.9, 1.1);
      const lg = v.add(ac.createGain());
      lg.gain.value = depth;
      l.connect(lg);
      lg.connect(am.gain);
      v.src(l, t, t + 3600);
    }
    const lvl = v.add(ac.createGain());
    lvl.gain.value = 0;
    ns.connect(bp);
    bp.connect(am);
    am.connect(lvl);
    v.src(ns, t, t + 3600, Math.random() * Math.max(0, nb.duration - 1));
    if (br) {
      const bs = ac.createBufferSource();
      bs.buffer = br;
      bs.loop = true;
      const lp = v.add(ac.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.value = 500;
      const bg = v.add(ac.createGain());
      bg.gain.value = 0.6;
      bs.connect(lp);
      lp.connect(bg);
      bg.connect(lvl);
      v.src(bs, t, t + 3600, Math.random() * Math.max(0, br.duration - 1));
    }
    lvl.connect(v.out);
    v.end = t + 3600;
    return { h, lvl };
  }

  private drone(d: Drone | null, on: boolean, level: number, tau: number): void {
    if (!d || d.h.dead) return;
    setSmooth(this.ac, d.lvl.gain, on ? level : 0, on ? tau : tau * 2.5, 1e-3);
  }

  // ── bomb whistles ──
  private freeWhistle(): Whistle | null {
    for (const w of this.whistles) {
      if (!w.h || w.h.dead) {
        w.h = null;
        return w;
      }
    }
    return null;
  }

  private startWhistle(e: GameEvents['weaponFired'], info: Info, mine: boolean): void {
    const W = CINE.weapons.whistle;
    const p = e.position;
    const L = this.listener.pos;
    if ((p.x - L.x) ** 2 + (p.z - L.z) ** 2 > 2500 * 2500) return;
    const w = this.freeWhistle();
    if (!w) return;
    // initial velocity: the host's (yours: exact; others: along the release direction) + the drop speed
    const d = e.dir;
    let vx = d.x * info.speed;
    let vy = d.y * info.speed;
    let vz = d.z * info.speed;
    if (mine) {
      const h = this.ctx.weapons?.host;
      if (h) {
        h.velocity(this.tmpV);
        vx += this.tmpV.x;
        vy += this.tmpV.y;
        vz += this.tmpV.z;
      }
    }
    let ground = p.y - 200;
    try {
      const gy = this.ctx.world.groundHeightAt(p.x, p.z);
      if (Number.isFinite(gy)) ground = Math.max(gy, 0);
    } catch {
      /* keep the guess */
    }
    w.ox = p.x;
    w.oy = p.y;
    w.oz = p.z;
    w.vx = vx;
    w.vy = vy;
    w.vz = vz;
    w.k = Math.max(0, info.drag);
    w.g = 9.81 * info.gravity;
    // fall time: step the closed form until it reaches the ground under the release point (≤ 60 s)
    let T = 0;
    const tmp = this.tmpV;
    for (; T < 60; T += 0.1) {
      this.fallAt(w, T, tmp);
      if (tmp.y <= ground) break;
    }
    if (T < W.minFall || T >= 60) return;
    w.weapon = e.weapon;
    this.whistleVoice(w, T);
  }

  /** The whistle itself: a sine sliding down (a slight vibrato) + a breathy band of noise riding the same pitch. */
  private whistleVoice(w: Whistle, T: number): void {
    const W = CINE.weapons;
    const h = this.sfx.holdVoice('sfx', 6, { x: w.ox, y: w.oy, z: w.oz }, { send: 0.3, ref: 30, maxDist: 1600 });
    if (!h) return;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.01;
    const f0 = rnd(1700, 2300);
    const f1 = f0 * rnd(0.34, 0.42);
    const L = W.whistle.level * W.level;
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(L * 0.45, t + Math.min(0.6, T * 0.2));
    env.gain.linearRampToValueAtTime(L, t + T * 0.92);
    env.gain.linearRampToValueAtTime(0, t + T + 0.06);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + T);
    const lfo = ac.createOscillator();
    lfo.frequency.value = rnd(5, 7);
    const lg = v.add(ac.createGain());
    lg.gain.value = f0 * 0.012;
    lfo.connect(lg);
    lg.connect(o.frequency);
    o.connect(env);
    v.src(o, t, t + T + 0.1);
    v.src(lfo, t, t + T + 0.1);
    const nb = this.bank.pink;
    if (nb) {
      const ns = ac.createBufferSource();
      ns.buffer = nb;
      ns.loop = true;
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = 5;
      bp.frequency.setValueAtTime(f0, t);
      bp.frequency.exponentialRampToValueAtTime(f1, t + T);
      const ng = v.add(ac.createGain());
      ng.gain.value = 0.9;
      ns.connect(bp);
      bp.connect(ng);
      ng.connect(env);
      v.src(ns, t, t + T + 0.1, Math.random() * Math.max(0, nb.duration - 1));
    }
    env.connect(v.out);
    w.h = h;
    w.t0 = t;
    w.T = T;
    this.stats.whistles++;
  }

  /** Predicted bomb position t s after release: linear drag k (1/s) + gravity (closed form). */
  private fallAt(w: Whistle, t: number, out: Vec3Like): void {
    if (w.k < 1e-4) {
      out.x = w.ox + w.vx * t;
      out.y = w.oy + w.vy * t - 0.5 * w.g * t * t;
      out.z = w.oz + w.vz * t;
      return;
    }
    const e = (1 - Math.exp(-w.k * t)) / w.k;
    const vInf = -w.g / w.k;
    out.x = w.ox + w.vx * e;
    out.y = w.oy + vInf * t + (w.vy - vInf) * e;
    out.z = w.oz + w.vz * e;
  }

  /** A bomb's blast (weaponHit 'explosion'): the whistle of that bomb stops (whichever is predicted nearest). */
  private landed(weapon: string, p: Vec3Like): void {
    let best: Whistle | null = null;
    let bd = 150 * 150;
    for (const w of this.whistles) {
      if (!w.h || w.h.dead || w.weapon !== weapon) continue;
      const q = w.h.pos;
      const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2 + (q.z - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = w;
      }
    }
    if (best?.h) {
      best.h.stop(0.03);
      best.h = null;
    }
  }

  // ── lock tone ──
  private updateTone(playing: boolean, ac: AudioContext): void {
    const W = CINE.weapons;
    const w = this.ctx.weapons as (IWeapons & { armed?: boolean }) | undefined;
    const want: 'none' | 'seek' | 'lock' = W.enabled && playing && w && w.armed !== false ? (w.lock?.tone ?? 'none') : 'none';
    if (want === 'none' && !this.tone) return;
    const T = this.tone ?? (this.tone = this.makeTone());
    if (want === 'seek') {
      const prog = Math.max(0, Math.min(1, w?.lock?.progress ?? 0));
      setSmooth(ac, T.osc.frequency, 880 + 380 * prog, 0.03, 2e-3);
      setSmooth(ac, T.lfo.frequency, 3.5 + 8.5 * prog, 0.05, 2e-3);
      setSmooth(ac, T.depth.gain, 0.5, 0.004);
      setSmooth(ac, T.am.gain, 0.5, 0.004);
    } else if (want === 'lock') {
      setSmooth(ac, T.osc.frequency, 1330, 0.01);
      setSmooth(ac, T.depth.gain, 0, 0.004);
      setSmooth(ac, T.am.gain, 1, 0.004);
      if (this.toneState !== 'lock') this.sfx.beep(1990, 0.035, 0.5);
    }
    setSmooth(ac, T.lvl.gain, want === 'none' ? 0 : W.tone.level * W.level, 0.015);
    this.toneState = want;
  }

  /** Persistent tone graph (2 oscillators, made on the first lock): square → lowpass → AM (square LFO) → level → UI bus. */
  private makeTone(): ToneGraph {
    const ac = this.ac;
    const osc = keep(ac.createOscillator());
    osc.type = 'square';
    osc.frequency.value = 880;
    const lp = keep(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 2400;
    const am = keep(ac.createGain());
    am.gain.value = 0.5;
    const lfo = keep(ac.createOscillator());
    lfo.type = 'square';
    lfo.frequency.value = 4;
    const depth = keep(ac.createGain());
    depth.gain.value = 0.5;
    const lvl = keep(ac.createGain());
    lvl.gain.value = 0;
    osc.connect(lp);
    lp.connect(am);
    lfo.connect(depth);
    depth.connect(am.gain);
    am.connect(lvl);
    lvl.connect(this.mixer.buses.ui.input);
    osc.start();
    lfo.start();
    return { osc, lfo, depth, am, lvl, nodes: [osc, lp, am, lfo, depth, lvl] };
  }
}

const SIZZLE_LFOS: readonly [number, OscillatorType, number][] = [
  [13, 'square', 0.25],
  [7.7, 'sawtooth', 0.2],
];

/** Freeze an AudioParam at its current value (before new automation). */
function hold(p: AudioParam, t: number): void {
  p.cancelScheduledValues(t);
  p.setValueAtTime(Math.max(1e-4, p.value), t);
}
