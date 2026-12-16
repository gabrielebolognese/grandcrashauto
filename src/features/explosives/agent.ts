import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { K_C4, K_MINE } from './Charges';
import { XCFG } from './config';
import { kindIndex, type Explosives } from './Explosives';
import { EXPLOSIVE_KINDS } from './types';
import { len2 } from '../../core/math';

const DOWN = new THREE.Vector3(0, -1, 0);
const _o = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();

/** The controllable's LOCAL position (feet / chassis) and horizontal forward (unit). */
function pose(ctx: GameContext, x: Explosives, pos: THREE.Vector3, fwd: THREE.Vector3): RAPIER_T.RigidBody | null {
  const h = x.weapons()?.host ?? null;
  const obj = h?.object ?? (ctx.vehicle.active ? ctx.vehicle.object : null);
  if (obj) {
    obj.updateWorldMatrix(true, false);
    pos.setFromMatrixPosition(obj.matrixWorld);
    obj.getWorldQuaternion(_q);
    fwd.set(0, 0, 1).applyQuaternion(_q);
  } else {
    pos.copy(ctx.engine.camera.position);
    ctx.engine.camera.getWorldDirection(fwd);
  }
  // on foot the host faces the camera; a camera looking down still has a heading
  if (h?.kind === 'foot' || h?.kind === 'hero') ctx.engine.camera.getWorldDirection(fwd);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-4) fwd.set(0, 0, 1);
  fwd.normalize();
  return h?.excludeBody ?? (ctx.vehicle.active ? ctx.vehicle.chassis : null) ?? null;
}

/** Drop a probe from above (x, z) and place charge `kind` on what it meets. */
function dropPlace(x: Explosives, kind: number, px: number, pz: number, fromY: number, exclude: RAPIER_T.RigidBody | null): boolean {
  const w = x.weapons();
  if (!w) return false;
  _o.set(px, fromY + 25, pz);
  const hit = w.hs.cast(_o, DOWN, 70, exclude, false);
  if (hit) return x.charges.add(kind, hit.point, hit.normal, hit.body && !hit.body.isFixed() ? hit.body : null, hit.collider, kind === 2 ? XCFG.fuse : -1) >= 0;
  const gy = w.hs.groundAt(px, pz);
  _p.set(px, gy, pz);
  return x.charges.add(kind, _p, _d.set(0, 1, 0), null, -1, kind === 2 ? XCFG.fuse : -1) >= 0;
}

/**
 * `place <kind> [n] [line | base | here | field]`: n charges along the aim line (6 m out, up to 8 m apart), around the
 * base of the structure under the crosshair (D01: buildings, structures, wonders, trees, ships), in a ring around you,
 * or scattered as a field ahead (mines).
 */
