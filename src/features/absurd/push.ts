import RAPIER from '@dimforge/rapier3d-compat';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';

/**
 * V07 · Wind cone push (the jet car's blast, reused by the sonic boom's air shove): every dynamic body (props, fleet /
 * parked cars, debris; kinematic traffic cars are woken first) inside a cone from `apex` along `dir` gets pushed toward
 * the wind speed (a drag, not a kick: each call closes `share` of the gap, at most `maxDv` m/s), plus a lift share and
 * a tumble. ONE reused ball query around the cone's middle; module-level visitor (no closure per call).
 */

const QCAP = 64;
const qBody = new Float64Array(QCAP);
let qN = 0;
const qWake = new Float64Array(12);
let qWakeN = 0;
let skipHandle = -1;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.handle === skipHandle) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qBody[i] === h) return true;
    if (qN < QCAP) qBody[qN++] = h;
  } else if (b.isKinematic() && qWakeN < 12) qWake[qWakeN++] = col.handle;
  return true;
}

const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _c = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const balls = new Map<number, RAPIER.Ball>();
function ballFor(r: number): RAPIER.Ball {
  const k = Math.max(2, Math.round(r / 2) * 2);
  let b = balls.get(k);
  if (!b) {
    b = new RAPIER.Ball(k);
    balls.set(k, b);
  }
  return b;
}

export interface ConePush {
  apex: THREE.Vector3; dir: THREE.Vector3; length: number; halfAngle: number; baseR: number;
  wind: number; share: number; maxDv: number; lift: number;
  /** A body never pushed (the vehicle making the wind). */
  skip?: RAPIER.RigidBody | null;
  /** Heavier bodies are pushed less (dv × min(1, heavy / mass)). */
  heavy?: number;
}

/** Returns how many bodies were pushed. */
export function conePush(ctx: GameContext, o: ConePush): number {
  const world = ctx.physics.world;
  if (!world) return 0;
  const half = o.length / 2;
  _c.x = o.apex.x + o.dir.x * half;
  _c.y = o.apex.y + o.dir.y * half;
  _c.z = o.apex.z + o.dir.z * half;
  const reach = Math.sqrt(half * half + (o.baseR + Math.tan(o.halfAngle) * o.length) ** 2);
  qN = qWakeN = 0;
  skipHandle = o.skip ? o.skip.handle : -1;
  try {
    ctx.physicsBudget?.thawNear?.(_c.x, _c.y, _c.z, reach);
  } catch {
    /* optional */
  }
  try {
    world.intersectionsWithShape(_c, _rot, ballFor(reach), qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE));
  } catch {
    return 0;
  }
  const traffic = ctx.features.traffic;
  for (let k = 0; k < qWakeN; k++) traffic?.wake(qWake[k]);
  const tanA = Math.tan(o.halfAngle);
  let n = 0;
  for (let k = 0; k < qN; k++) {
    const b = world.getRigidBody(qBody[k]);
    if (!b || !b.isDynamic()) continue;
    const t = b.translation(_bt);
    const rx = t.x - o.apex.x, ry = t.y - o.apex.y, rz = t.z - o.apex.z;
    const along = rx * o.dir.x + ry * o.dir.y + rz * o.dir.z;
    if (along < -1 || along > o.length) continue;
    const px = rx - o.dir.x * along, py = ry - o.dir.y * along, pz = rz - o.dir.z * along;
    const radial = Math.sqrt(px * px + py * py + pz * pz);
    const allowed = o.baseR + tanA * Math.max(0, along);
    if (radial > allowed) continue;
    const m = b.mass();
    if (!(m > 0) || m > 400000) continue;
    const fall = Math.max(0, 1 - Math.max(0, along) / o.length) * (1 - 0.5 * (radial / Math.max(0.1, allowed)));
    const wind = o.wind * fall;
    const v = b.linvel(_lv);
    const vAlong = v.x * o.dir.x + v.y * o.dir.y + v.z * o.dir.z;
    let dv = Math.min(o.maxDv * fall, Math.max(0, (wind - vAlong) * o.share));
    if (o.heavy && m > o.heavy) dv *= o.heavy / m;
    if (dv <= 0.01) continue;
    _imp.x = o.dir.x * dv * m;
    _imp.y = (o.dir.y + o.lift) * dv * m;
    _imp.z = o.dir.z * dv * m;
    b.applyImpulse(_imp, true);
    _imp.x = (Math.random() - 0.5) * m * dv * 0.25;
    _imp.y = (Math.random() - 0.5) * m * dv * 0.1;
    _imp.z = (Math.random() - 0.5) * m * dv * 0.25;
    b.applyTorqueImpulse(_imp, true);
    n++;
  }
  return n;
}

/** Wake the kinematic traffic cars within r of c (they turn dynamic and can be shoved). Returns how many. */
export function wakeNear(ctx: GameContext, c: THREE.Vector3, r: number): number {
  const world = ctx.physics.world;
  if (!world) return 0;
  qN = qWakeN = 0;
  skipHandle = -1;
  _c.x = c.x;
  _c.y = c.y;
  _c.z = c.z;
  try {
    world.intersectionsWithShape(_c, _rot, ballFor(r), qVisit, undefined, groups(G.ALL, G.PARKED));
  } catch {
    return 0;
  }
  const traffic = ctx.features.traffic;
  let n = 0;
  for (let k = 0; k < qWakeN; k++) if (traffic?.wake(qWake[k])) n++;
  return n;
}
