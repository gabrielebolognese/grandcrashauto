/**
 * T1 (Z09-v) · provisional (natural-ground) collider chunks on a COARSE lattice.
 *
 * The Z09-u / Z09-v GPU teleport runs: a provisional chunk at the full 2 m lattice (67 × 67 height samples + shading)
 * cost 120–540 ms in a worker (genbench --prov), and a ground arrival queues 4–7 of them on the one fast-lane worker
 * → the `TO(colliders)` stream timeouts (2 s). A provisional chunk only has to hold the arrival's car for ~1–10 s until
 * the exact chunk swaps in (collider swap + body re-snap by the height change, Colliders.resnap), so it samples the
 * natural height every `step` cells (8 m: 19 × 19 = 361 samples, ~12× fewer) and fills the 2 m grid bilinearly.
 * Surface / biome / style per vertex = the nearest coarse sample's. Runs in workers (pure: no DOM, no ctx).
 */
import { CONFIG } from '../../config';
import { shadeAt, SURF } from './biome';
import { beginGenRect, endGenRect, InfoGrid, newInfo, sampleTerrain } from './height';
import { hash2 } from './noise';
import type { ChunkData } from './chunk';

const INFO = newInfo();

export function buildProvisionalChunk(cx: number, cz: number, seed: number, CHUNK: number, CELL: number, V: number): ChunkData {
  const want = CONFIG.streaming.provisionalStep ?? 4;
  // the step must divide the cell count (64): 1, 2, 4, 8, 16
  let step = 1;
  while (step * 2 <= want && (V - 1) % (step * 2) === 0) step *= 2;
  const x0 = cx * CHUNK;
  const z0 = cz * CHUNK;
  const NC = (V - 1) / step + 3; // coarse samples a = -1 … (V-1)/step + 1 (one ring outside for the border normals)
  const CH = new Float64Array(NC * NC);
  const IG = InfoGrid.of(NC * NC);
  let inside = true;
  const S = step * CELL;
  beginGenRect(x0 - S, z0 - S, x0 + CHUNK + S, z0 + CHUNK + S, seed);
  try {
    for (let b = 0; b < NC; b++) {
      const az = z0 + (b - 1) * S;
      for (let a = 0; a < NC; a++) {
        const ax = x0 + (a - 1) * S;
        const h = sampleTerrain(ax, az, INFO, seed);
        const k = b * NC + a;
        CH[k] = h;
        INFO.h = h;
        IG.save(k, INFO);
        if (a >= 1 && a <= NC - 2 && b >= 1 && b <= NC - 2 && INFO.flat >= 0) inside = false;
      }
    }
  } finally {
    endGenRect();
  }
  // fine height at lattice index (i, j) ∈ [-1, V] (bilinear on the coarse lattice)
  const hF = (i: number, j: number): number => {
    const fa = i / step + 1;
    const fb = j / step + 1;
    let a0 = Math.floor(fa);
    let b0 = Math.floor(fb);
    if (a0 > NC - 2) a0 = NC - 2;
    if (b0 > NC - 2) b0 = NC - 2;
    if (a0 < 0) a0 = 0;
    if (b0 < 0) b0 = 0;
    const ta = fa - a0;
    const tb = fb - b0;
    const k = b0 * NC + a0;
    const h00 = CH[k];
    const h10 = CH[k + 1];
    const h01 = CH[k + NC];
    const h11 = CH[k + NC + 1];
    return (h00 + (h10 - h00) * ta) * (1 - tb) + (h01 + (h11 - h01) * ta) * tb;
  };
  const N = V * V;
  const heights = new Float32Array(N);
  const surf = new Uint8Array(N);
  const biome = new Uint8Array(N);
  const region = new Uint8Array(N);
  const style = new Uint8Array(N);
  const flat = new Uint8Array(N);
  // shade the coarse samples inside the chunk once (nearest-sample lookup per vertex)
  const NI = (V - 1) / step + 1;
  const cs = new Uint8Array(NI * NI);
  const cb = new Uint8Array(NI * NI);
  const cr = new Uint8Array(NI * NI);
  const cy = new Uint8Array(NI * NI);
  const counts = new Int32Array(16);
  for (let a = 0; a < NI; a++) {
    for (let b = 0; b < NI; b++) {
      const i = a * step;
      const j = b * step;
      const gx = (hF(i + 1, j) - hF(i - 1, j)) / (2 * CELL);
      const gz = (hF(i, j + 1) - hF(i, j - 1)) / (2 * CELL);
      const ny = 1 / Math.sqrt(1 + gx * gx + gz * gz);
      const k = (b + 1) * NC + (a + 1);
      IG.load(k, INFO);
      INFO.h = CH[k];
      const s = shadeAt(x0 + i * CELL, z0 + j * CELL, INFO, ny, 0, CELL, hash2(seed, i, j, 9), seed);
      const c = b + a * NI;
      cs[c] = s.surf;
      cb[c] = s.biome;
      cr[c] = INFO.ba;
      cy[c] = s.style;
      if (IG.flat[k] >= 0) counts[s.surf]++;
    }
  }
  let minY = 1e9;
  let maxY = -1e9;
  for (let i = 0; i < V; i++) {
    for (let j = 0; j < V; j++) {
      const v = j + i * V;
      const h = hF(i, j);
      heights[v] = h;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
      const gx = (hF(i + 1, j) - hF(i - 1, j)) / (2 * CELL);
      const gz = (hF(i, j + 1) - hF(i, j - 1)) / (2 * CELL);
      flat[v] = Math.round((1 / Math.sqrt(1 + gx * gx + gz * gz)) * 255);
      const c = Math.round(j / step) + Math.round(i / step) * NI;
      surf[v] = cs[c];
      biome[v] = cb[c];
      region[v] = cr[c];
      style[v] = cy[c];
    }
  }
  let surface: number = SURF.grass;
  let best = -1;
  for (let k = 0; k < counts.length; k++) {
    if (counts[k] > best) {
      best = counts[k];
      surface = k;
    }
  }
  return { cx, cz, heights, surf, biome, region, style, flat, minY, maxY, surface, inside };
}
