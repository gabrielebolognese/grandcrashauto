import * as THREE from 'three';
import { QB, type Rig } from './clips';

/**
 * C05 · procedural low-poly animal meshes (non-indexed, flat normals). Per vertex: aSkin = (bone0, bone1, weight0,
 * region). Regions (material.ts colours them): 0 hide · 1 belly · 2 hoof · 3 horn / antler (hidden per instance:
 * polled cows, does) · 4 eye · 5 nose / muzzle · 6 mane / tail tuft · 7 inner ear · 8 udder · 9 wool.
 * Full mesh ~450–700 triangles, LOD box version ~130 (beyond CONFIG lodDistance).
 */
type V3 = THREE.Vector3;
type Sk = [number, number, number];

export const REG = { hide: 0, belly: 1, hoof: 2, horn: 3, eye: 4, nose: 5, mane: 6, ear: 7, udder: 8, wool: 9 } as const;

const _n = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

class GB {
  readonly P: number[] = [];
  readonly N: number[] = [];
  readonly S: number[] = [];
  get tris(): number {
    return this.P.length / 9;
  }
  private vert(p: V3, n: V3, s: Sk, reg: number): void {
    this.P.push(p.x, p.y, p.z);
    this.N.push(n.x, n.y, n.z);
    this.S.push(s[0], s[1], s[2], reg);
  }
  /** One triangle, wound to face away from `ref` (null = as given). */
  tri(a: V3, b: V3, c: V3, sa: Sk, sb: Sk, sc: Sk, reg: number, ref: V3 | null): void {
    _a.subVectors(b, a);
    _b.subVectors(c, a);
    _n.crossVectors(_a, _b);
    const l = _n.length();
    if (l < 1e-9) return;
    _n.multiplyScalar(1 / l);
    if (ref) {
      _c.set((a.x + b.x + c.x) / 3 - ref.x, (a.y + b.y + c.y) / 3 - ref.y, (a.z + b.z + c.z) / 3 - ref.z);
      if (_n.dot(_c) < 0) {
        _n.negate();
        this.vert(a, _n, sa, reg);
        this.vert(c, _n, sc, reg);
        this.vert(b, _n, sb, reg);
        return;
      }
    }
    this.vert(a, _n, sa, reg);
    this.vert(b, _n, sb, reg);
    this.vert(c, _n, sc, reg);
  }
  /** Both sides (ears, mane, tail fans): the side facing `front` gets regFront. */
  two(a: V3, b: V3, c: V3, s: Sk, regBack: number, regFront: number, front: V3): void {
    _a.subVectors(b, a);
    _b.subVectors(c, a);
    _n.crossVectors(_a, _b).normalize();
    const f = _n.dot(front) >= 0;
    this.tri(a, b, c, s, s, s, f ? regFront : regBack, null);
    this.tri(a, c, b, s, s, s, f ? regBack : regFront, null);
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.P, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.N, 3));
    g.setAttribute('aSkin', new THREE.Float32BufferAttribute(this.S, 4));
    g.computeBoundingSphere();
    return g;
  }
}

interface RingSpec {
  c: V3;
  dir: V3;
  ru: number;
  rv: number;
  sk: Sk;
  bulge?: number;
}

function ringPts(r: RingSpec, n: number, rot: number): V3[] {
  const d = r.dir;
  const ax = Math.abs(d.x) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  const v = new THREE.Vector3().crossVectors(d, ax).normalize();
  const u = new THREE.Vector3().crossVectors(v, d).normalize();
  const out: V3[] = [];
  for (let k = 0; k < n; k++) {
    const th = rot + (k / n) * Math.PI * 2;
    const s = Math.sin(th);
    out.push(r.c.clone().addScaledVector(u, r.ru * Math.cos(th)).addScaledVector(v, r.rv * s + (r.bulge ?? 0) * Math.max(0, s)));
  }
  return out;
}

/**
 * Loft through rings (n sides). reg(i, k, sinTheta) = region of the quad between ring i and i+1 at side k.
 * Caps close the first / last ring (fan to a point pushed `capOut` along the axis).
 */
