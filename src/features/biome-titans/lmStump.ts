import * as THREE from 'three';
import { STUMP, type TitanLandmark } from '../../terrain/titans/landmarks';
import { Geo, KIND_BARK, KIND_PLAIN, lin } from '../../terrain/titans/mesh';
import { deckGeo, deckPath, deckTrimesh, type DeckOpts } from './deck';
import type { ColSpec, PartSpec, V3 } from './lmModel';

/**
 * B16-b · The hollow stump arena (landmark frame: origin = the arena's centre on its floor, world axes; f = out of the
 * entrance). The stump of a long-dead titan, 400 m across inside: 28 wall sections (each its own part: they can be
 * blown down) with bark outside, rotten heartwood inside and a broken, splintered top 45–150 m up (splinters to ~240 m),
 * buttress lobes at its foot; a tunnel cut through the wall at ground level (the entrance road runs in from the R01
 * spur); a wall-ride bowl (a 26 m quarter-pipe) all round the inside, easing out at the entrance; four bark-slab
 * kickers on the floor; roots arching out into the forest. The floor is the terrain (flattened by the def), its glowing
 * mushroom ring the def's scatter.
 */

export const STUMP_ROAD: DeckOpts = { width: 12, rail: 0, lamps: 10, skirt: 0.3, lift: 0.06 };
export const STUMP_SECTIONS = 28;

