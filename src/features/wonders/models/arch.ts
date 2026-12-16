import * as THREE from 'three';
import { GeoBuilder, type V3 } from '../geo';
import { ARCH } from '../gen';
import type { ModelJob, SectionSpec, WonderModel } from '../model';
import type { StructureSite } from '../../structures/types';
import { len2 } from '../../../core/math';

/**
 * S01 · The stone arch: a catenary band 5 km wide, apex 1.8 km up, swept from foot A (local −X) to foot B (+X) in
 * the local X–Y plane (the opening faces local ±Z), cut into 36 voussoirs of equal arc length. Octagonal (chamfered)
 * cross-section that thins toward the keystone, dark joint bands between voussoirs, archivolt mouldings along the
 * intrados, buried abutment plinths at the feet. Mid LOD ≈ 150 tris per voussoir, far LOD = one box each.
 */

const STONE = 0xc9b79c;
const STONE_DARK = 0x9c8a72;
const JOINT = 0x5e5346;
const MOULD = 0xe2d4ba;
const PLINTH = 0xa89880;

const UPV = new THREE.Vector3(0, 1, 0);

function cy(x: number): number {
  const a = ARCH.shape;
  return (ARCH.apex * (Math.cosh(a) - Math.cosh((a * 2 * x) / ARCH.span))) / (Math.cosh(a) - 1);
}

/** t = 0 at the apex … 1 at the feet. */
const widthAt = (t: number) => ARCH.apexW + (ARCH.baseW - ARCH.apexW) * Math.pow(t, 1.6);
const thickAt = (t: number) => ARCH.apexT + (ARCH.baseT - ARCH.apexT) * Math.pow(t, 2);

