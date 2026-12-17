import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameState } from '../../core/events';
import type { GameContext } from '../../game/contracts';
import type { SfxBank } from '../bakes';
import type { Held, Sfx } from '../Sfx';
import { setSmooth, type Listener, type Vec3Like } from '../Voices';
import { alertTone, apocalypseStinger } from './chaosStinger';
import { CINE } from './config';
import { len2, len3 } from '../../npc/nogc';

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
function range(r: readonly number[] | undefined, a: number, b: number): number {
  return rnd(r?.[0] ?? a, r?.[1] ?? b);
}
/** Freeze an automated param at its current value (read BEFORE cancelling). Returns that value. */
function hold(p: AudioParam, t: number): number {
  const v = Math.max(1e-4, p.value);
  p.cancelScheduledValues(t);
  p.setValueAtTime(v, t);
  return v;
}

export type SirenKind = 'police' | 'fire' | 'ambulance';
/** 'auto' = the kind's own routine (police: wail with yelp bursts · ambulance: two-tone and wail · fire: growl). */
export type SirenPattern = 'auto' | 'wail' | 'yelp' | 'hilo' | 'growl';
type Cur = Exclude<SirenPattern, 'auto'>;
export const SIREN_KINDS: readonly SirenKind[] = ['police', 'fire', 'ambulance'];

/** A siren riding on something (R06 police / V02 service cars attach one; F11's unseen responders use the same). */
export interface SirenHandle {
  readonly id: number;
  readonly kind: SirenKind;
  /** LOCAL position: write it every frame (F11 also shifts it with the floating origin). */
  readonly pos: THREE.Vector3;
  /** Takes effect at the next cycle (≤ ~2 s). */
  pattern: SirenPattern;
  /** False once stopped, stolen by the voice cap or killed by an EMP: attach again if you still need one. */
  readonly alive: boolean;
  /** Siren off: the tone sags away. */
  stop(): void;
}

/** Per kind: wail range (Hz), two-tone pair (Hz), wail rise / fall (s). Original voicings. */
const VOICE: Record<SirenKind, { lo: number; hi: number; ta: number; tb: number; rise: number; fall: number }> = {
  police: { lo: 640, hi: 1420, ta: 720, tb: 960, rise: 1.9, fall: 2.4 },
  ambulance: { lo: 600, hi: 1300, ta: 590, tb: 790, rise: 2.2, fall: 2.6 },
  fire: { lo: 240, hi: 780, ta: 440, tb: 590, rise: 2.7, fall: 3.9 },
};

class Siren implements SirenHandle {
  pattern: SirenPattern = 'auto';
  cur: Cur = 'wail';
  curUntil = 0;
  schedUntil = 0;
  lastDist = -1;
  vr = 0;
  hornAt = 0;
  responder = false;
  arrived = false;
  offAt = Infinity;
  speed = 0;
  done = false;
  readonly to = new THREE.Vector3();

  constructor(
    private sys: SirenSounds,
    readonly id: number,
    readonly kind: SirenKind,
    readonly h: Held,
    readonly osc: OscillatorNode,
    readonly lo: number,
    readonly hi: number,
    readonly ta: number,
    readonly tb: number,
    readonly rise: number,
    readonly fall: number,
  ) {}

  get pos(): THREE.Vector3 {
    return this.h.pos;
  }

  get alive(): boolean {
    return !this.done && !this.h.dead;
  }

  stop(): void {
    this.sys.stopSiren(this, 'off');
  }
}

/** A civil-defence siren on a far tower: two rotors (a chord) + rotor air riding one pitch source, the horn turning. */
interface Tower {
  h: Held;
  pitch: ConstantSourceNode;
  env: GainNode;
  top: number;
  schedUntil: number;
  /** 0 wailing (wind-up first) · 1 ending (all-clear / wind-down) · 2 powered down by an EMP (restarts). */
  mode: 0 | 1 | 2;
  endAt: number;
  restartAt: number;
  checkAt: number;
}

const QCAP = 16;

export interface SirenSoundStats {
  sirens: number;
  responders: number;
  attached: number;
  towers: number;
  stingers: number;
  alerts: number;
  emps: number;
  alarms: number;
  dropped: number;
}

/**
 * F11 slice 3 · sirens and the sound of the chaos levels (T4 ask: F06 'chaos.level').
 * - Emergency sirens (police wail + yelp bursts, ambulance two-tone, fire-engine growl + air horn) with Doppler from
 *   the closing speed: `attach()` for R06 / V02 vehicles, and unseen responders that race in from ~1 km to chaos
 *   events (more as the level rises) and, ~20 s later, to huge blasts; at Mayhem+ far sirens criss-cross the land and
 *   car alarms wake up in the distance.
 * - Apocalypse (level 4): the emergency-alert tone under F06's banner, a stinger (reverse swell → choir hit, brass,
 *   timpani, sub drop), then civil-defence sirens wind up one after another on far towers and wail (each horn turns:
 *   it swells and dulls); leaving it, they hold a steady all-clear and groan down. Fly on: towers left behind fade,
 *   the next town's siren winds up ahead.
 * - A nuke's EMP: electronic sirens glitch out at the flash, the air-raid motors lose power and spin back up after
 *   the rumble has rolled over you.
 * Positions are LOCAL (held voices shift in Sfx.shiftHeld; targets and the dispatch queue in shift()).
 */
