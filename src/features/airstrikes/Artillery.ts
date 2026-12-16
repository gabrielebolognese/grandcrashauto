import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { mapMarkers } from '../../ui/map/live';
import { lineLength, pointAlong, type MapPoint } from '../../ui/map/pick';
import type { WeaponDef } from '../weapons/types';
import { ACFG } from './config';
import { StrikeSound } from './sound';
import { DangerFlash, playerAt, surfaceAt } from './util';
import { len2 } from '../../core/math';

/**
 * X05 · ARTILLERY BARRAGE (slice: artillery + the U02 map entry points). An unseen battery beyond the horizon walks
 * a string of shells down a line: a ranging round first (white smoke, "splash, over"), then FIRE FOR EFFECT, one
 * shell every 0.5 s. Each shell is an X01 `ballistic` projectile spawned 1.6 s before its impact on a 65° descending
 * arc (a hot streak + a falling whistle), so it visibly comes in; the blast is X01's damage path (F01 blast → D01).
 * Barrages keep ABSOLUTE anchors (floating-origin safe without a shift handler); ships (SH01 map markers) are
 * tracked live: each shell aims at the ship's predicted position, walking from its stern to its bow.
 */

const DEG = Math.PI / 180;

/** The battery's round (never in a loadout: hosts []). */
export const SHELL: WeaponDef = {
  id: 'artilleryShell', name: 'Artillery shell', icon: '🎯', hosts: [], category: 'air',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
  projectile: { kind: 'ballistic', speed: 300, gravity: 1, drag: 0, life: 8, model: 'bomb', streak: 26, persist: true },
  hit: { kind: 'explosion', radius: 12, impulse: 30000, fx: 'big', dp: 380 },
  color: 0xffc290, sound: 'none', blurb: 'A 155 mm round from a battery beyond the horizon (airstrikes).',
};

/** The ranging round: a smaller bang and a column of white smoke. */
export const SPOTTER: WeaponDef = {
  ...SHELL,
  id: 'artillerySpotter', name: 'Ranging round',
  projectile: { ...SHELL.projectile },
  hit: { kind: 'explosion', radius: 6, impulse: 8000, fx: 'medium', dp: 120 },
  color: 0xfff2e0,
};

interface Shell {
  /** Game-clock time of the impact. */
  t: number;
  /** ABSOLUTE aim point (followed barrages re-aim at spawn). */
  ax: number;
  az: number;
  spot: boolean;
  /** 0..1 along the hull (followed barrages). */
  along: number;
  spawned: boolean;
}

export interface BarrageOpts {
  /** ABSOLUTE polyline the impacts walk along (≥ 2 points; a single point = a 1 m line, all shells on the spot). */
  points: readonly MapPoint[];
  name: string;
  /** Shells (default: one per CONFIG spacing along the line). */
  count?: number;
  /** A live SH01 map marker to follow: each shell aims at its predicted position. */
  follow?: { kind: 'ship'; id: string; length: number } | null;
}

export interface Barrage {
  id: number;
  name: string;
  shells: Shell[];
  next: number;
  /** Horizontal unit vector the shells travel along (battery → target). */
  bx: number;
  bz: number;
  follow: { kind: 'ship'; id: string; length: number } | null;
  lastT: number;
  len: number;
  n: number;
  key: string;
  done: boolean;
  /** The ABSOLUTE line (clamped to maxLength). */
  pts: MapPoint[];
  /** The line passes within DANGER CLOSE of you (STRIKE CAM ends on your car). */
  close?: boolean;
}

export interface ArtilleryInfo {
  active: number;
  shellsLeft: number;
  /** Seconds to the next impact (-1 = none). */
  nextS: number;
  names: string[];
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _at = new THREE.Vector3();
const _me = new THREE.Vector3();

export class Artillery {
  private list: Barrage[] = [];
  /** Game seconds (slowed with the world). */
  clock = 0;
  private seq = 0;
  private lastDanger = -1e9;
  private lastSlowMo = -1e9;
  /** The barrage called last (STRIKE CAM films it), or null. */
  last: Barrage | null = null;
  /** The last barrage's impacts: metres along its line from the start (acceptance log: they walk in order). */
  private along: number[] = [];
  private logLine: MapPoint[] | null = null;
  private offs: (() => void)[] = [];
  /** Shells fired since boot (agent state). */
  fired = 0;

