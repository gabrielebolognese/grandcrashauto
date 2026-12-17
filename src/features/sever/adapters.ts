import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { LotRec } from '../citydamage/lots';
import { planeDist, type CutPlane } from './clip';
import { SeveredLot } from './Piece';
import type { SeverSystem } from './Sever';
import type { CutOpts, CutRegion, SeverAdapter } from './types';

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _half = new THREE.Vector3();
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };
const _ax = new THREE.Vector3();
const _hits: DestructibleHandle[] = [];
const _cars: FleetVehicleHandle[] = [];
const STRUCT_KINDS: readonly DestructibleKind[] = ['structure', 'wonder', 'tree'];
const OTHER_KINDS: readonly DestructibleKind[] = ['train', 'ship', 'plane', 'trailer', 'prop', 'misc', 'creature', 'vehicle', 'wonder', 'structure', 'pipe'];

/** Region helpers: the midpoint, half-length and XZ direction of the cut segment. */
function mid(r: CutRegion, out: THREE.Vector3): THREE.Vector3 {
  return out.set((r.ax + r.bx) / 2, (r.ay + r.by) / 2, (r.az + r.bz) / 2);
}
function halfLen(r: CutRegion): number {
  return 0.5 * len3(r.bx - r.ax, r.by - r.ay, r.bz - r.az);
}
/** Distance (3D) from p to the region segment. */
function segDist(r: CutRegion, x: number, y: number, z: number): number {
  const dx = r.bx - r.ax, dy = r.by - r.ay, dz = r.bz - r.az;
  const l2 = dx * dx + dy * dy + dz * dz;
  let t = l2 > 1e-9 ? ((x - r.ax) * dx + (y - r.ay) * dy + (z - r.az) * dz) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return len3(r.ax + dx * t - x, r.ay + dy * t - y, r.az + dz * t - z);
}
/** Horizontal fall direction of the plane (the way the upper side slides), or the view's right when flat. */
function fallDir(p: CutPlane, sys: SeverSystem, out: THREE.Vector3): THREE.Vector3 {
  const hl = len2(p.nx, p.nz);
  if (hl > 0.02) return out.set(p.nx / hl, 0, p.nz / hl);
  const cam = sys.ctx.engine.camera;
  cam.getWorldDirection(out);
  out.y = 0;
  if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
  return out.normalize();
}
/** Does the plane cross an oriented box (centre, half, quat)? */
function crossesBox(p: CutPlane, c: THREE.Vector3, h: THREE.Vector3, q: THREE.Quaternion): boolean {
  const d = planeDist(p, c.x, c.y, c.z);
  let r = 0;
  _ax.set(1, 0, 0).applyQuaternion(q);
  r += h.x * Math.abs(_ax.x * p.nx + _ax.y * p.ny + _ax.z * p.nz);
  _ax.set(0, 1, 0).applyQuaternion(q);
  r += h.y * Math.abs(_ax.x * p.nx + _ax.y * p.ny + _ax.z * p.nz);
  _ax.set(0, 0, 1).applyQuaternion(q);
  r += h.z * Math.abs(_ax.x * p.nx + _ax.y * p.ny + _ax.z * p.nz);
  return Math.abs(d) < r * 0.92;
}

interface StructLike {
  count?: number;
  n?: number;
  alive(i: number): boolean;
  topple?(dir: THREE.Vector3, o?: { segment?: number; tilt0?: number }): void;
  breakSegment(i: number): void;
  segment?(i: number, out: { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion }): boolean;
}

/**
 * The built-in adapters besides D02 buildings (Sever.ts): D03 structures (chimneys, pylons, wonder legs, titan trunks,
 * bridge spans: the crossed segment fails and the block above falls the plane's way), fleet cars (V05 split), the
 * player car (V05 split), trees (terrain fell along the line), and any other D01 thing the plane crosses (trains,
 * ships, planes, props: a directed beam hit at the crossing).
 */