export class SirenSounds {
  level = 0;
  /** `sound raid on|off`: force the air-raid sirens (null = follow the chaos level). */
  raidForced: boolean | null = null;
  /** T8-N06 Exodus: the towers stand on these LOCAL points (x y z triples; null = anywhere around you). */
  private raidPts: Float32Array | null = null;
  private raidN = 0;
  readonly stats: SirenSoundStats = { sirens: 0, responders: 0, attached: 0, towers: 0, stingers: 0, alerts: 0, emps: 0, alarms: 0, dropped: 0 };
  private sirens: Siren[] = [];
  private towers: Tower[] = [];
  private nextId = 0;
  private wave: PeriodicWave | null = null;
  private readonly clip: Float32Array<ArrayBuffer>;
  private towerAt = 0;
  private towerAngle = Math.random() * Math.PI * 2;
  private spawnAhead = false;
  private wanderAt = Infinity;
  private alarmAt = Infinity;
  private empUntil = -1;
  private tokens = 2;
  // dispatch queue (typed arrays, LOCAL)
  private readonly qx = new Float32Array(QCAP);
  private readonly qy = new Float32Array(QCAP);
  private readonly qz = new Float32Array(QCAP);
  private readonly qat = new Float64Array(QCAP);
  private readonly qk = new Uint8Array(QCAP);
  private qn = 0;
  private readonly p = { x: 0, y: 0, z: 0 };

  constructor(
    private ctx: GameContext,
    private ac: AudioContext,
    private sfx: Sfx,
    private listener: Listener,
    private bank: SfxBank,
  ) {
    const c = new Float32Array(512);
    for (let i = 0; i < c.length; i++) {
      const x = (i / (c.length - 1)) * 2 - 1;
      c[i] = Math.tanh(2.2 * x) / Math.tanh(2.2);
    }
    this.clip = c;
    // the level the director restored before audio existed: no stinger for that
    const l = ctx.features.chaos?.level;
    this.level = typeof l === 'number' ? clamp(Math.round(l), 0, 4) : 0;
  }

  // ─────────────────────────────── public API ───────────────────────────────
  /** A siren on a moving thing (R06 police, V02 service cars): write `handle.pos` every frame, `stop()` when done. */
  attach(kind: SirenKind, pos: Vec3Like, o: { pattern?: SirenPattern; level?: number } = {}): SirenHandle | null {
    const S = CINE.sirens;
    if (!S.enabled || !SIREN_KINDS.includes(kind)) return null;
    if (this.sirens.length >= this.cap()) {
      // attached sirens push out the farthest unseen responder
      let far: Siren | null = null;
      let best = -1;
      const L = this.listener.pos;
      for (const s of this.sirens) {
        if (!s.responder) continue;
        const d = s.pos.distanceToSquared(L);
        if (d > best) {
          best = d;
          far = s;
        }
      }
      if (!far) return null;
      this.stopSiren(far, 'cut');
    }
    const s = this.startSiren(kind, pos, 6, S.level * (o.level ?? 1));
    if (!s) return null;
    if (o.pattern) s.pattern = o.pattern;
    this.stats.attached++;
    return s;
  }

  /** 'chaos.level' (F06): 4 = Apocalypse. `live` = the player is playing (not a silent restore, not a menu). */
  onLevel(level: number, live: boolean): void {
    const l = clamp(Math.round(Number(level) || 0), 0, 4);
    const prev = this.level;
    this.level = l;
    if (l === prev) return;
    this.wanderAt = Infinity; // re-armed at the new level's pace
    this.alarmAt = Infinity;
    if (!live || l !== 4) return; // leaving the apocalypse: the towers play the all-clear in updateTowers
    if (CINE.alert.enabled && alertTone(this.ac, this.sfx, CINE.alert.level)) this.stats.alerts++;
    // F14: the music answers with its own choir hit while it plays; else F11's built-in stinger
    if (this.ctx.audio.music?.stinger('apocalypse')) this.stats.stingers++;
    else if (CINE.stinger.enabled && apocalypseStinger(this.ac, this.sfx, this.bank, CINE.stinger.level) > 0) this.stats.stingers++;
    this.towerAt = this.ac.currentTime + 1.6; // the first tower winds up under the hit
    this.spawnAhead = false;
  }

  /** F06 'chaosEvent': responders race in from far away (chance and rate by level). */
  onChaosEvent(pos: Vec3Like, level: number): void {
    const S = CINE.sirens;
    const R = S.respond;
    if (!S.enabled || !R.enabled) return;
    const l = clamp(Math.round(level) || 0, 0, 4);
    if (Math.random() > (R.chance[l] ?? 0.5)) return;
    if (this.dist(pos) > R.maxDist || !this.token()) return;
    const n = l >= 4 || (l >= 3 && Math.random() < 0.5) ? 2 : 1;
    const first = this.pickKind(-1);
    for (let k = 0; k < n; k++) {
      this.queue(pos.x + rnd(-25, 25), pos.y, pos.z + rnd(-25, 25), k ? this.pickKind(first) : first, range(R.delay, 4, 12) + k * rnd(2, 6));
    }
  }

