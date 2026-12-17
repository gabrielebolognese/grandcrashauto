import { CONFIG } from '../../config';
import { insideAirportPad } from '../../features/airports/gen';
import { sitesInRect, structureType, structureTypes } from '../../features/structures/lattice';
import type { StructureSite } from '../../features/structures/types';
// The S01 wonder types register at import: every thread that builds the network (terrain workers carving the spur
// corridors, the network worker, the main thread) must see the same types. TODO(W05): its sites registry globs every
// feature gen.ts itself (same list in every worker); this import is then redundant but harmless.
import '../../features/wonders/gen';
// S07: the chain-reaction site types (refinery, depot, fireworks, power plant) register here too: same list in every thread.
import '../../features/chain/gen';
// S06: the arena types (stadium, racetrack, derby bowl) register here too: same list in every thread.
import '../../features/arenas/gen';
// S10: the theme-park type registers here too: same list in every thread.
import '../../features/themepark/gen';
// S12: the rocket launch site type registers here too: same list in every thread.
import '../../features/rocket/gen';
// T5-N05: the highway-mall type registers here too: same list in every thread.
import '../../features/mall/sites';
// T5-N04: the Jackpot Strip type (+ its own two spur gates) registers here too: same list in every thread.
import '../../features/strip/gen';
import { H, checkSeed, dryLand, onSeedChange } from './terrainSample';
import { nearHome } from './lattice';
import { registerSpurSource, type SpurGate, type SpurSource } from './spurs';
import { len2 } from '../../core/math';

/**
 * R01-c · Structure sites → spur gates (PURE, worker-safe, ABSOLUTE coordinates).
 *
 * Every site of `sitesInRect` (S01's minimal lattice today; W05 keeps the name and the StructureSite shape when its
 * tiered lattice replaces it) whose TYPE declares a `gate` gets an access road: its gate (the viewpoint facing the
 * site) becomes a spur gate `g:site.<site key>`, and spurs.ts joins it to the nearest junction in front of it
 * (away from the site, ≤ `CONFIG.highway.spur.maxLen`). Wonders and landmarks get a VISTA end: a paved turning
 * circle at the gate facing the site, with a brown name board (chunkBuild `vista()`), so the last kilometres of the
 * road aim at the wonder.
 *
 * Work is done per 4096 m gate cell (every site whose gate lies in the cell): the terrain workers compute cells on
 * demand (corridor carving), the main thread asks the network worker (src/highway/netWorker.ts 'sites') and primes
 * the result here — its `known` queries never place a site.
 * W05: site placement may query road corridors (highways / country roads); while a gate cell is computed this source
 * returns nothing (no recursion: sites never depend on their own spurs).
 */

/** Gate cell size (m). */
export const SITE_CELL = 4096;

// ───────────────────────────── caches (per gate cell) ─────────────────────────────
const cells = new Map<number, SpurGate[]>();
onSeedChange(() => cells.clear());
const ck = (i: number, j: number) => i * 100003 + j;

function remember(i: number, j: number, list: SpurGate[]): SpurGate[] {
  cells.set(ck(i, j), list);
  if (cells.size > 3000) {
    let n = cells.size - 2200;
    for (const k of cells.keys()) {
      cells.delete(k);
      if (--n <= 0) break;
    }
  }
  return list;
}

let reachN = -1;
let reachM = 0;
/** ASK-T1 (Z09-d): the types that declare a gate, grouped by gate reach — the only ones placed for gates
 * (sitesInRect `types`: same sites, the overlap verdicts still ask the other types on demand; placing every type
 * cost ~1/3 of a corridor query's first touch for sites that can never have a gate). */
let gated: { types: string[]; reach: number }[] = [];
/** m: the farthest a declared gate lies from its site centre (cell queries pad the site rect by it). */
function gateReach(): number {
  const T = structureTypes();
  if (T.length !== reachN) {
    reachN = T.length;
    reachM = 0;
    gated = [];
    for (const t of T) if (t.gate) {
      const r = (t.gate.dist ?? t.radius * 1.6) + 80;
      reachM = Math.max(reachM, r - 80);
      const g = gated.find((q) => q.reach === r);
      if (g) g.types.push(t.id);
      else gated.push({ types: [t.id], reach: r });
    }
  }
  return reachM > 0 ? reachM + 80 : 0;
}

