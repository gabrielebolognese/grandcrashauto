import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { kinematicStep, type SkyPlane } from '../../missiles/AirTraffic';
import { CANNON_OF } from '../jetweapons/defs';
import { skyGround } from '../../missiles/ground';
import { len2 } from '../../core/math';
import type { JetTypeId } from '../../plane/types';
import type { WeaponHost } from '../weapons/types';
import { HCFG } from './config';
import { CATS, DECK_Y } from './model';
import type { Halcyon } from './Halcyon';
import type { HalcyonSystem } from './System';

/**
 * T7-N02 · the Halcyon's own jets as real sky planes (P04 `skyTraffic.adopt` + `control`):
 *  - launch: the shuttle throws them off a bow catapult (deck-local stroke at catA, kinematic), then they fly;
 *  - escort (abandon): orbit the ship at ~1.2 km, 150 m above it, following it down to 300 m over the ground — Become a
 *    jet near them and you are in the fight / filming it;
 *  - hostile (scramble): lead pursuit of the player, cannon bursts (X01 fireFrom, P03 cannon of the type) inside
 *    900 m and 8° off the nose. Released to ordinary traffic after `lifeS` / when the player is far.
 */

interface Fighter {
  id: number;
  ship: Halcyon;
  type: JetTypeId;
  mode: 'escort' | 'hostile';
  phase: 'launch' | 'fly';
  cat: number;
  z: number;
  v: number;
  t: number;
  fireT: number;
  orbit: number;
  host: WeaponHost;
  ctrl: (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => void;
  done: boolean;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _bt = { x: 0, y: 0, z: 0 };
const _bv = { x: 0, y: 0, z: 0 };
const ESCORT_TYPES: JetTypeId[] = ['viper', 'hammerhead', 'viper', 'wraith'];

export class Fighters {
  readonly list: Fighter[] = [];
  private catNext = 0;
  readonly stats = { launched: 0, shots: 0, escorts: 0, hostile: 0 };

  constructor(private sys: HalcyonSystem) {}

  get live(): number {
    let n = 0;
    for (const f of this.list) if (!f.done) n++;
    return n;
  }

  /** Launch deck slot `slot` of S as a real jet. False when the sky is full / no sky traffic. */
  launch(S: Halcyon, slot: number, mode: 'escort' | 'hostile'): boolean {
    const { ctx } = this.sys;
    const sky = ctx.skyTraffic;
    if (!sky || !S.body) return false;
    const cap = ctx.quality.level === 'low' ? 4 : 8;
    if (this.live >= cap) return false;
    const type = ESCORT_TYPES[slot % ESCORT_TYPES.length];
    const cat = this.catNext++ % CATS.length;
    const c = CATS[cat];
    S.toWorld(_p.set(c[0], DECK_Y + 2, c[1]), _p);
    _e.set(-S.pitch, S.heading, 0);
    _q.setFromEuler(_e);
    let id = -1;
    try {
      id = sky.adopt({ type, pos: _p.clone(), quat: _q.clone(), vel: S.vel.clone() });
    } catch {
      return false;
    }
    if (id < 0) return false;
    sky.pin(id, 120);
    const sp = sky.byId(id);
    if (!sp) return false;
    sp.name = `Halcyon ${type === 'hammerhead' ? 'Hammerhead' : type === 'wraith' ? 'Wraith' : 'Viper'} ${slot + 1}`;
    const f: Fighter = {
      id, ship: S, type, mode, phase: 'launch', cat, z: c[1], v: 0, t: 0, fireT: 1 + Math.random(), orbit: Math.random() * Math.PI * 2,
      host: {
        id: `halcyon.jet${id}`, kind: 'ai', team: 'halcyon', object: sp.visual.root, aim: 'boresight',
        mounts: [{ name: 'gun', local: new THREE.Vector3(0, 0, Math.max(4, sp.visual.dims.length * 0.45)), dir: new THREE.Vector3(0, 0, 1) }],
        velocity: (out) => {
          const q = sky.byId(id);
          return q ? out.copy(q.vel) : out.set(0, 0, 0);
        },
        excludeBody: sp.tracked.body ?? null,
      },
      ctrl: () => {},
      done: false,
    };
    f.ctrl = (p, b, dt) => this.step(f, p, b, dt);
    if (!sky.control(id, f.ctrl)) {
      sky.remove(id);
      return false;
    }
    this.list.push(f);
    this.stats.launched++;
    if (mode === 'escort') this.stats.escorts++;
    else this.stats.hostile++;
    S.sys.sound.stroke(_p);
    return true;
  }

  private step(f: Fighter, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const S = f.ship;
    f.t += dt;
    if (p.hit || p.down || p.gone) {
      this.release(f);
      return;
    }
    if (f.phase === 'launch') {
      if (!S.body || S.split) {
        f.phase = 'fly';
      } else {
        const c = CATS[f.cat];
        f.v += HCFG.catA * dt;
        f.z += f.v * dt;
        S.toWorld(_p.set(c[0], DECK_Y + 2, f.z), _p);
        _bt.x = _p.x;
        _bt.y = _p.y;
        _bt.z = _p.z;
        b.setTranslation(_bt, true);
        _v.set(0, 0, f.v).applyQuaternion(S.root.quaternion).add(S.vel);
        _bv.x = _v.x;
        _bv.y = _v.y + 1;
        _bv.z = _v.z;
        b.setLinvel(_bv, true);
        _e.set(-S.pitch - 0.05, S.heading, 0);
        b.setRotation(_q.setFromEuler(_e), true);
        p.yaw = S.heading;
        p.bank = 0;
        p.speed = _v.length();
        p.vel.copy(_v);
        if (f.v >= HCFG.catV || f.z >= c[2]) f.phase = 'fly';
        return;
      }
    }
    const t = b.translation(_bt);
    const pos = _p.set(t.x, t.y, t.z);
    let tx: number, ty: number, tz: number, speed: number, tmax: number;
    if (f.mode === 'hostile' && this.sys.playerPos) {
      const pl = this.sys.playerPos;
      const pv = this.sys.playerVel;
      const d = pos.distanceTo(pl);
      const lead = Math.min(4, d / 400);
      tx = pl.x + pv.x * lead;
      ty = pl.y + pv.y * lead;
      tz = pl.z + pv.z * lead;
      speed = THREE.MathUtils.clamp(130 + d * 0.02, 130, 240);
      tmax = 0.55;
      // guns: in range and on the nose
      f.fireT -= dt;
      if (d < 900 && f.fireT <= 0) {
        _d.set(tx - t.x, ty - t.y, tz - t.z).normalize();
        _v.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
        if (_d.dot(_v) > Math.cos((8 * Math.PI) / 180)) {
          f.fireT = 0.12;
          try {
            this.sys.ctx.weapons?.fireFrom(f.host, CANNON_OF[f.type] ?? 'mg', { dir: _d });
            this.stats.shots++;
          } catch {
            /* weapons off */
          }
        } else f.fireT = 0.2;
      }
      if (f.t > 240) this.release(f);
    } else {
      // escort: orbit the ship (or where it fell) 1.2 km out, 150 m above it, never under 300 m over the ground
      const c = S.root.position;
      f.orbit += (110 / 1200) * dt;
      tx = c.x + Math.sin(f.orbit) * 1200;
      tz = c.z + Math.cos(f.orbit) * 1200;
      ty = Math.max(c.y + 150, skyGround(this.sys.ctx, t.x, t.z) + 300);
      speed = 110 + Math.min(60, len2(tx - t.x, tz - t.z) * 0.03);
      tmax = 0.35;
      if (f.t > 180) this.release(f);
    }
    const brg = Math.atan2(tx - t.x, tz - t.z);
    let e = brg - p.yaw;
    e = Math.atan2(Math.sin(e), Math.cos(e));
    const floor = skyGround(this.sys.ctx, t.x, t.z) + 150;
    kinematicStep(p, b, THREE.MathUtils.clamp(e * 1.2, -tmax, tmax), Math.max(floor, ty), speed, dt, 30);
  }

  /** Hand jet `id` back (someone boards it). */
  releaseId(id: number): void {
    for (const f of this.list) if (f.id === id) this.release(f);
  }

  private release(f: Fighter): void {
    if (f.done) return;
    f.done = true;
    try {
      this.sys.ctx.skyTraffic?.control(f.id, null);
    } catch {
      /* gone */
    }
  }

  update(): void {
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].done) this.list.splice(i, 1);
  }

  /** Every Halcyon jet back to ordinary traffic (or out of the sky). */
  clear(remove: boolean): void {
    for (const f of this.list) {
      this.release(f);
      if (remove) this.sys.ctx.skyTraffic?.remove(f.id);
    }
    this.list.length = 0;
  }
}
