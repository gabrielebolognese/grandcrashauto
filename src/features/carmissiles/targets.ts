import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { KINDS } from '../traffic/kinds';
import type { FleetVehicleHandle } from '../fleet/types';
import type { TargetKind, TargetSource, WeaponTarget } from '../weapons/types';

/**
 * X02 lock / seeker target sources (X01 `registerTargetSource`), each target object made once per thing and reused:
 *  - 'traffic': R04's traffic cars, read straight from the sim's typed arrays (ABSOLUTE positions → LOCAL), live
 *    `refresh()` (homing missiles and the lock box follow them), identity = the slot's spawn seed (a reused slot is
 *    another car: the old target dies). Heavy kinds (bus, box truck, semi, tanker, carrier) are 'truck'.
 *  - 'fleet': V01 vehicles WITHOUT a D01 destructible (D01's 'damage.structures' already lists the others).
 * Ships: D01 lists registered hulls; TODO(SH01): `ctx.ships.list()` once SH01 exists.
 */

/** The bits of R04's TrafficSim this source reads (duck-typed: ctx.features.traffic is typed as its public API). */
interface SimLike {
  cap: number;
  flags: Uint16Array;
  kind: Uint8Array;
  seed: Float32Array;
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  yaw: Float32Array;
  v: Float32Array;
}
const F_ALIVE = 1;
const F_REVERSE = 32;
const F_WRECK = 64;
const F_PHYS = 128;
const HEAVY = new Set(['bus', 'box', 'semi', 'tanker', 'carrier', 'carrierEmpty']);

interface TrafficTarget extends WeaponTarget {
  slot: number;
  seed: number;
}

export function trafficSource(ctx: GameContext): TargetSource {
  const cache: (TrafficTarget | undefined)[] = [];
  const sim = (): SimLike | null => {
    const s = (ctx.features.traffic as unknown as { sim?: SimLike } | undefined)?.sim;
    return s && s.flags && s.x ? s : null;
  };
  const write = (t: TrafficTarget, S: SimLike): void => {
    const i = t.slot;
    const o = ctx.origin.offset;
    const k = KINDS[S.kind[i]];
    t.pos.set(S.x[i] - o.x, S.y[i] + (k?.hgt ?? 1.4) * 0.5, S.z[i] - o.z);
    const f = S.flags[i];
    if (f & (F_PHYS | F_WRECK)) t.vel.set(0, 0, 0);
    else {
      const v = f & F_REVERSE ? -S.v[i] : S.v[i];
      t.vel.set(Math.sin(S.yaw[i]) * v, 0, Math.cos(S.yaw[i]) * v);
    }
  };
  const make = (i: number, S: SimLike): TrafficTarget => {
    const k = KINDS[S.kind[i]];
    const heavy = !!k && HEAVY.has(k.id);
    const t = {
      key: `traffic:${i}`, kind: (heavy ? 'truck' : 'car') as TargetKind, label: k?.name ?? 'Car', pos: new THREE.Vector3(),
      vel: new THREE.Vector3(), radius: Math.max(2.2, (k?.len ?? 4.3) * 0.5), heat: heavy ? 0.45 : 0.35, stealth: 0, slot: i, seed: S.seed[i],
      alive: () => false,
    } as TrafficTarget;
    t.alive = () => {
      const s = sim();
      return !!s && (s.flags[t.slot] & F_ALIVE) !== 0 && s.seed[t.slot] === t.seed && !(s.flags[t.slot] & F_WRECK);
    };
    t.refresh = () => {
      const s = sim();
      if (s && t.alive()) write(t, s);
    };
    return t;
  };
  return {
    id: 'traffic',
    collect(center, radius, out) {
      const S = sim();
      if (!S) return;
      const o = ctx.origin.offset;
      const ax = center.x + o.x, az = center.z + o.z;
      const r2 = radius * radius;
      const n = Math.min(S.cap, S.flags.length);
      for (let i = 0; i < n; i++) {
        const f = S.flags[i];
        if (!(f & F_ALIVE) || f & F_WRECK) continue;
        const dx = S.x[i] - ax, dz = S.z[i] - az;
        if (dx * dx + dz * dz > r2) continue;
        let t = cache[i];
        if (!t || t.seed !== S.seed[i]) {
          // a new car in this slot: a new target object (an old lock on the previous car dies with it)
          t = cache[i] = make(i, S);
        }
        write(t, S);
        out.push(t);
      }
    },
  };
}

export function fleetSource(ctx: GameContext): TargetSource {
  const cache = new Map<number, WeaponTarget>();
  const list: FleetVehicleHandle[] = [];
  let sweepT = 0;
  return {
    id: 'fleet',
    collect(center, radius, out) {
      const F = ctx.fleet;
      if (!F) return;
      F.near(center, radius, list);
      for (const h of list) {
        if (!h.alive || h.destructible) continue; // D01 lists it already
        if (h.body && ctx.vehicle.chassis === h.body) continue; // the one you drive
        let t = cache.get(h.id);
        if (!t) {
          const cls = h.def.cls;
          const heavy = cls === 'truck' || cls === 'bus' || cls === 'trailer' || cls === 'machine' || cls === 'service';
          const hh = h;
          const nt: WeaponTarget = {
            key: `fleet:${h.id}`, kind: heavy ? 'truck' : 'car', label: h.def.name, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
            radius: Math.max(2.2, h.def.body.length * 0.5), heat: heavy ? 0.45 : 0.35, stealth: 0, alive: () => hh.alive,
          };
          nt.refresh = () => {
            nt.pos.copy(hh.position);
            nt.pos.y += hh.def.body.height * 0.5;
            const b = hh.body;
            if (b && b.isValid()) {
              const v = b.linvel();
              nt.vel.set(v.x, v.y, v.z);
            }
          };
          t = nt;
          cache.set(h.id, t);
        }
        t.refresh!();
        out.push(t);
      }
      list.length = 0;
      // forget despawned vehicles now and then
      if (++sweepT > 120 && cache.size > 64) {
        sweepT = 0;
        for (const [id, t] of cache) if (!t.alive()) cache.delete(id);
      }
    },
  };
}
