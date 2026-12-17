import * as THREE from 'three';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FlightStep, WeaponDef } from '../weapons/types';
import { AB } from './config';
import type { SubModel } from './models';
import type { AbyssSound } from './sound';
import type { Underwater } from './Underwater';

/**
 * T7-N04 · the Kraken's 16 vertical launch silos. A salvo (1 / 4 / 16) only above 30 m and below 6 m/s: the hatches
 * open in a ripple (0.4 s each), every missile is a COLD LAUNCH (a white column bursts out of the sea, the missile pops
 * clear), the motor lights 20 m up, it arcs to ~1 500 m and dives on its point. Ripple: the points spread on a 300 m
 * grid over the aim point. Missiles are X01 homing projectiles flown by our `flight` hook (one pool, its ribbon
 * trails, D01 / F01 on impact). The nuke warhead (god menu / `silo nuke`) ends in `doomsday.nuke`.
 */

const DEG = Math.PI / 180;
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();

interface Bird {
  i: number;
  seq: number;
  /** ABSOLUTE target */
  ax: number;
  az: number;
  ay: number;
  apex: number;
  phase: number;
  nuke: boolean;
}

interface Queued {
  /** game time to launch */
  t: number;
  silo: number;
  ax: number;
  az: number;
  nuke: boolean;
}

export class Silos {
  readonly def: WeaponDef;
  readonly nukeDef: WeaponDef;
  private birds: Bird[] = [];
  private queue: Queued[] = [];
  private registered = false;
  private clock = 0;
  fired = 0;
  lastSalvo: { n: number; ax: number; az: number; t: number } | null = null;

  constructor(
    private ctx: GameContext,
    private sound: AbyssSound,
    private uw: Underwater,
  ) {
    const base = {
      icon: '🚀', hosts: [] as never[], category: 'air' as const,
      fire: { mode: 'semi' as const, rate: 1, spreadRad: 0 }, alt: 'none' as const, mag: 1, reloadS: 0, color: 0xfff0d0, sound: 'none' as const,
    };
    this.def = {
      ...base, id: 'sub.missile', name: 'Sea-launched missile',
      projectile: { kind: 'homing', speed: AB.missileSpeed, boostS: 0.1, life: 120, model: 'missile', trail: 'ribbon', flame: 2.4, persist: true, flight: (f) => this.fly(f) },
      hit: { kind: 'explosion', radius: AB.missileRadius, impulse: 32000, fx: 'huge', dp: 2200, warhead: 'big', penetrate: 4, upBias: 0.4 },
      blurb: 'Kraken silo missile (abyss).',
    };
    this.nukeDef = {
      ...base, id: 'sub.missileNuke', name: 'Sea-launched missile (nuclear)',
      projectile: { kind: 'homing', speed: AB.missileSpeed, boostS: 0.1, life: 120, model: 'missile', trail: 'ribbon', flame: 2.8, persist: true, flight: (f) => this.fly(f) },
      hit: { kind: 'explosion', radius: 10, impulse: 2000, fx: 'none', dp: 10 },
      blurb: 'Kraken silo missile, nuclear warhead (abyss).',
    };
  }

  ensure(): void {
    if (this.registered) return;
    const w = this.ctx.weapons;
    if (!w) return;
    this.registered = true;
    w.registerWeapon(this.def);
    w.registerWeapon(this.nukeDef);
    this.ctx.events.on('weaponHit', (e) => {
      if (e.weapon !== this.nukeDef.id) return;
      const d = this.ctx.features.doomsday;
      if (d) d.nuke(e.position, { size: 'nuke', source: 'abyss.silo' });
    });
  }

  /** Can the boat launch now? '' = yes, else why not. */
  why(model: SubModel | null, depth: number, speed: number): string {
    if (!model || model.kind !== 'kraken') return 'only the Kraken carries silos';
    if (depth > AB.siloMaxDepth) return `too deep (${Math.round(depth)} m · launch above ${AB.siloMaxDepth} m)`;
    if (Math.abs(speed) > AB.siloMaxSpeed) return `too fast (slow below ${Math.round(AB.siloMaxSpeed * 1.94)} kn)`;
    return '';
  }

  /** Queue a salvo of n at ABSOLUTE (ax, az): the ripple spreads it on the grid. */
  salvo(n: number, ax: number, az: number, nuke = false): number {
    this.ensure();
    const N = nuke ? 1 : n >= 16 ? 16 : n >= 4 ? 4 : 1;
    const side = N === 16 ? 4 : N === 4 ? 2 : 1;
    const g = AB.rippleGrid / Math.max(1, side - 1 || 1);
    const gap = N === 1 ? 0 : AB.salvoS / N;
    const free: number[] = [];
    for (let s = 0; s < 16; s++) if (!this.queue.some((q) => q.silo === s)) free.push(s);
    let k = 0;
    for (let j = 0; j < N && free.length; j++) {
      const s = free.shift()!;
      const gx = side > 1 ? ((j % side) - (side - 1) / 2) * g : 0;
      const gz = side > 1 ? (Math.floor(j / side) - (side - 1) / 2) * g : 0;
      this.queue.push({ t: this.clock + AB.hatchS + k * gap, silo: s, ax: ax + gx, az: az + gz, nuke });
      k++;
    }
    this.lastSalvo = { n: k, ax, az, t: this.ctx.engine.time };
    return k;
  }

