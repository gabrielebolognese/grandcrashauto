import { CARVE, shadeAt, SURF } from './biome';
import { CorridorSet } from './carve';
import { beginGenRect, endGenRect, InfoGrid, newInfo, sampleTerrain } from './height';
import { hash2 } from './noise';
import { buildProvisionalChunk } from './provChunk'; // T1 hook (Z09-v)
import { LM_PAD } from '../sites/padHook'; // T1 hook (Z09-t): provisional chunks skip the landmark pads

/**
 * Collider / query chunk (runs in a worker): 128 m, 2 m cells → 65×65 samples on the same lattice as the L0 render
 * tiles (identical heights). Heights are COLUMN-MAJOR for Rapier: index = j + i·65 (i along x, j along z).
 */

export const CHUNK = 128;
export const CHUNK_CELL = 2;
export const CHUNK_N = CHUNK / CHUNK_CELL; // 64 cells
export const CHUNK_V = CHUNK_N + 1; // 65 samples

export interface ChunkData {
  cx: number;
  cz: number;
  heights: Float32Array; // column-major (j + i·65)
  surf: Uint8Array; // same layout, SURF codes
  biome: Uint8Array; // same layout, BIOME codes
  /** W03: dominant biome def index per sample (same layout; meaningful when BIOME_FLAGS.needMix) */
  region: Uint8Array;
  /** W03: ground style index per sample (same layout) */
  style: Uint8Array;
  /** flatness (ny) per sample 0..255 — snow / surface decisions at query time */
  flat: Uint8Array;
  minY: number;
  maxY: number;
  /** dominant surface code (collider tag) */
  surface: number;
  /** chunk entirely inside the city / airport → no collider needed */
  inside: boolean;
}

const INFO = newInfo();

/** T1 hook (Z09-t): no corridors, no landmark pads (a provisional chunk: natural ground). */
const NO_CORRIDORS = new CorridorSet([], 0, 0, 0, 0);

/**
 * `provisional` (T1 hook, Z09-t): NATURAL ground (no highway carving, no W05 landmark pads) = what the main thread's
 * coarse heights give a cold cell. A teleport arrival's collider chunks in a cold region cost 1.3–3.7 s exact (the
 * worker's first-touch corridor routing: the Z09-s GPU run's far r3 / r4 ground timeouts); provisional ones are as
 * cheap as an uncarved tile (the fast lane), the exact chunk replaces them (collider swap + body re-snap).
 */
export function buildChunk(cx: number, cz: number, seed: number, provisional = false): ChunkData {
  if (!provisional) return buildChunkInner(cx, cz, seed, false);
  LM_PAD.off++;
  try {
    return buildProvisionalChunk(cx, cz, seed, CHUNK, CHUNK_CELL, CHUNK_V); // T1 hook (Z09-v): coarse lattice, ~12× cheaper
  } finally {
    LM_PAD.off--;
  }
}

function buildChunkInner(cx: number, cz: number, seed: number, provisional: boolean): ChunkData {
  const x0 = cx * CHUNK;
  const z0 = cz * CHUNK;
  const V = CHUNK_V;
  const M = V + 2;
  const corr = provisional ? NO_CORRIDORS : CorridorSet.forRect(x0 - 2, z0 - 2, x0 + CHUNK + 2, z0 + CHUNK + 2);
  const H = new Float64Array(M * M);
  const heights = new Float32Array(V * V);
  const surf = new Uint8Array(V * V);
  const biome = new Uint8Array(V * V);
  const region = new Uint8Array(V * V);
  const style = new Uint8Array(V * V);
  const flat = new Uint8Array(V * V);
  // per-sample info needed for shading, kept compactly
  const IG = InfoGrid.of(V * V);
  const flatD = IG.flat;
  const carve = new Uint8Array(V * V);
  let inside = true;
  beginGenRect(x0 - CHUNK_CELL, z0 - CHUNK_CELL, x0 + CHUNK + CHUNK_CELL, z0 + CHUNK + CHUNK_CELL, seed);
  for (let j = -1; j <= V; j++) {
    const az = z0 + j * CHUNK_CELL;
    for (let i = -1; i <= V; i++) {
      const ax = x0 + i * CHUNK_CELL;
      let h = sampleTerrain(ax, az, INFO, seed);
      let ck: number = CARVE.none;
      if (!corr.empty && INFO.flat >= 0) {
        h = corr.carve(h, ax, az);
        ck = corr.kind;
      }
      H[(j + 1) * M + (i + 1)] = h;
      if (i >= 0 && i < V && j >= 0 && j < V) {
        const v = j + i * V;
        if (INFO.flat >= 0) inside = false;
        IG.save(v, INFO);
        carve[v] = ck;
      }
    }
  }
  const hAt = (i: number, j: number) => H[(j + 1) * M + (i + 1)];
  let minY = 1e9;
  let maxY = -1e9;
  const counts = new Int32Array(16);
  for (let i = 0; i < V; i++) {
    for (let j = 0; j < V; j++) {
      const v = j + i * V;
      const h = hAt(i, j);
      heights[v] = h;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
      const gx = (hAt(i + 1, j) - hAt(i - 1, j)) / (2 * CHUNK_CELL);
      const gz = (hAt(i, j + 1) - hAt(i, j - 1)) / (2 * CHUNK_CELL);
      const ny = 1 / Math.sqrt(1 + gx * gx + gz * gz);
      flat[v] = Math.round(ny * 255);
      INFO.h = h;
      IG.load(v, INFO);
      const s = shadeAt(x0 + i * CHUNK_CELL, z0 + j * CHUNK_CELL, INFO, ny, carve[v], CHUNK_CELL, hash2(seed, i, j, 9), seed);
      surf[v] = s.surf;
      biome[v] = s.biome;
      region[v] = INFO.ba;
      style[v] = s.style;
      if (flatD[v] >= 0) counts[s.surf]++;
    }
  }
  endGenRect();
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