function mulberry(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sstep = (a: number, b: number, v: number) => {
  let t = (v - a) / (b - a);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

/** Wall shape around the stump (θ from +f toward +r). */
export interface StumpShape {
  top(th: number): number;
  outer(th: number, y: number): number;
  /** Door half angle at the inner radius (rad). */
  door: number;
}

export function stumpShape(L: TitanLandmark): StumpShape {
  const rnd = mulberry(L.seed ^ 0x51a3);
  const p1 = rnd() * 6.28, p2 = rnd() * 6.28, p3 = rnd() * 6.28;
  const spikes: { th: number; h: number; w: number }[] = [];
  for (let i = 0; i < 7; i++) spikes.push({ th: rnd() * Math.PI * 2, h: 40 + 60 * rnd(), w: 0.03 + 0.05 * rnd() });
  const lobes: number[] = [];
  for (let i = 0; i < 7; i++) lobes.push((i / 7) * Math.PI * 2 + 0.4 * Math.sin(L.seed * 0.001 + i * 2.1));
  const T = STUMP;
  const door = Math.asin(T.doorW / 2 / T.ri) + 0.02;
  const wrap = (d: number) => d - Math.round(d / (Math.PI * 2)) * Math.PI * 2;
  return {
    door,
    top(th: number) {
      let h = L.hw * (0.62 + 0.18 * Math.sin(3 * th + p1) + 0.12 * Math.sin(7 * th + p2) + 0.08 * Math.sin(13 * th + p3));
      for (const s of spikes) {
        const d = Math.abs(wrap(th - s.th));
        if (d < s.w) h += s.h * (1 - d / s.w);
      }
      // the lintel over the entrance stays solid
      if (Math.abs(wrap(th)) < door * 2.2) h = Math.max(h, T.doorH + 22);
      return Math.max(T.hMin * 0.8, h);
    },
    outer(th: number, y: number) {
      let lobe = 0;
      for (const a of lobes) {
        const d = wrap(th - a);
        lobe = Math.max(lobe, Math.exp(-(d * d) / 0.02));
      }
      const base = L.ro * (1 + 0.1 * lobe);
      const k = 1 - 0.5 * sstep(0, Math.max(40, L.hw), y) - 0.06 * lobe * sstep(0, 60, y);
      return T.ri + (base - T.ri) * k;
    },
  };
}

const _c = new THREE.Color();
const cBarkA = new THREE.Color(), cBarkB = new THREE.Color(), cMoss = new THREE.Color();
const cHeartA = new THREE.Color(), cHeartB = new THREE.Color(), cTop = new THREE.Color(), cBowl = new THREE.Color(), cSkid = new THREE.Color();

export function* buildStump(L: TitanLandmark): Generator<void, PartSpec[], void> {
  const T = STUMP;
  const ri = T.ri;
  const N = STUMP_SECTIONS;
  const W = stumpShape(L);
  const dir = (th: number): [number, number] => [L.fx * Math.cos(th) + L.rx * Math.sin(th), L.fz * Math.cos(th) + L.rz * Math.sin(th)];
  lin(0x6a4a32, cBarkA);
  lin(0x4a3222, cBarkB);
  lin(0x5f7a3e, cMoss);
  lin(0x7a5636, cHeartA);
  lin(0x553a24, cHeartB);
  lin(0xb08a5e, cTop);
  lin(0xa0805a, cBowl);
  lin(0x3a2e26, cSkid);
  const parts: PartSpec[] = [];
  const dTh = (Math.PI * 2) / N;
  const COLS = 4;
  const ROWS = 6;
  for (let c = 0; c < N; c++) {
    const g = new Geo();
    const th0 = -dTh / 2 + c * dTh;
    const isDoor = c === 0;
    const y0 = isDoor ? T.doorH : 0;
    const yOut0 = isDoor ? T.doorH : -6;
    const ths: number[] = [];
    const tops: number[] = [];
    for (let j = 0; j <= COLS; j++) {
      const th = th0 + (dTh * j) / COLS;
      ths.push(th);
      tops.push(W.top(th));
    }
    // inner face (rotten heartwood, growth layers), normal toward the centre
    let base = g.count;
    for (let j = 0; j <= COLS; j++) {
      const [dx, dz] = dir(ths[j]);
      const yTop = tops[j] * 0.97;
      for (let r = 0; r <= ROWS; r++) {
        const y = y0 + ((yTop - y0) * r) / ROWS;
        _c.copy(cHeartA).lerp(cHeartB, 0.5 + 0.5 * Math.sin(y * 0.21 + ths[j] * 3));
        g.vert(dx * ri, y, dz * ri, -dx, 0, -dz, _c, 0, KIND_BARK, ths[j] * 40, y / 40);
      }
    }
    for (let j = 0; j < COLS; j++)
      for (let r = 0; r < ROWS; r++) {
        const a = base + j * (ROWS + 1) + r, b = a + ROWS + 1;
        g.quad(a, a + 1, b + 1, b);
      }
    // outer face (bark with moss toward the foot), the flare and buttress lobes
    base = g.count;
    for (let j = 0; j <= COLS; j++) {
      const [dx, dz] = dir(ths[j]);
      for (let r = 0; r <= ROWS; r++) {
        const y = yOut0 + ((tops[j] - yOut0) * r) / ROWS;
        const ro = W.outer(ths[j], Math.max(0, y));
        const ro2 = W.outer(ths[j], Math.max(0, y) + 4);
        const slope = (ro - ro2) / 4;
        const nl = Math.sqrt(1 + slope * slope);
        _c.copy(cBarkA).lerp(cBarkB, 0.5 + 0.5 * Math.sin(y * 0.05 + ths[j] * 9));
        if (y < 30) _c.lerp(cMoss, 0.7 * (1 - Math.max(0, y) / 30));
        g.vert(dx * ro, y, dz * ro, dx / nl, slope / nl, dz / nl, _c, 0, KIND_BARK, ths[j] * 60, y / 40);
      }
    }
    for (let j = 0; j < COLS; j++)
      for (let r = 0; r < ROWS; r++) {
        const a = base + j * (ROWS + 1) + r, b = a + ROWS + 1;
        g.quad(a, b, b + 1, a + 1);
      }
    // the broken top: inner rim → a splintered ridge → outer rim
    base = g.count;
    for (let j = 0; j <= COLS; j++) {
      const [dx, dz] = dir(ths[j]);
      const ro = W.outer(ths[j], tops[j]);
      const mid = (ri + ro) / 2;
      const ridge = tops[j] + 3 + 6 * Math.abs(Math.sin(ths[j] * 37 + L.seed));
      g.vert(dx * ri, tops[j] * 0.97, dz * ri, 0, 1, 0, cTop, 0, KIND_PLAIN);
      g.vert(dx * mid, ridge, dz * mid, 0, 1, 0, cTop, 0, KIND_PLAIN);
      g.vert(dx * ro, tops[j], dz * ro, 0, 1, 0, cTop, 0, KIND_PLAIN);
    }
    for (let j = 0; j < COLS; j++) {
      const a = base + j * 3, b = a + 3;
      g.quad(a, a + 1, b + 1, b);
      g.quad(a + 1, a + 2, b + 2, b + 1);
    }
    // end faces (radial): the door's jambs and the breaks between sections
    for (const j of [0, COLS]) {
      const [dx, dz] = dir(ths[j]);
      // normal: along the tangent, out of the section (−tangent at its start, +tangent at its end)
      const sgn = j === 0 ? -1 : 1;
      const tx = (L.fx * -Math.sin(ths[j]) + L.rx * Math.cos(ths[j])) * sgn, tz = (L.fz * -Math.sin(ths[j]) + L.rz * Math.cos(ths[j])) * sgn;
      const roB = W.outer(ths[j], Math.max(0, y0)), roT = W.outer(ths[j], tops[j]);
      const p0 = g.vert(dx * ri, y0, dz * ri, tx, 0, tz, cHeartB, 0, KIND_PLAIN);
      const p1 = g.vert(dx * ri, tops[j] * 0.97, dz * ri, tx, 0, tz, cHeartB, 0, KIND_PLAIN);
      const p2 = g.vert(dx * roT, tops[j], dz * roT, tx, 0, tz, cHeartA, 0, KIND_PLAIN);
      const p3 = g.vert(dx * roB, yOut0, dz * roB, tx, 0, tz, cHeartA, 0, KIND_PLAIN);
      if (sgn > 0) g.quad(p0, p1, p2, p3);
      else g.quad(p0, p3, p2, p1);
    }
    // the door's lintel underside
    if (isDoor) {
      const b2 = g.count;
      for (let j = 0; j <= COLS; j++) {
        const [dx, dz] = dir(ths[j]);
        const ro = W.outer(ths[j], T.doorH);
        g.vert(dx * ri, T.doorH, dz * ri, 0, -1, 0, cHeartB, 0, KIND_PLAIN);
        g.vert(dx * ro, T.doorH, dz * ro, 0, -1, 0, cHeartB, 0, KIND_PLAIN);
      }
      for (let j = 0; j < COLS; j++) {
        const a = b2 + j * 2;
        g.quad(a, a + 2, a + 3, a + 1);
      }
    }
    // collider: the section's hull (inner chord, outer flare, up to its highest point)
    const cols: ColSpec[] = [];
    const hi = Math.max(...tops);
    const pts: number[] = [];
    for (const j of [0, COLS >> 1, COLS]) {
      const [dx, dz] = dir(ths[j]);
      const roB = W.outer(ths[j], Math.max(0, y0)), roT = W.outer(ths[j], hi);
      pts.push(dx * ri, y0 - (isDoor ? 0 : 2), dz * ri, dx * ri, hi, dz * ri, dx * roB, y0 - (isDoor ? 0 : 6), dz * roB, dx * roT, hi, dz * roT);
    }
    cols.push({ t: 'hull', pts: new Float32Array(pts) });
    parts.push({ name: `wall${c}`, geo: g, cols, tag: 'wood' });
    if (c % 4 === 3) yield;
  }

  // the wall-ride bowl: a quarter-pipe all round the inside, easing out at the entrance
  {
    const g = new Geo();
    const B = T.bowl;
    const steps = 84;
    const prof = 8;
    const a0 = W.door + 0.02, a1 = Math.PI * 2 - W.door - 0.02;
    const verts: number[] = [];
    const idx: number[] = [];
    const base = g.count;
    for (let i = 0; i <= steps; i++) {
      const th = a0 + ((a1 - a0) * i) / steps;
      const k = sstep(0, 0.22, th - a0) * sstep(0, 0.22, a1 - th);
      const [dx, dz] = dir(th);
      const skid = Math.max(0, Math.sin(th * 23 + 1.3) * Math.sin(th * 7.1)) > 0.55 ? 1 : 0;
      for (let p = 0; p <= prof; p++) {
        const t = (p / prof) * (Math.PI / 2);
        const r = ri - B * k + B * k * Math.sin(t);
        const y = B * k * (1 - Math.cos(t)) + 0.04;
        const nr = -Math.sin(t), ny = Math.cos(t);
        _c.copy(cBowl).multiplyScalar(0.9 + 0.1 * Math.sin(th * 51));
        if (skid && p > 1 && p < prof - 1) _c.lerp(cSkid, 0.55);
        g.vert(dx * r, y, dz * r, dx * nr, ny, dz * nr, _c, 0, KIND_PLAIN);
        verts.push(dx * r, y, dz * r);
      }
    }
    const row = prof + 1;
    for (let i = 0; i < steps; i++)
      for (let p = 0; p < prof; p++) {
        const a = i * row + p, b = a + row;
        g.quad(base + a, base + a + 1, base + b + 1, base + b);
        idx.push(a, a + 1, b + 1, a, b + 1, b);
      }
    parts.push({ name: 'bowl', geo: g, cols: [{ t: 'tri', verts: new Float32Array(verts), idx: new Uint32Array(idx) }], tag: 'road' });
  }
  yield;

  // kickers: bark slabs on the floor, rising along the way round (counter-clockwise = growing θ)
  {
    const g = new Geo();
    const cols: ColSpec[] = [];
    const K = [1.15, 2.45, 3.75, 5.1];
    for (let i = 0; i < K.length; i++) {
      const th = K[i];
      const R = 92 + 14 * (i % 2);
      const [dx, dz] = dir(th);
      const tx = L.fx * -Math.sin(th) + L.rx * Math.cos(th), tz = L.fz * -Math.sin(th) + L.rz * Math.cos(th);
      const len = 34, wid = 16, h = 6.5 + (i % 2) * 2;
      const cx = dx * R, cz = dz * R;
      const lo = [cx - tx * len / 2, cz - tz * len / 2], hiP = [cx + tx * len / 2, cz + tz * len / 2];
      const sx = dx * wid / 2, sz = dz * wid / 2;
      const v: V3[] = [
        [lo[0] - sx, 0.05, lo[1] - sz], [lo[0] + sx, 0.05, lo[1] + sz], [hiP[0] + sx, 0.05, hiP[1] + sz], [hiP[0] - sx, 0.05, hiP[1] - sz],
        [hiP[0] + sx, h, hiP[1] + sz], [hiP[0] - sx, h, hiP[1] - sz],
      ];
      const sl = Math.sqrt(len * len + h * h);
      const nx = -tx * (h / sl), ny = len / sl, nz = -tz * (h / sl);
      lin(0x6a4a32, _c);
      const id = (p: V3, n: V3, kind = KIND_BARK) => g.vert(p[0], p[1], p[2], n[0], n[1], n[2], _c, 0, kind, (p[0] * tz - p[2] * tx) * 0.2, (p[0] * tx + p[2] * tz) / 40);
      // slope
      { const a = id(v[0], [nx, ny, nz]), b = id(v[1], [nx, ny, nz]), cc = id(v[4], [nx, ny, nz]), d = id(v[5], [nx, ny, nz]); g.quad(a, b, cc, d); }
      // back (the drop)
      { const a = id(v[3], [tx, 0, tz]), b = id(v[2], [tx, 0, tz]), cc = id(v[4], [tx, 0, tz]), d = id(v[5], [tx, 0, tz]); g.quad(a, d, cc, b); }
      // sides
      { const a = id(v[1], [dx, 0, dz]), b = id(v[2], [dx, 0, dz]), cc = id(v[4], [dx, 0, dz]); g.tri(a, b, cc); }
      { const a = id(v[0], [-dx, 0, -dz]), b = id(v[3], [-dx, 0, -dz]), cc = id(v[5], [-dx, 0, -dz]); g.tri(a, cc, b); }
      const hp: number[] = [];
      for (const p of v) hp.push(p[0], p[1] - (p[1] < 1 ? 0.5 : 0), p[2]);
      cols.push({ t: 'hull', pts: new Float32Array(hp) });
    }
    parts.push({ name: 'kickers', geo: g, cols, tag: 'wood' });
  }

  // roots arching out of the foot into the forest (none across the entrance road)
  {
    const g = new Geo();
    const cols: ColSpec[] = [];
    const rnd = mulberry(L.seed ^ 0x2be1);
    const nr = 8;
    for (let i = 0; i < nr; i++) {
      const th = 0.55 + ((Math.PI * 2 - 1.1) * (i + 0.5)) / nr + (rnd() - 0.5) * 0.25;
      const [dx, dz] = dir(th);
      const ro = W.outer(th, 0);
      const ya = 25 + 40 * rnd();
      const reach = ro + 80 + 100 * rnd();
      const r0 = 15 + 6 * rnd();
      const c0: V3 = [dx * ro * 0.9, ya, dz * ro * 0.9];
      const c1: V3 = [dx * (ro + 0.25 * (reach - ro)), ya * 1.02, dz * (ro + 0.25 * (reach - ro))];
      const c2: V3 = [dx * reach * 0.95, ya * 0.5, dz * reach * 0.95];
      const c3: V3 = [dx * reach, -10, dz * reach];
      const pts: V3[] = [];
      for (let k = 0; k <= 12; k++) {
        const t = k / 12;
        const a = (1 - t) ** 3, b = 3 * t * (1 - t) ** 2, cc = 3 * t * t * (1 - t), d = t ** 3;
        pts.push([a * c0[0] + b * c1[0] + cc * c2[0] + d * c3[0], a * c0[1] + b * c1[1] + cc * c2[1] + d * c3[1], a * c0[2] + b * c1[2] + cc * c2[2] + d * c3[2]]);
      }
      g.tube(pts, 12, (k) => r0 * (1.3 - 0.7 * (k / 12)), (_k, a, out) => {
        out.copy(cBarkA);
        const mk = Math.max(0, Math.cos(a - Math.PI / 2)) * 0.6;
        if (mk > 0) out.lerp(cMoss, mk);
      }, KIND_BARK, 6);
      cols.push({ t: 'cap', a: pts[2], b: pts[7], r: r0 * 1.05 });
      cols.push({ t: 'cap', a: pts[7], b: pts[12], r: r0 * 0.8 });
    }
    parts.push({ name: 'roots', geo: g, cols, tag: 'wood' });
  }

  // the entrance road: from the R01 spur's end, through the tunnel, onto the arena floor
  {
    const s0 = L.ro + STUMP.keyhole - 30, s1 = ri - 34;
    const n = Math.max(2, Math.ceil((s0 - s1) / 6));
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const s = s0 + ((s1 - s0) * i) / n;
      pts.push(L.fx * s, 0, L.fz * s);
    }
    const D = deckPath(pts);
    const g = deckGeo(D, 0, D.n - 1, STUMP_ROAD);
    const tm = deckTrimesh(D, 0, D.n - 1, STUMP_ROAD);
    parts.push({ name: 'road', geo: g, cols: [{ t: 'tri', verts: tm.verts, idx: tm.idx }], tag: 'road' });
  }
  return parts;
}