  /** Every frame (game dt): hatches + launches from `model` (root at its LOCAL pose). */
  update(dt: number, model: SubModel | null, level: number): void {
    this.clock += dt;
    if (!model) {
      this.queue.length = 0;
      return;
    }
    const H = model.hatchOpen;
    // hatches: open 0.4 s before their launch, close 3 s after
    let changed = false;
    for (let s = 0; s < H.length; s++) {
      let want = 0;
      for (const q of this.queue) if (q.silo === s && this.clock > q.t - AB.hatchS) want = 1;
      if (this.recent[s] > this.clock - 3) want = 1;
      const nv = want ? Math.min(1, H[s] + dt / AB.hatchS) : Math.max(0, H[s] - dt / 1.2);
      if (nv !== H[s]) {
        H[s] = nv;
        changed = true;
      }
    }
    if (changed) model.setHatches();
    for (let k = this.queue.length - 1; k >= 0; k--) {
      const q = this.queue[k];
      if (this.clock < q.t) continue;
      this.queue.splice(k, 1);
      this.launch(model, q, level);
    }
  }

  private recent = new Float32Array(16).fill(-99);

  private launch(model: SubModel, q: Queued, level: number): void {
    const w = this.ctx.weapons;
    if (!w) return;
    const s = model.dims.silos[q.silo];
    if (!s) return;
    _p.copy(s).applyMatrix4(model.root.matrixWorld);
    const lvl = level === level ? level : _p.y;
    const y = Math.max(_p.y, lvl) + 2;
    // the cold launch: a column of white water, bubbles boiling up
    try {
      this.ctx.fx.waterImpact?.({ position: _w.set(_p.x, lvl, _p.z), velocity: _d.set(0, 45, 0), size: 6, cls: 'big', source: 'abyss.silo', events: false });
    } catch {
      /* fx gone */
    }
    this.uw.bubbles(_p.x, Math.min(_p.y, lvl - 1), _p.z, 18, 3, 3);
    this.sound.launch(_p);
    this.recent[q.silo] = this.clock;
    _d.set(0, 1, 0);
    const i = w.spawnProjectile({ weapon: q.nuke ? this.nukeDef : this.def, position: _w.set(_p.x, y, _p.z), dir: _d, speed: 45 });
    if (i < 0) return;
    const seq = (w as { lastSeq?: number }).lastSeq ?? -1;
    const off = this.ctx.origin.offset;
    const dist = len2(q.ax - (_p.x + off.x), q.az - (_p.z + off.z));
    let ay = 0;
    try {
      ay = this.ctx.terrain.heightAt(q.ax - off.x, q.az - off.z);
      if (!Number.isFinite(ay)) ay = 0;
    } catch {
      ay = 0;
    }
    this.birds.push({ i, seq, ax: q.ax, az: q.az, ay: Math.max(ay, 0), apex: Math.min(AB.missileApex, 300 + dist * 0.45), phase: 0, nuke: q.nuke });
    if (this.birds.length > 48) this.birds.shift();
    this.fired++;
    this.ctx.events.emit('abyss.launch', { position: _w, n: this.fired });
  }

  private find(i: number, seq: number): Bird | null {
    for (const b of this.birds) if (b.i === i && b.seq === seq) return b;
    return null;
  }

  /** X01 flight hook: pop → motor → arc to the apex → dive on the point. */
  private fly(f: FlightStep): void {
    const m = this.find(f.i, f.seq);
    if (!m) return;
    f.guide = false;
    f.inherit.set(0, 0, 0);
    const off = this.ctx.origin.offset;
    const tx = m.ax - off.x, tz = m.az - off.z, ty = m.ay;
    const px = f.pos.x, py = f.pos.y, pz = f.pos.z;
    const hx = tx - px, hz = tz - pz;
    const dH = len2(hx, hz);
    const dist = len3(hx, ty - py, hz);
    // pop: 1 s coasting up out of the water, then the motor (speed ramps)
    f.speed = f.t < 1 ? 45 : Math.min(AB.missileSpeed, 45 + (f.t - 1) * 120);
    if (dist < 4 + f.speed * f.dt) {
      f.detonate = true;
      return;
    }
    if (m.phase === 0 && f.t > 1.4) m.phase = 1;
    if (m.phase === 1 && (py > ty + m.apex * 0.92 || dH < (py - ty) * 1.1)) m.phase = 2;
    if (m.phase === 0) {
      f.dir.set(hx * 0.02 / Math.max(1, dH), 1, hz * 0.02 / Math.max(1, dH)).normalize();
      return;
    }
    if (m.phase === 1) {
      // climb toward the apex over the target line, gently pitching over
      const climb = Math.atan2(ty + m.apex - py, Math.max(200, dH * 0.5));
      const pitch = THREE.MathUtils.clamp(climb, 8 * DEG, 75 * DEG);
      _d.set((hx / Math.max(1, dH)) * Math.cos(pitch), Math.sin(pitch), (hz / Math.max(1, dH)) * Math.cos(pitch));
    } else {
      _d.set(hx, ty - py, hz).normalize();
    }
    // turn-rate limited (dives are crisp)
    const k = Math.min(1, f.dt * (m.phase === 2 ? 3 : 1.2));
    f.dir.lerp(_d, k).normalize();
  }

  clear(): void {
    this.queue.length = 0;
  }
}
