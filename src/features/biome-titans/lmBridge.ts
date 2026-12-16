import * as THREE from 'three';
import { CONFIG } from '../../config';
import { baseHeight } from '../../terrain/gen/height';
import { trunkRadius } from '../../terrain/titans/lattice';
import { BRIDGE, bridgeCrest, bridgeRadius, bridgeRootEnd, type TitanLandmark } from '../../terrain/titans/landmarks';
import { Geo, KIND_BARK, KIND_LEAF, rootGeo, trunkSegmentGeo } from '../../terrain/titans/mesh';
import { deckGeo, deckPath, deckTrimesh, type DeckOpts } from './deck';
import { fallMatrix } from './fall';
import { frustumHull, transformGeo, type ColSpec, type PartSpec, type V3 } from './lmModel';

/**
 * B16-b · The fallen titan bridge (landmark frame: origin = the gorge centre on the trunk line at the spine's height,
 * world axes; f = the trunk's axis base → crown, r = across). A broken segment of a fallen titan's trunk, posed with
 * the titans' `fallMatrix` (lying, θ = π/2) so its spine is the landmark's design line, spans the gorge buried in the
 * benches on both rims; a 12 m road with bark rails and lamps runs along the spine (rails keep you on it… mostly);
 * dead branch stubs stick out of its flanks, moss curtains hang under it into the gorge; the broken-off root end lies
 * beside the base-side approach with its root plate standing up. Parts: rimA / rimB + deckRimA / deckRimB (buried in
 * the benches: they stay), spanA / deckA (base side, s < 0) and spanB / deckB (crown side) over the gorge: the span
 * breaks at the gorge centre (destruction), rootEnd (static). Colliders: the lying trunk
 * as frustum hulls (the same 12-gon frusta as a standing titan, posed), the deck as a trimesh with its rails.
 */

export const BRIDGE_DECK: DeckOpts = { width: 12, rail: 1.1, lamps: 8, skirt: 2.4, lift: 0.3 };

