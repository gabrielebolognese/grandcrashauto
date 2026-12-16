import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { SAILS_SPAN, SILO_BODY, SILO_RADIUS_RATIO, SILO_ROOF, SILO_SECTIONS, WINDMILL_HUB } from '../../terrain/models/farmDims';
import type { ScatterBreak } from '../../terrain/Scatter';
import { CFG } from './config';

/**
 * B02 · staged collapses of the farmland's tall things (the scatter hands them over through `terrain.scatterIntercept`;
 * the instance is already gone when we get it):
 *  - SILO: the grain dust goes off — a fireball out of the top, the cone roof flung skyward, the body splits into its
 *    three sections (the top one topples, the middle slumps, a stump stays), golden dust rolls out; +0.7 s a secondary
 *    pop at mid-height (D01 damage: the next silo in the row, ~8 m away, collapses in turn), +1.55 s the base goes up
 *    and the spilled grain burns for half a minute. Slow-mo dip when it happens near the camera.
 *  - WINDMILL: the smock mill bursts into boards and rubble, the cap is thrown off, the upper tower topples and the
 *    two sail bars cartwheel away still spinning.
 * Pieces are D01 debris (bodies capped by the pool, settling into rubble). Positions LOCAL; shifted on originShift.
 */

interface Show {
  kind: 0 | 1; // 0 silo, 1 windmill
  x: number;
  y: number;
  z: number;
  yaw: number;
  s: number;
  px: number;
  pz: number;
  hot: boolean;
  t: number;
  stage: number;
  r: number;
  g: number;
  b: number;
}

const MAX = 24;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const STEEL = 0xc9ccd1;
const GRAIN = 0xe8c66a;

function tintHex(hex: number, r: number, g: number, b: number): number {
  _c.setHex(hex);
  _c.r = Math.min(1, _c.r * r);
  _c.g = Math.min(1, _c.g * g);
  _c.b = Math.min(1, _c.b * b);
  return _c.getHex();
}

