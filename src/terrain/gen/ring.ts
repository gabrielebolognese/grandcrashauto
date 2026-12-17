import { BIOME_FLAGS, BIOMES, mixOn } from '../biomes/registry';
import { GROUND_STYLES } from '../biomes/types';
import { shadeAt } from './biome';
import { InfoGrid, newInfo, NO_PADS, sampleTerrain } from './height';
import { hash2, sstep } from './noise';

/**
 * W04 · Horizon ring (runs in a worker): one polar low-poly band around (cx, cz), from rIn (just inside the loaded
 * tiles, tucked under them) to rMid (today's mountain ring: `rings` geometric rings) and on to rOut = the horizon
 * distance (`outerRings` more). Heights from the natural terrain; colours from the same per-biome `shadeAt` as the
 * tiles (no seam where the tiles end) with the biome far colour fading in with distance; snow by the biome snow line
 * (shader). Seas are no longer skipped: sea cells are flattened 3 m below y = 0 (the squashed ocean stays in front
 * where it exists) and coloured with the biome water tint in the glossy ground style, so seas read from 10 km up;
 * lakes become flat glossy patches at their level. Back-to-front index order.
 */
export interface RingMesh {
  cx: number;
  cz: number;
  rIn: number;
  rMid: number;
  rOut: number;
  positions: Float32Array; // relative to (cx, cz)
  colors: Uint8Array; // sRGB
  /** aSnow: x = flatness, y = jitter (like the tiles). */
  snow: Uint8Array;
  /** W03 aStyle per vertex (style, weight, snow-line byte). */
  style: Uint8Array;
  index: Uint32Array;
  indexCount: number;
}

const INFO = newInfo();
/** Ring sea level: just below the ocean surface (the ocean draws over it wherever its grid reaches). */
const SEA_Y = -3;
const GLOSS = Math.max(0, GROUND_STYLES.indexOf('gloss'));
// default sea colours (sRGB): deep sea #146c94 · sea #2aa3c4
const SEA_DEEP = 0x146c94;
const SEA_MID = 0x2aa3c4;