export function placeCommand(ctx: GameContext, x: Explosives, args: string[]): string {
  const w = x.weapons();
  if (!w) return 'error: weapons not ready';
  let kind = kindIndex(args[0]);
  let rest = args;
  if (kind < 0) {
    if (args[0] && !/^\d+$/.test(args[0]) && !['line', 'base', 'here', 'field', 'ring'].includes(args[0])) return `error: unknown charge "${args[0]}" — c4 | sticky | timed | mine`;
    kind = K_C4;
  } else rest = args.slice(1);
  const nArg = rest.find((a) => /^\d+$/.test(a));
  const max = XCFG.maxLive[EXPLOSIVE_KINDS[kind]] ?? 10;
  const n = Math.max(1, Math.min(max, nArg ? parseInt(nArg, 10) : 1));
  let mode = rest.find((a) => a === 'line' || a === 'base' || a === 'here' || a === 'field' || a === 'ring') ?? 'auto';
  const me = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const excl = pose(ctx, x, me, fwd);
  let placed = 0;
  let where = '';
  // the structure under the crosshair (auto / base)
  if (mode === 'auto' || mode === 'base') {
    const dmg = ctx.damage;
    const r = w.host && dmg ? dmg.raycast(w.aimOrigin, w.aimDir, 160) : null;
    const k = r?.handle.spec.kind;
    if (r && (k === 'building' || k === 'structure' || k === 'wonder' || k === 'tree' || k === 'ship' || k === 'train')) {
      const spec = r.handle.spec;
      const c = spec.center;
      const R = spec.half ? Math.min(40, len2(spec.half.x, spec.half.z)) : Math.min(40, spec.radius ?? 3);
      let gy = c.y;
      try {
        gy = ctx.world.groundHeightAt(c.x, c.z);
      } catch {
        /* world */
      }
      const baseY = gy + 0.9;
      const a0 = Math.atan2(me.x - c.x, me.z - c.z);
      for (let i = 0; i < n; i++) {
        const a = a0 + (i / n) * Math.PI * 2;
        _d.set(Math.sin(a), 0, Math.cos(a));
        _o.set(c.x + _d.x * (R + 5), baseY, c.z + _d.z * (R + 5));
        const hit = w.hs.cast(_o, _d.negate(), R + 9, excl, false);
        if (hit && x.charges.add(kind, hit.point, hit.normal, hit.body && !hit.body.isFixed() ? hit.body : null, hit.collider, kind === 2 ? XCFG.fuse : -1) >= 0) placed++;
        else if (dropPlace(x, kind, c.x - _d.x * (R * 0.9), c.z - _d.z * (R * 0.9), baseY, excl)) placed++;
      }
      where = `around the base of the ${k} under the crosshair`;
      mode = 'base';
    } else if (mode === 'base') return 'error: no building / structure / tree under the crosshair (aim at one, or use place <kind> <n> line)';
    else mode = 'line';
  }
  if (mode === 'line') {
    let dist = 30;
    if (w.host) {
      const dx = w.aimPoint.x - me.x, dz = w.aimPoint.z - me.z;
      dist = THREE.MathUtils.clamp(Math.sqrt(dx * dx + dz * dz), 16, 60);
    }
    const spacing = n > 1 ? Math.min(8, (dist - 6) / (n - 1)) : 0;
    for (let i = 0; i < n; i++) {
      const s = 6 + i * spacing;
      if (dropPlace(x, kind, me.x + fwd.x * s, me.z + fwd.z * s, me.y, excl)) placed++;
    }
    where = `along the line ahead (6–${Math.round(6 + (n - 1) * spacing)} m)`;
  } else if (mode === 'here' || mode === 'ring') {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const r = n === 1 ? 0 : 3.5;
      if (dropPlace(x, kind, me.x + Math.sin(a) * r, me.z + Math.cos(a) * r, me.y, excl)) placed++;
    }
    where = 'in a ring around you';
  } else if (mode === 'field') {
    const cx = me.x + fwd.x * 22, cz = me.z + fwd.z * 22;
    for (let i = 0; i < n; i++) {
      const a = i * 2.39996;
      const r = 14 * Math.sqrt((i + 0.5) / n);
      if (dropPlace(x, kind, cx + Math.sin(a) * r, cz + Math.cos(a) * r, me.y, excl)) placed++;
    }
    where = 'scattered over a 28 m field 22 m ahead';
  }
  if (!placed) return 'error: nowhere to put them (no ground streamed here yet?)';
  x.last.placed += placed;
  const name = EXPLOSIVE_KINDS[kind];
  const how = kind === K_MINE ? `they arm in ${XCFG.mineArmS} s` : kind === 2 ? `${XCFG.fuse} s fuse` : '"detonate" sets them off';
  return `placed ${placed} ${name} ${where} · ${x.charges.count(kind)} live · ${how}`;
}

export function detonateCommand(x: Explosives, args: string[]): string {
  const a = args[0];
  const k = a && a !== 'all' ? kindIndex(a) : -1;
  if (a && a !== 'all' && k < 0) return `error: detonate [all | c4 | sticky | timed | mine]`;
  const n = x.detonate(k < 0 ? 'all' : EXPLOSIVE_KINDS[k]);
  if (!n) return 'nothing to detonate (place some: place c4 6)';
  const gap = XCFG.ripple[k < 0 ? 'c4' : EXPLOSIVE_KINDS[k]] ?? 0.08;
  const cam = XCFG.chainCam && n >= XCFG.chainCamMin ? ' · CHAIN CAM (0.3× slow-mo, cuts from charge to charge)' : '';
  return `${n} charge${n > 1 ? 's' : ''} going off in placement order, ${gap} s apart (game time)${cam}`;
}

export function chargesCommand(x: Explosives, args: string[]): string {
  if (args[0] === 'clear' || args[0] === 'off') {
    const n = x.count();
    x.clear();
    return `${n} charges removed (no blast)`;
  }
  return JSON.stringify(x.charges.info());
}

