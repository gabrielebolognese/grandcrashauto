import { CONFIG } from '../../config';
import { makePoi, type NavPoi } from '../../nav/pois';
import { ISLAND_ICONS, islandsInRect, type Island, type IslandType } from '../../terrain/gen/islands';

/**
 * U02 × O02 · the map's island layer data: every island of the ocean (T3's pure `islandsInRect`, ABSOLUTE records)
 * paged in 32 km blocks, memoized for the session (a new block ≈ 64 cells ≈ 2.5 ms, so the renderer asks for ≤ 2 per
 * frame and keeps redrawing until the view is filled). The renderer draws them (name + type badge); search finds the
 * ones already seen; a tapped / searched island becomes a Nav place (`island.<key>`, the same id O02's Teleport →
 * Islands places use), so the card, teleport and every map action work on it.
 */
export const ISLE_BLOCK = 32000;
/** Badge ring colour per type (coral cones, sand bars, lilac cliffs…). */
export const ISLE_COLORS: Readonly<Record<IslandType, string>> = {
  archipelago: '#4f9a5a',
  volcanic: '#e2584c',
  sandbar: '#e8c48a',
  cliff: '#8f7fd0',
  resort: '#ff9a6b',
};

const blocks = new Map<number, Island[]>();
const pois = new Map<string, NavPoi>();
let seedOf = NaN;
const bkey = (bi: number, bj: number) => (bi + 100000) * 262144 + (bj + 100000);

function checkSeed(): void {
  const s = CONFIG.game.seed;
  if (s !== seedOf) {
    seedOf = s;
    blocks.clear();
    pois.clear();
  }
}

/** The islands whose centre lies in block (bi, bj); null when not generated yet and `compute` is false. */
export function islandBlock(bi: number, bj: number, compute: boolean): Island[] | null {
  checkSeed();
  const k = bkey(bi, bj);
  const b = blocks.get(k);
  if (b || !compute) return b ?? null;
  if (blocks.size > 3000) blocks.clear();
  let list: Island[] = [];
  try {
    list = islandsInRect(bi * ISLE_BLOCK, bj * ISLE_BLOCK, (bi + 1) * ISLE_BLOCK - 0.01, (bj + 1) * ISLE_BLOCK - 0.01, seedOf);
  } catch {
    list = []; // generation not ready (config / biome tables): an empty block, retried after a seed change
  }
  blocks.set(k, list);
  return list;
}

/** Every island generated so far (search). */
export function forEachSeenIsland(fn: (I: Island) => void): void {
  checkSeed();
  for (const list of blocks.values()) for (const I of list) fn(I);
}

/** Short size text for the card / label. */
export function isleSize(I: Island): string {
  const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
  return I.type === 'resort' ? km(I.R * I.elong * 2) : km(I.R * 2);
}

/**
 * The island as a map entry (cached; NOT in Nav until `adoptIsland`). Arrival point on land: the biggest islet of an
 * archipelago (its centre is sea), a volcano's upper flank (not into the crater), the centre otherwise.
 */
export function islandPoi(I: Island, ox: number, oz: number): NavPoi {
  checkSeed();
  const id = `island.${I.key}`;
  let p = pois.get(id);
  if (p) return p;
  let ax = I.ax;
  let az = I.az;
  if (I.type === 'archipelago' && I.islets && I.islets.length >= 2) {
    ax = I.islets[0];
    az = I.islets[1];
  } else if (I.type === 'volcanic') {
    ax += I.cr * I.R * 0.55;
    az += I.sr * I.R * 0.55;
  }
  p = makePoi(id, I.name, ISLAND_ICONS[I.type], { position: { x: ax - ox, y: 0, z: az - oz }, yaw: 0 }, ox, oz, 'place');
  p.cat = 'island';
  p.ring = I.ring;
  p.discovered = true;
  p.hasY = false;
  p.blurb = `${I.type} island · ${isleSize(I)} · peak ${Math.round(I.peak)} m${I.home ? ' · the home volcano' : ''}`;
  if (pois.size > 4000) pois.clear();
  pois.set(id, p);
  return p;
}

/** A cached island entry by id (`island.<key>`), or null. */
export function islandPoiById(id: string): NavPoi | null {
  return pois.get(id) ?? null;
}