  /** F01 'blast': huge / nuke → fire + police ~20 s later; nuke → the EMP. camD = distance to the camera. */
  onBlast(pos: Vec3Like, tier: string, camD: number): void {
    if (tier !== 'huge' && tier !== 'nuke') return;
    if (tier === 'nuke' && camD < CINE.emp.radius) this.emp(camD);
    const S = CINE.sirens;
    const R = S.respond;
    if (!S.enabled || !R.enabled || camD > R.maxDist || !this.token()) return;
    const d = range(R.blastDelay, 12, 22);
    this.queue(pos.x + rnd(-30, 30), pos.y, pos.z + rnd(-30, 30), 1, d);
    this.queue(pos.x + rnd(-30, 30), pos.y, pos.z + rnd(-30, 30), Math.random() < 0.5 ? 0 : 2, d + rnd(3, 8));
  }

  /** A nuke's EMP: electronic sirens die at the flash, the air-raid motors groan down and restart after the rumble. */
  emp(camD: number): void {
    if (!CINE.emp.enabled) return;
    const now = this.ac.currentTime;
    this.stats.emps++;
    for (let i = this.sirens.length - 1; i >= 0; i--) {
      const s = this.sirens[i];
      if (s) this.stopSiren(s, 'emp');
    }
    const back = now + Math.min(CINE.silence.maxWait, camD / CONFIG.audio.speedOfSound) + CINE.emp.restart;
    for (const tw of this.towers) {
      if (tw.mode !== 0) continue;
      this.endTower(tw, 0, rnd(4, 6), true);
      tw.restartAt = back + rnd(0, 3);
    }
    this.towerAt = Math.max(this.towerAt, back);
    this.empUntil = back;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(now: number, rdt: number, state: GameState): void {
    const l = this.ctx.features.chaos?.level;
    if (typeof l === 'number' && l !== this.level) this.onLevel(l, state === 'driving');
    const driving = state === 'driving';
    this.tokens = Math.min(3, this.tokens + (rdt * (CINE.sirens.respond.perMinute[this.level] ?? 4)) / 60);
    this.updateTowers(now, driving || state === 'paused');
    if (driving) {
      this.runQueue(now);
      this.ambient(now);
    }
    this.updateSirens(now, driving ? rdt : 0, rdt);
  }

  /** Floating origin: queued dispatches and responder targets are LOCAL (held voices move in Sfx.shiftHeld). */
  shift(dx: number, dz: number): void {
    if (this.raidPts)
      for (let i = 0; i < this.raidN; i++) {
        this.raidPts[i * 3] -= dx;
        this.raidPts[i * 3 + 2] -= dz;
      }
    for (let i = 0; i < this.qn; i++) {
      this.qx[i] -= dx;
      this.qz[i] -= dz;
    }
    for (const s of this.sirens) {
      s.to.x -= dx;
      s.to.z -= dz;
    }
  }

  /** Menus / garage / title / dispose: everything stops (the towers come back with a wind-up if still wanted). */
  clear(): void {
    for (const s of this.sirens) {
      s.done = true;
      s.h.stop(0.3);
    }
    this.sirens.length = 0;
    for (const tw of this.towers) tw.h.stop(0.4);
    this.towers.length = 0;
    this.qn = 0;
    this.towerAt = 0;
    this.spawnAhead = false;
    this.wanderAt = Infinity;
    this.alarmAt = Infinity;
  }

  state(): SirenSoundStats & { level: number; raid: string; wailing: number; live: number; pending: number } {
    let wailing = 0;
    for (const tw of this.towers) if (tw.mode === 0) wailing++;
    return { ...this.stats, level: this.level, raid: this.raidForced === null ? 'auto' : this.raidForced ? 'on' : 'off', wailing, live: this.sirens.length, pending: this.qn };
  }

  /** `sound siren|raid|alert|stinger|emp` (register.ts). */
  test(kind: string, word: string, dist: number): string {
    const now = this.ac.currentTime;
    switch (kind) {
      case 'raid': {
        const w = word.toLowerCase();
        this.raidForced = w === 'off' ? false : w === 'auto' ? null : w === 'on' ? true : !(this.raidForced ?? this.level >= 4);
        if (this.raidForced) this.towerAt = Math.min(this.towerAt, now);
        return this.raidForced === null
          ? `air-raid sirens follow the chaos level again (on at Apocalypse; now ${this.level >= 4 ? 'on' : 'off'})`
          : this.raidForced
            ? 'air-raid sirens: winding up on far towers one after another (sound raid off = the all-clear)'
            : 'air-raid sirens: the steady all-clear, then they groan down';
      }
      case 'alert':
      case 'stinger':
      case 'apocalypse': {
        const a = kind !== 'stinger' && alertTone(this.ac, this.sfx, CINE.alert.level);
        const s = kind !== 'alert' && apocalypseStinger(this.ac, this.sfx, this.bank, CINE.stinger.level) > 0;
        if (a) this.stats.alerts++;
        if (s) this.stats.stingers++;
        return a || s ? `${a ? 'emergency-alert tone' : ''}${a && s ? ' + ' : ''}${s ? 'the apocalypse stinger (hit 1.25 s in)' : ''}` : 'error: refused by the voice cap, try again';
      }
      case 'emp':
        this.emp(Math.max(0, dist));
        return `EMP: electronic sirens die, air-raid motors groan down and restart in ${(Math.min(CINE.silence.maxWait, dist / CONFIG.audio.speedOfSound) + CINE.emp.restart).toFixed(1)} s`;
      default: {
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
        const y = this.groundY(x, z, L.pos.y - 1.5);
        const k = word === 'fire' ? 1 : word === 'ambulance' ? 2 : word === 'police' ? 0 : this.pickKind(-1);
        if (!this.launch(x, y, z, k, true)) return 'error: no free siren voice (cap per quality: low 1, medium 2, high 3)';
        return `${SIREN_KINDS[k]} siren racing in from ~1 km toward a point ${dist} m ahead (Doppler as it closes; it stops ${CINE.sirens.minPass} m from you)`;
      }
    }
  }

  // ─────────────────────────────── emergency sirens ───────────────────────────────
  private cap(): number {
    return CINE.sirens.maxLive[this.ctx.quality.level] ?? 2;
  }

  /** Square-ish speaker horn: odd harmonics 1/n plus a little even content (a driven horn is not symmetric). */
  private sirenWave(): PeriodicWave {
    if (this.wave) return this.wave;
    const n = 28;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let k = 1; k < n; k++) im[k] = (k % 2 ? 1 : 0.18) / k;
    this.wave = this.ac.createPeriodicWave(re, im);
    return this.wave;
  }