export function* buildArch(site: StructureSite): ModelJob {
  const S = ARCH.span;
  const N = 900;
  // dense centreline + cumulative arc length
  const xs = new Float64Array(N + 1);
  const ys = new Float64Array(N + 1);
  const L = new Float64Array(N + 1);
  for (let k = 0; k <= N; k++) {
    xs[k] = -S / 2 + (S * k) / N;
    ys[k] = cy(xs[k]);
    if (k) L[k] = L[k - 1] + len2(xs[k] - xs[k - 1], ys[k] - ys[k - 1]);
  }
  const total = L[N];
  /** Centreline point + tangent at arc length s. */
  const at = (s: number, P: THREE.Vector3, T: THREE.Vector3) => {
    let lo = 0, hi = N;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (L[m] < s) lo = m;
      else hi = m;
    }
    const f = (s - L[lo]) / Math.max(1e-9, L[hi] - L[lo]);
    const x = xs[lo] + (xs[hi] - xs[lo]) * f;
    P.set(x, cy(x), 0);
    T.set(xs[hi] - xs[lo], ys[hi] - ys[lo], 0).normalize();
    return Math.min(1, Math.abs((2 * x) / S));
  };

  const n = ARCH.sections;
  const qYaw = new THREE.Quaternion().setFromAxisAngle(UPV, site.yaw);
  const geos: THREE.BufferGeometry[] = [];
  const sections: SectionSpec[] = [];
  const gb = new GeoBuilder();
  const P = new THREE.Vector3();
  const T = new THREE.Vector3();
  const Nn = new THREE.Vector3();
  const Z = new THREE.Vector3(0, 0, 1);
  const C = new THREE.Vector3();
  const Tm = new THREE.Vector3();
  const Nm = new THREE.Vector3();
  const basis = new THREE.Matrix4();
  const inv = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const SIDES = 8;
  const chamfer = 1 / Math.cos(Math.PI / SIDES);

  for (let i = 0; i < n; i++) {
    const s0 = (total * i) / n;
    const s1 = (total * (i + 1)) / n;
    const tMid = at((s0 + s1) / 2, C, Tm);
    Nm.set(-Tm.y, Tm.x, 0); // in-plane normal, outward (away from the curvature centre) = left of the tangent
    if (Nm.y < 0) Nm.negate();
    basis.makeBasis(Tm, Nm, Z);
    q.setFromRotationMatrix(basis);
    inv.copy(basis).invert();
    const toLocal = (p: THREE.Vector3): V3 => {
      v.copy(p).sub(C).applyMatrix4(inv);
      return [v.x, v.y, v.z];
    };
    /** Profile ring at arc length s (k = 0..SIDES-1), scaled by `grow`. */
    const ring = (s: number, grow = 1, uOff = 0): V3[] => {
      const t = at(s, P, T);
      Nn.set(-T.y, T.x, 0);
      if (Nn.y < 0) Nn.negate();
      const th = (thickAt(t) / 2) * grow * chamfer;
      const w = (widthAt(t) / 2) * grow * chamfer;
      const out: V3[] = [];
      for (let k = 0; k < SIDES; k++) {
        const ph = ((k + 0.5) / SIDES) * Math.PI * 2;
        const u = Math.cos(ph) * th + uOff;
        const z = Math.sin(ph) * w;
        out.push(toLocal(v.copy(P).addScaledVector(Nn, u).addScaledVector(Z, z).clone()));
      }
      return out;
    };
    // ── mid LOD: joint band, three stone bands, archivolt mouldings, plinth at the feet ──
    gb.reset();
    gb.jitter = 0.07;
    const sj = s0 + Math.min(9, (s1 - s0) * 0.05);
    const ds = (s1 - sj) / 3;
    const rJ = ring(s0, 0.965);
    const r0 = ring(sj);
    const rings = [r0, ring(sj + ds), ring(sj + 2 * ds), ring(s1, i === n - 1 ? 1 : 0.995)];
    gb.color(JOINT).loft([rJ, ring(sj, 0.965)], true, true);
    gb.color(i % 2 ? STONE : STONE_DARK, i % 2 ? 1 : 1.08);
    gb.loft(rings, true, true); // closed: a voussoir that falls away shows no hollow
    // archivolt mouldings: thin raised strips along the intrados edges on both faces
    gb.color(MOULD);
    for (const side of [-1, 1]) {
      const strip = (s: number): V3[] => {
        const t = at(s, P, T);
        Nn.set(-T.y, T.x, 0);
        if (Nn.y < 0) Nn.negate();
        const th = thickAt(t) / 2;
        const w = widthAt(t) / 2;
        const u0 = -th * 0.92, u1 = -th * 0.55, z0 = side * w * 0.985, z1 = side * (w * 0.985 + 7);
        const pts: [number, number][] = side > 0 ? [[u0, z0], [u1, z0], [u1, z1], [u0, z1]] : [[u0, z1], [u1, z1], [u1, z0], [u0, z0]];
        return pts.map(([u, z]) => toLocal(v.copy(P).addScaledVector(Nn, u).addScaledVector(Z, z).clone()));
      };
      gb.loft([strip(sj), strip(sj + ds * 1.5), strip(s1 - 2)], true, true);
    }
    // feet: the band continues into the ground + an abutment plinth
    if (i === 0 || i === n - 1) {
      const sEnd = i === 0 ? 0 : total;
      at(sEnd, P, T);
      const footT = thickAt(1), footW = widthAt(1);
      const fx = P.x; // ± S/2
      const loc = (x: number, y: number, z: number) => toLocal(v.set(x, y, z));
      gb.color(PLINTH);
      const hx = footT * 0.85, hz = footW * 0.78, y0 = -330, y1 = 120;
      const b: V3[] = [loc(fx - hx, y0, -hz), loc(fx - hx, y0, hz), loc(fx + hx, y0, hz), loc(fx + hx, y0, -hz)];
      const t2: V3[] = [loc(fx - hx * 0.86, y1, -hz * 0.86), loc(fx - hx * 0.86, y1, hz * 0.86), loc(fx + hx * 0.86, y1, hz * 0.86), loc(fx + hx * 0.86, y1, -hz * 0.86)];
      gb.loft([b, t2], false, true);
    }
    const mid = gb.build();
    // OBB in the section frame from the mid geometry
    const bb = mid.boundingBox!;
    const boxOff = new THREE.Vector3().addVectors(bb.min, bb.max).multiplyScalar(0.5);
    const half = new THREE.Vector3().subVectors(bb.max, bb.min).multiplyScalar(0.5);
    // ── far LOD: one box ──
    gb.reset();
    gb.jitter = 0;
    gb.color(i % 2 ? STONE : STONE_DARK).box(boxOff.x, boxOff.y, boxOff.z, half.x, half.y * 0.92, half.z * 0.92);
    const far = gb.build();
    geos.push(mid, far);
    const keystone = i === n / 2 - 1 || i === n / 2;
    const vol = half.x * half.y * half.z * 8 * 0.6;
    sections.push({
      pos: C.clone().applyQuaternion(qYaw),
      quat: qYaw.clone().multiply(q),
      boxOff, half,
      geo: [geos.length - 2, geos.length - 1],
      hp: keystone ? 240 : Math.round(1800 + 2800 * tMid * tMid),
      mass: (vol * 2.4) / 1e6, // Mt → kept small: used for relative energy only
      material: 'stone',
      role: keystone ? 'keystone' : i === 0 || i === n - 1 ? 'base' : 'body',
      rests: i === 0 ? [-1, 1] : i === n - 1 ? [-1, n - 2] : [i - 1, i + 1],
      group: i < n / 2 ? 0 : 1,
    });
    yield;
  }
  const model: WonderModel = {
    kind: 'arch', site, geos, sections,
    radius: S / 2 + ARCH.baseT, height: ARCH.apex + ARCH.apexT / 2,
    aim: new THREE.Vector3(0, ARCH.apex - ARCH.apexT * 0.2, 0),
    data: { total },
  };
  return model;
}