function loft(g: GB, rings: RingSpec[], n: number, rot: number, reg: (i: number, k: number, s: number) => number, capStart: number | null, capEnd: number | null, capReg = -1): void {
  const pts = rings.map((r) => ringPts(r, n, rot));
  for (let i = 0; i + 1 < rings.length; i++) {
    const A = pts[i], B = pts[i + 1];
    const ref = rings[i].c.clone().add(rings[i + 1].c).multiplyScalar(0.5);
    for (let k = 0; k < n; k++) {
      const k1 = (k + 1) % n;
      const th = rot + ((k + 0.5) / n) * Math.PI * 2;
      const rg = reg(i, k, Math.sin(th));
      g.tri(A[k], A[k1], B[k1], rings[i].sk, rings[i].sk, rings[i + 1].sk, rg, ref);
      g.tri(A[k], B[k1], B[k], rings[i].sk, rings[i + 1].sk, rings[i + 1].sk, rg, ref);
    }
  }
  const cap = (i: number, out: number, sign: number) => {
    const r = rings[i];
    const tip = r.c.clone().addScaledVector(r.dir, out * sign);
    const ref = r.c.clone().addScaledVector(r.dir, -0.05 * sign - 0.001 * sign);
    const P = pts[i];
    for (let k = 0; k < n; k++) {
      const k1 = (k + 1) % n;
      const th = rot + ((k + 0.5) / n) * Math.PI * 2;
      g.tri(P[k], P[k1], tip, r.sk, r.sk, r.sk, capReg >= 0 ? capReg : reg(Math.max(0, i - 1), k, Math.sin(th)), ref);
    }
  };
  if (capStart !== null) cap(0, capStart, -1);
  if (capEnd !== null) cap(rings.length - 1, capEnd, 1);
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const S1 = (b: number): Sk => [b, b, 1];
const S2 = (a: number, b: number, w: number): Sk => [a, b, w];
const Z = V(0, 0, 1);
const DOWN = V(0, -1, 0);

/** The full skinned mesh of a rig species. */
export function animalGeometry(rig: Rig): THREE.BufferGeometry {
  const sp = rig.sp;
  const g = new GB();
  const hd = sp.depth / 2;
  const yc = rig.belly + hd;
  const W = sp.W;
  const z0 = rig.zR - sp.depth * 0.32, z1 = rig.zF + sp.depth * 0.26;
  const zt = (t: number) => z0 + (z1 - z0) * t;
  const wool = sp.wool;
  const bodyReg = (_i: number, _k: number, s: number) => (wool ? REG.wool : s < -0.55 ? REG.belly : REG.hide);
  // ── torso (rump → chest) ──
  const torso: RingSpec[] = [
    { c: V(0, yc + sp.depth * 0.06, zt(0)), dir: Z, ru: W * 0.5, rv: hd * 0.55, sk: S1(QB.pelvis) },
    { c: V(0, yc + sp.depth * 0.04, zt(0.13)), dir: Z, ru: W * 0.94, rv: hd * 0.92, sk: S1(QB.pelvis) },
    { c: V(0, yc, zt(0.36)), dir: Z, ru: W, rv: hd, sk: S2(QB.pelvis, QB.spine, 0.45) },
    { c: V(0, yc - sp.depth * 0.01, zt(0.6)), dir: Z, ru: W * 1.01, rv: hd * 1.02, sk: S2(QB.spine, QB.chest, 0.55) },
    { c: V(0, yc + sp.depth * 0.02, zt(0.84)), dir: Z, ru: W * 0.95, rv: hd * 1.0, sk: S1(QB.chest), bulge: sp.hump },
    { c: V(0, yc - sp.depth * 0.02, zt(1)), dir: Z, ru: W * 0.62, rv: hd * 0.72, sk: S1(QB.chest), bulge: sp.hump * 0.5 },
  ];
  loft(g, torso, 8, Math.PI / 8, bodyReg, sp.depth * 0.12, sp.depth * 0.1);
  // ── udder ──
  if (sp.udder) {
    const c = V(0, rig.belly - 0.02, rig.zR + sp.L * 0.2);
    loft(g, [
      { c: c.clone().setY(rig.belly + 0.06), dir: DOWN, ru: 0.13, rv: 0.11, sk: S1(QB.pelvis) },
      { c: c.clone().setY(rig.belly - 0.07), dir: DOWN, ru: 0.1, rv: 0.08, sk: S1(QB.pelvis) },
    ], 5, 0, () => REG.udder, null, 0.05, REG.udder);
  }
  // ── neck ──
  const nd = rig.headPiv.clone().sub(rig.neckBase).normalize();
  const nb = rig.neckBase.clone().addScaledVector(nd, -sp.depth * 0.22);
  const nm = rig.neckBase.clone().lerp(rig.headPiv, 0.5);
  const nTop = rig.headPiv.clone().addScaledVector(nd, -0.02);
  const neckW = wool ? W * 0.55 : Math.max(sp.headW * 1.2, W * 0.5);
  const neck: RingSpec[] = [
    { c: nb, dir: nd, ru: W * 0.62, rv: sp.depth * 0.36, sk: S1(QB.chest) },
    { c: rig.neckBase.clone(), dir: nd, ru: neckW * 1.05, rv: sp.depth * 0.3, sk: S2(QB.chest, QB.neck, 0.45) },
    { c: nm, dir: nd, ru: neckW * 0.85, rv: Math.max(sp.headW * 1.3, sp.depth * 0.21), sk: S1(QB.neck) },
    { c: nTop, dir: nd, ru: sp.headW * 1.0, rv: sp.headW * 1.25, sk: S2(QB.neck, QB.head, 0.5) },
  ];
  loft(g, neck, 6, Math.PI / 6, (i, _k, s) => (wool && i < 2 ? REG.wool : s < -0.6 && !wool ? REG.belly : REG.hide), null, null);
  // mane: a fin along the top of the neck
  if (sp.mane) {
    const up = new THREE.Vector3().crossVectors(nd, V(1, 0, 0)).normalize();
    const n = 4;
    for (let i = 0; i < n; i++) {
      const t0 = i / n, t1 = (i + 1) / n;
      const p0 = rig.neckBase.clone().lerp(rig.headPiv, t0 * 1.05).addScaledVector(up, sp.depth * 0.27 * (1 - t0) + sp.headW * 1.1 * t0);
      const p1 = rig.neckBase.clone().lerp(rig.headPiv, t1 * 1.05).addScaledVector(up, sp.depth * 0.27 * (1 - t1) + sp.headW * 1.1 * t1);
      const h = 0.11;
      const sk = i < 1 ? S2(QB.chest, QB.neck, 0.4) : i === n - 1 ? S2(QB.neck, QB.head, 0.6) : S1(QB.neck);
      const q0 = p0.clone().addScaledVector(up, h), q1 = p1.clone().addScaledVector(up, h);
      g.two(p0, p1, q1, sk, REG.mane, REG.mane, V(1, 0, 0));
      g.two(p0, q1, q0, sk, REG.mane, REG.mane, V(1, 0, 0));
    }
  }
  // ── head ──
  const hdv = rig.headDir;
  const hw = sp.headW;
  const head: RingSpec[] = [
    { c: rig.headPiv.clone().addScaledVector(hdv, -0.04), dir: hdv, ru: hw * 1.02, rv: hw * 1.2, sk: S1(QB.head) },
    { c: rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.38), dir: hdv, ru: hw, rv: hw * 1.08, sk: S1(QB.head) },
    { c: rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.78), dir: hdv, ru: hw * (sp.snout ? 0.8 : 0.72), rv: hw * (sp.snout ? 0.8 : 0.74), sk: S1(QB.head) },
    { c: rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.97), dir: hdv, ru: hw * (sp.snout ? 0.72 : 0.6), rv: hw * (sp.snout ? 0.7 : 0.6), sk: S1(QB.head) },
  ];
  loft(g, head, 6, Math.PI / 6, (i) => (i === 2 ? REG.nose : wool ? REG.hide : REG.hide), sp.head * 0.06, sp.snout ? 0.01 : sp.head * 0.05, REG.nose);
  // eyes
  const eyeC = rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.3);
  const hup = new THREE.Vector3().crossVectors(hdv, V(1, 0, 0)).normalize(); // head "up" (toward the forehead)
  for (const s of [1, -1]) {
    const c = eyeC.clone().addScaledVector(hup, hw * 0.45).add(V(s * hw * 1.0, 0, 0));
    const e = Math.max(0.022, hw * 0.22);
    const a = c.clone().addScaledVector(hdv, e), b = c.clone().addScaledVector(hdv, -e);
    const u = c.clone().addScaledVector(hup, e * 0.8), d = c.clone().addScaledVector(hup, -e * 0.8);
    const o = c.clone().add(V(s * e * 0.5, 0, 0));
    const ref = eyeC.clone();
    g.tri(a, u, o, S1(QB.head), S1(QB.head), S1(QB.head), REG.eye, ref);
    g.tri(u, b, o, S1(QB.head), S1(QB.head), S1(QB.head), REG.eye, ref);
    g.tri(b, d, o, S1(QB.head), S1(QB.head), S1(QB.head), REG.eye, ref);
    g.tri(d, a, o, S1(QB.head), S1(QB.head), S1(QB.head), REG.eye, ref);
  }
  // ears: triangles out to the sides at the back of the skull
  const earBase = rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.06).addScaledVector(hup, hw * 0.9);
  for (const s of [1, -1]) {
    const len = sp.ears * (sp.snout ? 1.3 : 1);
    const out = V(s, 0, 0);
    const b0 = earBase.clone().add(V(s * hw * 0.55, 0, 0)).addScaledVector(hdv, -0.03);
    const b1 = earBase.clone().add(V(s * hw * 0.75, 0, 0)).addScaledVector(hdv, 0.04);
    const tipDir = out.clone().multiplyScalar(0.85).addScaledVector(hup, sp.snout ? -0.2 : sp.id === 'deer' || sp.id === 'leaper' || sp.mane ? 0.75 : 0.2).addScaledVector(hdv, sp.snout ? 0.5 : -0.2).normalize();
    const tip = b0.clone().lerp(b1, 0.5).addScaledVector(tipDir, len);
    g.two(b0, b1, tip, S1(QB.head), REG.hide, REG.ear, hdv);
  }
  // horns / antlers
  horns(g, rig, hup);
  // ── legs ──
  for (const s of [1, -1]) {
    for (const front of [true, false]) {
      const x = s * rig.legX;
      const zL = front ? rig.zF : rig.zR;
      const ub = front ? (s > 0 ? QB.uFL : QB.uFR) : s > 0 ? QB.uRL : QB.uRR;
      const lb = ub + 1;
      const tb = front ? QB.chest : QB.pelvis;
      const kneeY = front ? rig.kneeF : rig.kneeR;
      const kz = front ? zL + 0.02 : zL + rig.hockZ;
      const r = sp.legR;
      const topR = front ? r * 1.7 : r * 2.3;
      const top = V(x * (front ? 0.92 : 0.86), rig.legY + sp.depth * 0.12, zL + (front ? 0 : 0.03));
      const knee = V(x, kneeY, kz);
      const fet = V(x, Math.min(0.12, kneeY * 0.3), zL + (front ? 0.01 : 0.0));
      const hoofTop = V(x, Math.min(0.09, kneeY * 0.22), zL + 0.012);
      const ground = V(x, 0, zL + 0.02);
      const dUp = knee.clone().sub(top).normalize();
      const dLo = fet.clone().sub(knee).normalize();
      const legReg = wool ? REG.hide : REG.hide;
      loft(g, [
        { c: top, dir: dUp, ru: topR * (front ? 0.8 : 0.75), rv: topR, sk: S2(tb, ub, 0.35) },
        { c: top.clone().lerp(knee, 0.45), dir: dUp, ru: r * 1.15, rv: r * (front ? 1.25 : 1.5), sk: S1(ub) },
        { c: knee, dir: dLo, ru: r * 0.92, rv: r * 1.02, sk: S2(ub, lb, 0.5) },
        { c: fet, dir: dLo, ru: r * 0.62, rv: r * 0.7, sk: S1(lb) },
      ], 6, Math.PI / 6, () => legReg, null, null);
      loft(g, [
        { c: fet.clone().addScaledVector(dLo, -0.005), dir: DOWN, ru: r * 0.66, rv: r * 0.72, sk: S1(lb) },
        { c: hoofTop, dir: DOWN, ru: r * 0.82, rv: r * 0.92, sk: S1(lb) },
        { c: ground, dir: DOWN, ru: r * 0.95, rv: r * 1.1, sk: S1(lb) },
      ], 6, Math.PI / 6, (i) => (i === 0 ? legReg : REG.hoof), null, 0.001, REG.hoof);
    }
  }
  // ── tail ──
  const td = rig.tailDir;
  const tp = rig.tailPiv;
  if (sp.snout) {
    // curly pig tail: a few short segments spiralling
    const pts: V3[] = [tp.clone()];
    let d = td.clone();
    for (let i = 0; i < 4; i++) {
      d = d.clone().applyAxisAngle(V(0, 0, 1), 1.1).applyAxisAngle(V(1, 0, 0), -0.5).normalize();
      pts.push(pts[i].clone().addScaledVector(d, sp.tail / 4));
    }
    const rings: RingSpec[] = pts.map((c, i) => ({ c, dir: (pts[Math.min(i + 1, pts.length - 1)].clone().sub(pts[Math.max(0, i - 1)])).normalize(), ru: 0.022 * (1 - i * 0.15), rv: 0.022 * (1 - i * 0.15), sk: S1(QB.tail) }));
    loft(g, rings, 4, 0, () => REG.hide, null, 0.01);
  } else {
    const long = sp.mane;
    const n = 3;
    const rings: RingSpec[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const r0 = long ? 0.05 + t * 0.05 : 0.03 * (1 - t * 0.5) * (sp.H / 1.4);
      const tuft = !long && i === n;
      rings.push({ c: tp.clone().addScaledVector(td, sp.tail * t * (tuft ? 0.88 : 1)), dir: td, ru: tuft ? r0 * 2.2 : r0, rv: tuft ? r0 * 2.2 : r0 * (long ? 0.7 : 1), sk: i === 0 ? S2(QB.pelvis, QB.tail, 0.3) : S1(QB.tail) });
    }
    if (!long && sp.tail > 0.4) {
      // the tuft
      const c = tp.clone().addScaledVector(td, sp.tail * 1.02);
      rings.push({ c, dir: td, ru: 0.045 * (sp.H / 1.4), rv: 0.045 * (sp.H / 1.4), sk: S1(QB.tail) });
    }
    loft(g, rings, long ? 5 : 4, 0, (i) => (long || i >= n - 1 ? REG.mane : REG.hide), null, long ? 0.12 : 0.04, REG.mane);
  }
  return g.geometry();
}