export function buildRing(cx: number, cz: number, rIn: number, rMid: number, rOut: number, segments: number, rings: number, outerRings: number, seed: number): RingMesh {
  const outer = rOut > rMid * 1.03 ? Math.max(1, outerRings) : 0;
  const nR = rings + 1 + outer;
  const radii = new Float64Array(nR);
  for (let r = 0; r <= rings; r++) radii[r] = rIn * Math.pow(rMid / rIn, r / rings); // finer near the inner edge
  for (let k = 1; k <= outer; k++) radii[rings + k] = rMid * Math.pow(rOut / rMid, k / outer);
  const nV = segments * nR;
  const positions = new Float32Array(nV * 3);
  const colors = new Uint8Array(nV * 3);
  const snow = new Uint8Array(nV * 2);
  const style = new Uint8Array(nV * 3);
  const hs = new Float32Array(nV);
  const kind = new Uint8Array(nV); // 0 land · 1 sea · 2 lake
  const IG = InfoGrid.of(nV);
  const cosA = new Float64Array(segments);
  const sinA = new Float64Array(segments);
  for (let s = 0; s < segments; s++) {
    const a = (s / segments) * Math.PI * 2;
    cosA[s] = Math.cos(a);
    sinA[s] = Math.sin(a);
  }
  // ── pass 1: heights + per-vertex info ──
  for (let r = 0; r < nR; r++) {
    const rad = radii[r];
    // ASK-T1-mxr8yytm: no airport / landmark pads beyond 12 km (sub-sample there; every new airport cell placed itself
    // against the highway plan: most of a cold ring job)
    const noPads = rad > 12000;
    if (noPads) NO_PADS.n++;
    try {
      for (let s = 0; s < segments; s++) {
        const v = r * segments + s;
        const x = cosA[s] * rad;
        const z = sinA[s] * rad;
        let h = sampleTerrain(cx + x, cz + z, INFO, seed);
        if (INFO.flat < 0) h = 0;
        INFO.h = h;
        IG.save(v, INFO);
        let k = 0;
        if (INFO.flat >= 0 && h < -0.25 && INFO.coast < 60) k = 1;
        else if (INFO.lake === INFO.lake && h < INFO.lake - 0.1) k = 2;
        kind[v] = k;
        hs[v] = k === 1 ? SEA_Y : k === 2 ? INFO.lake - 2 : h;
        positions[v * 3] = x;
        positions[v * 3 + 2] = z;
      }
    } finally {
      if (noPads) NO_PADS.n--;
    }
  }
  // ── pass 2: shading (normals from the polar neighbours) ──
  const mixed = mixOn();
  const dTheta = (Math.PI * 2) / segments;
  for (let r = 0; r < nR; r++) {
    const rad = radii[r];
    const r0 = Math.max(0, r - 1);
    const r1 = Math.min(nR - 1, r + 1);
    const dr = Math.max(1, radii[r1] - radii[r0]);
    // the biome far colour fades in with distance (near the tiles the ring must look like them)
    const farK = 0.75 * sstep(rIn * 1.1, rIn * 3, rad);
    for (let s = 0; s < segments; s++) {
      const v = r * segments + s;
      const h = hs[v];
      // inner edge tucks under the loaded terrain
      positions[v * 3 + 1] = r === 0 ? h - 40 : h;
      const jit = hash2(seed, Math.round(cx / 64) + r * 131, s, 4091);
      const k = kind[v];
      IG.load(v, INFO);
      INFO.h = h;
      if (k !== 0) {
        // sea / lake: the biome water tint, glossy, never snowy
        const d = BIOMES[INFO.ba];
        const deep = d?.water?.deep ?? SEA_DEEP;
        const mid = d?.water?.mid ?? SEA_MID;
        const m = k === 2 ? 0.55 : 0.35;
        colors[v * 3] = Math.round(((deep >> 16) & 255) * (1 - m) + ((mid >> 16) & 255) * m);
        colors[v * 3 + 1] = Math.round(((deep >> 8) & 255) * (1 - m) + ((mid >> 8) & 255) * m);
        colors[v * 3 + 2] = Math.round((deep & 255) * (1 - m) + (mid & 255) * m);
        style[v * 3] = GLOSS;
        style[v * 3 + 1] = 255;
        style[v * 3 + 2] = 255;
        snow[v * 2] = 0;
        snow[v * 2 + 1] = Math.round(jit * 255);
        continue;
      }
      const sp = (s + 1) % segments;
      const sm = (s + segments - 1) % segments;
      const gr = (hs[r1 * segments + s] - hs[r0 * segments + s]) / dr;
      const gt = (hs[r * segments + sp] - hs[r * segments + sm]) / (2 * rad * dTheta);
      const ny = 1 / Math.sqrt(1 + gr * gr + gt * gt);
      const cell = Math.max(64, rad * dTheta);
      const sh = shadeAt(cx + positions[v * 3], cz + positions[v * 3 + 2], INFO, ny, 0, cell, 0.5 + (jit - 0.5) * 0.35, seed);
      let cr = sh.r;
      let cg = sh.g;
      let cb = sh.b;
      // W03: the weird biomes tint the distant ring with their far colour (their trees and giants from afar)
      if (mixed && farK > 0) {
        const wa = 1 - INFO.bt - INFO.bu;
        let tr = 0;
        let tg = 0;
        let tb = 0;
        let tw = 0;
        const add = (bi: number, w: number) => {
          const d = BIOMES[bi];
          if (!d || w <= 0 || BIOME_FLAGS.temperate[bi]) return;
          tr += ((d.farColor >> 16) & 255) * w;
          tg += ((d.farColor >> 8) & 255) * w;
          tb += (d.farColor & 255) * w;
          tw += w;
        };
        add(INFO.ba, wa);
        add(INFO.bb, INFO.bt);
        add(INFO.bc, INFO.bu);
        if (tw > 0) {
          const kk = farK * tw;
          cr += (tr / tw - cr) * kk;
          cg += (tg / tw - cg) * kk;
          cb += (tb / tw - cb) * kk;
        }
      }
      colors[v * 3] = Math.max(0, Math.min(255, Math.round(cr)));
      colors[v * 3 + 1] = Math.max(0, Math.min(255, Math.round(cg)));
      colors[v * 3 + 2] = Math.max(0, Math.min(255, Math.round(cb)));
      style[v * 3] = sh.style;
      style[v * 3 + 1] = Math.round(sh.styleW * 255);
      style[v * 3 + 2] = sh.snow;
      snow[v * 2] = Math.round(Math.max(0, Math.min(1, (ny - 0.55) / 0.4)) * 255);
      snow[v * 2 + 1] = Math.round(jit * 255);
    }
  }
  // back to front: outer bands first (painter's order with the camera near the centre)
  const index = new Uint32Array(segments * (nR - 1) * 6);
  let ic = 0;
  for (let r = nR - 2; r >= 0; r--) {
    for (let s = 0; s < segments; s++) {
      const s1 = (s + 1) % segments;
      const a = r * segments + s;
      const b = r * segments + s1;
      const c = (r + 1) * segments + s;
      const d = (r + 1) * segments + s1;
      // CCW seen from above
      index[ic++] = a;
      index[ic++] = b;
      index[ic++] = c;
      index[ic++] = b;
      index[ic++] = d;
      index[ic++] = c;
    }
  }
  return { cx, cz, rIn, rMid, rOut, positions, colors, snow, style, index, indexCount: ic };
}
