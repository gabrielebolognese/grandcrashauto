import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import type { StormStrikeApi } from '../stormstrike/StormStrike';
import { LC } from './config';
import { blueFlash, type LightningOutcomes } from './Outcomes';
import { UP, fxKit, heroMode, lowQ, nearestCar, rr, tier } from './util';
import { len2 } from '../../core/math';

interface DamageLike {
  apply?(i: { position: THREE.Vector3; radius: number; impulse: number; kind: string; source?: string; damage?: number }): unknown;
}

export interface Orb {
  active: boolean;
  pos: THREE.Vector3;
  dir: THREE.Vector3;
  t: number;
  life: number;
  speed: number;
  seed: number;
  hop: number;
  hopV: number;
  zapT: number;
  lightT: number;
  arcT: number;
  carX: number;
  carZ: number;
  playerZapped: boolean;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();

/**
 * F05 · ball lightning: a crackling 2 m orb that rolls along the ground (or skims water) at ~8 m/s for 6 s, meandering
 * toward you, x-raying and launching the people it touches, jumping onto cars (sparks, alarm, your lights out), then
 * detonating in a neon-blue blast (F01 small 'neon' when it exists). ≤ 2 orbs; rendered through the fx glow pool
 * (0 extra draw calls) + a flickering pooled fx light. Floating origin: positions shift by −delta.
 */
export class BallLightning {
  private orbs: Orb[] = [];
  spawned = 0;
  detonated = 0;

  constructor(
    private ctx: GameContext,
    private S: StormStrikeApi,
    private out: LightningOutcomes,
  ) {
    for (let i = 0; i < 2; i++) {
      this.orbs.push({ active: false, pos: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1), t: 0, life: 6, speed: 8, seed: 0, hop: 0, hopV: 0, zapT: 0, lightT: 0, arcT: 0, carX: 1e9, carZ: 1e9, playerZapped: false });
    }
  }

  get count(): number {
    let n = 0;
    for (const o of this.orbs) if (o.active) n++;
    return n;
  }

  /** Where the orbs are (agent state). */
  positions(): { x: number; z: number; t: number }[] {
    const off = this.ctx.origin.offset;
    const r: { x: number; z: number; t: number }[] = [];
    for (const o of this.orbs) if (o.active) r.push({ x: Math.round(o.pos.x + off.x), z: Math.round(o.pos.z + off.z), t: Math.round(o.t * 10) / 10 });
    return r;
  }

  /**
   * A new orb at `at` (LOCAL, snapped to the ground). `dir` = rolling direction (XZ), default: toward the player ±40°.
   * Returns the orb, or null on low quality.
   */
  spawn(at: THREE.Vector3, dir: THREE.Vector3 | null = null): Orb | null {
    const { ctx } = this;
    if (lowQ(ctx)) return null;
    const max = Math.max(1, Math.min(this.orbs.length, LC.ballMax));
    let o: Orb | null = null;
    for (let i = 0; i < max; i++) if (!this.orbs[i].active) o = this.orbs[i];
    if (!o) {
      // both busy: the older one goes off now, the new one takes its place
      o = this.orbs[0];
      for (let i = 1; i < max; i++) if (this.orbs[i].t > o.t) o = this.orbs[i];
      this.detonate(o);
    }
    o.active = true;
    o.t = 0;
    o.life = LC.ballLife * rr(0.9, 1.1);
    o.speed = LC.ballSpeed * rr(0.85, 1.15);
    o.seed = Math.random() * 100;
    o.hop = 1.2;
    o.hopV = 2;
    o.zapT = 0.15;
    o.lightT = 0;
    o.arcT = 0.3;
    o.carX = o.carZ = 1e9;
    o.playerZapped = false;
    o.pos.copy(at);
    o.pos.y = this.surface(at.x, at.z) + LC.ballSize;
    if (dir && dir.lengthSq() > 1e-6) o.dir.set(dir.x, 0, dir.z).normalize();
    else {
      this.S.playerPos(_p);
      _w.set(_p.x - at.x, 0, _p.z - at.z);
      if (_w.lengthSq() < 25) _w.set(Math.random() - 0.5, 0, Math.random() - 0.5);
      _w.normalize();
      const a = rr(-0.7, 0.7);
      o.dir.set(_w.x * Math.cos(a) - _w.z * Math.sin(a), 0, _w.x * Math.sin(a) + _w.z * Math.cos(a));
    }
    this.spawned++;
    ctx.events.emit('lightning.ball', { position: o.pos, phase: 'spawn' });
    this.out.ring(_v.set(o.pos.x, o.pos.y - LC.ballSize, o.pos.z), 10, 0.45, 0.7, 1, 0.5);
    return o;
  }

  /** Gone without a bang (despawn). */
  fizzle(o: Orb): void {
    if (!o.active) return;
    o.active = false;
    this.out.blueSparks(o.pos, 16, 6);
  }