export class FarmCollapses {
  private shows: Show[] = [];
  private live = 0;
  private slowT = -1e9;
  readonly stats = { silos: 0, windmills: 0 };

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAX; i++) this.shows.push({ kind: 0, x: 0, y: 0, z: 0, yaw: 0, s: 1, px: 0, pz: 0, hot: false, t: -1, stage: 99, r: 1, g: 1, b: 1 });
  }

  /** Interceptor entry: copy the break (the object is reused) and stage it from the next update. */
  take(b: ScatterBreak, kind: 0 | 1): boolean {
    const S = this.shows.find((s) => s.stage >= 99);
    if (!S) return false; // too much at once: the scatter's own collapse burst plays
    S.kind = kind;
    S.x = b.x;
    S.y = b.y;
    S.z = b.z;
    S.yaw = b.yaw;
    S.s = b.scale > 0 ? b.scale : 1;
    S.px = b.pushX;
    S.pz = b.pushZ;
    if (S.px === 0 && S.pz === 0) {
      const a = Math.random() * Math.PI * 2;
      S.px = Math.cos(a);
      S.pz = Math.sin(a);
    }
    S.hot = b.kind === 'explosion' || b.kind === 'beam' || b.kind === 'fire' || b.kind === 'lava' || b.kind === 'electric';
    S.t = 0;
    S.stage = 0;
    S.r = b.r;
    S.g = b.g;
    S.b = b.b;
    this.live++;
    if (kind === 0) this.stats.silos++;
    else this.stats.windmills++;
    return true;
  }

  get active(): number {
    return this.live;
  }

  originShift(dx: number, dz: number): void {
    for (const S of this.shows) {
      if (S.stage >= 99) continue;
      S.x -= dx;
      S.z -= dz;
    }
  }

  update(dt: number): void {
    if (!this.live) return;
    const C = CFG.silo;
    for (const S of this.shows) {
      if (S.stage >= 99) continue;
      S.t += dt;
      if (S.kind === 1) {
        this.windmill(S);
        S.stage = 99;
        this.live--;
        continue;
      }
      if (S.stage === 0) {
        this.siloBlast(S);
        S.stage = 1;
      }
      if (S.stage === 1 && S.t >= C.secondary[0]) {
        this.secondary(S, 0.55, C.reach[0], 'medium');
        S.stage = 2;
      }
      if (S.stage === 2 && S.t >= C.secondary[1]) {
        this.secondary(S, 0.08, C.reach[1], 'small');
        this.grainFire(S);
        S.stage = 99;
        this.live--;
      }
    }
  }

  /** Slow-mo dip for the first big collapse near the camera (at most one every 6 s). */
  private slowMo(x: number, z: number): void {
    const C = CFG.silo;
    const cam = this.ctx.engine.camera.position;
    const dx = cam.x - x;
    const dz = cam.z - z;
    if (dx * dx + dz * dz > C.slowMoRange * C.slowMoRange) return;
    const now = this.ctx.engine.time;
    if (now - this.slowT < 6) return;
    this.slowT = now;
    this.ctx.game.slowMo(C.slowMo, C.slowMoS);
  }

  /** A point of the silo (LOCAL): height `y` above its base, `side` m toward the push. */
  private at(S: Show, y: number, side = 0): THREE.Vector3 {
    return _p.set(S.x + S.px * side, S.y + y, S.z + S.pz * side);
  }

  private siloBlast(S: Show): void {
    const ctx = this.ctx;
    const fx = ctx.fx;
    const H = 24 * S.s;
    const R = H / SILO_RADIUS_RATIO;
    const body = H * SILO_BODY;
    const sec = body / SILO_SECTIONS;
    const roofH = H * SILO_ROOF;
    const steel = tintHex(STEEL, S.r, S.g, S.b);
    this.slowMo(S.x, S.z);
    // 1 · the grain-dust fireball out of the top (visual: the secondaries carry the damage)
    const top = this.at(S, body + 0.3, 0);
    _h.copy(top);
    fx.blast?.({ position: _h.clone(), tier: 'medium', fireball: CFG.silo.fireball * S.s, radius: 10 * S.s, damage: false, source: 'farmland.silo', shock: true, fires: false });
    if (!fx.blast) fx.explosionEx?.({ position: _h.clone(), radius: CFG.silo.fireball * S.s, kind: 'secondary', nearSurface: 'ground', light: true });
    fx.dust(_h, 3.2, GRAIN);
    fx.dust(this.at(S, 1.2, 0), 2.4, 0xd9c08a);
    fx.smoke(_h, 1.6);
    const dmg = ctx.damage;
    if (!dmg) return;
    // 2 · the cone roof, flung up and away
    _q.setFromAxisAngle(UP, S.yaw);
    _v.set(S.px * 6 + (Math.random() - 0.5) * 4, CFG.silo.roofSpeed * (0.8 + 0.4 * Math.random()), S.pz * 6 + (Math.random() - 0.5) * 4);
    _w.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 3, (Math.random() - 0.5) * 6);
    dmg.debris.spawn({ position: this.at(S, body + 0.3 + roofH * 0.4, 0), quaternion: _q, half: _h.set(R * 0.95, roofH * 0.4, R * 0.95), shape: 'cylinder', look: 'metal', color: 0xe2e5e9, velocity: _v, angular: _w, life: 14, hot: 0.6 });
    // 3 · the body splits: the top section topples off, the middle one slumps, the stump stays standing
    // tipping axis = up × push (horizontal, perpendicular to the push)
    const ax = S.pz;
    const az = -S.px;
    for (let k = SILO_SECTIONS - 1; k >= 0; k--) {
      const cy = 0.3 + (k + 0.5) * sec;
      const fall = k / (SILO_SECTIONS - 1); // 1 top … 0 stump
      const lean = (Math.random() - 0.3) * 0.12 * fall;
      _e.set(0, S.yaw, 0);
      _q.setFromEuler(_e);
      _q2.setFromAxisAngle(_w.set(ax, 0, az), lean);
      _q.premultiply(_q2);
      _v.set(S.px * (2 + 5 * fall), 1.5 * fall, S.pz * (2 + 5 * fall));
      _w.set(ax * (0.35 + 1.1 * fall), (Math.random() - 0.5) * 0.4, az * (0.35 + 1.1 * fall));
      if (k === 0) {
        _v.set(0, 0, 0);
        _w.set(0, 0, 0);
      }
      dmg.debris.spawn({ position: this.at(S, cy, 0), quaternion: _q, half: _h.set(R, sec * 0.5, R), shape: 'cylinder', look: 'metal', color: steel, velocity: _v, angular: _w, life: k === 0 ? 40 : 16, hot: 0.25 * fall });
    }
    // 4 · torn steel panels + golden grain everywhere, a smoking heap at the foot
    _v.set(S.px * 4, 8, S.pz * 4);
    dmg.debris.burst(this.at(S, body * 0.7, 0), { count: 14, size: 0.9 * S.s, look: 'metal', color: steel, velocity: _v, speed: 12, hot: 0.4 });
    dmg.debris.burst(this.at(S, body * 0.4, 0), { count: 10, size: 0.45, look: 'dirt', color: GRAIN, velocity: _v.set(S.px * 3, 5, S.pz * 3), speed: 9 });
    dmg.rubble.addPile({ center: this.at(S, 0, R * 1.2), halfX: R * 1.6, halfZ: R * 1.9, height: R * 0.55, yaw: Math.atan2(S.px, S.pz), look: 'dirt', color: 0xcfae62, smoke: 1 });
  }

  /** The D01 secondary: an F01 blast WITH damage, so it reaches the next silo in the row (and the barn). */
  private secondary(S: Show, hK: number, reach: number, tier: 'small' | 'medium'): void {
    const fx = this.ctx.fx;
    const H = 24 * S.s;
    const p = this.at(S, H * SILO_BODY * hK + 1, 0);
    _h.copy(p);
    if (fx.blast) fx.blast({ position: _h.clone(), tier, radius: reach * Math.max(0.8, S.s), fireball: (tier === 'medium' ? 4.5 : 3) * S.s, impulse: CFG.silo.impulse, source: 'farmland.silo', fires: tier === 'small' });
    else {
      fx.explosionEx?.({ position: _h.clone(), radius: 4 * S.s, kind: 'secondary', nearSurface: 'ground', light: true });
      this.ctx.damage?.apply({ position: _h, radius: reach, impulse: CFG.silo.impulse, kind: 'explosion', source: 'farmland.silo' });
    }
    fx.dust(_h, 2, GRAIN);
  }

  private grainFire(S: Show): void {
    const fx = this.ctx.fx;
    const R = (24 * S.s) / SILO_RADIUS_RATIO;
    const p = this.at(S, 0.4, R * 1.1);
    fx.fuelFire?.({ position: p.clone(), size: R * 1.5, duration: CFG.silo.grainFireS, onWater: false });
    fx.smoke(p, 2.2);
  }

  private windmill(S: Show): void {
    const ctx = this.ctx;
    const fx = ctx.fx;
    const dmg = ctx.damage;
    const s = S.s;
    const cream = tintHex(0xefe5cf, S.r, S.g, S.b);
    this.slowMo(S.x, S.z);
    fx.dust(this.at(S, 3, 0), 3, 0xd8cbb4);
    fx.dust(this.at(S, 12 * s, 0), 2.2, cream);
    if (S.hot) fx.smoke(this.at(S, 8 * s, 0), 1.6);
    if (!dmg) return;
    const cy = Math.cos(S.yaw);
    const sy = Math.sin(S.yaw);
    // the hub (model space → LOCAL), the front axis of the sails
    const hx = S.x + (cy * WINDMILL_HUB[0] + sy * WINDMILL_HUB[2]) * s;
    const hy = S.y + WINDMILL_HUB[1] * s;
    const hz = S.z + (-sy * WINDMILL_HUB[0] + cy * WINDMILL_HUB[2]) * s;
    const fwdX = sy;
    const fwdZ = cy;
    // the two sail bars cartwheel off, spinning about the hub axis like they were turning
    const spin = CFG.windmill.sailSpin;
    const a0 = Math.random() * Math.PI;
    for (let k = 0; k < 2; k++) {
      _e.set(0, S.yaw, 0);
      _q.setFromEuler(_e);
      _q2.setFromAxisAngle(_w.set(0, 0, 1), a0 + k * (Math.PI / 2));
      _q.multiply(_q2);
      const sp = CFG.windmill.sailSpeed * (0.8 + 0.4 * Math.random());
      _v.set(S.px * sp + fwdX * 3, 3 + 3 * Math.random(), S.pz * sp + fwdZ * 3);
      _w.set(fwdX * spin + (Math.random() - 0.5), (Math.random() - 0.5) * 0.6, fwdZ * spin + (Math.random() - 0.5));
      _p.set(hx + fwdX * 0.3 * k, hy, hz + fwdZ * 0.3 * k);
      dmg.debris.spawn({ position: _p, quaternion: _q, half: _h.set(1.0 * s, (SAILS_SPAN / 2) * s * 0.96, 0.14 * s), shape: 'slab', look: 'wood', color: 0xf1e6d2, velocity: _v, angular: _w, life: 20, hot: S.hot ? 0.3 : 0 });
    }
    // the cap is thrown off, the upper tower topples toward the push
    _e.set(0, S.yaw, 0);
    _q.setFromEuler(_e);
    _v.set(S.px * 7, 7, S.pz * 7);
    _w.set(S.pz * 2.2, 0.5, -S.px * 2.2);
    dmg.debris.spawn({ position: this.at(S, 17 * s, 0), quaternion: _q, half: _h.set(2.6 * s, 1.3 * s, 3.0 * s), shape: 'cylinder', look: 'stone', color: 0x5e6273, velocity: _v, angular: _w, life: 18 });
    _v.set(S.px * 3.5, 0.5, S.pz * 3.5);
    _w.set(S.pz * 0.9, 0, -S.px * 0.9);
    dmg.debris.spawn({ position: this.at(S, 11.5 * s, 0), quaternion: _q, half: _h.set(2.4 * s, 4.6 * s, 2.4 * s), shape: 'cylinder', look: 'wood', color: cream, velocity: _v, angular: _w, life: 24 });
    _v.set(S.px * 5, 7, S.pz * 5);
    dmg.debris.burst(this.at(S, 6 * s, 0), { count: 16, size: 0.8 * s, look: 'wood', color: cream, velocity: _v, speed: 10, hot: S.hot ? 0.5 : 0 });
    dmg.debris.burst(this.at(S, 1.5, 0), { count: 8, size: 0.7 * s, look: 'stone', color: 0xd8cbb4, velocity: _v.set(S.px * 2, 4, S.pz * 2), speed: 7 });
    dmg.rubble.addPile({ center: this.at(S, 0, 0), halfX: 4.4 * s, halfZ: 4.4 * s, height: 2.6 * s, yaw: S.yaw, look: 'wood', color: 0xd8cbb4, smoke: S.hot ? 1 : 0.3 });
    if (S.hot) fx.fuelFire?.({ position: this.at(S, 0.6, 0).clone(), size: 4 * s, duration: 18, onWater: false });
  }

  clear(): void {
    for (const S of this.shows) S.stage = 99;
    this.live = 0;
  }
}
