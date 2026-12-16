import * as THREE from 'three';
import { ROOTGATE, type TitanLandmark } from '../../terrain/titans/landmarks';
import { Geo, KIND_BARK, KIND_LEAF, KIND_PLAIN, lin } from '../../terrain/titans/mesh';
import { deckGeo, deckPath, deckTrimesh, type DeckOpts } from './deck';
import type { ColSpec, PartSpec, V3 } from './lmModel';

/**
 * B16-b · The Root Gate (landmark frame: origin = the road's centre under the apex, world axes; f = along the road,
 * r = across it): one root of a titan that once stood here arcs 150–185 m out of the forest floor and back in, its feet
 * 300 m apart, the road running under its crown. Gnarled bark with moss on top, two thinner roots braided round it,
 * vines hanging into the gap, glowing fungus shelves on its flanks (lit at night), and the root surfacing again as
 * humps on both sides further out. Parts: archA / archB (the two halves: they break apart at the apex), humps, road.
 */

export const GATE_ROAD: DeckOpts = { width: 12, rail: 0, lamps: 0, skirt: 0.35, lift: 0.06 };

function mulberry(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cRoot = new THREE.Color(), cMoss = new THREE.Color(), cDeep = new THREE.Color();
const _t = new THREE.Vector3(), _n = new THREE.Vector3(), _b = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** The arch's centreline and radii (landmark frame), from one buried foot to the other. */
export function gateArch(L: TitanLandmark): { C: V3[]; R: number[] } {
  const G = ROOTGATE;
  const rnd = mulberry(L.seed ^ 0x7c1d);
  const half = G.span / 2;
  const A = L.apex;
  const ph = rnd() * 6.28;
  const N = 32;
  const C: V3[] = [];
  const R: number[] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const q = (t - 0.5) * (G.span + 80);
    const u = Math.abs(q) / half;
    let y = u < 1 ? A * Math.pow(1 - u * u, 0.8) : -(Math.abs(q) - half) * 1.25;
    y += 4 * Math.sin(t * 11 + ph);
    const s = 12 * Math.sin(t * Math.PI * 1.3 + ph);
    C.push([L.fx * s + L.rx * q, y, L.fz * s + L.rz * q]);
    let r = G.rApex + (G.rFoot - G.rApex) * Math.pow(1 - Math.sin(t * Math.PI), 0.8);
    r *= 1 + 0.35 * Math.exp(-(y * y) / (28 * 28)); // flaring into the soil
    R.push(r);
  }
  return { C, R };
}