function horns(g: GB, rig: Rig, hup: V3): void {
  const sp = rig.sp;
  if (!sp.horns) return;
  const hdv = rig.headDir;
  const hw = sp.headW;
  const base = rig.headPiv.clone().addScaledVector(hdv, sp.head * 0.12).addScaledVector(hup, hw * 1.0);
  const sk = S1(QB.head);
  const tube = (pts: V3[], r0: number, r1: number, n = 4) => {
    const rings: RingSpec[] = pts.map((c, i) => {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      return { c, dir: b.clone().sub(a).normalize(), ru: r0 + (r1 - r0) * (i / (pts.length - 1)), rv: r0 + (r1 - r0) * (i / (pts.length - 1)), sk };
    });
    loft(g, rings, n, 0, () => REG.horn, null, Math.max(0.01, r1 * 2), REG.horn);
  };
  for (const s of [1, -1]) {
    const o = base.clone().add(V(s * hw * 0.7, 0, 0));
    const out = V(s, 0, 0);
    if (sp.horns === 1) {
      tube([o, o.clone().addScaledVector(out, 0.1).addScaledVector(hup, 0.03), o.clone().addScaledVector(out, 0.16).addScaledVector(hup, 0.1).addScaledVector(hdv, 0.03)], 0.035, 0.008);
    } else if (sp.horns === 2) {
      const a = o.clone().addScaledVector(out, 0.22).addScaledVector(hup, -0.04);
      const b = a.clone().addScaledVector(out, 0.2).addScaledVector(hup, 0.08).addScaledVector(hdv, -0.05);
      const c = b.clone().addScaledVector(out, 0.06).addScaledVector(hup, 0.2).addScaledVector(hdv, 0.06);
      tube([o.clone().addScaledVector(out, -0.04), a, b, c], 0.075, 0.012, 5);
    } else if (sp.horns === 3) {
      // antlers: main beam up and back, two tines forward
      const a = o.clone().addScaledVector(hup, 0.14).addScaledVector(out, 0.07).addScaledVector(hdv, -0.04);
      const b = a.clone().addScaledVector(hup, 0.16).addScaledVector(out, 0.1).addScaledVector(hdv, -0.08);
      const c = b.clone().addScaledVector(hup, 0.14).addScaledVector(out, 0.02).addScaledVector(hdv, 0.02);
      tube([o, a, b, c], 0.022, 0.008, 3);
      tube([a, a.clone().addScaledVector(hdv, 0.13).addScaledVector(hup, 0.06)], 0.014, 0.006, 3);
      tube([b, b.clone().addScaledVector(hdv, 0.12).addScaledVector(hup, 0.08).addScaledVector(out, 0.03)], 0.013, 0.005, 3);
    } else if (sp.horns === 4) {
      const a = o.clone().addScaledVector(hup, 0.17).addScaledVector(hdv, -0.1).addScaledVector(out, 0.03);
      const b = a.clone().addScaledVector(hup, 0.17).addScaledVector(hdv, -0.06).addScaledVector(out, 0.04);
      const c = b.clone().addScaledVector(hup, 0.12).addScaledVector(hdv, 0.05).addScaledVector(out, -0.02);
      tube([o, a, b, c], 0.024, 0.006, 4);
    } else if (sp.horns === 5) {
      // ram curl around the ear
      const pts: V3[] = [];
      for (let i = 0; i <= 5; i++) {
        const a = (i / 5) * Math.PI * 1.4;
        pts.push(o.clone().addScaledVector(out, 0.03 + 0.06 * (i / 5)).addScaledVector(hup, Math.sin(a) * 0.09).addScaledVector(hdv, -Math.cos(a) * 0.08 + 0.08));
      }
      tube(pts, 0.035, 0.012, 4);
    }
  }
}

