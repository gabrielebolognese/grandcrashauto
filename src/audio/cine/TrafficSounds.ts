import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Held, Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { CINE } from './config';
import { len2 } from '../../npc/nogc';

const CAP = 48;
const K_HORN = 0;
const K_CRASH = 1;
const K_STUCK = 2;
const K_ALARM = 3;
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export interface TrafficSoundStats {
  horns: number;
  crunches: number;
  stuck: number;
  alarms: number;
  replies: number;
  dropped: number;
}

/**
 * F11 slice 1 · traffic sounds for R04's events (T5 ask): 'traffic.honk' horn waves running down stuck queues and
 * 'traffic.crash' pileup crunches. Every sound waits for its wave to reach the listener (distance / speed of sound),
 * every car has its own horn (compact beep, sedan two-tone, van, truck air horn) and pitch, a jam that keeps honking
 * gets angrier (stutters, leaning on the horn), a wreck's horn can stay stuck on after a crash, car alarms wake up
 * around pileups, and the drivers around you honk back when you honk at them.
 * Allocation-free: pending sounds live in typed arrays, in LOCAL coordinates (shifted on 'originShift').
 */
export class TrafficSounds {
  private readonly px = new Float32Array(CAP);
  private readonly py = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly at = new Float64Array(CAP);
  private readonly kind = new Uint8Array(CAP);
  /** horn: voice kind · crash: severity · stuck: seconds */
  private readonly pa = new Float32Array(CAP);
  /** horn: pattern · stuck: f1 */
  private readonly pb = new Float32Array(CAP);
  /** horn: pitch · stuck: f2 */
  private readonly pc = new Float32Array(CAP);
  /** distance to the listener when queued */
  private readonly pd = new Float32Array(CAP);
  private n = 0;
  private readonly hornEnds = new Float64Array(8);
  private anger = 0;
  private tokens = 4;
  private owed = 0;
  private stuck: Held | null = null;
  private stuckPending = false;
  private replyT = -100;
  private alarmT = -100;
  private readonly p = { x: 0, y: 0, z: 0 };
  private readonly tmpV = new THREE.Vector3();
  private readonly near: THREE.Vector3[] = [];
  readonly stats: TrafficSoundStats = { horns: 0, crunches: 0, stuck: 0, alarms: 0, replies: 0, dropped: 0 };

  constructor(
    private ctx: GameContext,
    private sfx: Sfx,
    private listener: Listener,
  ) {}

  // ─────────────────────────────── events ───────────────────────────────
  /** 'traffic.honk': `count` horns went off in this step of a wave running back down a stuck queue. */
  honk(pos: Vec3Like, count: number): void {
    const T = CINE.traffic;
    if (!T.enabled) return;
    const n = Math.max(1, Math.min(T.horn.perEvent, Math.floor(count) || 1));
    for (let k = 0; k < n; k++) {
      // the other horns of this step are its neighbours in the queue
      const ox = k ? rnd(-9, 9) : 0;
      const oz = k ? rnd(-9, 9) : 0;
      this.pushHorn(pos.x + ox, pos.y, pos.z + oz, k ? rnd(0.03, 0.2) : 0);
    }
  }