const GROUP: StructureSite[] = [];
/**
 * ASK-T1 (Z09-d) · every gated site whose gate CAN lie in the ABSOLUTE rect: each group of types padded by its own
 * gate distance (a wonder's gate stands up to 8.3 km out, an arena's ~300 m: one global pad placed every arena and
 * chain site of a ~23 km box for a 400 m corridor query). Appends to `out` (groups in type order).
 */
function gatedSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[]): void {
  gateReach();
  for (const g of gated) {
    sitesInRect(minX - g.reach, minZ - g.reach, maxX + g.reach, maxZ + g.reach, CONFIG.game.seed, GROUP, g.types);
    for (const s of GROUP) out.push(s);
  }
  GROUP.length = 0;
}

const clean = (s: string) => s.replace(/[>,]/g, '_');

/** The spur gate of a site (null: its type declares no gate, or the gate is wet / at home / on an airport pad). */
function gateOfSite(s: StructureSite): SpurGate | null {
  const t = structureType(s.type);
  const g = s.gate;
  if (!t?.gate || !g) return null;
  let dx = g.ax - s.ax, dz = g.az - s.az;
  const L = len2(dx, dz);
  if (L < 1) return null;
  dx /= L;
  dz /= L;
  const x = g.ax, z = g.az;
  if (nearHome(x, z, 300) || !dryLand(x, z, 60) || insideAirportPad(x, z, 120)) return null;
  const y = H(x, z);
  if (!(y > 1.5)) return null;
  const vista = t.family === 'wonder' || t.family === 'landmark';
  return {
    key: `g:site.${clean(s.key)}`, x, z, y, dirX: dx, dirZ: dz, name: s.name,
    vista: vista ? { x: s.ax, z: s.az } : undefined,
  };
}

/** > 0 while a cell is being computed: a road query made from inside site placement (W05 keeps landmarks off the
 * road corridors) sees no site spurs instead of recursing — sites never depend on their own access roads. */
let busy = 0;

/** Compute one gate cell (workers; the main thread only without a network worker). */
export function siteGateCellCompute(i: number, j: number): SpurGate[] {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit) return hit;
  const out: SpurGate[] = [];
  const D = gateReach();
  if (D > 0) {
    const x0 = i * SITE_CELL, z0 = j * SITE_CELL, x1 = x0 + SITE_CELL, z1 = z0 + SITE_CELL;
    busy++;
    try {
      const list: StructureSite[] = [];
      gatedSitesInRect(x0, z0, x1, z1, list);
      for (const s of list) {
        const g = s.gate;
        if (!g || g.ax < x0 || g.ax >= x1 || g.az < z0 || g.az >= z1) continue;
        const sg = gateOfSite(s);
        if (sg) out.push(sg);
      }
    } finally {
      busy--;
    }
  }
  out.sort((a, b) => (a.key < b.key ? -1 : 1));
  return remember(i, j, out);
}

/** Main thread: a cell from the network worker (same pure code + seed + config snapshot as the terrain workers). */
export function primeSiteGateCell(i: number, j: number, list: SpurGate[], seed: number): void {
  if (seed !== CONFIG.game.seed) return;
  checkSeed();
  remember(i, j, list);
}

/** True when gate cell (i, j) is known on this thread (main: primed by the worker). */
export function siteGateCellKnown(i: number, j: number): boolean {
  checkSeed();
  return cells.has(ck(i, j));
}

/** Gates of a cell: computed (or cached); `known` (main thread) → only cached, undefined when not primed yet. */
export function siteGateCell(i: number, j: number, known: boolean): SpurGate[] | undefined {
  checkSeed();
  const hit = cells.get(ck(i, j));
  if (hit || known) return hit;
  return siteGateCellCompute(i, j);
}

