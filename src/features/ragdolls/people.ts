import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BONE, PIVOTS } from '../../npc/rig';
import { P, TORSO_C } from './body';
import { torsoFrameOf } from './Skin';
import type { RagdollPart } from './types';

/**
 * C03 / X04 · people as targets. Nobody has a collider while walking (pedestrians are instanced meshes) and C03 bodies
 * are verlet particles, so things that must touch people test the POSED body analytically:
 *  - the body = 10 capsules on the 13 particles (torso hip-mid → shoulder-mid, head ball, upper / lower arms and legs):
 *    `segVsBody` (first touch along a segment: surface point + normal), `pointVsBody` (signed surface distance);
 *  - `frameFromParticles`: the torso frame of a pose (columns left, up, forward; origin = the pelvis pivot), the same
 *    frame for a walking NPC (its clip pose) and for its ragdoll, so a thing glued in it does not jump when they fly;
 *  - `PersonGlue`: SoA glue records for a consumer's slots (X04 charges): attach at a point → ride the person through
 *    walking, flight, lying and getting up via `ctx.npcs.personFrame` → fall when they are gone.
 * Everything is allocation-free (module scratch).
 */

// capsules: endpoint particle indices (−2 = hip midpoint, −3 = shoulder midpoint), radius at scale 1
const CA = Int8Array.of(-2, P.head, P.shL, P.elbL, P.shR, P.elbR, P.hipL, P.kneeL, P.hipR, P.kneeR);
const CB = Int8Array.of(-3, P.head, P.elbL, P.handL, P.elbR, P.handR, P.kneeL, P.footL, P.kneeR, P.footR);
const CR = Float32Array.of(0.16, 0.12, 0.065, 0.055, 0.065, 0.055, 0.085, 0.065, 0.085, 0.065);
const NCAP = CA.length;

// scratch endpoints of the current capsule (module scope: no allocation)
let ax = 0, ay = 0, az = 0, bx = 0, by = 0, bz = 0;

function endpoint(X: ArrayLike<number>, o: number, k: number, a: boolean): void {
  const i = a ? CA[k] : CB[k];
  let x: number, y: number, z: number;
  if (i === -2) {
    const l = o + P.hipL * 3, r = o + P.hipR * 3;
    x = (X[l] + X[r]) * 0.5;
    y = (X[l + 1] + X[r + 1]) * 0.5;
    z = (X[l + 2] + X[r + 2]) * 0.5;
  } else if (i === -3) {
    const l = o + P.shL * 3, r = o + P.shR * 3;
    x = (X[l] + X[r]) * 0.5;
    y = (X[l + 1] + X[r + 1]) * 0.5;
    z = (X[l + 2] + X[r + 2]) * 0.5;
  } else {
    const q = o + i * 3;
    x = X[q];
    y = X[q + 1];
    z = X[q + 2];
  }
  if (a) {
    ax = x;
    ay = y;
    az = z;
  } else {
    bx = x;
    by = y;
    bz = z;
  }
}

/** Does the segment o + d·t (d unit, t ∈ [0, len]) pass within r of the point c? (cheap bounding test) */
export function segSphere(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, len: number, cx: number, cy: number, cz: number, r: number): boolean {
  const rx = cx - ox, ry = cy - oy, rz = cz - oz;
  let t = rx * dx + ry * dy + rz * dz;
  t = t < 0 ? 0 : t > len ? len : t;
  const ex = rx - dx * t, ey = ry - dy * t, ez = rz - dz * t;
  return ex * ex + ey * ey + ez * ez <= r * r;
}

/** Surface hit written by segVsBody / pointVsBody. */
export interface SurfaceOut {
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
}

/**
 * First touch of the segment o + d·t (d unit, t ∈ [0, len]) with the posed body (13 particles at X[o..], body scale s,
 * capsules fattened by pad): the ray distance of the entry (≥ 0), the surface point + normal in out; -1 = no touch.
 */