  private startSiren(kind: SirenKind, pos: Vec3Like, prio: number, level: number): Siren | null {
    const S = CINE.sirens;
    const h = this.sfx.holdVoice('sfx', prio, pos, { send: 0.32, ref: S.ref, maxDist: S.maxDist });
    if (!h) return null;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.01;
    const P = VOICE[kind];
    const k = rnd(0.95, 1.05); // every unit has its own pitch: two sirens beat against each other
    const o = ac.createOscillator();
    o.setPeriodicWave(this.sirenWave());
    o.frequency.setValueAtTime(P.lo * k, t);
    const pre = v.add(ac.createGain());
    pre.gain.value = 0.9;
    const sh = v.add(ac.createWaveShaper());
    sh.curve = this.clip;
    const hp = v.add(ac.createBiquadFilter());
    hp.type = 'highpass';
    hp.frequency.value = kind === 'fire' ? 150 : 300;
    hp.Q.value = 0.7;
    const pk = v.add(ac.createBiquadFilter());
    pk.type = 'peaking';
    pk.frequency.value = 1600;
    pk.Q.value = 0.9;
    pk.gain.value = 5;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 5000;
    lp.Q.value = 0.6;
    const env = v.add(ac.createGain());
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(level, t + 0.35);
    o.connect(pre);
    pre.connect(sh);
    sh.connect(hp);
    hp.connect(pk);
    pk.connect(lp);
    lp.connect(env);
    env.connect(v.out);
    v.src(o, t, t + 3600);
    v.end = t + 3600;
    const s = new Siren(this, ++this.nextId, kind, h, o, P.lo * k, P.hi * k, P.ta * k, P.tb * k, P.rise * rnd(0.92, 1.08), P.fall * rnd(0.92, 1.08));
    s.cur = kind === 'fire' ? 'growl' : kind === 'ambulance' ? 'hilo' : 'wail';
    s.curUntil = t + rnd(7, 13);
    s.schedUntil = t;
    s.hornAt = t + rnd(2, 6);
    this.fill(s, t + 2.2);
    this.sirens.push(s);
    this.stats.sirens++;
    return s;
  }

  /** Schedule the siren's pitch pattern on the AudioContext clock up to `until` (whole cycles). */
  private fill(s: Siren, until: number): void {
    const f = s.osc.frequency;
    let t = s.schedUntil;
    let guard = 0;
    while (t < until && guard++ < 48) {
      if (s.pattern === 'auto') {
        if (t >= s.curUntil) this.nextAuto(s, t);
      } else if (s.cur !== s.pattern) this.switchTo(s, s.pattern, t);
      switch (s.cur) {
        case 'wail':
        case 'growl': {
          const slow = s.cur === 'growl' && s.kind !== 'fire' ? 1.4 : 1;
          f.exponentialRampToValueAtTime(s.hi, t + s.rise * slow);
          f.exponentialRampToValueAtTime(s.lo, t + (s.rise + s.fall) * slow);
          t += (s.rise + s.fall) * slow;
          break;
        }
        case 'yelp':
          f.exponentialRampToValueAtTime(s.hi, t + 0.19);
          f.exponentialRampToValueAtTime(s.lo, t + 0.31);
          t += 0.31;
          break;
        case 'hilo':
          f.setValueAtTime(s.ta, t);
          f.setValueAtTime(s.tb, t + 0.62);
          t += 1.24;
          break;
      }
    }
    s.schedUntil = t;
  }

  private switchTo(s: Siren, next: Cur, t: number): void {
    if (next === s.cur) return;
    s.cur = next;
    s.osc.frequency.setValueAtTime(next === 'hilo' ? s.ta : s.lo, t);
  }