/** Far LOD (~130 triangles): boxes per bone, the same skinning. */
export function animalLodGeometry(rig: Rig): THREE.BufferGeometry {
  const sp = rig.sp;
  const g = new GB();
  const box = (a: V3, b: V3, ru: number, rv: number, sa: Sk, sb: Sk, reg: number) => {
    const d = b.clone().sub(a).normalize();
    loft(g, [
      { c: a, dir: d, ru, rv, sk: sa },
      { c: b, dir: d, ru, rv, sk: sb },
    ], 4, Math.PI / 4, () => reg, 0.0001, 0.0001, reg);
  };
  const hd = sp.depth / 2, yc = rig.belly + hd;
  const k = Math.SQRT2;
  const torsoReg = sp.wool ? REG.wool : REG.hide;
  box(V(0, yc, rig.zR - sp.depth * 0.3), V(0, yc, -0.05), sp.W * k * 0.95, hd * k * 0.95, S1(QB.pelvis), S2(QB.pelvis, QB.spine, 0.5), torsoReg);
  box(V(0, yc, -0.05), V(0, yc, rig.zF + sp.depth * 0.25), sp.W * k * 0.95, hd * k * 0.97, S2(QB.spine, QB.chest, 0.5), S1(QB.chest), torsoReg);
  box(rig.neckBase.clone(), rig.headPiv.clone(), sp.headW * 1.6, sp.depth * 0.25, S2(QB.chest, QB.neck, 0.4), S1(QB.neck), REG.hide);
  box(rig.headPiv.clone(), rig.muzzle.clone(), sp.headW * 1.2, sp.headW * 1.25, S1(QB.head), S1(QB.head), REG.hide);
  for (const s of [1, -1]) {
    for (const front of [true, false]) {
      const x = s * rig.legX;
      const zL = front ? rig.zF : rig.zR;
      const ub = front ? (s > 0 ? QB.uFL : QB.uFR) : s > 0 ? QB.uRL : QB.uRR;
      const kneeY = front ? rig.kneeF : rig.kneeR;
      box(V(x, rig.legY, zL), V(x, kneeY, zL), sp.legR * 1.6, sp.legR * 1.7, S1(ub), S2(ub, ub + 1, 0.5), REG.hide);
      box(V(x, kneeY, zL), V(x, 0, zL + 0.02), sp.legR * 1.1, sp.legR * 1.2, S2(ub, ub + 1, 0.5), S1(ub + 1), REG.hoof);
    }
  }
  return g.geometry();
}