export function segVsBody(
  X: ArrayLike<number>, o: number, s: number,
  px: number, py: number, pz: number, dx: number, dy: number, dz: number, len: number, pad: number, out: SurfaceOut,
): number {
  let best = Infinity;
  for (let k = 0; k < NCAP; k++) {
    endpoint(X, o, k, true);
    endpoint(X, o, k, false);
    const rad = CR[k] * s;
    const r = rad + pad;
    // closest points between the ray segment (P = p + d1·u, u ∈ [0, 1], d1 = d·len) and the axis (A + e·v, v ∈ [0, 1])
    const d1x = dx * len, d1y = dy * len, d1z = dz * len;
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const wx = px - ax, wy = py - ay, wz = pz - az;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = ex * ex + ey * ey + ez * ez;
    const f = ex * wx + ey * wy + ez * wz;
    let u = 0, v = 0;
    if (a <= 1e-9) {
      v = e > 1e-9 ? Math.min(1, Math.max(0, f / e)) : 0;
    } else {
      const c = d1x * wx + d1y * wy + d1z * wz;
      if (e <= 1e-9) {
        u = Math.min(1, Math.max(0, -c / a));
      } else {
        const b = d1x * ex + d1y * ey + d1z * ez;
        const den = a * e - b * b;
        u = den > 1e-9 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0;
        v = (b * u + f) / e;
        if (v < 0) {
          v = 0;
          u = Math.min(1, Math.max(0, -c / a));
        } else if (v > 1) {
          v = 1;
          u = Math.min(1, Math.max(0, (b - c) / a));
        }
      }
    }
    const cx = px + d1x * u - (ax + ex * v), cy = py + d1y * u - (ay + ey * v), cz = pz + d1z * u - (az + ez * v);
    const h2 = cx * cx + cy * cy + cz * cz;
    if (h2 > r * r) continue;
    // entry: back along the ray from the closest approach (exact for a ball / a side-on limb)
    const t = Math.max(0, u * len - Math.sqrt(Math.max(0, r * r - h2)));
    if (t >= best) continue;
    best = t;
    // surface point: the entry projected on the axis, pushed out by the (unpadded) radius
    const qx = px + dx * t, qy = py + dy * t, qz = pz + dz * t;
    const w = e > 1e-9 ? Math.min(1, Math.max(0, ((qx - ax) * ex + (qy - ay) * ey + (qz - az) * ez) / e)) : 0;
    const sx = ax + ex * w, sy = ay + ey * w, sz = az + ez * w;
    let nx = qx - sx, ny = qy - sy, nz = qz - sz;
    const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (nl > 1e-5) {
      nx /= nl;
      ny /= nl;
      nz /= nl;
    } else {
      nx = -dx;
      ny = -dy;
      nz = -dz;
    }
    out.normal.set(nx, ny, nz);
    out.point.set(sx + nx * rad, sy + ny * rad, sz + nz * rad);
  }
  return best === Infinity ? -1 : best;
}

/** Signed distance from p to the posed body's surface (negative = inside); out = nearest surface point + normal. */
export function pointVsBody(X: ArrayLike<number>, o: number, s: number, px: number, py: number, pz: number, out: SurfaceOut | null): number {
  let best = Infinity;
  for (let k = 0; k < NCAP; k++) {
    endpoint(X, o, k, true);
    endpoint(X, o, k, false);
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const e = ex * ex + ey * ey + ez * ez;
    const w = e > 1e-9 ? Math.min(1, Math.max(0, ((px - ax) * ex + (py - ay) * ey + (pz - az) * ez) / e)) : 0;
    const sx = ax + ex * w, sy = ay + ey * w, sz = az + ez * w;
    let nx = px - sx, ny = py - sy, nz = pz - sz;
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const rad = CR[k] * s;
    const d = l - rad;
    if (d >= best) continue;
    best = d;
    if (out) {
      if (l > 1e-5) {
        nx /= l;
        ny /= l;
        nz /= l;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }
      out.normal.set(nx, ny, nz);
      out.point.set(sx + nx * rad, sy + ny * rad, sz + nz * rad);
    }
  }
  return best;
}

const R3 = new Float32Array(9);
const C3 = new Float32Array(3);

/** Torso frame of a pose (13 particles at X[o..], body scale s) → out: columns left, up, forward; origin = the pelvis pivot. */
export function frameFromParticles(X: Float32Array, o: number, s: number, out: THREE.Matrix4): THREE.Matrix4 {
  torsoFrameOf(X, o, R3, C3);
  const pv = PIVOTS[BONE.Pelvis];
  const lx = (pv[0] - TORSO_C[0]) * s, ly = (pv[1] - TORSO_C[1]) * s, lz = (pv[2] - TORSO_C[2]) * s;
  const x = C3[0] + R3[0] * lx + R3[3] * ly + R3[6] * lz;
  const y = C3[1] + R3[1] * lx + R3[4] * ly + R3[7] * lz;
  const z = C3[2] + R3[2] * lx + R3[5] * ly + R3[8] * lz;
  return out.set(R3[0], R3[3], R3[6], x, R3[1], R3[4], R3[7], y, R3[2], R3[5], R3[8], z, 0, 0, 0, 1);
}

/** A named point of a pose (13 particles at X[o..]) → out. */
function particle(X: Float32Array, o: number, i: number, out: THREE.Vector3): THREE.Vector3 {
  return out.set(X[o + i * 3], X[o + i * 3 + 1], X[o + i * 3 + 2]);
}