export function builtinAdapters(sys: SeverSystem): SeverAdapter[] {
  const ctx = sys.ctx;
  const fleetDone = new Set<unknown>();

  const structures: SeverAdapter = {
    kind: 'structures',
    cut(p, r) {
      const dmg = ctx.damage;
      if (!dmg) return 0;
      const n = dmg.query(mid(r, _v), halfLen(r) + r.reach + 40, _hits, STRUCT_KINDS);
      let made = 0;
      const seen = new Set<unknown>();
      for (let k = 0; k < n; k++) {
        const h = _hits[k];
        const st = h.spec.owner as StructLike | undefined;
        if (!st || seen.has(st) || typeof st.breakSegment !== 'function' || typeof st.segment !== 'function') continue;
        if (st instanceof SeveredLot || st instanceof LotRec) continue;
        seen.add(st);
        const count = st.count ?? st.n ?? 0;
        let lowest = -1, lowY = Infinity;
        for (let i = 0; i < count; i++) {
          if (!st.alive(i) || !st.segment(i, _seg)) continue;
          if (segDist(r, _seg.center.x, _seg.center.y, _seg.center.z) > r.reach + _seg.half.length()) continue;
          if (!crossesBox(p, _seg.center, _seg.half, _seg.quat)) continue;
          if (_seg.center.y < lowY) {
            lowY = _seg.center.y;
            lowest = i;
          }
        }
        if (lowest < 0) continue;
        try {
          const dir = fallDir(p, sys, _d);
          const tilt = Math.acos(Math.max(-1, Math.min(1, p.ny)));
          if (st.topple) st.topple(dir, { segment: lowest, tilt0: Math.min(0.5, tilt * 0.3) });
          else st.breakSegment(lowest);
          made++;
          st.segment(lowest, _seg);
          sys.addLine(_seg.center.x - _seg.half.x, planeY(p, _seg.center), _seg.center.z, _seg.center.x + _seg.half.x, planeY(p, _seg.center), _seg.center.z, p, 0.25);
        } catch (err) {
          reportError('[sever] structure cut failed', err);
        }
      }
      return made;
    },
  };

  const fleet: SeverAdapter = {
    kind: 'fleet',
    cut(p, r) {
      const fs = ctx.fleet as unknown as FleetSystem | undefined;
      if (!fs || typeof fs.near !== 'function' || !fs.damage2) return 0;
      const n = fs.near(mid(r, _v), halfLen(r) + r.reach + 6, _cars);
      let made = 0;
      fleetDone.clear();
      for (let k = 0; k < n; k++) {
        const v = _cars[k] as FleetVehicle;
        if (!v.alive) continue;
        const pos = v.position;
        if (segDist(r, pos.x, pos.y, pos.z) > r.reach + 4) continue;
        if (Math.abs(planeDist(p, pos.x, pos.y + 0.7, pos.z)) > 1.8) continue;
        try {
          if (fs.damage2.split(v, fallDir(p, sys, _d))) {
            made++;
            fleetDone.add(v.destructible);
            ctx.fx.sparks(_v.set(pos.x, pos.y + 0.8, pos.z), _d.set(p.nx, p.ny, p.nz), 1);
          }
        } catch (err) {
          reportError('[sever] fleet split failed', err);
        }
      }
      _cars.length = 0;
      return made;
    },
  };

  const player: SeverAdapter = {
    kind: 'player',
    cut(p, r, o: Readonly<CutOpts>) {
      const veh = ctx.vehicle as unknown as { active?: boolean; state?: { position: THREE.Vector3; speed: number }; splitCar?(speed: number): boolean };
      if (!veh?.active || !veh.state || typeof veh.splitCar !== 'function' || ctx.game.mode !== 'car') return 0;
      const pos = veh.state.position;
      if (!o.me) {
        if (segDist(r, pos.x, pos.y, pos.z) > r.reach + 4) return 0;
        if (Math.abs(planeDist(p, pos.x, pos.y + 0.7, pos.z)) > 1.6) return 0;
      }
      try {
        return veh.splitCar(Math.abs(veh.state.speed)) ? 1 : 0;
      } catch (err) {
        reportError('[sever] own car split failed', err);
        return 0;
      }
    },
  };

  const trees: SeverAdapter = {
    kind: 'trees',
    cut(p, r) {
      const terr = ctx.terrain;
      if (!terr?.hitTrees) return 0;
      const L = halfLen(r);
      mid(r, _v);
      const y = planeY(p, _v);
      _v.y = y;
      const ang = Math.atan2(r.bx - r.ax, r.bz - r.az);
      _q.setFromAxisAngle(_d.set(0, 1, 0), ang);
      _half.set(r.reach, 1.5, L + r.reach);
      const dir = fallDir(p, sys, _d).multiplyScalar(7);
      try {
        return terr.hitTrees(_v, _q, _half, dir) > 0 ? 1 : 0;
      } catch {
        return 0;
      }
    },
  };

  const others: SeverAdapter = {
    kind: 'd01',
    cut(p, r) {
      const dmg = ctx.damage;
      if (!dmg) return 0;
      const n = dmg.query(mid(r, _v), halfLen(r) + r.reach + 20, _hits, OTHER_KINDS);
      let made = 0;
      for (let k = 0; k < n; k++) {
        const h = _hits[k];
        if (h.dead) continue;
        const own = h.spec.owner;
        if (own instanceof SeveredLot || own instanceof LotRec || own === ctx.vehicle || fleetDone.has(h)) continue;
        if (own && typeof (own as StructLike).breakSegment === 'function') continue; // D03: the structures adapter
        const c = h.spec.center;
        const hf = h.spec.half;
        const size = hf ? hf.length() : h.spec.radius ?? 2;
        if (segDist(r, c.x, c.y, c.z) > r.reach + size) continue;
        const d = planeDist(p, c.x, c.y, c.z);
        if (Math.abs(d) > size * 0.8) continue;
        _v.set(c.x - p.nx * d, c.y - p.ny * d, c.z - p.nz * d);
        _d.set(r.bx - r.ax, r.by - r.ay, r.bz - r.az);
        if (_d.lengthSq() < 1e-6) _d.set(1, 0, 0);
        _d.normalize();
        try {
          dmg.apply({ position: _v, radius: 2, impulse: 20, kind: 'beam', damage: 4000, target: h, dir: _d, length: size * 2, source: 'sever', noDedupe: true });
          made++;
        } catch (err) {
          reportError('[sever] D01 cut failed', err);
        }
      }
      return made;
    },
  };

  return [structures, fleet, player, trees, others];
}

/** The plane's height above a point's x/z (vertical planes → the point's own y). */
function planeY(p: CutPlane, at: THREE.Vector3): number {
  if (Math.abs(p.ny) < 0.05) return at.y;
  return p.py - ((at.x - p.px) * p.nx + (at.z - p.pz) * p.nz) / p.ny;
}