function mulberry(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The span's pose: titan frame → landmark frame (a lying trunk whose crest at the gorge centre is the origin). */
export function bridgeSpanMatrix(L: TitanLandmark, out = new THREE.Matrix4()): THREE.Matrix4 {
  const yG = BRIDGE.uG * L.H;
  fallMatrix({ R0: L.R0 }, L.fx, L.fz, Math.PI / 2, out);
  const sBase = -yG - 0.75 * L.R0;
  return out.premultiply(new THREE.Matrix4().makeTranslation(L.fx * sBase, -bridgeRadius(L, 0) - 0.75 * L.R0, L.fz * sBase));
}

const _p = new THREE.Vector3();
function tp(m: THREE.Matrix4, x: number, y: number, z: number): V3 {
  _p.set(x, y, z).applyMatrix4(m);
  return [_p.x, _p.y, _p.z];
}

export function* buildBridge(L: TitanLandmark): Generator<void, PartSpec[], void> {
  const seed = L.seed;
  const H = L.H, R0 = L.R0;
  const k = H / 3000;
  const yG = BRIDGE.uG * H;
  const half = L.wg + BRIDGE.bury;
  const rG = bridgeRadius(L, 0);
  const M = bridgeSpanMatrix(L);
  const rnd = mulberry(seed ^ 0x2f6b1d);
  const parts: PartSpec[] = [];
  const yAx = -rG; // the lying axis (landmark frame)
  const P = (s: number, q: number, y: number): V3 => [L.fx * s + L.rx * q, y, L.fz * s + L.rz * q];

  // 1. the trunk: a rim piece buried in each bench + two span pieces over the gorge (they break at its centre)
  for (const side of [-1, 1]) {
    const ya = side < 0 ? yG - half : yG + L.wg, yb = side < 0 ? yG - L.wg : yG + half;
    const g = new Geo();
    trunkSegmentGeo(g, H, R0, ya, yb, 44, 8, seed + 3, [], true, true);
    transformGeo(g, M);
    const cols: ColSpec[] = [];
    for (let h = 0; h < 2; h++) {
      const y0 = ya + ((yb - ya) * h) / 2, y1 = ya + ((yb - ya) * (h + 1)) / 2;
      cols.push({ t: 'hull', pts: frustumHull(y0, y1, trunkRadius(R0, H, y0), trunkRadius(R0, H, y1), M) });
    }
    parts.push({ name: side < 0 ? 'rimA' : 'rimB', geo: g, cols, tag: 'wood' });
  }
  for (const side of [-1, 1]) {
    const ya = side < 0 ? yG - L.wg : yG, yb = side < 0 ? yG : yG + L.wg;
    const g = new Geo();
    trunkSegmentGeo(g, H, R0, ya, yb, 44, 10, seed, [], true, true);
    transformGeo(g, M);
    const cols: ColSpec[] = [];
    const nH = 3;
    for (let h = 0; h < nH; h++) {
      const y0 = ya + ((yb - ya) * h) / nH, y1 = ya + ((yb - ya) * (h + 1)) / nH;
      cols.push({ t: 'hull', pts: frustumHull(y0, y1, trunkRadius(R0, H, y0), trunkRadius(R0, H, y1), M) });
    }
    // dead branch stubs out of the flanks over the gorge (sideways to hanging), broken at the tip
    const nStub = 2 + Math.floor(rnd() * 2);
    for (let i = 0; i < nStub; i++) {
      const s = side * (35 + rnd() * Math.max(20, L.wg - 70));
      const rr = bridgeRadius(L, s);
      const sgn = rnd() < 0.5 ? -1 : 1;
      const al = sgn * (0.8 + rnd() * 1.4); // around-angle from straight up
      const al2 = al * 1.12;
      const lean = (rnd() - 0.5) * 0.5;
      let dx = L.rx * Math.sin(al2) + L.fx * lean, dy = Math.cos(al2), dz = L.rz * Math.sin(al2) + L.fz * lean;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx /= dl;
      dy /= dl;
      dz /= dl;
      const len = (60 + 120 * rnd()) * k;
      const rS = (9 + 8 * rnd()) * k;
      const b = P(s, Math.sin(al) * rr * 0.75, yAx + Math.cos(al) * rr * 0.75);
      const pts: V3[] = [];
      for (let j = 0; j <= 4; j++) {
        const t = j / 4;
        const droop = dy < 0.2 ? -len * 0.12 * t * t : 0;
        pts.push([b[0] + dx * len * t, b[1] + dy * len * t + droop, b[2] + dz * len * t]);
      }
      g.tube(pts, 9, (j) => rS * (1 - 0.55 * (j / 4)), (_j, a, out) => out.setHex(0x5a3e2a).lerp(new THREE.Color(0x4a3222), 0.5 + 0.5 * Math.sin(a * 3)), KIND_BARK, 4, true);
      cols.push({ t: 'cap', a: pts[1], b: pts[4], r: rS * 0.7 });
    }
    // moss curtains hanging under the span into the gorge
    for (let i = 0; i < 14; i++) {
      const s = side * (10 + rnd() * (L.wg - 30));
      const rr = bridgeRadius(L, s);
      const q = (rnd() - 0.5) * 1.3 * rr;
      const yTop = yAx - Math.sqrt(Math.max(0, rr * rr - q * q)) * 0.98;
      const len = 8 + rnd() * 34;
      const c = P(s, q, yTop - len / 2 + 0.5);
      g.box(c[0], c[1], c[2], 1 + rnd() * 2.5, len / 2, 0.25, L.yaw + (rnd() - 0.5) * 0.6, rnd() < 0.5 ? 0x4f6a35 : 0x5f7a3e, KIND_LEAF, 0, true);
    }
    parts.push({ name: side < 0 ? 'spanA' : 'spanB', geo: g, cols, tag: 'wood' });
    yield;
  }

  // 2. the deck along the spine: on the rims (it stays) and over the gorge (it rides the span pieces)
  const deckRuns: [string, number, number][] = [['deckRimA', -L.sD, -L.wg], ['deckA', -L.wg, 0], ['deckB', 0, L.wg], ['deckRimB', L.wg, L.sD]];
  for (const [name, sa, sb] of deckRuns) {
    const n = Math.max(2, Math.ceil((sb - sa) / 6));
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const s = sa + ((sb - sa) * i) / n;
      pts.push(L.fx * s, bridgeCrest(L, s) - L.y0, L.fz * s);
    }
    const D = deckPath(pts);
    const g = deckGeo(D, 0, D.n - 1, BRIDGE_DECK);
    const tm = deckTrimesh(D, 0, D.n - 1, BRIDGE_DECK);
    parts.push({ name, geo: g, cols: [{ t: 'tri', verts: tm.verts, idx: tm.idx }], tag: 'road' });
  }
  yield;

  // 3. the broken-off root end, its root plate standing up beside the base-side approach
  {
    const re = bridgeRootEnd(L);
    const bx = L.fx * re.s + L.rx * re.q, bz = L.fz * re.s + L.rz * re.q;
    const seedW = CONFIG.game.seed;
    let gB = 0, gK = 0;
    try {
      gB = baseHeight(L.ax + bx, L.az + bz, seedW) - L.y0;
      gK = baseHeight(L.ax + bx + re.dx * re.yBreak, L.az + bz + re.dz * re.yBreak, seedW) - L.y0;
    } catch {
      /* gen not ready: lie at the design level */
    }
    const hB = gB + 0.5 * R0;
    const hK = gK + 0.35 * trunkRadius(R0, H, re.yBreak);
    const tau = Math.atan2(hB - hK, re.yBreak);
    const Mr = new THREE.Matrix4();
    fallMatrix({ R0 }, re.dx, re.dz, Math.PI / 2 + tau, Mr);
    Mr.premultiply(new THREE.Matrix4().makeTranslation(bx, hB - 0.75 * R0 * Math.cos(tau), bz));
    const nr = 7;
    const az: number[] = [];
    for (let i = 0; i < nr; i++) az.push(L.yaw + (i / nr) * Math.PI * 2 + 0.35 * Math.sin(seed * 0.001 + i * 2.3));
    const g = new Geo();
    trunkSegmentGeo(g, H, R0, -0.03 * H, re.yBreak, 40, 12, seed + 7, az, false, true);
    // the root ball's face: a lumpy mass of soil and root stubs
    g.blob(0, -0.03 * H, 0, R0 * 1.35, R0 * 0.32, R0 * 1.35, 1, seed + 11, 0x6a5440, 0x4e3e2c, 0x3a2e22, 0.3);
    const cols: ColSpec[] = [];
    const ys = [-0.03 * H, 0.02 * H, 0.06 * H, re.yBreak];
    for (let h = 0; h + 1 < ys.length; h++) {
      const f0 = ys[h] < 0.03 * H ? 1.25 : 1, f1 = ys[h + 1] < 0.03 * H ? 1.25 : 1;
      cols.push({ t: 'hull', pts: frustumHull(ys[h], ys[h + 1], trunkRadius(R0, H, ys[h]) * f0, trunkRadius(R0, H, ys[h + 1]) * f1, Mr) });
    }
    for (let i = 0; i < nr; i++) {
      const root = { az: az[i], ya: (0.045 + 0.04 * rnd()) * H, reach: R0 * (1.7 + 0.6 * rnd()), r: (16 + 12 * rnd()) * k };
      rootGeo(g, H, R0, root, 12, 14);
      const dx = Math.sin(root.az), dz = Math.cos(root.az);
      const tr = trunkRadius(R0, H, root.ya);
      const mx = tr + 0.45 * (root.reach - tr);
      cols.push({ t: 'cap', a: tp(Mr, dx * tr, root.ya, dz * tr), b: tp(Mr, dx * mx, root.ya * 0.88, dz * mx), r: root.r * 1.3 });
      cols.push({ t: 'cap', a: tp(Mr, dx * mx, root.ya * 0.88, dz * mx), b: tp(Mr, dx * root.reach, 0, dz * root.reach), r: root.r * 1.05 });
    }
    transformGeo(g, Mr);
    parts.push({ name: 'rootEnd', geo: g, cols, tag: 'wood' });
  }
  return parts;
}

/** Where the deck starts on each rim (landmark frame + heading into the bridge): `titans go bridge`. */
export function bridgeEnd(L: TitanLandmark, side: -1 | 1): { s: number; y: number } {
  const s = side * (L.sD - 20);
  return { s, y: bridgeCrest(L, s) + BRIDGE_DECK.lift + 0.6 };
}
