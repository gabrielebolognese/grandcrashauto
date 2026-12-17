import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { TargetSource, WeaponTarget } from '../../weapons/types';
import { SHIP_SPECS } from '../config';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { ShipRail } from '../ShipRail';

/** SH05 aim points on a ship (root space, from the template). */
export const AIMS = ['bow', 'bridge', 'mid', 'stern', 'funnel', 'deckpark', 'stacks'] as const;
export type AimKey = (typeof AIMS)[number];

const _a = new THREE.Vector3();
const _v = new THREE.Vector3();

/** The default aim of a type: liners the bridge, box ships the stacks, carriers the deck park, else midships. */
export function defaultAim(r: ShipRec): AimKey {
  const t = r.type;
  if (t === 'container') return 'stacks';
  if (t === 'carrier' || t === 'supercarrier') return 'deckpark';
  if (t === 'liner' || t === 'megaliner' || t === 'ferry' || t === 'yacht') return 'bridge';
  return 'mid';
}

/** Root-space aim point of a rail ship (`out`). */
export function aimRoot(rail: ShipRail, key: AimKey, out: THREE.Vector3): THREE.Vector3 {
  const tpl = rail.tpl;
  const vis = rail.visual;
  const L = tpl.spec.L;
  const deck = tpl.deckY;
  const top = tpl.topY;
  switch (key) {
    case 'bow':
      return out.set(0, deck + Math.min(6, (top - deck) * 0.2), tpl.bowZ - 0.08 * L);
    case 'stern':
      return out.set(0, deck + Math.min(8, (top - deck) * 0.3), tpl.sternZ + 0.08 * L);
    case 'bridge':
      if (vis.helmEye) return out.copy(vis.helmEye);
      break;
    case 'funnel':
      if (vis.funnels.length) return out.copy(vis.funnels[0]).setY(vis.funnels[0].y - 4);
      break;
    case 'deckpark': {
      const reg = vis.deckRegions.find((d) => d.name === 'flightdeck' || d.name === 'deckpark' || d.name === 'pooldeck') ?? vis.deckRegions[0];
      if (reg) return out.copy(reg.center).setY(reg.center.y + 2);
      return out.set(0, deck + 3, 0);
    }
    case 'stacks': {
      let n = 0;
      out.set(0, 0, 0);
      let hi = -Infinity;
      for (const c of tpl.cargo) {
        const m = c.matrices;
        for (let i = 0; i + 15 < m.length; i += 16 * 7) {
          out.x += m[i + 12];
          out.z += m[i + 14];
          if (m[i + 13] > hi) hi = m[i + 13];
          n++;
        }
      }
      if (n) return out.set(out.x / n, hi - 2, out.z / n);
      break;
    }
  }
  // mid: a third of the way up the superstructure, midships
  return out.set(0, deck + Math.max(3, (top - deck) * 0.35), 0);
}

/** LOCAL world aim point of any ship (rail: exact; data-only: its position + a deck guess). */
export function aimWorld(sys: ShipsSystem, r: ShipRec, key: AimKey, out: THREE.Vector3, vel?: THREE.Vector3): THREE.Vector3 {
  const rail = r.rail;
  if (rail) {
    rail.toWorld(aimRoot(rail, key, _a), out);
    vel?.copy(rail.vel);
    return out;
  }
  sys.localPos(r, out);
  const spec = SHIP_SPECS[r.type];
  out.y = r.level + Math.min(30, spec.airDraft * 0.3);
  vel?.set(Math.sin(r.yaw) * r.v, 0, Math.cos(r.yaw) * r.v);
  return out;
}

/**
 * The RAM autopilot's aim at a ship: lead pursuit on the aim point (time to go = distance / closing speed, ≤ 6 s), the
 * last 250 m straight at it. null once the ship is gone or sunk.
 */
export function ramAim(ctx: GameContext, sys: ShipsSystem, id: string, key: AimKey): () => THREE.Vector3 | null {
  const out = new THREE.Vector3();
  const vel = new THREE.Vector3();
  return () => {
    const r = sys.rec(id);
    if (!r || r.dead || r.sunkEv) return null;
    aimWorld(sys, r, key, out, vel);
    const st = ctx.planes.state;
    const d = st.position.distanceTo(out);
    if (d > 250) out.addScaledVector(vel, Math.min(6, d / Math.max(60, st.airspeed + 10)));
    return out;
  };
}

/** X01 / X02 lock-on: the near (real) ships, one reused target per ship, aimed midships, heat 0.3 (engines + funnel). */
export function shipSource(ctx: GameContext, getSys: () => ShipsSystem | null): TargetSource {
  const cache = new Map<string, WeaponTarget>();
  return {
    id: 'ships',
    collect(center, radius, out) {
      const sys = getSys();
      if (!sys) return;
      const r2 = radius * radius;
      for (const r of sys.recs) {
        const rail = r.rail;
        if (!rail || r.dead) continue;
        const dx = rail.curP.x - center.x;
        const dz = rail.curP.z - center.z;
        if (dx * dx + dz * dz > r2 + SHIP_SPECS[r.type].L * radius) continue;
        let t = cache.get(r.id);
        if (!t) {
          const id = r.id;
          const spec = SHIP_SPECS[r.type];
          const tt: WeaponTarget = {
            key: `ship:${id}`, kind: 'ship', label: spec.name, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
            radius: Math.max(4, spec.L * 0.3), heat: 0.3, stealth: 0,
            alive: () => {
              const q = getSys()?.rec(id);
              return !!q && !q.dead && !q.sunkEv;
            },
          };
          tt.refresh = () => {
            const s = getSys();
            const q = s?.rec(id);
            if (s && q && !q.dead) aimWorld(s, q, 'mid', tt.pos, tt.vel);
          };
          cache.set(id, (t = tt));
        }
        aimWorld(sys, r, 'mid', t.pos, t.vel);
        out.push(t);
      }
      if (cache.size > 48) for (const k of cache.keys()) if (!sys.rec(k.replace('ship:', ''))) cache.delete(k);
    },
  };
}

/** Pick a ship from words: '<id>' / '#id' / 'nearest' / a type; nearest to the camera (or your plane). */
export function pickShip(ctx: GameContext, sys: ShipsSystem, w: string | undefined): ShipRec | null {
  const word = (w ?? 'nearest').replace('#', '');
  if (word && word !== 'nearest') {
    const r = sys.rec(word);
    if (r && !r.dead) return r;
  }
  const o = ctx.origin.offset;
  const me = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.state.position : ctx.engine.camera.position;
  _v.set(me.x + o.x, 0, me.z + o.z);
  let best: ShipRec | null = null;
  let bd = Infinity;
  const type = word && word !== 'nearest' ? word : '';
  for (const r of sys.recs) {
    if (r.dead || r.sunkEv) continue;
    if (type && r.type !== type) continue;
    const d = (r.ax - _v.x) ** 2 + (r.az - _v.z) ** 2;
    if (d < bd) {
      bd = d;
      best = r;
    }
  }
  return best;
}
