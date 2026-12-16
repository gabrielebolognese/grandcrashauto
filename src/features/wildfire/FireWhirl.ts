import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DamageInput } from '../damage/types';
import { WILDFIRE } from './config';

/**
 * D05 · the fire whirl: a big burning cluster in strong wind spins up a 30–60 m flame tornado. It wanders for ~20 s
 * on a random walk pushed by the wind (and pulled back toward its fire), lights every cell it crosses (it hops roads),
 * hits what it touches with D01 'fire', lifts debris into the spin, rocks cars on their springs and spits embers.
 * The visual is the flame mesh's helix (uniform-driven) + its own dark column in the smoke mesh. Position ABSOLUTE.
 */

export interface WhirlHost {
  igniteAbs(ax: number, az: number, r: number, intensity: number, source: string): number;
  /** Pull target: ABSOLUTE x/z of the nearest burning cluster centroid, or false. */
  nearestFire(ax: number, az: number, out: { x: number; z: number }): boolean;
}

const _p = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _q = { x: 0, y: 0, z: 0, w: 1 };
const _bt = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0 };
/** REUSED D01 input (applied from update at depth 0). */
const _hit: DamageInput = { position: new THREE.Vector3(), radius: 8, impulse: 0, damage: 0, kind: 'fire', source: 'wildfire.whirl', push: false, noDedupe: true };

export class FireWhirl {
  // PUBLIC CONTRACT: T8's F11 (src/audio/cine/FireSounds.ts) reads ctx.fire.whirl.{active, ax, az, y, strength, height}
  // to follow the whirl's howl. Keep these names/semantics (ABSOLUTE ax/az, local y). Don't rename or privatise.
  active = false;
  ax = 0;
  az = 0;
  y = 0;
  strength = 0;
  height = 45;
  spawned = 0;
  private vx = 0;
  private vz = 0;
  private t = 0;
  private life = 20;
  private wander = 0;
  private cooldown = 0;
  private igniteT = 0;
  private dmgT = 0;
  private pushT = 0;
  private fxT = 0;
  private dustT = 0;
  private ball: InstanceType<typeof RAPIER.Ball> | null = null;
  private seen = new Float64Array(48);
  private nSeen = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private readonly pull = { x: 0, z: 0 };

  constructor(private ctx: GameContext, private host: WhirlHost) {}

  get ready(): boolean {
    return !this.active && this.cooldown <= 0;
  }

  spawn(ax: number, az: number, force = false): boolean {
    if (this.active && !force) return false;
    const W = WILDFIRE.whirl;
    this.active = true;
    this.ax = ax;
    this.az = az;
    this.y = this.ground(ax, az);
    this.t = 0;
    this.life = W.lifeS * (0.85 + 0.3 * Math.random());
    this.height = W.height[0] + (W.height[1] - W.height[0]) * Math.random();
    this.wander = Math.random() * Math.PI * 2;
    this.vx = this.vz = 0;
    this.strength = 0;
    this.spawned++;
    _p.set(ax - this.ctx.origin.offset.x, this.y, az - this.ctx.origin.offset.z);
    this.ctx.events.emit('wildfire.whirl', { phase: 'start', position: _p });
    // the director films it (F03): a rare event, the clone is fine
    this.ctx.events.emit('bigMoment', { position: _p.clone().setY(this.y + this.height * 0.4), score: 1.9, kind: 'wildfire.whirl', radius: 45 });
    return true;
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.strength = 0;
    this.cooldown = WILDFIRE.whirl.cooldownS;
    _p.set(this.ax - this.ctx.origin.offset.x, this.y, this.az - this.ctx.origin.offset.z);
    this.ctx.events.emit('wildfire.whirl', { phase: 'end', position: _p });
  }