  constructor(private ctx: GameContext, private sound: StrikeSound, private danger: DangerFlash) {}

  init(): void {
    const W = this.ctx.weapons;
    W?.registerWeapon(SHELL);
    W?.registerWeapon(SPOTTER);
    this.offs.push(this.ctx.events.on('weaponHit', (e) => this.onHit(e.weapon, e.position)));
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.cancel();
  }

  get active(): number {
    return this.list.length;
  }

  /** Call a barrage down a line. Returns a report ("error: …" on failure). */
  call(o: BarrageOpts): string {
    const C = ACFG.artillery;
    if (!this.ctx.weapons) return 'error: the weapon system is off (artillery fires X01 shells)';
    if (this.list.length >= C.maxActive) return `error: ${this.list.length} barrages are already firing (strike cancel stops them)`;
    const pts: MapPoint[] = [];
    for (const q of o.points) {
      if (!Number.isFinite(q.ax) || !Number.isFinite(q.az)) continue;
      const l = pts[pts.length - 1];
      if (!l || len2(q.ax - l.ax, q.az - l.az) > 0.5) pts.push({ ax: q.ax, az: q.az });
    }
    if (!pts.length) return 'error: no target';
    if (pts.length === 1) pts.push({ ax: pts[0].ax + 0.5, az: pts[0].az });
    // long lines: the first maxLength metres
    let len = lineLength(pts);
    if (len > C.maxLength) {
      const end = pointAlong(pts, C.maxLength);
      let acc = 0;
      let k = 1;
      for (; k < pts.length; k++) {
        acc += len2(pts[k].ax - pts[k - 1].ax, pts[k].az - pts[k - 1].az);
        if (acc >= C.maxLength) break;
      }
      pts.length = Math.min(pts.length, k);
      pts.push({ ax: end.ax, az: end.az });
      len = lineLength(pts);
    }
    const low = (this.ctx.quality.level as string) === 'low';
    let n = Math.round(o.count ?? len / Math.max(1, C.spacing));
    n = THREE.MathUtils.clamp(n, C.minCount, low ? Math.min(C.maxCount, C.lowMax) : C.maxCount);
    const now = this.clock;
    const spot = !!C.spotter;
    const first = now + (spot ? C.spotS + C.ffeS : C.leadS);
    const shells: Shell[] = [];
    const p0 = pointAlong(pts, len / (2 * n));
    if (spot) shells.push({ t: now + C.spotS, ax: p0.ax, az: p0.az, spot: true, along: 0, spawned: false });
    const J = o.follow ? 3 : C.jitter;
    for (let i = 0; i < n; i++) {
      const p = pointAlong(pts, (len * (i + 0.5)) / n);
      shells.push({
        t: first + i * C.gap,
        ax: p.ax + (Math.random() - 0.5) * 2 * J,
        az: p.az + (Math.random() - 0.5) * 2 * J,
        spot: false,
        along: n > 1 ? i / (n - 1) : 0.5,
        spawned: false,
      });
    }
    // the battery sits off the line's start: shells fly along the walk, 50° off it
    const h = (pointAlong(pts, 0).heading + 50) * DEG;
    const b: Barrage = {
      id: ++this.seq, name: o.name || 'the line', shells, next: 0, bx: Math.sin(h), bz: -Math.cos(h), follow: o.follow ?? null,
      lastT: shells[shells.length - 1].t, len, n, key: `airstrikes.arty.${this.seq}`, done: false, pts,
    };
    this.list.push(b);
    this.last = b;
    this.along.length = 0;
    this.logLine = pts;
    this.sound.battery(n);
    this.fired += shells.length;
    // DANGER CLOSE: the line passes near you (the strike still comes)
    let near = Infinity;
    if (this.playerAt(_me)) {
      const off = this.ctx.origin.offset;
      for (const s of shells) near = Math.min(near, len2(s.ax - off.x - _me.x, s.az - off.z - _me.z));
    }
    const close = near < C.dangerClose;
    if (close) this.flashDanger();
    b.close = close;
    const eta = (first - now).toFixed(0);
    this.ctx.events.emit('toast', { text: `🎯 "Shot, over." · ${n} rounds on ${b.name}${close ? ' · ⚠ DANGER CLOSE' : ''}`, ms: 2600 });
    this.mark(b, p0.ax, p0.az, n);
    return `🎯 artillery on ${b.name}: ${n} shells over ${Math.round(len)} m${spot ? `, ranging round in ${C.spotS.toFixed(1)} s` : ''}, fire for effect in ${eta} s, done in ≈ ${Math.round(b.lastT - now)} s${close ? ` · DANGER CLOSE (${Math.round(near)} m from you)` : ''}`;
  }

