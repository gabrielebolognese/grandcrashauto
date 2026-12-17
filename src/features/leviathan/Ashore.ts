import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { Ribbon, scarMaterial } from '../mayday/Scar';
import { LCFG } from './config';
import type { Craft } from './Leviathan';

/**
 * T7-N07 · the beach slide. While a Leviathan slides on its belly over land:
 *  - every 0.1 s (≤ 10 D01 calls / s): a 'crush' capsule along each wing (r 2.5 m, root → tip, dp ∝ v²) that cuts lamp
 *    posts, trees, signs, parked cars and the ground floors of buildings (D03 collapses what passes its threshold), an
 *    'impact' plough under the nose (r 6), traffic blasted + panicked ahead, people thrown (C03 ragdolls);
 *  - a burned trench ribbon (1 draw) + a dirt mark every 8 m (D04), sparks on hard ground / dust plumes on sand at
 *    30 Hz, the engines eating sand after 4 s (sparks + dust at the rows);
 *  - a wingtip catching a building (one ball query per tip, 10 Hz) above 120 km/h = that wing snaps → cartwheel.
 * D01 hits slow it down (each thing it ploughs through takes a little speed).
 */

const IDENT = { x: 0, y: 0, z: 0, w: 1 };
const SIDES = [1, -1] as const;
const WORLD_ONLY = groups(G.ALL, G.WORLD);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const UPN = new THREE.Vector3(0, 1, 0);

export class Ashore {
  readonly scar: Ribbon;
  private ball: RAPIER_T.Ball | null = null;
  private hitBuilding = false;
  private catchSide = 0;
  private own = -1;
  /** D01 calls and things reached during the current slide */
  reached = 0;

  constructor(private ctx: GameContext) {
    this.scar = new Ribbon(ctx, ctx.quality.isMobile ? 500 : 1200, scarMaterial(), 'leviathan');
  }

  init(): void {
    this.scar.attach();
  }

  /** 10 Hz while sliding: D01 sweeps, traffic, ragdolls, the wingtip catch. */
  sweep(c: Craft): void {
    const s = c.sim;
    const C = LCFG;
    const ctx = this.ctx;
    const v = Math.sqrt(s.vel.x * s.vel.x + s.vel.z * s.vel.z);
    if (v < 2) return;
    const dp = C.wingDpK * v * v;
    const skip = c.skipSelf;
    let reached = 0;
    _v.set(s.vel.x, 2, s.vel.z);
    for (const side of SIDES) {
      if (c.wingGone === side) continue;
      s.point(side === 1 ? c.wingRootL : c.wingRootR, _p);
      s.point(side === 1 ? c.tipL : c.tipR, _q);
      _d.copy(_q).sub(_p);
      const L = _d.length();
      try {
        reached += ctx.damage?.apply({
          position: _p.clone(), dir: _d.clone(), length: L, radius: C.wingR, impulse: 30 * v, damage: dp, kind: 'crush',
          source: 'leviathan.slide', sourceRef: c, skip, velocity: _v.clone(), falloff: 'none',
        }) ?? 0;
      } catch {
        /* D01 off */
      }
    }
    // the nose ploughs
    s.point(c.noseKeel, _p);
    _p.y += 2;
    try {
      reached += ctx.damage?.apply({ position: _p.clone(), radius: C.hullR, impulse: 60 * v, damage: dp * 1.5, kind: 'impact', source: 'leviathan.slide', sourceRef: c, skip, velocity: _v.clone(), falloff: 'smooth' }) ?? 0;
    } catch {
      /* D01 off */
    }
    this.reached += reached;
    // every thing ploughed through takes a little speed
    if (reached > 0) {
      const k = Math.max(0.9, 1 - 0.006 * Math.min(10, reached));
      s.vel.x *= k;
      s.vel.z *= k;
    }
    try {
      ctx.features.traffic?.blast(_p, 14, 16 * Math.min(1.5, v / 40));
      _q.set(_p.x + s.vel.x * 3, _p.y, _p.z + s.vel.z * 3);
      ctx.features.traffic?.panic(_q, 180);
    } catch {
      /* traffic off */
    }
    try {
      ctx.ragdolls?.throwAt(_p, 9, s.vel.x * 0.8, 5, s.vel.z * 0.8);
      for (const side of SIDES) {
        if (c.wingGone === side) continue;
        s.point(side === 1 ? c.tipL : c.tipR, _q);
        ctx.ragdolls?.throwAt(_q, 6, s.vel.x * 0.6 + (side === 1 ? 1 : -1) * 4, 6, s.vel.z * 0.6);
      }
    } catch {
      /* ragdolls off */
    }
    // the nose into a building: a huge impact and it grinds down fast (the hull ploughs on through what breaks)
    s.point(c.noseTip, _p);
    _p.y = Math.max(_p.y, s.surfY + 2);
    _d.set(s.vel.x / v, 0, s.vel.z / v);
    try {
      const hit = ctx.physics.raycast(_p, _d, v * 0.12 + 6, WORLD_ONLY, c.body ?? undefined);
      if (hit && hit.tag?.kind === 'building') {
        _q.copy(_p).addScaledVector(_d, hit.toi);
        ctx.damage?.apply({ position: _q.clone(), radius: 12, impulse: 120 * v, kind: 'crush', source: 'leviathan.slide', sourceRef: c, skip, damage: dp * 3, velocity: _v.clone() });
        s.vel.x *= 0.8;
        s.vel.z *= 0.8;
        c.bump(Math.min(1, v / 40));
      }
    } catch {
      /* busy */
    }
    // a wingtip catching a building at speed: the wing snaps, it cartwheels
    if (v > C.catchV && !c.wingGone) {
      const side = this.catchTip(c);
      if (side) c.snapWing(side, 'caught a building with a wingtip');
    }
  }