export function* buildRootGate(L: TitanLandmark): Generator<void, PartSpec[], void> {
  const G = ROOTGATE;
  const rnd = mulberry(L.seed ^ 0x19e7);
  lin(0x5a3e2a, cRoot);
  lin(0x5f7a3e, cMoss);
  lin(0x4a3222, cDeep);
  const { C, R } = gateArch(L);
  const N = C.length - 1;
  const mid = N >> 1;
  const parts: PartSpec[] = [];
  const barkCol = (i: number, a: number, out: THREE.Color) => {
    out.copy(cRoot).lerp(cDeep, 0.3 + 0.3 * Math.sin(i * 0.8 + a * 2));
    const mk = Math.max(0, Math.cos(a - Math.PI / 2)) * 0.7;
    if (mk > 0) out.lerp(cMoss, mk);
  };
  for (const side of [0, 1]) {
    const g = new Geo();
    const i0 = side === 0 ? 0 : mid, i1 = side === 0 ? mid : N;
    const pts = C.slice(i0, i1 + 1);
    const rs = R.slice(i0, i1 + 1);
    g.tube(pts, 16, (i, a) => rs[i] * (1 + 0.07 * Math.sin(a * 7 + i * 1.3) + 0.04 * Math.sin(a * 13 - i)), barkCol, KIND_BARK, 8);
    // two thinner roots braided round it
    for (let b = 0; b < 2; b++) {
      const ph = b * Math.PI + rnd() * 0.8;
      const r2 = 5.5 + 2.5 * rnd();
      const spts: V3[] = [];
      for (let i = i0; i <= i1; i++) {
        const p = C[i];
        const q = C[Math.min(N, i + 1)], o = C[Math.max(0, i - 1)];
        _t.set(q[0] - o[0], q[1] - o[1], q[2] - o[2]).normalize();
        _n.crossVectors(_t, UP);
        if (_n.lengthSq() < 1e-6) _n.set(1, 0, 0);
        _n.normalize();
        _b.crossVectors(_n, _t).normalize();
        const phi = (i / N) * Math.PI * 2 * 2.3 + ph;
        const off = R[i] + r2 * 0.4;
        spts.push([p[0] + (_n.x * Math.cos(phi) + _b.x * Math.sin(phi)) * off, p[1] + (_n.y * Math.cos(phi) + _b.y * Math.sin(phi)) * off, p[2] + (_n.z * Math.cos(phi) + _b.z * Math.sin(phi)) * off]);
      }
      g.tube(spts, 8, () => r2, barkCol, KIND_BARK, 4);
    }
    // vines hanging into the gap, glowing fungus shelves on the flanks
    for (let k = 0; k < 9; k++) {
      const i = i0 + Math.floor(rnd() * (i1 - i0));
      const p = C[i];
      if (p[1] < 30) continue;
      const len = Math.min(p[1] - R[i] - 14, 12 + rnd() * 46);
      if (len < 6) continue;
      const yTop = p[1] - R[i] * 0.9;
      const ox = (rnd() - 0.5) * R[i], oz = (rnd() - 0.5) * R[i];
      g.box(p[0] + ox, yTop - len / 2, p[2] + oz, 0.8 + rnd() * 1.4, len / 2, 0.35, L.yaw + rnd() * 3, rnd() < 0.5 ? 0x4f8a3e : 0x3f6a32, KIND_LEAF, 0, true);
    }
    for (let k = 0; k < 7; k++) {
      const i = i0 + Math.floor(rnd() * (i1 - i0));
      const p = C[i];
      if (p[1] < 8) continue;
      const sd = rnd() < 0.5 ? -1 : 1;
      const r = R[i] * 0.96;
      g.box(p[0] + L.fx * sd * r, p[1] + (rnd() - 0.3) * r * 0.6, p[2] + L.fz * sd * r, 2 + rnd() * 2.5, 0.45, 1.6 + rnd(), L.yaw, rnd() < 0.5 ? 0x9ff0d8 : 0xd8b0ff, KIND_PLAIN, 1);
    }
    const cols: ColSpec[] = [];
    for (let i = i0; i < i1; i += 2) {
      const a = C[i], b = C[Math.min(i1, i + 2)];
      if (a[1] < -24 && b[1] < -24) continue;
      cols.push({ t: 'cap', a, b, r: Math.min(R[i], R[Math.min(i1, i + 2)]) * 0.95 });
    }
    parts.push({ name: side === 0 ? 'archA' : 'archB', geo: g, cols, tag: 'wood' });
    yield;
  }
  // the root surfacing again as humps further out on both sides
  {
    const g = new Geo();
    const cols: ColSpec[] = [];
    const half = G.span / 2;
    for (const sd of [-1, 1]) {
      const so = (rnd() - 0.5) * 80;
      const q0 = sd * (half + 60), q1 = sd * (half + 290);
      const pts: V3[] = [];
      for (let k = 0; k <= 10; k++) {
        const t = k / 10;
        const q = q0 + (q1 - q0) * t;
        const y = -16 + 30 * Math.sin(t * Math.PI);
        const s = so * t + 8 * Math.sin(t * 7);
        pts.push([L.fx * s + L.rx * q, y, L.fz * s + L.rz * q]);
      }
      const r0 = 12 + 4 * rnd();
      g.tube(pts, 12, (k) => r0 * (1 - 0.25 * (k / 10)), barkCol, KIND_BARK, 6);
      cols.push({ t: 'cap', a: pts[1], b: pts[5], r: r0 * 0.95 });
      cols.push({ t: 'cap', a: pts[5], b: pts[9], r: r0 * 0.8 });
    }
    parts.push({ name: 'humps', geo: g, cols, tag: 'wood' });
  }
  // the road under the arch, between the two R01 spurs
  {
    const n = Math.max(2, Math.ceil((2 * G.road) / 6));
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const s = -G.road + (2 * G.road * i) / n;
      pts.push(L.fx * s, 0, L.fz * s);
    }
    const D = deckPath(pts);
    const g = deckGeo(D, 0, D.n - 1, GATE_ROAD);
    const tm = deckTrimesh(D, 0, D.n - 1, GATE_ROAD);
    parts.push({ name: 'road', geo: g, cols: [{ t: 'tri', verts: tm.verts, idx: tm.idx }], tag: 'road' });
  }
  return parts;
}