  /** Stop every barrage (shells already in the air still land). Returns how many were stopped. */
  cancel(): number {
    const n = this.list.length;
    for (const b of this.list) this.ctx.features.map?.unmark(b.key);
    this.list.length = 0;
    this.last = null;
    return n;
  }

  info(): ArtilleryInfo {
    let left = 0;
    let next = Infinity;
    const names: string[] = [];
    for (const b of this.list) {
      names.push(b.name);
      for (const s of b.shells) {
        if (s.t < this.clock) continue;
        left++;
        if (s.t < next) next = s.t;
      }
    }
    return { active: this.list.length, shellsLeft: left, nextS: Number.isFinite(next) ? +(next - this.clock).toFixed(1) : -1, names };
  }

  /** Game time (slowed with the world). */
  update(dt: number): void {
    this.clock += dt;
    if (!this.list.length) return;
    const C = ACFG.artillery;
    for (let k = this.list.length - 1; k >= 0; k--) {
      const b = this.list[k];
      while (b.next < b.shells.length && b.shells[b.next].t - C.flightS <= this.clock) {
        const s = b.shells[b.next++];
        this.spawn(b, s);
      }
      if (b.next >= b.shells.length && this.clock > b.lastT + 0.6) {
        this.ctx.features.map?.unmark(b.key);
        this.list.splice(k, 1);
        b.done = true;
        if (this.last === b) this.last = null;
        this.ctx.events.emit('toast', { text: `✅ "Rounds complete." · ${b.n} shells on ${b.name}`, ms: 1800 });
      }
    }
  }

  private spawn(b: Barrage, s: Shell): void {
    const W = this.ctx.weapons;
    if (!W || s.spawned) return;
    s.spawned = true;
    const C = ACFG.artillery;
    let ax = s.ax;
    let az = s.az;
    if (b.follow) {
      // a ship: its predicted position when this shell lands, walking stern → bow
      const m = mapMarkers.find(this.ctx, b.follow.kind, b.follow.id);
      if (m && !m.hit) {
        const hd = m.heading * DEG;
        const fx = Math.sin(hd);
        const fz = -Math.cos(hd);
        const L = m.length ?? b.follow.length;
        const lead = (m.speed ?? 0) * C.flightS + (s.spot ? 0 : (s.along - 0.5) * L * 0.9);
        ax = m.ax + fx * lead + (Math.random() - 0.5) * 6;
        az = m.az + fz * lead + (Math.random() - 0.5) * 6;
        // later shells of the barrage aim at the last known point if it goes
        for (let i = b.next; i < b.shells.length; i++) {
          b.shells[i].ax = m.ax;
          b.shells[i].az = m.az;
        }
      }
    }
    const off = this.ctx.origin.offset;
    const lx = ax - off.x;
    const lz = az - off.z;
    const gy = this.groundAt(lx, lz);
    const T = Math.max(0.4, C.flightS);
    const g = CONFIG.physics.gravity * (SHELL.projectile.gravity ?? 1); // negative
    const el = C.arrivalDeg * DEG;
    const vh = C.arrivalSpeed * Math.cos(el);
    const vy = -C.arrivalSpeed * Math.sin(el);
    const vix = b.bx * vh;
    const viz = b.bz * vh;
    // p(T) = P with v(T) = the arrival velocity: p0 = P − vi·T + ½·g·T², v0 = vi − g·T
    _p.set(lx - vix * T, gy - vy * T + 0.5 * g * T * T, lz - viz * T);
    _d.set(vix, vy - g * T, viz);
    const speed = _d.length();
    W.spawnProjectile({ weapon: s.spot ? SPOTTER.id : SHELL.id, position: _p, dir: _d, speed });
    _at.set(lx, gy, lz);
    this.sound.whistle(_at, T);
    if (!s.spot) {
      let left = 0;
      for (let i = b.next; i < b.shells.length; i++) left++;
      this.mark(b, ax, az, left + 1);
    }
  }