  /** The kinds' own routines: police wail with yelp bursts, ambulance two-tone ↔ wail, fire engines growl on. */
  private nextAuto(s: Siren, t: number): void {
    if (s.kind === 'police') {
      const yelp = s.cur !== 'yelp';
      this.switchTo(s, yelp ? 'yelp' : 'wail', t);
      s.curUntil = t + (yelp ? rnd(2.4, 4.8) : rnd(8, 14));
    } else if (s.kind === 'ambulance') {
      const two = s.cur !== 'hilo';
      this.switchTo(s, two ? 'hilo' : 'wail', t);
      s.curUntil = t + (two ? rnd(9, 16) : rnd(6, 10));
    } else {
      this.switchTo(s, 'growl', t);
      s.curUntil = t + 1e6;
    }
  }

  /** 'off': the tone sags away · 'emp': a glitch and dead · 'cut': gone (voice cap / menus). */
  stopSiren(s: Siren, how: 'off' | 'emp' | 'cut'): void {
    if (s.done) return;
    s.done = true;
    const i = this.sirens.indexOf(s);
    if (i >= 0) this.sirens.splice(i, 1);
    if (s.h.dead) return;
    if (how === 'cut') {
      s.h.stop(0.25);
      return;
    }
    const t = this.ac.currentTime;
    const f = s.osc.frequency;
    hold(f, t);
    s.h.dead = true; // Sfx.updateHeld drops it: the release below is the end
    if (how === 'emp') {
      f.setValueAtTime(s.lo * 1.7, t + 0.03);
      f.setValueAtTime(s.lo * 0.6, t + 0.06);
      f.setValueAtTime(s.hi * 1.2, t + 0.09);
      f.exponentialRampToValueAtTime(35, t + 0.32);
      s.h.v.release(t + 0.12, 0.2);
    } else {
      f.exponentialRampToValueAtTime(Math.max(60, s.lo * 0.3), t + 1.5);
      s.h.v.release(t + 0.35, 1.1);
    }
  }

  private updateSirens(now: number, dt: number, rdt: number): void {
    const S = CINE.sirens;
    const L = this.listener.pos;
    const c = CONFIG.audio.speedOfSound;
    for (let i = this.sirens.length - 1; i >= 0; i--) {
      const s = this.sirens[i];
      if (!s) continue;
      if (s.h.dead) {
        // stolen by the voice cap (or stopped elsewhere)
        s.done = true;
        this.sirens.splice(i, 1);
        continue;
      }
      const p = s.h.pos;
      if (s.responder) {
        if (!s.arrived && dt > 0) {
          const dx = s.to.x - p.x;
          const dz = s.to.z - p.z;
          const rem = len2(dx, dz);
          const step = s.speed * dt;
          if (rem <= step || rem < 1) {
            p.copy(s.to);
            this.arrive(s, now);
          } else {
            const k = step / rem;
            p.x += dx * k;
            p.z += dz * k;
            p.y += (s.to.y - p.y) * k;
            // unseen: it never comes closer than minPass (it pulls up behind the buildings)
            if (p.distanceToSquared(L) < S.minPass * S.minPass) this.arrive(s, now);
          }
          if (s.kind === 'fire' && !s.arrived && now >= s.hornAt) {
            s.hornAt = now + rnd(4, 10);
            this.sfx.trafficHorn(p, 3, Math.random() < 0.5 ? 3 : 1, rnd(0.82, 0.92), S.level * 1.1, S.ref * 0.8, S.maxDist);
          }
        }
        if (s.arrived && now >= s.offAt) {
          this.stopSiren(s, 'off');
          continue;
        }
      }
      // Doppler from the closing speed (distance change: floating-origin safe, teleports ignored)
      const d = p.distanceTo(L);
      if (s.lastDist >= 0 && rdt > 1e-4) {
        const raw = (d - s.lastDist) / rdt;
        if (Math.abs(raw) < 150) s.vr += (raw - s.vr) * Math.min(1, rdt * 6);
      }
      s.lastDist = d;
      const k = S.doppler;
      const cents = k > 0 ? clamp(1200 * Math.log2(c / Math.max(60, c + s.vr * k)), -500, 500) : 0;
      setSmooth(this.ac, s.osc.detune, cents, 0.06, 0.02);
      // keep ~2 s of pattern scheduled (a stall longer than that restarts the cycle from now)
      if (s.schedUntil < now - 0.05) {
        hold(s.osc.frequency, now);
        s.schedUntil = now;
        s.osc.frequency.setValueAtTime(s.cur === 'hilo' ? s.ta : s.lo, now + 0.01);
        s.schedUntil = now + 0.01;
      }
      if (s.schedUntil < now + 1.2) this.fill(s, now + 2.2);
    }
  }

  private arrive(s: Siren, now: number): void {
    s.arrived = true;
    s.offAt = now + rnd(2, 6);
  }

  // ─────────────────────────────── responders ───────────────────────────────
  private token(): boolean {
    if (this.tokens < 1) {
      this.stats.dropped++;
      return false;
    }
    this.tokens -= 1;
    return true;
  }