  private surface(x: number, z: number): number {
    const tg = this.S.targeting;
    const gy = tg.ground(x, z);
    const wy = tg.water(x, z, gy);
    return wy ?? gy;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    for (const o of this.orbs) {
      if (!o.active) continue;
      try {
        this.step(o, dt);
      } catch (err) {
        o.active = false;
        reportError('[lightning] ball lightning failed', err);
      }
    }
  }

  private step(o: Orb, dt: number): void {
    const { ctx } = this;
    o.t += dt;
    // meander: a slow wandering turn + a little pull back toward the player when it drifts away
    const turn = Math.sin(o.t * 1.3 + o.seed) * 0.55 + Math.sin(o.t * 3.1 + o.seed * 2.1) * 0.25;
    const ca = Math.cos(turn * dt), sa = Math.sin(turn * dt);
    const dx = o.dir.x * ca - o.dir.z * sa;
    const dz = o.dir.x * sa + o.dir.z * ca;
    o.dir.set(dx, 0, dz).normalize();
    o.pos.x += o.dir.x * o.speed * dt;
    o.pos.z += o.dir.z * o.speed * dt;
    // ground following with little hops (onto cars, over kerbs)
    o.hopV -= 14 * dt;
    o.hop += o.hopV * dt;
    if (o.hop < 0) {
      o.hop = 0;
      o.hopV = Math.abs(o.hopV) * 0.35 + rr(0, 1.5);
    }
    const surf = this.surface(o.pos.x, o.pos.z);
    o.pos.y = surf + LC.ballSize * 0.95 + o.hop + Math.sin(o.t * 7.3 + o.seed) * 0.12;
    this.visual(o, dt, surf);
    // zaps 5–6× per second
    o.zapT -= dt;
    if (o.zapT <= 0) {
      o.zapT = 0.18;
      this.zap(o);
      if (!o.active) return;
    }
    if (o.t >= o.life) this.detonate(o);
  }

  private visual(o: Orb, dt: number, surf: number): void {
    const { ctx } = this;
    const k = fxKit(ctx);
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(o.pos);
    if (k) {
      const s = k.s;
      const life = Math.max(0.07, dt * 2.6);
      const fl = 0.75 + 0.5 * Math.random();
      // white-hot core
      s.reset().pos(o.pos);
      s.life = life;
      s.size0 = LC.ballSize * 1.3 * fl;
      s.size1 = LC.ballSize * 1.1 * fl;
      s.heat = 4.2;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SHOCK;
      s.tint(0.8, 0.92, 1, 1);
      k.glow.emit(s, k.time);
      // violet-blue halo
      s.reset().pos(o.pos);
      s.life = life * 1.3;
      s.size0 = LC.ballSize * 3.6 * fl;
      s.size1 = LC.ballSize * 3.9 * fl;
      s.heat = 1.3;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SHOCK;
      s.tint(0.42, 0.5, 1, 0.6);
      k.glow.emit(s, k.time);
      // crackling sparks
      const n = d < 150 ? 3 : 1;
      for (let i = 0; i < n; i++) {
        _w.set(rr(-1, 1), rr(-0.6, 1), rr(-1, 1)).normalize();
        s.reset();
        s.x = o.pos.x + _w.x * LC.ballSize * 0.7;
        s.y = o.pos.y + _w.y * LC.ballSize * 0.7;
        s.z = o.pos.z + _w.z * LC.ballSize * 0.7;
        const sp = rr(5, 12);
        s.vx = _w.x * sp + o.dir.x * o.speed;
        s.vy = _w.y * sp;
        s.vz = _w.z * sp + o.dir.z * o.speed;
        s.drag = 2.5;
        s.floor = surf + 0.03;
        s.life = rr(0.1, 0.22);
        s.size0 = s.size1 = rr(0.05, 0.1);
        s.stretch = 0.05;
        s.heat = 3.6;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SHOCK;
        s.tint(0.65, 0.82, 1, 1);
        k.glow.emit(s, k.time);
      }
      // scorched streak on the road behind it
      if (Math.random() < dt * 9 && o.hop < 0.3) {
        s.reset();
        s.x = o.pos.x;
        s.y = surf + 0.05;
        s.z = o.pos.z;
        s.vx = 0;
        s.vy = 1;
        s.vz = 0;
        s.stretch = -2;
        s.rot = Math.atan2(-o.dir.x, -o.dir.z);
        s.size0 = s.size1 = 1.6;
        s.life = 25;
        s.cell = CELL.SPARK;
        s.ramp = RAMP.SCORCH;
        s.tint(0.08, 0.07, 0.08, 0.6);
        k.decals.emit(s, k.time);
      }
    }
    // the light it throws around (pooled fx light, flickering)
    o.lightT -= dt;
    if (o.lightT <= 0 && d < 260 && tier(ctx) >= 1) {
      o.lightT = rr(0.07, 0.13);
      blueFlash(ctx, o.pos, rr(260, 520), 16, 32);
    }
    // tendrils to the ground now and then (one bolt slot for ~0.2 s), each with a crackle
    o.arcT -= dt;
    if (o.arcT <= 0) {
      o.arcT = tier(ctx) >= 2 ? rr(0.45, 0.9) : rr(1.1, 1.8);
      if (d < 90) ctx.events.emit('lightning.sfx', { kind: 'zap', position: o.pos, radius: 0.3 });
      if (d < 220) {
        const a = Math.random() * Math.PI * 2;
        const r = rr(1.2, 3);
        _v.set(o.pos.x + Math.sin(a) * r, 0, o.pos.z + Math.cos(a) * r);
        _v.y = this.surface(_v.x, _v.z) + 0.05;
        this.S.arc(o.pos, _v, 0.07, rr(0.12, 0.2));
      }
    }
  }