  /** The map's chaos layer: a persistent mark where the walk is now. */
  private mark(b: Barrage, ax: number, az: number, left: number): void {
    this.ctx.features.map?.mark({ kind: 'blast', ax, az, radius: 35, key: b.key, label: `🎯 Artillery · ${left} left`, seconds: 4 });
  }

  /** X01 reports every hit: the ranging round's smoke, DANGER CLOSE, the slow-mo dip. */
  private onHit(weapon: string, pos: THREE.Vector3): void {
    if (weapon === SPOTTER.id) {
      const fx = this.ctx.fx;
      fx.dust(pos, 1.2, 0xf6f4ee);
      _at.copy(pos);
      _at.y += 3;
      fx.dust(_at, 0.9, 0xffffff);
      fx.smoke(_at, 1);
      this.ctx.events.emit('toast', { text: '💨 "Splash, over." · on target · FIRE FOR EFFECT', ms: 2000 });
      return;
    }
    if (weapon !== SHELL.id) return;
    const C = ACFG.artillery;
    const L = this.logLine;
    if (L && L.length >= 2 && this.along.length < 64) {
      const off = this.ctx.origin.offset;
      const a = L[0], z = L[L.length - 1];
      const dl = len2(z.ax - a.ax, z.az - a.az) || 1;
      this.along.push(((pos.x + off.x - a.ax) * (z.ax - a.ax) + (pos.z + off.z - a.az) * (z.az - a.az)) / dl);
    }
    if (this.playerAt(_me) && _me.distanceTo(pos) < C.dangerClose && this.clock - this.lastDanger > 1.2) this.flashDanger();
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(pos) < C.slowMoNear && this.clock - this.lastSlowMo > 10) {
      this.lastSlowMo = this.clock;
      this.ctx.game.slowMo(C.slowMoScale, C.slowMoS);
    }
  }

  private flashDanger(): void {
    this.lastDanger = this.clock;
    this.danger.flash(0.8);
  }

  /** Ground or water height at LOCAL x, z. */
  private groundAt(x: number, z: number): number {
    return surfaceAt(this.ctx, x, z);
  }

  /** You (LOCAL), in any mode. */
  playerAt(out: THREE.Vector3): boolean {
    return playerAt(this.ctx, out);
  }

  /** The last barrage's impacts, metres along its line (in landing order). */
  impacts(): readonly number[] {
    return this.along;
  }

  /** STRIKE CAM: the next shell's ABSOLUTE aim (x, z in out.x / out.z, seconds to it in out.y) of barrage b; false = done. */
  nextShell(b: Barrage, out: THREE.Vector3): boolean {
    for (let i = Math.max(0, b.next - 1); i < b.shells.length; i++) {
      const s = b.shells[i];
      if (s.t < this.clock - 0.3) continue;
      out.set(s.ax, s.t - this.clock, s.az);
      return true;
    }
    return false;
  }
}
