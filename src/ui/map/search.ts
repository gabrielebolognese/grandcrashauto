import type { GameContext } from '../../game/contracts';
import type { Nav } from '../../nav/Nav';
import { BIOMES } from '../../terrain/biomes/registry';
import { RING_WORDS } from '../../terrain/biomes/types';
import { gatherMarkers, type MapMarker } from './live';
import { len2 } from '../../core/math';
import { forEachSeenIsland, islandPoi, isleSize } from './islands';

/** U02 slice C · one search result: a map entry, a biome, a flight or a ship. */
export interface SearchHit {
  kind: 'place' | 'biome' | 'plane' | 'ship';
  /** Entry id / biome key / plane id / ship id. */
  id: string;
  name: string;
  sub: string;
  icon: string;
  /** ABSOLUTE (biomes: NaN until picked, they are found from where you are). */
  ax: number;
  az: number;
  score: number;
}

const markers: MapMarker[] = [];

/** 0 = name starts with it, 1 = a word starts with it, 2 = contains it, 3 = kind / category matches, -1 = no. */
function match(q: string, name: string, extra = ''): number {
  const n = name.toLowerCase();
  if (n.startsWith(q)) return 0;
  if (n.includes(` ${q}`) || n.includes(`-${q}`) || n.includes(`·${q}`)) return 1;
  if (n.includes(q)) return 2;
  if (extra && extra.toLowerCase().includes(q)) return 3;
  return -1;
}

/**
 * Places (POIs, registry places, the pin), the 27 biomes, sky flights (flight number, type, destination) and ships
 * by name; best matches first, then nearest. `limit` results.
 */
export function searchMap(ctx: GameContext, nav: Nav, query: string, limit = 10): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const f = nav.focusAbs();
  const fx = f.x;
  const fz = f.z;
  const out: SearchHit[] = [];
  const dist = (ax: number, az: number) => (Number.isFinite(ax) ? len2(ax - fx, az - fz) : 1e9);
  for (const p of nav.entries()) {
    const s = match(q, p.name, `${p.cat ?? ''} ${p.id}`);
    if (s < 0) continue;
    const km = dist(p.ax, p.az) / 1000;
    out.push({ kind: 'place', id: p.id, name: p.name, sub: `${p.cat ?? p.source} · ${km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`}`, icon: p.icon, ax: p.ax, az: p.az, score: s * 1e7 + dist(p.ax, p.az) });
  }
  // U02 × O02: every island the map has paged in so far (the nearest ones are already places above)
  const o = ctx.origin.offset;
  forEachSeenIsland((I) => {
    const s = match(q, I.name, `${I.type} island isle`);
    if (s < 0) return;
    const p = islandPoi(I, o.x, o.z);
    if (nav.entry(p.id)) return;
    const km = dist(I.ax, I.az) / 1000;
    out.push({ kind: 'place', id: p.id, name: I.name, sub: `${I.type} island · ${isleSize(I)} · ${km < 10 ? km.toFixed(1) : Math.round(km)} km`, icon: p.icon, ax: I.ax, az: I.az, score: s * 1e7 + 1e5 + dist(I.ax, I.az) });
  });
  for (const b of BIOMES) {
    const s = match(q, b.name, `${b.key} biome ring ${b.ring} ${RING_WORDS[Math.max(0, Math.min(4, b.ring))] ?? ''}`);
    if (s < 0 || out.some((h) => h.kind === 'place' && h.name === b.name)) continue;
    out.push({ kind: 'biome', id: b.key, name: b.name, sub: `biome · ring ${b.ring} · ${RING_WORDS[Math.max(0, Math.min(4, b.ring))] ?? ''}`, icon: b.icon, ax: NaN, az: NaN, score: s * 1e7 + 5e6 + b.ring });
  }
  if (q.length >= 2) {
    let planes = 0;
    for (const p of ctx.missiles?.sky ?? []) {
      if (p.hit) continue;
      const s = match(q, `${p.flightNo ?? ''} ${p.name}`, `${p.type} ${p.dest ?? ''} plane flight`);
      if (s < 0) continue;
      out.push({ kind: 'plane', id: String(p.id), name: p.name, sub: `${p.dest ? `to ${p.dest} · ` : ''}${Math.round(p.alt)} m · ${(dist(p.ax, p.az) / 1000).toFixed(1)} km`, icon: '✈️', ax: p.ax, az: p.az, score: s * 1e7 + 2e6 + dist(p.ax, p.az) });
      if (++planes > 40) break;
    }
    for (const m of gatherMarkers(ctx, markers)) {
      if (m.hit) continue;
      const s = match(q, m.name, `${m.kind} ${m.sub ?? ''}`);
      if (s < 0) continue;
      out.push({ kind: 'ship', id: `${m.kind}:${m.id}`, name: m.name, sub: `${m.sub ?? m.kind} · ${(dist(m.ax, m.az) / 1000).toFixed(1)} km`, icon: m.icon ?? '🚢', ax: m.ax, az: m.az, score: s * 1e7 + 1e6 + dist(m.ax, m.az) });
    }
  }
  out.sort((a, b) => a.score - b.score);
  if (out.length > limit) out.length = limit;
  return out;
}