  /** 0 police · 1 fire · 2 ambulance; `not` = a different one from that. */
  private pickKind(not: number): number {
    for (let tries = 0; tries < 4; tries++) {
      const r = Math.random();
      const k = r < 0.5 ? 0 : r < 0.8 ? 1 : 2;
      if (k !== not) return k;
    }
    return (not + 1) % 3;
  }

  private queue(x: number, y: number, z: number, kind: number, delay: number): void {
    if (this.qn >= QCAP) {
      this.stats.dropped++;
      return;
    }
    const i = this.qn++;
    this.qx[i] = x;
    this.qy[i] = y;
    this.qz[i] = z;
    this.qk[i] = kind;
    this.qat[i] = this.ac.currentTime + delay;
  }

  private runQueue(now: number): void {
    for (let i = this.qn - 1; i >= 0; i--) {
      if (now < this.qat[i]) continue;
      if (now < this.empUntil) {
        this.qat[i] = this.empUntil + rnd(0.5, 4); // the radios are dead until the power is back
        continue;
      }
      this.launch(this.qx[i], this.qy[i], this.qz[i], this.qk[i], false);
      const last = --this.qn;
      if (i !== last) {
        this.qx[i] = this.qx[last];
        this.qy[i] = this.qy[last];
        this.qz[i] = this.qz[last];
        this.qk[i] = this.qk[last];
        this.qat[i] = this.qat[last];
      }
    }
  }

  /** A responder racing from `from` m away (the far side from you) toward the LOCAL point (x, y, z). */
  private launch(x: number, y: number, z: number, kind: number, force: boolean): boolean {
    const S = CINE.sirens;
    if (!S.enabled) return false;
    if (this.sirens.length >= this.cap()) {
      if (!force) {
        this.stats.dropped++;
        return false;
      }
      let oldest: Siren | null = null;
      for (const s of this.sirens) if (s.responder && (!oldest || s.id < oldest.id)) oldest = s;
      if (!oldest) return false;
      this.stopSiren(oldest, 'cut');
    }
    const L = this.listener.pos;
    const a = Math.random() * Math.PI * 2;
    const r = range(S.respond.from, 750, 1250);
    let sx = x + Math.cos(a) * r;
    let sz = z + Math.sin(a) * r;
    // they come in from the distance: start farther from you than the target
    if (len2(sx - L.x, sz - L.z) < len2(x - L.x, z - L.z) + 150) {
      sx = x - Math.cos(a) * r;
      sz = z - Math.sin(a) * r;
    }
    const p = this.p;
    p.x = sx;
    p.y = this.groundY(sx, sz, y) + 1.6;
    p.z = sz;
    const k = SIREN_KINDS[kind] ?? 'police';
    const s = this.startSiren(k, p, 4, S.level);
    if (!s) return false;
    s.responder = true;
    s.to.set(x, y + 1.6, z);
    s.speed = range(S.speed, 24, 33);
    this.stats.responders++;
    return true;
  }

  /** Mayhem+: far sirens criss-cross the land, car alarms wake up in the distance. */
  private ambient(now: number): void {
    const S = CINE.sirens;
    const W = S.wander[this.level] ?? 0;
    if (W > 0 && S.enabled && S.respond.enabled) {
      if (!Number.isFinite(this.wanderAt)) this.wanderAt = now + W * rnd(0.3, 1);
      else if (now >= this.wanderAt) {
        this.wanderAt = now + W * rnd(0.6, 1.4);
        if (now >= this.empUntil) this.wanderTo(rnd(300, 900), (x, y, z) => this.launch(x, y, z, this.pickKind(-1), false));
      }
    } else this.wanderAt = Infinity;
    const A = S.alarms[this.level] ?? 0;
    if (A > 0) {
      if (!Number.isFinite(this.alarmAt)) this.alarmAt = now + A * rnd(0.3, 1);
      else if (now >= this.alarmAt) {
        this.alarmAt = now + A * rnd(0.5, 1.5);
        this.wanderTo(rnd(140, 700), (x, y, z) => {
          const p = this.p;
          p.x = x;
          p.y = y + 1;
          p.z = z;
          this.sfx.alarm(p, 35, 1400);
          this.stats.alarms++;
        });
      }
    } else this.alarmAt = Infinity;
  }

  private wanderTo(d: number, fn: (x: number, y: number, z: number) => void): void {
    const L = this.listener.pos;
    const a = Math.random() * Math.PI * 2;
    const x = L.x + Math.cos(a) * d;
    const z = L.z + Math.sin(a) * d;
    fn(x, this.groundY(x, z, L.y - 1.5), z);
  }

  private groundY(x: number, z: number, fallback: number): number {
    try {
      const y = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(y) ? y : fallback;
    } catch {
      return fallback;
    }
  }

  private dist(p: Vec3Like): number {
    const L = this.listener.pos;
    return len3(p.x - L.x, p.y - L.y, p.z - L.z);
  }