  /** One ball query per wingtip against static WORLD colliders tagged as buildings. 0 = no catch. */
  private catchTip(c: Craft): 1 | -1 | 0 {
    const world = this.ctx.physics.world;
    const ball = this.ball ?? (this.ball = new RAPIER.Ball(2.5));
    this.own = c.body ? c.body.handle : -1;
    for (const side of SIDES) {
      c.sim.point(side === 1 ? c.tipL : c.tipR, _p);
      _p.y += 3;
      this.hitBuilding = false;
      this.catchSide = side;
      try {
        world.intersectionsWithShape(_p, IDENT, ball, this.onTip, undefined, WORLD_ONLY);
      } catch {
        /* busy */
      }
      if (this.hitBuilding) return side;
    }
    return 0;
  }

  private readonly onTip = (col: RAPIER_T.Collider): boolean => {
    const b = col.parent();
    if (b && b.handle === this.own) return true;
    const tag = this.ctx.physics.tagOf(col.handle);
    if (tag && (tag.kind === 'building')) {
      this.hitBuilding = true;
      return false;
    }
    return true;
  };

  /** Per frame while sliding (GAME dt): sparks / dust, the trench, sand-eating engines. */
  fx(c: Craft, t30: boolean): void {
    const s = c.sim;
    const ctx = this.ctx;
    const v = Math.sqrt(s.vel.x * s.vel.x + s.vel.z * s.vel.z);
    s.point(c.step, _p);
    _p.y = s.surfY + 0.1;
    // trench: a burned quad every 8 m (the dirt mark too)
    const L = c.lastTrench;
    if (L.x === L.x) {
      const dx = _p.x - L.x, dz = _p.z - L.z;
      if (dx * dx + dz * dz >= LCFG.trenchStep * LCFG.trenchStep) {
        this.scar.quad(L.x, L.y, L.z, _p.x, _p.y + 0.08, _p.z, 5.5, 0.08, 0.065, 0.05);
        L.set(_p.x, _p.y + 0.08, _p.z);
        try {
          ctx.craters?.mark(_p, 5, 'dirt', 300);
        } catch {
          /* craters off */
        }
      }
    } else L.set(_p.x, _p.y + 0.08, _p.z);
    if (!t30 || v < 2) return;
    const kk = Math.min(1.4, Math.max(0.3, v / 35));
    _d.set(-s.vel.x / Math.max(1, v), 0.5, -s.vel.z / Math.max(1, v));
    if (c.hardGround) {
      ctx.fx.sparks(_p, _d, kk);
      if ((c.tick & 3) === 0) ctx.fx.dust(_p, kk * 0.7, 0xb5ada0);
    } else ctx.fx.dust(_p, kk * 1.6, 0xe6d3a8);
    // the wingtips scrape too
    for (const side of SIDES) {
      if (c.wingGone === side || (c.tick & 1) !== (side === 1 ? 0 : 1)) continue;
      s.point(side === 1 ? c.tipL : c.tipR, _q);
      _q.y = Math.max(_q.y, s.surfY + 0.3);
      if (c.hardGround) ctx.fx.sparks(_q, _n.copy(UPN), kk * 0.6);
      else ctx.fx.dust(_q, kk, 0xe6d3a8);
    }
    // the engines eat sand after 4 s: sparks at the rows + dust plumes behind them
    if (s.slideT > LCFG.slideCapAfter && s.spool > 0.3 && (c.tick & 3) === 1) {
      c.nozzle(_q, _d);
      ctx.fx.sparks(_q, _n.set(_d.x, 0.6, _d.z), 1.2);
      _q.addScaledVector(_d, 12);
      _q.y = Math.max(_q.y, s.surfY + 1);
      ctx.fx.dust(_q, 2.2, 0xd9c79c);
    }
  }

  /** Once per frame. */
  flush(): void {
    this.scar.flush();
  }

  clear(): void {
    this.scar.clear();
  }

  dispose(): void {
    this.ball = null;
    this.scar.dispose();
  }
}

/** D01 skip filter factory: never hit the Leviathan that is sliding. */
export function selfSkip(owner: unknown): (h: DestructibleHandle) => boolean {
  return (h) => h.spec.owner === owner;
}