  /** 'traffic.crash': one more crash in a pileup of `size` (mostly far away: heard a beat after it is seen). */
  crash(pos: Vec3Like, size: number): void {
    const T = CINE.traffic;
    if (!T.enabled) return;
    const C = T.crash;
    if (this.tokens < 1) {
      // a chain reaction faster than the token rate folds into the next crunch: bigger, not more voices
      this.owed = Math.min(0.5, this.owed + 0.12);
      this.stats.dropped++;
      return;
    }
    this.tokens -= 1;
    const s = Math.min(1, Math.log2(Math.max(1, size || 1)) / 4 + this.owed);
    this.owed = 0;
    const d = this.push(K_CRASH, pos.x, pos.y, pos.z, s, 0, 0, 0, C.maxDist);
    if (d < 0) return;
    // the aftermath: a driver slumped on the wheel, a car alarm waking up
    if (!this.stuckPending && !(this.stuck && !this.stuck.dead) && Math.random() < C.stuckChance * (0.6 + s)) {
      const f1 = rnd(330, 440);
      const sec = rnd(C.stuckSeconds[0] ?? 4, C.stuckSeconds[1] ?? 9);
      if (this.push(K_STUCK, pos.x, pos.y, pos.z, sec, f1, f1 * (Math.random() < 0.5 ? 1.2 : 1.26), rnd(0.5, 1.4), C.maxDist) >= 0) this.stuckPending = true;
    }
    const now = this.sfx.now;
    if (d < C.alarmDist && now - this.alarmT > C.alarmCooldown && Math.random() < C.alarmChance) {
      this.alarmT = now;
      this.push(K_ALARM, pos.x + rnd(-8, 8), pos.y, pos.z + rnd(-8, 8), 0, 0, 0, rnd(0.6, 1.8), C.maxDist);
    }
  }