  // ─────────────────────────────── air-raid towers ───────────────────────────────
  private updateTowers(now: number, sim: boolean): void {
    const R = CINE.raid;
    const on = sim && R.enabled && (this.raidForced ?? this.level >= 4);
    const want = on ? (R.towers[this.ctx.quality.level] ?? 3) : 0;
    let active = 0;
    for (let i = this.towers.length - 1; i >= 0; i--) {
      const tw = this.towers[i];
      if (!tw) continue;
      if (tw.h.dead) {
        // stolen by the voice cap: try again a bit later
        this.towers.splice(i, 1);
        this.towerAt = Math.max(this.towerAt, now + 6);
        continue;
      }
      if (now >= tw.endAt) {
        tw.h.stop(0.1);
        this.towers.splice(i, 1);
        continue;
      }
      if (tw.mode === 2) {
        if (now >= tw.restartAt) {
          if (want > 0) this.restartTower(tw, now);
          else {
            tw.h.stop(0.2);
            this.towers.splice(i, 1);
            continue;
          }
        }
        active++;
        continue;
      }
      if (tw.mode !== 0) continue;
      if (active >= want) {
        // the apocalypse is over (or fewer wanted): the steady all-clear, then the groan down
        this.endTower(tw, sim ? R.allClear * rnd(0.9, 1.1) : 0, R.windDown * rnd(0.85, 1.15), false);
        continue;
      }
      if (now >= tw.checkAt) {
        tw.checkAt = now + 1;
        const L = this.listener.pos;
        if (len2(tw.h.pos.x - L.x, tw.h.pos.z - L.z) > R.relocate) {
          // left behind (flying on): it fades away, the next town's siren winds up ahead
          this.endTower(tw, 0, 4, false);
          this.spawnAhead = true;
          this.towerAt = Math.min(this.towerAt, now + 0.8);
          continue;
        }
      }
      active++;
      if (tw.schedUntil < now + 1.5) this.wail(tw, now);
    }
    if (active < want && now >= this.towerAt) {
      this.towerAt = now + (this.spawnTower(this.spawnAhead) ? R.stagger * rnd(0.7, 1.3) : 3);
      this.spawnAhead = false;
    }
  }

  /** T8-N06 · Exodus: the emergency alert tone on your own phone (ui bus). */
  alert(): boolean {
    const ok = CINE.alert.enabled && alertTone(this.ac, this.sfx, CINE.alert.level);
    if (ok) this.stats.alerts++;
    return ok;
  }

  /**
   * T8-N06 · Exodus: sound the air-raid towers on these LOCAL poles (x y z triples, top of the pole) until `null`
   * (then the all-clear tone and the wind-down). Each new tower takes the nearest free pole to the listener.
   */
  exodusRaid(points: ArrayLike<number> | null): void {
    if (!points || points.length < 3) {
      this.raidPts = null;
      this.raidN = 0;
      if (this.raidForced === true) this.raidForced = null;
      return;
    }
    this.raidN = Math.floor(points.length / 3);
    this.raidPts = new Float32Array(this.raidN * 3);
    for (let i = 0; i < this.raidN * 3; i++) this.raidPts[i] = points[i];
    // the old towers (anywhere) give way to the poles
    for (const tw of this.towers) if (tw.mode === 0) this.endTower(tw, 0, 3, false);
    this.raidForced = true;
    this.towerAt = 0;
  }

  private spawnTower(ahead: boolean): boolean {
    const R = CINE.raid;
    const L = this.listener;
    if (this.raidPts && this.raidN > 0) {
      // the nearest pole without a tower on it
      let best = -1, bd = Infinity;
      for (let i = 0; i < this.raidN; i++) {
        const x = this.raidPts[i * 3], z = this.raidPts[i * 3 + 2];
        let used = false;
        for (const tw of this.towers) if (tw.mode === 0 && Math.abs(tw.h.pos.x - x) < 4 && Math.abs(tw.h.pos.z - z) < 4) used = true;
        if (used) continue;
        const d = (x - L.pos.x) * (x - L.pos.x) + (z - L.pos.z) * (z - L.pos.z);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best >= 0) {
        const p = this.p;
        p.x = this.raidPts[best * 3];
        p.y = this.raidPts[best * 3 + 1];
        p.z = this.raidPts[best * 3 + 2];
        return this.startTower(p);
      }
    }
    let a: number;
    if (ahead) a = Math.atan2(L.fwd.z, L.fwd.x) + rnd(-1.1, 1.1);
    else {
      this.towerAngle += 2.1 + rnd(-0.5, 0.5); // spread around you
      a = this.towerAngle;
    }
    const d = range(R.dist, 650, 1700);
    const p = this.p;
    p.x = L.pos.x + Math.cos(a) * d;
    p.z = L.pos.z + Math.sin(a) * d;
    p.y = this.groundY(p.x, p.z, L.pos.y - 2) + 26; // on a mast / a rooftop
    return this.startTower(p);
  }