  /** Zap what the orb touches: people (x-ray + launch), cars (sparks, alarm, hop on), you (it goes off). */
  private zap(o: Orb): void {
    const { ctx } = this;
    const R = LC.ballZapRadius;
    // you: a touch sets it off (the hero drinks it)
    this.S.playerPos(_p);
    if (_p.distanceTo(o.pos) < R * 0.8 + 1) {
      if (heroMode(ctx)) {
        this.out.heroCharge(_p);
        o.active = false;
        ctx.events.emit('lightning.ball', { position: o.pos, phase: 'detonate' });
        return;
      }
      if (ctx.game.mode === 'car' && ctx.vehicle.active && !o.playerZapped) {
        o.playerZapped = true;
        this.out.carHit(_v.copy(ctx.vehicle.state.position).setY(ctx.vehicle.state.position.y + 1.1), true, false);
      }
      this.detonate(o);
      return;
    }
    // people
    _v.set(o.pos.x, o.pos.y - LC.ballSize, o.pos.z);
    const n = this.out.zapPeople(_v, R, 1.1, 4, 0.12);
    if (n > 0) this.S.arc(o.pos, _w.set(_v.x + rr(-1, 1), _v.y + 1, _v.z + rr(-1, 1)), 0.08, 0.15);
    // cars: parked / traffic (and yours when it rolls by)
    const dc = nearestCar(ctx, o.pos, R + 1.2, _w);
    if (dc >= 0) {
      const fresh = len2(_w.x - o.carX, _w.z - o.carZ) > 2.5;
      _w.y += 0.9;
      this.S.arc(o.pos, _w, 0.09, 0.16);
      ctx.fx.sparks(_w, UP, 1);
      if (fresh) {
        o.carX = _w.x;
        o.carZ = _w.z;
        this.out.carHit(_w, false, false);
        o.hopV = 6.5; // jumps onto it
      }
    }
    // drivers swerve away from it (T5 traffic), twice a second
    if (Math.floor(o.t * 2) !== Math.floor((o.t - 0.18) * 2)) {
      try {
        ctx.features.traffic?.panic(o.pos, 30);
      } catch {
        /* traffic busy */
      }
    }
    // D01 'electric' damage around it
    const D = (ctx as unknown as { damage?: DamageLike }).damage;
    if (D?.apply) {
      try {
        D.apply({ position: o.pos, radius: R, impulse: 2, kind: 'electric', source: 'lightning', damage: LC.ballDps * 0.18 });
      } catch (err) {
        reportError('[lightning] damage.apply failed', err);
      }
    }
  }

  /** It goes off: a neon-blue small blast, a ring, blue sparks, people around thrown. */
  detonate(o: Orb): void {
    if (!o.active) return;
    o.active = false;
    const { ctx } = this;
    const p = _p.copy(o.pos);
    this.detonated++;
    try {
      this.out.blast(p, 'small', 'neon');
      this.out.blueSparks(p, lowQ(ctx) ? 20 : 48, 16);
      const gy = this.S.targeting.ground(p.x, p.z);
      _v.set(p.x, gy, p.z);
      this.out.ring(_v, 26, 0.45, 0.65, 1, 0.55);
      this.out.ring(_v, 12, 0.7, 0.85, 1, 0.35);
      blueFlash(ctx, p, 3200, 9, 70);
      this.out.zapPeople(_v, 7, 1.4, 8, 0.1);
      ctx.events.emit('lightning.ball', { position: p, phase: 'detonate' });
      const d = ctx.engine.camera.position.distanceTo(p);
      if (d < 60) ctx.cameraRig.shake(0.35 * (1 - d / 60), 0.35);
    } catch (err) {
      reportError('[lightning] ball detonation failed', err);
    }
  }

  shift(dx: number, dz: number): void {
    for (const o of this.orbs) {
      if (!o.active) continue;
      o.pos.x -= dx;
      o.pos.z -= dz;
      o.carX -= dx;
      o.carZ -= dz;
    }
  }

  clear(): void {
    for (const o of this.orbs) o.active = false;
  }
}