/** Site gates switched on (CONFIG.highway.spur.sites, default true). */
export const siteGatesOn = (): boolean => CONFIG.highway.spur?.sites !== false;

/** Every known site gate within r of an ABSOLUTE point (main thread: primed cells only), nearest first. */
export function siteGatesKnownNear(x: number, z: number, r: number, vistaOnly = false): SpurGate[] {
  checkSeed();
  const out: SpurGate[] = [];
  const i0 = Math.floor((x - r) / SITE_CELL), i1 = Math.floor((x + r) / SITE_CELL);
  const j0 = Math.floor((z - r) / SITE_CELL), j1 = Math.floor((z + r) / SITE_CELL);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++)
      for (const g of cells.get(ck(i, j)) ?? []) if ((!vistaOnly || g.vista) && len2(g.x - x, g.z - z) <= r) out.push(g);
  out.sort((a, b) => len2(a.x - x, a.z - z) - len2(b.x - x, b.z - z));
  return out;
}

// ───────────────────────────── ASK-T1 (Z09-d): direct box queries ─────────────────────────────
const gateMemo = new Map<string, SpurGate | null>();
onSeedChange(() => gateMemo.clear());
const SITES: StructureSite[] = [];
const BOX: { g: SpurGate; i: number; j: number }[] = [];

/**
 * The gates in an ABSOLUTE rectangle straight from `sitesInRect(rect ± gate reach)` (computing threads: terrain
 * workers, network worker). Same gates in the same order as walking the 4 km gate cells, but the site placement
 * only covers the rectangle: a spur query (rect ± 3 km) touched up to 9 whole padded cells (~3× the area) on a
 * region's first touch. gateOfSite is memoized per site key (the box query runs on every corridor chunk).
 */
function gatesInBox(minX: number, minZ: number, maxX: number, maxZ: number, out: SpurGate[]): void {
  const D = gateReach();
  if (D <= 0) return;
  busy++;
  try {
    SITES.length = 0;
    gatedSitesInRect(minX, minZ, maxX, maxZ, SITES);
    BOX.length = 0;
    for (const s of SITES) {
      const g = s.gate;
      if (!g || g.ax < minX || g.ax > maxX || g.az < minZ || g.az > maxZ) continue;
      let sg = gateMemo.get(s.key);
      if (sg === undefined) {
        sg = gateOfSite(s);
        gateMemo.set(s.key, sg);
        if (gateMemo.size > 4000) {
          let n = 1000;
          for (const k of gateMemo.keys()) {
            gateMemo.delete(k);
            if (--n <= 0) break;
          }
        }
      }
      if (sg && sg.x >= minX && sg.x <= maxX && sg.z >= minZ && sg.z <= maxZ) BOX.push({ g: sg, i: Math.floor(g.ax / SITE_CELL), j: Math.floor(g.az / SITE_CELL) });
    }
  } finally {
    busy--;
  }
  // the cell walk's order: rows (j), then columns (i), then key inside a cell
  BOX.sort((a, b) => a.j - b.j || a.i - b.i || (a.g.key < b.g.key ? -1 : a.g.key > b.g.key ? 1 : 0));
  for (const b of BOX) out.push(b.g);
  SITES.length = 0;
  BOX.length = 0;
}

// ───────────────────────────── the spur source ─────────────────────────────
const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out, known) => {
  if (!siteGatesOn() || busy > 0) return;
  if (!known) {
    gatesInBox(minX, minZ, maxX, maxZ, out);
    return;
  }
  const i0 = Math.floor(minX / SITE_CELL), i1 = Math.floor(maxX / SITE_CELL);
  const j0 = Math.floor(minZ / SITE_CELL), j1 = Math.floor(maxZ / SITE_CELL);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const list = siteGateCell(i, j, known);
      if (!list) continue;
      for (const g of list) if (g.x >= minX && g.x <= maxX && g.z >= minZ && g.z <= maxZ) out.push(g);
    }
};
registerSpurSource(SOURCE);
