import * as THREE from 'three';
import type { GiantModel, GiantPart, V3 } from './models';

/**
 * W04 · Giant model → geometry for one band (MAIN THREAD): 0 near = full recipe, 1 mid = segments halved and minor
 * parts dropped (≤ 2k tris), 2 far = minimum segments (≤ 600 tris, the same shape as near so the bands cross-fade
 * without a pop). Non-indexed, flat-shaded (low-poly like the rest of the world), linear vertex colours with a
 * per-face shade, `aGlow` per vertex. Also the collider shapes of a model (model space, scale 1).
 */

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

function segOf(p: GiantPart, band: number, min: number): number {
  const s = p.seg ?? 8;
  if (band === 0) return Math.max(min, s);
  if (band === 1) return Math.max(min, Math.round(s * 0.5));
  return min;
}

/** A unit-free primitive of a part in model space (indexed or not), or null (minor part on mid / far). */
function partGeometry(p: GiantPart, band: number): THREE.BufferGeometry | null {
  if (p.minor && band > 0) return null;
  switch (p.k) {
    case 'tube':
    case 'cone': {
      const a = p.a ?? [0, 0, 0];
      const b = p.b ?? [0, 1, 0];
      _a.set(a[0], a[1], a[2]);
      _b.set(b[0], b[1], b[2]);
      _d.subVectors(_b, _a);
      const len = Math.max(0.01, _d.length());
      const seg = segOf(p, band, 3);
      const g = p.k === 'tube' ? new THREE.CylinderGeometry(p.r1 ?? p.r0 ?? 1, p.r0 ?? 1, len, seg, 1, true) : new THREE.ConeGeometry(p.r0 ?? 1, len, seg, 1, true);
      g.translate(0, len / 2, 0);
      _q.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
      _m.compose(_a, _q, _s.set(1, 1, 1));
      g.applyMatrix4(_m);
      return g;
    }
    case 'blob': {
      const detail = band === 0 && (p.seg ?? 1) >= 1 ? 1 : 0;
      const g = new THREE.IcosahedronGeometry(1, detail);
      const s = p.s ?? [1, 1, 1];
      g.scale(s[0], s[1], s[2]);
      const c = p.c ?? [0, 0, 0];
      g.translate(c[0], c[1], c[2]);
      return g;
    }
    case 'box': {
      const s = p.s ?? [1, 1, 1];
      const g = new THREE.BoxGeometry(s[0], s[1], s[2]);
      if (p.yaw) g.rotateY(p.yaw);
      const c = p.c ?? [0, 0, 0];
      g.translate(c[0], c[1], c[2]);
      return g;
    }
    case 'lathe': {
      const pr = p.prof ?? [0, 0, 1, 0, 0, 1];
      const pts: THREE.Vector2[] = [];
      for (let i = 0; i + 1 < pr.length; i += 2) pts.push(new THREE.Vector2(Math.max(0, pr[i]), pr[i + 1]));
      // LatheGeometry wants the profile from bottom to top for outward normals: our profiles run top → rim → under
      pts.reverse();
      const g = new THREE.LatheGeometry(pts, segOf(p, band, 5));
      const c = p.c ?? [0, 0, 0];
      g.translate(c[0], c[1], c[2]);
      return g;
    }
    case 'torus': {
      const s = p.s ?? [1, 0.2, 0];
      const seg = segOf(p, band, 6);
      const g = new THREE.TorusGeometry(s[0], s[1], Math.max(3, Math.round(seg / 4)), seg);
      g.rotateX(Math.PI / 2);
      const c = p.c ?? [0, 0, 0];
      g.translate(c[0], c[1], c[2]);
      return g;
    }
  }
  return null;
}

/** Deterministic hash → 0..1 of a vertex position (the same corner moves the same way in every triangle: no cracks). */
function vhash(x: number, y: number, z: number, k: number): number {
  const h = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + k * 91.7) * 43758.5453;
  return h - Math.floor(h);
}

