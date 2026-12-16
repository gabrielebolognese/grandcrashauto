import * as THREE from 'three';
import type { CarVisual } from '../../game/contracts';
import { profileOf, topMax } from '../fleet/gen/recipe';
import type { VehicleDef } from '../fleet/types';
import { MCFG } from './config';
import type { MountFrame } from './types';

/**
 * V08 · mount points from a vehicle's shape (root-local: faces +Z, left = +X, y = 0 on the ground).
 * Generated vehicles (V01 defs): exact, from the recipe profile (× the visual's scale); V03 trucks: the cab box.
 * Garage (hero) cars: the parts' bounds (hood, doors, trunk) + a centreline height profile cast down through the
 * visible body meshes (measured once per visual, like X02's rack).
 */

const _b = new THREE.Box3();
const _bb = new THREE.Box3();
const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const ray = new THREE.Raycaster();
/** Hardware other features hang on the root (never part of the body). */
const SKIP_NAMES = new Set(['carmissiles-rack', 'carmissiles-pod', 'wheelTyres', 'wheelRims', 'wheelsLow']); // T6 hook (ASK-T1 Z03): the car's instanced wheel sets are wheels

export function newFrame(): MountFrame {
  return {
    scale: 1, halfW: 0.9, zf: 2.1, zr: -2.1, bottom: 0.25,
    roof: new THREE.Vector3(0, 1.4, -0.2), roofLen: 1.2,
    hood: new THREE.Vector3(0, 0.95, 1.1), rear: new THREE.Vector3(0, 0.95, -2.1),
    front: new THREE.Vector3(0, 0.5, 2.1), noseTop: 0.8,
    zCowl: 0.8, zAT: 0.2, zRoofR: -0.9, zRG: -1.4, belt: 0.95, beltR: 0.98, inset: 0.12,
    doorF: NaN, doorR: NaN,
  };
}

function finish(f: MountFrame, zHoodFront: number): MountFrame {
  f.scale = THREE.MathUtils.clamp((f.halfW * 2) / Math.max(0.5, MCFG.refWidth), MCFG.minScale, MCFG.maxScale);
  f.roof.set(0, f.roof.y, (f.zAT + f.zRoofR) / 2);
  f.roofLen = Math.max(0.3, f.zAT - f.zRoofR);
  f.rear.z = f.zr;
  f.front.set(0, THREE.MathUtils.clamp((f.bottom + f.noseTop) / 2, 0.25, f.noseTop), f.zf);
  // hood: 0.35 × the hood's length ahead of the cowl (one-box vans: a short nose → just ahead of the windscreen)
  const run = Math.max(0, zHoodFront - f.zCowl);
  f.hood.z = run > 0.45 ? f.zCowl + 0.35 * run : Math.min(f.zf - 0.25 * f.scale, f.zCowl + 0.15);
  return f;
}

/** A generated (fleet) vehicle at `scale`. */
export function frameFromDef(def: VehicleDef, scale: number, out: MountFrame): MountFrame {
  const P = profileOf(def);
  const s = scale;
  out.halfW = (P.W / 2) * s;
  out.zf = P.zf * s;
  out.zr = P.zr * s;
  out.bottom = P.ground * s;
  out.zCowl = P.zCowl * s;
  out.zAT = P.zAT * s;
  out.zRoofR = P.zRoofR * s;
  out.zRG = P.zRG * s;
  out.belt = P.belt * s;
  out.beltR = P.beltR * s;
  out.inset = Math.max(0.04, def.body.cabinInset) * s;
  out.noseTop = P.noseH * s;
  out.roof.y = P.H * s;
  out.rear.y = (Number.isFinite(P.floorY) ? Math.max(P.floorY, P.tailH) : P.tailH) * s;
  out.doorF = Number.isFinite(P.door[0]) ? P.door[0] * s : NaN;
  out.doorR = Number.isFinite(P.door[2]) ? P.door[2] * s : NaN;
  // V03 tractors and other custom builds: the first collider box is the cab (its top = the roof)
  const cb = def.colliders?.[0];
  if (cb && def.build) {
    out.roof.y = (cb.y + cb.hy) * s;
    out.zAT = (cb.z + cb.hz * 0.6) * s;
    out.zRoofR = (cb.z - cb.hz * 0.6) * s;
    out.halfW = Math.max(out.halfW, cb.hx * s);
  }
  // hand-placed mounts in the def win (model space)
  const m = def.mounts;
  finish(out, P.zHood * s);
  out.hood.y = topMax(P, out.hood.z / s) * s;
  if (m?.roof) out.roof.copy(m.roof).multiplyScalar(s);
  if (m?.hood) out.hood.copy(m.hood).multiplyScalar(s);
  if (m?.rear) out.rear.copy(m.rear).multiplyScalar(s);
  if (m?.front) out.front.copy(m.front).multiplyScalar(s);
  return out;
}

/** Root-local bounds of an object's meshes (false = no mesh). */
function localBounds(obj: THREE.Object3D, rootInv: THREE.Matrix4, out: THREE.Box3, skip?: Set<THREE.Object3D>): boolean {
  out.makeEmpty();
  obj.traverse((o) => {
    if (skip?.has(o) || SKIP_NAMES.has(o.name)) return;
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || !mesh.geometry) return;
    const g = mesh.geometry;
    if (!g.boundingBox) g.computeBoundingBox();
    if (!g.boundingBox) return;
    _m.multiplyMatrices(rootInv, mesh.matrixWorld);
    _bb.copy(g.boundingBox).applyMatrix4(_m);
    out.union(_bb);
  });
  return !out.isEmpty();
}