  /** You honked (H / L3 / horn button): the drivers around you honk back, a beat later. */
  replyTo(pos: Vec3Like): number {
    const T = CINE.traffic;
    const R = T.replies;
    const tr = this.ctx.features.traffic;
    const now = this.sfx.now;
    if (!T.enabled || !tr || now - this.replyT < R.cooldown) return 0;
    this.replyT = now;
    this.tmpV.set(pos.x, pos.y, pos.z);
    let n = 0;
    try {
      n = tr.queryNear(this.tmpV, R.radius, this.near);
    } catch {
      return 0;
    }
    let made = 0;
    const off = Math.floor(Math.random() * Math.max(1, n));
    for (let k = 0; k < n && made < R.max; k++) {
      if (Math.random() > R.chance) continue;
      const q = this.near[(k + off) % n];
      if (!q) continue;
      this.pushHorn(q.x, q.y + 1, q.z, rnd(0.35, 0.8) + made * rnd(0.2, 0.45));
      made++;
    }
    this.stats.replies += made;
    return made;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(now: number, rdt: number): void {
    const T = CINE.traffic;
    this.anger = Math.max(0, this.anger - rdt * T.horn.angerDecay);
    this.tokens = Math.min(T.crash.burst, this.tokens + rdt * T.crash.perSecond);
    if (this.stuck?.dead) this.stuck = null;
    for (let i = this.n - 1; i >= 0; i--) {
      if (now < this.at[i]) continue;
      try {
        this.fire(i, now);
      } catch (err) {
        console.warn('[audio] traffic sound failed', err);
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
        this.pc[i] = this.pc[last];
        this.pd[i] = this.pd[last];
      }
    }
  }

  /** Floating origin: queued positions are LOCAL (the stuck horn is a Held voice: Sfx.shiftHeld moves it). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  /** Menus / garage / dispose: nothing pending, the stuck horn dies. */
  clear(): void {
    this.n = 0;
    this.stuckPending = false;
    this.anger = 0;
    if (this.stuck) {
      this.stuck.stop(0.25);
      this.stuck = null;
    }
  }

  state(): TrafficSoundStats & { pending: number; anger: number; stuckOn: boolean } {
    return { ...this.stats, pending: this.n, anger: Math.round(this.anger * 100) / 100, stuckOn: !!this.stuck && !this.stuck.dead };
  }

  /** `sound` command: the same sounds `dist` m ahead of the camera. */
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
    let y = L.pos.y - 1;
    try {
      const gy = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(gy)) y = gy + 1;
    } catch {
      /* keep the camera height */
    }
    const late = `the sound arrives ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late`;
    switch (kind) {
      case 'crash': {
        const size = Math.max(1, Math.min(200, n || 8));
        this.tokens = Math.max(this.tokens, 1);
        this.crash({ x, y, z }, size);
        return `pileup crunch (size ${size}) ${dist} m ahead: ${late}`;
      }
      case 'stuck': {
        if (this.stuck && !this.stuck.dead) this.stuck.stop(0.1);
        this.stuck = null;
        const f1 = rnd(330, 440);
        const sec = Math.max(3, Math.min(30, n || 7));
        if (this.push(K_STUCK, x, y, z, sec, f1, f1 * 1.26, 0, 1e9) >= 0) this.stuckPending = true;
        return `a wreck's horn stuck on for ${sec} s, ${dist} m ahead: ${late}`;
      }
      case 'reply': {
        this.replyT = -100;
        const made = this.replyTo(L.pos);
        return this.ctx.features.traffic ? `${made} drivers within ${CINE.traffic.replies.radius} m honk back` : 'error: no traffic feature';
      }
      default: {
        // a wave running back down a queue: one horn every ~0.3 s, each car 7 m further away
        const m = Math.max(1, Math.min(16, n || 6));
        for (let k = 0; k < m; k++) this.pushHorn(x + fx * 7 * k, y, z + fz * 7 * k, k * rnd(0.26, 0.34));
        return `horn wave: ${m} horns from ${dist} m ahead, running away from you: ${late}`;
      }
    }
  }

  // ─────────────────────────────── internals ───────────────────────────────
  private pushHorn(x: number, y: number, z: number, extra: number): void {
    const H = CINE.traffic.horn;
    this.anger = Math.min(1, this.anger + H.angerRise);
    const r = Math.random();
    const kind = r < H.airChance ? 3 : r < H.airChance + H.compactChance ? 0 : r < H.airChance + H.compactChance + H.vanChance ? 2 : 1;
    // calm drivers tap; an angry jam stutters and leans on it
    const a = this.anger;
    const q = Math.random();
    const lean = 0.06 + 0.3 * a;
    const stutter = lean + 0.1 + 0.25 * a;
    const dbl = stutter + 0.3;
    const pattern = q < lean ? 3 : q < stutter ? 2 : q < dbl ? 1 : 0;
    this.push(K_HORN, x, y, z, kind, pattern, rnd(0.9, 1.12), extra, H.maxDist);
  }

  /** Queue a sound for when its wave reaches the listener. Returns the distance, -1 when out of range / full. */
  private push(kind: number, x: number, y: number, z: number, a: number, b: number, c: number, extra: number, maxDist: number): number {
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
    this.pc[i] = c;
    this.pd[i] = dist;
    this.at[i] = this.sfx.now + dist / CONFIG.audio.speedOfSound + extra;
    return dist;
  }

  private fire(i: number, now: number): void {
    const p = this.p;
    p.x = this.px[i];
    p.y = this.py[i];
    p.z = this.pz[i];
    const T = CINE.traffic;
    switch (this.kind[i]) {
      case K_HORN: {
        const H = T.horn;
        const cap = H.maxLive[this.ctx.quality.level] ?? 4;
        let live = 0;
        let slot = -1;
        for (let k = 0; k < this.hornEnds.length; k++) {
          if (this.hornEnds[k] > now) live++;
          else if (slot < 0) slot = k;
        }
        if (live >= cap || slot < 0) {
          this.stats.dropped++;
          return;
        }
        const end = this.sfx.trafficHorn(p, this.pa[i], this.pb[i], this.pc[i], H.level, H.ref, H.maxDist);
        if (end > 0) {
          this.hornEnds[slot] = end;
          this.stats.horns++;
        }
        return;
      }
      case K_CRASH: {
        const C = T.crash;
        if (this.sfx.trafficCrash(p, this.pa[i], Math.min(1, this.pd[i] / 700), C.level, C.ref, C.maxDist)) this.stats.crunches++;
        return;
      }
      case K_STUCK: {
        this.stuckPending = false;
        if (this.stuck && !this.stuck.dead) return;
        const H = T.horn;
        this.stuck = this.sfx.stuckHorn(p, this.pb[i], this.pc[i], this.pa[i], T.crash.stuckLevel, H.ref * 1.3, H.maxDist * 1.5);
        if (this.stuck) this.stats.stuck++;
        return;
      }
      case K_ALARM:
        this.sfx.alarm(p, 35, T.crash.maxDist);
        this.stats.alarms++;
        return;
    }
  }
}
