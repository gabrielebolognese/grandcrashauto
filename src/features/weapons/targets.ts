import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { jetCfg } from '../../plane/FlightModel';
import { isJet } from '../../plane/types';
import { missileSystem } from './compat';
import type { TargetKind, TargetSource, WeaponTarget } from './types';
import { skyScale } from '../../missiles/AirTraffic';

/**
 * X01's target sources (lock-on, `aim nearest …`). Each target object is created once per thing and reused
 * (stable key, live position written in collect()), so collecting allocates nothing after the first sight.
 *  - 'sky': the perpetual sky traffic (ctx.missiles.traffic), heat 0.7.
 *  - 'parked': parked cars from CityData (TODO(V01): ctx.fleet.near registers real vehicles).
 *  - 'buildings': city building lots (TODO(D01): 'damage.structures' replaces it once D01 registers).
 */

function makeTarget(key: string, kind: TargetKind, label: string, heat: number, alive: (t: WeaponTarget) => boolean): WeaponTarget {
  const t: WeaponTarget = {
    key, kind, label, pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 2, heat, stealth: 0,
    alive: () => alive(t),
  };
  return t;
}

export function skySource(ctx: GameContext): TargetSource {
  const cache = new Map<number, WeaponTarget>();
  const ids = new Set<number>();
  return {
    id: 'sky',
    collect(center, radius, out) {
      const ms = missileSystem(ctx);
      if (!ms) return;
      const r2 = radius * radius;
      ids.clear();
      for (const p of ms.traffic.planes) {
        ids.add(p.id);
        let t = cache.get(p.id);
        if (!t) {
          const id = p.id;
          t = makeTarget(`sky:${id}`, 'plane', p.name, 0.7, () => {
            const q = missileSystem(ctx)?.traffic.planes.find((x) => x.id === id);
            return !!q && !q.down;
          });
          t.skyId = id;
          t.radius = Math.max(8, p.visual.dims.span * 0.5);
          const tt = t;
          tt.refresh = () => {
            const q = missileSystem(ctx)?.traffic.byId(id);
            if (q && !q.gone) {
              tt.pos.copy(q.pos);
              tt.vel.copy(q.vel);
            }
          };
          // P03: the Wraith takes 3× longer to lock (stealth 2/3)
          t.stealth = p.type === 'wraith' ? 2 / 3 : 0;
          cache.set(id, t);
        }
        t.pos.copy(p.pos);
        t.vel.copy(p.vel);
        t.radius = Math.max(8, p.visual.dims.span * 0.5 * skyScale(p)); // ASK-T2: resized planes (size ray)
        // P03 heat: burning / falling planes glow (1), jets 0.85, airliners 0.7, props 0.5
        t.heat = p.hit || p.limp > 0 ? 1 : isJet(p.type) ? 0.85 : p.type === 'prop' ? 0.5 : 0.7;
        if (t.pos.distanceToSquared(center) <= r2) out.push(t);
      }
      if (cache.size > ids.size + 16) for (const k of cache.keys()) if (!ids.has(k)) cache.delete(k);
    },
  };
}

export function parkedSource(ctx: GameContext): TargetSource {
  const cache: (WeaponTarget | undefined)[] = [];
  return {
    id: 'parked',
    collect(center, radius, out) {
      const cars = ctx.world?.data?.parkedCars;
      if (!cars) return;
      const r2 = radius * radius;
      for (let i = 0; i < cars.length; i++) {
        const c = cars[i];
        const dx = c.p.x - center.x, dz = c.p.z - center.z;
        if (dx * dx + dz * dz > r2) continue;
        let t = cache[i];
        if (!t) {
          t = cache[i] = makeTarget(`car:${i}`, 'car', 'Parked car', 0.3, () => true);
          t.radius = 2.4;
        }
        t.pos.set(c.p.x, c.p.y + 0.7, c.p.z);
        out.push(t);
      }
    },
  };
}

export function buildingSource(ctx: GameContext): TargetSource {
  const cache: (WeaponTarget | undefined)[] = [];
  return {
    id: 'buildings',
    collect(center, radius, out) {
      const list = ctx.world?.data?.buildings;
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        const r = Math.max(b.w, b.d) * 0.5;
        const dx = b.x - center.x, dz = b.z - center.z;
        const lim = radius + r;
        if (dx * dx + dz * dz > lim * lim) continue;
        let t = cache[i];
        if (!t) {
          t = cache[i] = makeTarget(`bld:${b.id}`, 'building', 'Building', 0.15, () => true);
        }
        t.radius = r;
        t.pos.set(b.x, b.y + Math.min(b.h * 0.5, 30), b.z);
        out.push(t);
      }
    },
  };
}

/**
 * The player's controllable as a target, for AI hosts (P08 dogfights, turrets): kind follows the mode. The player's
 * own lock / seekers skip it (key 'player').
 */
export function playerSource(ctx: GameContext): TargetSource {
  const t = makeTarget('player', 'car', 'You', 0.6, () => ctx.game.state === 'driving');
  // live position for the missiles chasing you (P03 flares decoy them away)
  t.refresh = () => {
    const mode = ctx.game.mode as string;
    if (mode === 'plane' && ctx.planes.active && !ctx.walker.active) {
      t.pos.copy(ctx.planes.state.position);
      t.vel.copy(ctx.planes.state.velocity);
    } else if (ctx.walker.active && ctx.walker.focus) t.pos.copy(ctx.walker.focus);
    else if (ctx.vehicle.active) {
      t.pos.copy(ctx.vehicle.state.position);
      t.vel.copy(ctx.vehicle.state.velocity);
    }
  };
  return {
    id: 'player',
    collect(center, radius, out) {
      if (ctx.game.state !== 'driving') return;
      const mode = ctx.game.mode as string;
      t.stealth = 0;
      t.heat = 0.6;
      if (mode === 'plane' && ctx.planes.active && !ctx.walker.active) {
        t.kind = 'plane';
        t.pos.copy(ctx.planes.state.position);
        t.vel.copy(ctx.planes.state.velocity);
        t.radius = Math.max(8, (ctx.planes.visual?.dims.span ?? 30) * 0.5);
        // P01: the Wraith takes 3× longer to lock (stealth 2/3); a lit afterburner is a bright heat source
        const J = jetCfg(ctx.planes.currentType ?? null);
        if (J) t.stealth = 1 - 1 / Math.max(1, J.stealth.lockTime);
        if ((ctx.planes.state.afterburner ?? 0) > 0.08) t.heat = 1;
      } else if (ctx.walker.active && ctx.walker.focus) {
        t.kind = 'person';
        t.pos.copy(ctx.walker.focus);
        t.vel.copy(ctx.walker.worldVelocity ?? t.vel.set(0, 0, 0));
        t.radius = 0.8;
      } else if (ctx.vehicle.active) {
        t.kind = 'car';
        t.pos.copy(ctx.vehicle.state.position);
        t.vel.copy(ctx.vehicle.state.velocity);
        t.radius = 2.4;
      } else return;
      if (t.pos.distanceToSquared(center) <= radius * radius) out.push(t);
    },
  };
}