/** A garage (hero) car: part bounds + a centreline height profile. */
export function frameFromVisual(root: THREE.Object3D, visual: CarVisual, out: MountFrame): MountFrame {
  const d = visual.dims;
  const he = d.halfExtents, off = d.colliderOffset;
  out.halfW = he.x;
  out.zf = off.z + he.z;
  out.zr = off.z - he.z;
  out.bottom = Math.max(0.1, off.y - he.y);
  const top0 = off.y + he.y;
  root.updateWorldMatrix(true, true);
  _inv.copy(root.matrixWorld).invert();
  // the body without the wheels (and without other features' roof hardware: X02's rack)
  const skip = new Set<THREE.Object3D>();
  for (const w of visual.wheels) w.pivot.traverse((o) => skip.add(o));
  const meshes: THREE.Object3D[] = [];
  root.traverseVisible((o) => {
    if ((o as THREE.Mesh).isMesh && !skip.has(o) && !SKIP_NAMES.has(o.name)) meshes.push(o);
  });
  if (localBounds(root, _inv, _b, skip)) {
    out.zf = Math.max(out.zf, _b.max.z);
    out.zr = Math.min(out.zr, _b.min.z);
    out.halfW = Math.max(he.x, Math.min(Math.abs(_b.min.x), Math.abs(_b.max.x)));
    out.bottom = Math.max(0.08, _b.min.y);
  }
  // centreline heights (16 rays from the nose to the tail, once per visual)
  const N = 16;
  const hs = new Float32Array(N);
  const zs = new Float32Array(N);
  _q.copy(root.getWorldQuaternion(_q));
  _d.set(0, -1, 0).applyQuaternion(_q);
  let roofY = -Infinity;
  let iTop = 3;
  for (let i = 0; i < N; i++) {
    const z = out.zf - 0.06 - ((out.zf - out.zr - 0.12) * i) / (N - 1);
    zs[i] = z;
    _o.set(0, top0 + 3, z);
    root.localToWorld(_o);
    ray.set(_o, _d);
    ray.far = top0 + 6;
    let h = NaN;
    try {
      const hits = ray.intersectObjects(meshes, false);
      if (hits.length) {
        _v.copy(hits[0].point);
        root.worldToLocal(_v);
        h = _v.y;
      }
    } catch {
      h = NaN;
    }
    hs[i] = h;
    if (i > 2 && i < N - 3 && Number.isFinite(h) && h > roofY) {
      roofY = h;
      iTop = i;
    }
  }
  const at = (z: number): number => {
    // linear in the samples (z decreasing with i)
    for (let i = 0; i < N - 1; i++) {
      if (z <= zs[i] && z >= zs[i + 1]) {
        const a = hs[i], b = hs[i + 1];
        if (!Number.isFinite(a)) return Number.isFinite(b) ? b : top0;
        if (!Number.isFinite(b)) return a;
        return a + ((b - a) * (zs[i] - z)) / Math.max(1e-4, zs[i] - zs[i + 1]);
      }
    }
    return z > zs[0] ? (Number.isFinite(hs[0]) ? hs[0] : top0) : Number.isFinite(hs[N - 1]) ? hs[N - 1] : top0;
  };
  if (!Number.isFinite(roofY) || roofY < top0 - 0.3) roofY = top0 + 0.3;
  out.roof.y = roofY;
  // the flat roof: samples within 6 cm of the top, contiguous around the highest one
  let iF = iTop, iR = iTop;
  while (iF > 0 && Number.isFinite(hs[iF - 1]) && hs[iF - 1] > roofY - 0.06) iF--;
  while (iR < N - 1 && Number.isFinite(hs[iR + 1]) && hs[iR + 1] > roofY - 0.06) iR++;
  out.zAT = zs[iF];
  out.zRoofR = zs[iR];
  // cowl = the hood panel's rear edge (else where the windscreen meets a flat run ahead of the roof)
  const parts = visual.parts;
  let zHoodFront = out.zf - 0.15;
  if (parts.hood && localBounds(parts.hood, _inv, _b)) {
    out.zCowl = Math.min(out.zAT - 0.2, _b.min.z);
    zHoodFront = _b.max.z;
  } else {
    let z = out.zAT;
    for (let i = iF - 1; i >= 0; i--) {
      if (at(zs[i]) < roofY - 0.35) {
        z = zs[i];
        break;
      }
    }
    out.zCowl = z;
  }
  out.belt = at(out.zCowl);
  // rear glass base = the trunk lid's front edge (else the first point well below the roof behind it)
  if (parts.trunk && localBounds(parts.trunk, _inv, _b)) out.zRG = Math.max(out.zr + 0.2, Math.min(out.zRoofR - 0.1, _b.max.z));
  else {
    let z = out.zr + 0.3;
    for (let i = iR + 1; i < N; i++) {
      if (at(zs[i]) < roofY - 0.3) {
        z = zs[i];
        break;
      }
    }
    out.zRG = z;
  }
  out.beltR = at(out.zRG);
  out.inset = Math.min(0.2, out.halfW * 0.12);
  out.noseTop = at(out.zf - 0.1);
  out.rear.y = at(out.zr + 0.1);
  out.doorF = out.doorR = NaN;
  if (parts.doorL && localBounds(parts.doorL, _inv, _b)) {
    out.doorF = _b.max.z;
    out.doorR = _b.min.z;
  }
  finish(out, zHoodFront);
  out.hood.y = at(out.hood.z);
  return out;
}