export interface BuiltGiant {
  geometry: THREE.BufferGeometry;
  tris: number;
}

export function buildGiantGeometry(model: GiantModel, band: 0 | 1 | 2, key: string): BuiltGiant {
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const glw: number[] = [];
  let kseed = 0;
  for (let i = 0; i < key.length; i++) kseed = (kseed * 31 + key.charCodeAt(i)) % 9973;
  for (let pi = 0; pi < model.parts.length; pi++) {
    const p = model.parts[pi];
    let g = partGeometry(p, band);
    if (!g) continue;
    if (g.index) {
      const ng = g.toNonIndexed();
      g.dispose();
      g = ng;
    }
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    if (p.jitter && p.jitter > 0) {
      // organic shapes: radial jitter (from the part's centre, or from the tube's axis), deterministic per corner
      const axial = p.k === 'tube' || p.k === 'cone';
      const c = p.c ?? [0, 0, 0];
      const a = p.a ?? [0, 0, 0];
      const b = p.b ?? [0, 1, 0];
      const ax = b[0] - a[0];
      const ay = b[1] - a[1];
      const az = b[2] - a[2];
      const l2 = Math.max(1e-6, ax * ax + ay * ay + az * az);
      const amp = p.jitter * 0.35;
      for (let i = 0; i < P.count; i++) {
        const x = P.getX(i);
        const y = P.getY(i);
        const z = P.getZ(i);
        const f = (vhash(Math.round(x * 4) / 4, Math.round(y * 4) / 4, Math.round(z * 4) / 4, kseed + pi) - 0.5) * 2 * amp;
        if (axial) {
          const t = ((x - a[0]) * ax + (y - a[1]) * ay + (z - a[2]) * az) / l2;
          const ox = a[0] + ax * t;
          const oy = a[1] + ay * t;
          const oz = a[2] + az * t;
          P.setXYZ(i, ox + (x - ox) * (1 + f), oy + (y - oy) * (1 + f), oz + (z - oz) * (1 + f));
        } else P.setXYZ(i, c[0] + (x - c[0]) * (1 + f), c[1] + (y - c[1]) * (1 + f), c[2] + (z - c[2]) * (1 + f));
      }
    }
    g.computeVertexNormals(); // non-indexed → face normals
    const N = g.getAttribute('normal') as THREE.BufferAttribute;
    _c.set(p.color);
    // B13: crystal parts ride +2 in aGlow (the giant material decodes it: glossy facets, sparkle, dusk glow, pulses)
    const glow = Math.max(0, Math.min(1, p.glow ?? 0)) + (p.crystal ? 2 : 0);
    for (let i = 0; i + 2 < P.count; i += 3) {
      const ny = (N.getY(i) + N.getY(i + 1) + N.getY(i + 2)) / 3;
      const k = (0.84 + 0.16 * (ny * 0.5 + 0.5)) * (0.94 + 0.12 * vhash(P.getX(i), P.getY(i), P.getZ(i), kseed));
      for (let v = 0; v < 3; v++) {
        pos.push(P.getX(i + v), P.getY(i + v), P.getZ(i + v));
        nor.push(N.getX(i + v), N.getY(i + v), N.getZ(i + v));
        col.push(_c.r * k, _c.g * k, _c.b * k);
        glw.push(glow);
      }
    }
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  out.setAttribute('aGlow', new THREE.Float32BufferAttribute(glw, 1));
  out.computeBoundingSphere();
  return { geometry: out, tris: pos.length / 9 };
}

/** One collider shape of a model (model space, scale 1): Rapier-ready numbers. */
export interface GiantShape {
  kind: 'cyl' | 'cone' | 'box' | 'hull' | 'ball';
  /** Centre (model space). */
  c: V3;
  /** Rotation (quaternion x, y, z, w). */
  q: [number, number, number, number];
  /** cyl / cone: [halfHeight, radius]; box: half extents; ball: [r]. */
  dims: number[];
  /** hull: points relative to c (model space orientation). */
  pts?: Float32Array;
}

const _hull = new THREE.IcosahedronGeometry(1, 0);

/** The collider shapes of a model (every non-minor part with col !== false), cached per model by the caller. */
export function giantShapes(model: GiantModel): GiantShape[] {
  const out: GiantShape[] = [];
  for (const p of model.parts) {
    if (p.minor || p.col === false) continue;
    if (p.k === 'tube' || p.k === 'cone') {
      const a = p.a ?? [0, 0, 0];
      const b = p.b ?? [0, 1, 0];
      _a.set(a[0], a[1], a[2]);
      _b.set(b[0], b[1], b[2]);
      _d.subVectors(_b, _a);
      const len = Math.max(0.01, _d.length());
      _q.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
      const r = p.k === 'tube' ? ((p.r0 ?? 1) + (p.r1 ?? p.r0 ?? 1)) / 2 : (p.r0 ?? 1) * 0.8;
      out.push({ kind: p.k === 'tube' ? 'cyl' : 'cone', c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], q: [_q.x, _q.y, _q.z, _q.w], dims: [len / 2, r] });
    } else if (p.k === 'box') {
      const s = p.s ?? [1, 1, 1];
      _q.setFromAxisAngle(UP, p.yaw ?? 0);
      out.push({ kind: 'box', c: p.c ?? [0, 0, 0], q: [_q.x, _q.y, _q.z, _q.w], dims: [s[0] / 2, s[1] / 2, s[2] / 2] });
    } else if (p.k === 'blob') {
      const s = p.s ?? [1, 1, 1];
      const P = _hull.getAttribute('position') as THREE.BufferAttribute;
      const pts = new Float32Array(P.count * 3);
      for (let i = 0; i < P.count; i++) {
        pts[i * 3] = P.getX(i) * s[0];
        pts[i * 3 + 1] = P.getY(i) * s[1];
        pts[i * 3 + 2] = P.getZ(i) * s[2];
      }
      out.push({ kind: 'hull', c: p.c ?? [0, 0, 0], q: [0, 0, 0, 1], dims: [Math.max(s[0], s[1], s[2])], pts });
    } else if (p.k === 'lathe') {
      const pr = p.prof ?? [0, 0, 1, 1];
      let rMax = 0;
      let y0 = Infinity;
      let y1 = -Infinity;
      for (let i = 0; i + 1 < pr.length; i += 2) {
        rMax = Math.max(rMax, pr[i]);
        y0 = Math.min(y0, pr[i + 1]);
        y1 = Math.max(y1, pr[i + 1]);
      }
      const c = p.c ?? [0, 0, 0];
      const cy = (y0 + y1) / 2;
      // T2 hook (B12): a convex hull of the revolved profile (the spec's "cap hull"): the drum stood at the dome's apex
      // height out to the rim (cars floated ~40 m over a parasol cap's edge, cap-village decks sat inside it). Never
      // fatter than the drum; thin discs (< 1 m tall: coplanar hull) keep the drum.
      if (y1 - y0 >= 1 && rMax >= 0.5) {
        const N = 12;
        const pts: number[] = [];
        for (let i = 0; i + 1 < pr.length; i += 2) {
          const r = Math.max(0, pr[i]);
          const y = pr[i + 1] - cy;
          if (r < 1e-3) pts.push(0, y, 0);
          else for (let k = 0; k < N; k++) pts.push(r * Math.cos((k / N) * Math.PI * 2), y, r * Math.sin((k / N) * Math.PI * 2));
        }
        out.push({ kind: 'hull', c: [c[0], c[1] + cy, c[2]], q: [0, 0, 0, 1], dims: [Math.max(1, rMax)], pts: new Float32Array(pts) });
        continue;
      }
      out.push({ kind: 'cyl', c: [c[0], c[1] + cy, c[2]], q: [0, 0, 0, 1], dims: [Math.max(1, (y1 - y0) / 2), rMax] });
    }
  }
  return out;
}