  private startTower(pos: Vec3Like): boolean {
    const R = CINE.raid;
    const h = this.sfx.holdVoice('ambience', 7, pos, { send: 0.45, ref: R.ref, maxDist: R.maxDist });
    if (!h) return false;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.02;
    const top = range(R.pitch, 360, 450);
    // one pitch source drives both rotors and the rotor-air band
    const pitch = ac.createConstantSource();
    pitch.offset.setValueAtTime(18, t);
    const g1 = v.add(ac.createGain());
    g1.gain.value = 1;
    const g2 = v.add(ac.createGain());
    g2.gain.value = R.chord;
    const o1 = ac.createOscillator();
    o1.type = 'sawtooth';
    o1.frequency.value = 0;
    const o2 = ac.createOscillator();
    o2.type = 'sawtooth';
    o2.frequency.value = 0;
    o2.detune.value = rnd(-12, 12);
    pitch.connect(g1);
    g1.connect(o1.frequency);
    pitch.connect(g2);
    g2.connect(o2.frequency);
    const mix = v.add(ac.createGain());
    mix.gain.value = 0.5;
    const o2g = v.add(ac.createGain());
    o2g.gain.value = 0.75;
    o1.connect(mix);
    o2.connect(o2g);
    o2g.connect(mix);
    const pink = this.bank.pink;
    if (pink) {
      const ns = ac.createBufferSource();
      ns.buffer = pink;
      ns.loop = true;
      const g3 = v.add(ac.createGain());
      g3.gain.value = 2.1;
      const bp = v.add(ac.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = 1.4;
      bp.frequency.value = 0;
      pitch.connect(g3);
      g3.connect(bp.frequency);
      const ng = v.add(ac.createGain());
      ng.gain.value = 0.32;
      ns.connect(bp);
      bp.connect(ng);
      ng.connect(mix);
      v.src(ns, t, t + 3600, Math.random() * Math.max(0, pink.duration - 1));
    }
    // the horn turning: a slow swell in level and brightness
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.Q.value = 0.9;
    lp.frequency.value = 1500;
    const rot = v.add(ac.createGain());
    rot.gain.value = 0.68;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 1 / range(R.rotate, 11, 17);
    const la = v.add(ac.createGain());
    la.gain.value = 0.32;
    const lf = v.add(ac.createGain());
    lf.gain.value = 750;
    lfo.connect(la);
    la.connect(rot.gain);
    lfo.connect(lf);
    lf.connect(lp.frequency);
    const env = v.add(ac.createGain());
    mix.connect(lp);
    lp.connect(rot);
    rot.connect(env);
    env.connect(v.out);
    // the wind-up: the motor spins up, the tone climbs out of a growl
    const wu = R.windUp * rnd(0.85, 1.15);
    const P = pitch.offset;
    P.exponentialRampToValueAtTime(top * 0.72, t + wu * 0.45);
    P.linearRampToValueAtTime(top, t + wu);
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(R.level * 0.3, t + wu * 0.3);
    env.gain.linearRampToValueAtTime(R.level, t + wu);
    v.src(pitch, t, t + 3600);
    v.src(o1, t, t + 3600);
    v.src(o2, t, t + 3600);
    v.src(lfo, t, t + 3600, 0);
    v.end = t + 3600;
    this.towers.push({ h, pitch, env, top, schedUntil: t + wu, mode: 0, endAt: Infinity, restartAt: Infinity, checkAt: t + 1 });
    this.stats.towers++;
    return true;
  }

  /** One wail cycle after the scheduled ones: hold at the top, fall, climb back. */
  private wail(tw: Tower, now: number): void {
    const R = CINE.raid;
    const P = tw.pitch.offset;
    let t = tw.schedUntil;
    if (t < now - 0.05) {
      t = now + 0.01;
      P.setValueAtTime(tw.top, t);
    }
    const h = R.hold * rnd(0.85, 1.2);
    const f = R.fall * rnd(0.9, 1.1);
    const r = R.rise * rnd(0.9, 1.1);
    P.setValueAtTime(tw.top, t + h);
    P.exponentialRampToValueAtTime(tw.top * R.low, t + h + f);
    P.exponentialRampToValueAtTime(tw.top, t + h + f + r);
    tw.schedUntil = t + h + f + r;
  }

  /** All-clear (`allClear` s of steady tone) then the wind-down; keep = an EMP (the voice waits for its restart). */
  private endTower(tw: Tower, allClear: number, windDown: number, keep: boolean): void {
    const t = this.ac.currentTime;
    const P = tw.pitch.offset;
    const G = tw.env.gain;
    hold(P, t);
    const gv = hold(G, t);
    let t1 = t;
    if (allClear > 0) {
      const lvl = Math.max(gv, CINE.raid.level);
      P.linearRampToValueAtTime(tw.top, t + 1.8);
      G.linearRampToValueAtTime(lvl, t + 1.8);
      t1 = t + Math.max(2, allClear);
      P.setValueAtTime(tw.top, t1);
      G.setValueAtTime(lvl, t1);
    }
    P.exponentialRampToValueAtTime(14, t1 + windDown);
    G.linearRampToValueAtTime(0, t1 + windDown);
    tw.mode = keep ? 2 : 1;
    tw.endAt = keep ? Infinity : t1 + windDown + 0.1;
  }

  private restartTower(tw: Tower, now: number): void {
    const R = CINE.raid;
    const P = tw.pitch.offset;
    const G = tw.env.gain;
    hold(P, now);
    hold(G, now);
    const wu = R.windUp * rnd(0.7, 1);
    P.exponentialRampToValueAtTime(tw.top * 0.72, now + wu * 0.45);
    P.linearRampToValueAtTime(tw.top, now + wu);
    G.linearRampToValueAtTime(R.level, now + wu);
    tw.mode = 0;
    tw.schedUntil = now + wu;
    tw.restartAt = Infinity;
    tw.checkAt = now + 1;
  }
}