export function partPoint(X: Float32Array, o: number, part: RagdollPart, out: THREE.Vector3): THREE.Vector3 {
  switch (part) {
    case 'head':
      return particle(X, o, P.head, out);
    case 'handL':
      return particle(X, o, P.handL, out);
    case 'handR':
      return particle(X, o, P.handR, out);
    case 'elbowL':
      return particle(X, o, P.elbL, out);
    case 'elbowR':
      return particle(X, o, P.elbR, out);
    case 'kneeL':
      return particle(X, o, P.kneeL, out);
    case 'kneeR':
      return particle(X, o, P.kneeR, out);
    case 'footL':
      return particle(X, o, P.footL, out);
    case 'footR':
      return particle(X, o, P.footR, out);
    case 'chest': {
      // a third of the way down from the shoulder line
      const l = o + P.shL * 3, r = o + P.shR * 3, hl = o + P.hipL * 3, hr = o + P.hipR * 3;
      return out.set(
        (X[l] + X[r]) * 0.35 + (X[hl] + X[hr]) * 0.15,
        (X[l + 1] + X[r + 1]) * 0.35 + (X[hl + 1] + X[hr + 1]) * 0.15,
        (X[l + 2] + X[r + 2]) * 0.35 + (X[hl + 2] + X[hr + 2]) * 0.15,
      );
    }
    case 'centroid':
      torsoFrameOf(X, o, R3, C3);
      return out.set(C3[0], C3[1], C3[2]);
    case 'pelvis':
    default: {
      const l = o + P.hipL * 3, r = o + P.hipR * 3;
      return out.set((X[l] + X[r]) * 0.5, (X[l + 1] + X[r + 1]) * 0.5, (X[l + 2] + X[r + 2]) * 0.5);
    }
  }
}

// ───────────────────────────── PersonGlue ─────────────────────────────
/** The arrays a glue consumer keeps per slot (X04 Charges has exactly these). */
export interface GlueArrays {
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly ox: Float32Array;
  readonly oy: Float32Array;
  readonly oz: Float32Array;
  readonly nx: Float32Array;
  readonly ny: Float32Array;
  readonly nz: Float32Array;
}

/** Module switch: `ragdoll bomb … calm` glues without the panic. */
export const GLUE = { alarm: true };

const _M = new THREE.Matrix4();
const _Mi = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/**
 * Things stuck on people (X04 charges): one record per consumer slot = a person ref + the offset and normal in that
 * person's torso frame. `follow` (fixed step) / `pose` (render, exactly on the drawn body) put the thing back on the
 * person wherever they are now; false = the person is gone (despawned far away, cleared): the consumer lets it fall.
 */
export class PersonGlue {
  /** Person ref per slot (0 = not on a person). Float64: refs are large integers. */
  readonly ref: Float64Array;
  private readonly L: Float32Array;

  constructor(cap: number) {
    this.ref = new Float64Array(cap);
    this.L = new Float32Array(cap * 6);
  }

  /** Slot i (at x, y, z with normal n, LOCAL) touches a person's body within tol m → glued to them (they panic). */
  near(ctx: GameContext, i: number, x: number, y: number, z: number, nx: number, ny: number, nz: number, tol = 0.3): boolean {
    const ref = ctx.npcs.personAt?.(x, y, z, tol) ?? 0;
    return ref !== 0 && this.attach(ctx, i, ref, x, y, z, nx, ny, nz);
  }

  /** Glue slot i to the person `ref` at its current point / normal (LOCAL). */
  attach(ctx: GameContext, i: number, ref: number, x: number, y: number, z: number, nx: number, ny: number, nz: number): boolean {
    if (!ref || !ctx.npcs.personFrame?.(ref, _M)) return false;
    _Mi.copy(_M).invert();
    _a.set(x, y, z).applyMatrix4(_Mi);
    _b.set(nx, ny, nz).transformDirection(_Mi);
    const o = i * 6, L = this.L;
    L[o] = _a.x;
    L[o + 1] = _a.y;
    L[o + 2] = _a.z;
    L[o + 3] = _b.x;
    L[o + 4] = _b.y;
    L[o + 5] = _b.z;
    this.ref[i] = ref;
    if (GLUE.alarm) ctx.npcs.personAlarm?.(ref);
    return true;
  }

  detach(i: number): void {
    this.ref[i] = 0;
  }

  /** Slot i on its person now → outP / outN (alpha: render interpolation of a flying body). False = not glued / gone. */
  pose(ctx: GameContext, i: number, outP: THREE.Vector3, outN: THREE.Vector3, alpha = 1): boolean {
    const ref = this.ref[i];
    if (ref === 0 || !ctx.npcs.personFrame?.(ref, _M, alpha)) return false;
    const o = i * 6, L = this.L;
    outP.set(L[o], L[o + 1], L[o + 2]).applyMatrix4(_M);
    outN.set(L[o + 3], L[o + 4], L[o + 5]).transformDirection(_M);
    return true;
  }

  /** Fixed step: o ← p, p / n ← the person now. False = the person is gone (the slot is detached; p / o untouched). */
  follow(ctx: GameContext, i: number, a: GlueArrays): boolean {
    if (!this.pose(ctx, i, _a, _b)) {
      this.ref[i] = 0;
      return false;
    }
    a.ox[i] = a.px[i];
    a.oy[i] = a.py[i];
    a.oz[i] = a.pz[i];
    a.px[i] = _a.x;
    a.py[i] = _a.y;
    a.pz[i] = _a.z;
    a.nx[i] = _b.x;
    a.ny[i] = _b.y;
    a.nz[i] = _b.z;
    return true;
  }
}