  private ground(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - off.x, az - off.z);
      return Number.isFinite(g) ? g : this.y;
    } catch {
      return this.y;
    }
  }

  /** wx / wz = wind m/s. */
  update(dt: number, wx: number, wz: number): void {
    if (!this.active) {
      if (this.cooldown > 0) this.cooldown -= dt;
      return;
    }
    const ctx = this.ctx;
    const W = WILDFIRE.whirl;
    this.t += dt;
    const t = this.t;
    if (t >= this.life) {
      this.stop();
      return;
    }
    this.strength = Math.min(1, t / 2.2) * Math.min(1, (this.life - t) / 3);
    // the walk: downwind + a slowly turning wander, pulled back when it strays from its fire
    const ws = Math.sqrt(wx * wx + wz * wz);
    this.wander += (Math.random() - 0.5) * 2.4 * dt;
    let tx = Math.cos(this.wander) * 2.2, tz = Math.sin(this.wander) * 2.2;
    if (ws > 0.5) {
      const k = Math.min(1, ws / 12) * W.speed;
      tx += (wx / ws) * k;
      tz += (wz / ws) * k;
    }
    if (this.host.nearestFire(this.ax, this.az, this.pull)) {
      const dx = this.pull.x - this.ax, dz = this.pull.z - this.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > 70) {
        tx += (dx / d) * 2.5;
        tz += (dz / d) * 2.5;
      }
    }
    const k = 1 - Math.exp(-dt / 1.2);
    this.vx += (tx - this.vx) * k;
    this.vz += (tz - this.vz) * k;
    this.ax += this.vx * dt;
    this.az += this.vz * dt;
    const gy = this.ground(this.ax, this.az);
    this.y += (gy - this.y) * Math.min(1, dt * 6);
    const off = ctx.origin.offset;
    const lx = this.ax - off.x, lz = this.az - off.z;
    // lights what it crosses (embers hop roads)
    this.igniteT -= dt;
    if (this.igniteT <= 0) {
      this.igniteT = 0.3;
      this.host.igniteAbs(this.ax, this.az, W.radius, 1, 'wildfire.whirl');
    }
    // D01 fire on what it touches
    this.dmgT -= dt;
    if (this.dmgT <= 0) {
      this.dmgT = 0.25;
      _hit.position.set(lx, this.y + 2, lz);
      _hit.damage = 10 * 0.25 * this.strength;
      ctx.damage?.apply(_hit);
    }
    // the vortex: debris lifted into the spin, cars rocked
    this.pushT -= dt;
    if (this.pushT <= 0) {
      this.pushT = 0.1;
      this.vortex(lx, lz, 0.1);
    }
    // embers, dust, smoke
    this.fxT -= dt;
    if (this.fxT <= 0) {
      this.fxT = 0.12;
      const a = Math.random() * Math.PI * 2;
      const h = Math.random() * this.height * 0.8;
      const r = 3 + h * 0.12;
      ctx.fx.sparks(_p.set(lx + Math.cos(a) * r, this.y + h, lz + Math.sin(a) * r), _n, 0.5 + 0.5 * this.strength);
    }
    this.dustT -= dt;
    if (this.dustT <= 0) {
      this.dustT = 0.45;
      ctx.fx.dust(_p.set(lx, this.y + 1, lz), 1.1 + this.strength, 0x4a3e34);
      if (Math.random() < 0.5) ctx.fx.smoke(_p.set(lx, this.y + this.height * 0.7, lz), 1.2);
    }
  }

  private vortex(lx: number, lz: number, dt: number): void {
    const ctx = this.ctx;
    const world = ctx.physics?.world;
    if (!world) return;
    const W = WILDFIRE.whirl;
    const R = W.radius;
    if (!this.ball) this.ball = new RAPIER.Ball(R);
    this.nSeen = 0;
    this.cx = lx;
    this.cy = this.y + 2;
    this.cz = lz;
    _p.set(lx, this.y + 2, lz);
    try {
      world.intersectionsWithShape(_p, _q, this.ball, this.onCollider, undefined, groups(G.ALL, G.DEBRIS | G.PARKED | G.PLAYER | G.PROP));
    } catch {
      /* physics busy */
    }
    void dt;
  }

  /** intersectionsWithShape callback (bound once: no per-call closure). */
  private onCollider = (collider: InstanceType<typeof RAPIER.Collider>): boolean => {
    const body = collider.parent();
    if (!body || !body.isDynamic()) return true;
    const h = body.handle;
    for (let k = 0; k < this.nSeen; k++) if (this.seen[k] === h) return true;
    if (this.nSeen >= this.seen.length) return false;
    this.seen[this.nSeen++] = h;
    const W = WILDFIRE.whirl;
    const p = body.translation(_bt);
    const dx = p.x - this.cx, dz = p.z - this.cz;
    const d = Math.sqrt(dx * dx + dz * dz) || 0.01;
    const f = Math.max(0, 1 - d / W.radius) * this.strength;
    if (f <= 0) return true;
    const m = body.mass();
    // light things ride the spin up; cars only rock
    const light = m < 400;
    const up = (light ? 4 : 1) * W.lift;
    const sw = (light ? 2.5 : 0.6) * W.swirl;
    const dtk = 0.1;
    _imp.x = (-dz / d * sw - (dx / d) * 0.8) * f * m * dtk;
    _imp.z = ((dx / d) * sw - (dz / d) * 0.8) * f * m * dtk;
    _imp.y = up * f * m * dtk * (0.6 + 0.8 * Math.random());
    body.applyImpulse(_imp, true);
    const tk = m * f * dtk * (light ? 0.6 : 0.25);
    _tq.x = (Math.random() - 0.5) * tk;
    _tq.y = (light ? 1.5 : 0.3) * tk;
    _tq.z = (Math.random() - 0.5) * tk;
    body.applyTorqueImpulse(_tq, true);
    return true;
  };

  clear(): void {
    if (this.active) this.stop();
    this.cooldown = 0;
  }
}