/**
 * Chicken (rigid, ~140 triangles): parts in aSkin.x (0 body · 1 head · 2 wing L · 3 wing R · 4 leg L · 5 leg R),
 * aSkin.w = region (0 feathers · 1 wing · 2 legs / beak · 5 beak · 6 comb (patch colour) · 4 eye). Origin on the
 * ground under the body, nose +Z. The vertex shader pecks, bobs, flaps and walks it (material.ts CHICKEN).
 */
export function chickenGeometry(): THREE.BufferGeometry {
  const g = new GB();
  const P = (p: number): Sk => [p, p, 1];
  const body: RingSpec[] = [
    { c: V(0, 0.3, -0.17), dir: Z, ru: 0.05, rv: 0.06, sk: P(0) },
    { c: V(0, 0.27, -0.08), dir: Z, ru: 0.11, rv: 0.1, sk: P(0) },
    { c: V(0, 0.25, 0.04), dir: Z, ru: 0.12, rv: 0.11, sk: P(0) },
    { c: V(0, 0.29, 0.12), dir: Z, ru: 0.08, rv: 0.08, sk: P(0) },
  ];
  loft(g, body, 6, Math.PI / 6, () => 0, 0.02, 0.03);
  // tail fan
  g.two(V(0, 0.3, -0.15), V(0.04, 0.42, -0.24), V(-0.04, 0.42, -0.24), P(0), 0, 0, V(0, 0, -1));
  // neck + head
  const head: RingSpec[] = [
    { c: V(0, 0.32, 0.12), dir: V(0, 0.8, 0.6).normalize(), ru: 0.045, rv: 0.05, sk: P(1) },
    { c: V(0, 0.42, 0.17), dir: V(0, 0.6, 0.8).normalize(), ru: 0.04, rv: 0.045, sk: P(1) },
    { c: V(0, 0.45, 0.21), dir: Z, ru: 0.03, rv: 0.035, sk: P(1) },
  ];
  loft(g, head, 5, 0, () => 0, null, 0.02);
  // beak
  loft(g, [{ c: V(0, 0.445, 0.235), dir: Z, ru: 0.014, rv: 0.012, sk: P(1) }], 3, 0, () => 5, null, 0.035, 5);
  // comb + wattle
  g.two(V(0, 0.48, 0.17), V(0, 0.48, 0.23), V(0, 0.52, 0.2), P(1), 6, 6, V(1, 0, 0));
  g.two(V(0, 0.48, 0.17), V(0, 0.51, 0.19), V(0, 0.47, 0.205), P(1), 6, 6, V(1, 0, 0));
  g.two(V(0, 0.43, 0.22), V(0, 0.41, 0.23), V(0, 0.38, 0.215), P(1), 6, 6, V(1, 0, 0));
  // eyes
  for (const s of [1, -1]) {
    const c = V(s * 0.031, 0.455, 0.215);
    g.tri(c.clone().add(V(0, 0.008, 0)), c.clone().add(V(0, -0.008, 0.006)), c.clone().add(V(0, -0.008, -0.006)), P(1), P(1), P(1), 4, V(0, 0.455, 0.215));
  }
  // wings (flat-ish, folded along the body; flapped about z by the shader)
  for (const s of [1, -1]) {
    const p = s > 0 ? 2 : 3;
    const a = V(s * 0.1, 0.31, 0.08), b = V(s * 0.12, 0.3, -0.12), c = V(s * 0.13, 0.22, -0.02), d = V(s * 0.12, 0.2, 0.06);
    g.two(a, b, c, P(p), 1, 1, V(s, 0, 0));
    g.two(a, c, d, P(p), 1, 1, V(s, 0, 0));
  }
  // legs
  for (const s of [1, -1]) {
    const p = s > 0 ? 4 : 5;
    const top = V(s * 0.045, 0.17, 0.0);
    const ft = V(s * 0.045, 0.0, 0.01);
    loft(g, [
      { c: top, dir: DOWN, ru: 0.012, rv: 0.012, sk: P(p) },
      { c: ft, dir: DOWN, ru: 0.01, rv: 0.01, sk: P(p) },
    ], 3, 0, () => 2, null, null);
    // toes
    g.two(ft, ft.clone().add(V(0.03, 0, 0.06)), ft.clone().add(V(-0.03, 0, 0.06)), P(p), 2, 2, V(0, 1, 0));
  }
  return g.geometry();
}