/** Where the crosshair meets the ground (≤ 120 m), else `ahead` m in front of you. LOCAL, y = ground. */
function crosshairGround(ctx: GameContext, x: Explosives, ahead: number, out: THREE.Vector3): number {
  const w = x.weapons();
  const me = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const excl = pose(ctx, x, me, fwd);
  let px = me.x + fwd.x * ahead, pz = me.z + fwd.z * ahead;
  if (w?.host) {
    const dx = w.aimPoint.x - me.x, dz = w.aimPoint.z - me.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > 8 && d < 120) {
      px = w.aimPoint.x;
      pz = w.aimPoint.z;
    }
  }
  out.set(px, me.y, pz);
  if (w) {
    _o.set(px, me.y + 40, pz);
    const hit = w.hs.cast(_o, DOWN, 120, excl, false);
    out.y = hit ? hit.point.y : w.hs.groundAt(px, pz);
  }
  return Math.atan2(me.x - px, me.z - pz);
}

export function barrelsCommand(ctx: GameContext, x: Explosives, args: string[]): string {
  const a = (args[0] ?? 'pyramid').toLowerCase();
  if (a === 'clear' || a === 'off') {
    const n = x.barrelSys.count;
    x.barrelSys.clear();
    return `${n} barrels removed`;
  }
  if (a === 'info') return JSON.stringify(x.barrelSys.info());
  if (a === 'boom' || a === 'ignite') {
    const at = new THREE.Vector3();
    crosshairGround(ctx, x, 25, at);
    return x.barrelSys.ignite1(at) ? 'the barrel nearest the crosshair is going up' : 'error: no barrels (barrels pyramid)';
  }
  const kind = a === 'stack' ? 'stack' : a === 'one' || a === 'barrel' || /^\d+$/.test(a) ? 'one' : 'pyramid';
  const at = new THREE.Vector3();
  const yaw = crosshairGround(ctx, x, 25, at);
  if (kind === 'one') {
    const n = Math.max(1, Math.min(16, parseInt(/^\d+$/.test(a) ? a : (args[1] ?? '1'), 10) || 1));
    let made = 0;
    const sx = Math.cos(yaw), sz = -Math.sin(yaw);
    for (let i = 0; i < n; i++) {
      const off = (i - (n - 1) / 2) * 1.6;
      made += x.barrels('one', _p.set(at.x + sx * off, at.y, at.z + sz * off), yaw);
    }
    return `${made} barrel${made > 1 ? 's' : ''} at the crosshair · shoot one: 3 hits blow it (20 % fly as rocket barrels)`;
  }
  const n = x.barrels(kind, at, yaw);
  if (!n) return 'error: no room (barrel cap) or no ground here';
  return `${kind === 'pyramid' ? 'a pyramid' : 'a stack'} of ${n} barrels at the crosshair (${x.barrelSys.count} live) · one grenade sets off the chain`;
}

/** The Codex scene: a 30-barrel pyramid ahead, 3 C4 at its foot, C4 in your hand. */
export function setupCommand(ctx: GameContext, x: Explosives): string {
  const w = x.weapons();
  if (!w) return 'error: weapons not ready';
  const me = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const excl = pose(ctx, x, me, fwd);
  const at = new THREE.Vector3(me.x + fwd.x * 24, me.y, me.z + fwd.z * 24);
  _o.set(at.x, me.y + 40, at.z);
  const hit = w.hs.cast(_o, DOWN, 120, excl, false);
  at.y = hit ? hit.point.y : w.hs.groundAt(at.x, at.z);
  const yaw = Math.atan2(fwd.x, fwd.z);
  const made = x.barrels('pyramid', at, yaw);
  const sx = fwd.z, sz = -fwd.x;
  let c4 = 0;
  for (let i = -1; i <= 1; i++) if (dropPlace(x, K_C4, at.x - fwd.x * 3.6 + sx * i * 1.8, at.z - fwd.z * 3.6 + sz * i * 1.8, at.y, excl)) c4++;
  if (w.select('c4')) w.switchT = 0;
  return `a pyramid of ${made} barrels 24 m ahead, ${c4} C4 at its foot, C4 in hand · ALT (I / right mouse / pad ALT / phone BOOM) sets them off · or pick the grenade launcher and lob one in`;
}
