import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { H, checkSeed, coastXAt, coastZAt, dryLand, lakeAt, onSeedChange, seaDist } from './terrainSample';
import { len2 } from '../../core/math';
import { TABLE_CLEAR, nearTableObstacle } from './tableObstacles';

/**
 * Macro network topology (PURE, worker-safe, ABSOLUTE coordinates, order-independent).
 *
 * A jittered lattice of junction nodes (one per `cell` km², placed at local low points) with sparse seeded edges,
 * in EVERY direction (R01: no coast, no world limit), plus fixed trunks:
 *  - row j = 0 (i ≥ 1): the Lake City shore highway (lakeshore trunk along the Halcyon Sea, with the Coastal Bridge
 *    node `bCB`), continuing east forever as the east trunk
 *  - column i = −1 (j ≥ 1): the west shore highway past the airport, continuing north forever
 *  - column i = 0 (j ≥ 1): the mountain highway north of the city (exit `xN` → (0,1) → (0,2) → …)
 *  - (−1,1)–(0,1): the coastal highway west, passing north of the airport
 *  - city exits `xE` → junction `jCE` → (1,0) (coastal highway east) and the beach-boulevard link `xCE` → `jCE`.
 * W01 water rules: a junction needs dry land (≥ nodeMinSea m from any sea, not in a lake / river) else it does not
 * exist; an edge whose chord crosses more than `maxWaterCrossing` m of sea / lake does not exist (the rescue rule
 * then picks another neighbour), shorter crossings become bridges (deck seaDeck, skyDeck over wide channels).
 * Every function here is a pure function of (seed, key) with memo caches (cleared when the seed changes).
 */

export interface V2 {
  x: number;
  z: number;
}
export type NodeKind = 'exit' | 'junction' | 'coast' | 'lattice' | 'bridge' | 'country' | 'gate';
/** trunk / branch / link = highways (6 lanes, ramps); country = 2-lane country road; spur = a site's access road. */
export type EdgeClass = 'trunk' | 'branch' | 'link' | 'country' | 'spur';
export type CoastKind = 'south' | 'west' | null;
/** R01 · the road family of an edge class (graph tag `net`, map style, cross-section). */
export type RoadNet = 'highway' | 'country' | 'spur';
export const netOf = (cls: EdgeClass): RoadNet => (cls === 'country' ? 'country' : cls === 'spur' ? 'spur' : 'highway');
export const isMinor = (cls: EdgeClass): boolean => cls === 'country' || cls === 'spur';

export interface MNode {
  key: string;
  x: number;
  z: number;
  /** natural ground at the node */
  baseY: number;
  kind: NodeKind;
  name: string;
  i: number;
  j: number;
  /** exits: departure direction into the network */
  fixedDir: V2 | null;
  /** exits / bridge midpoint: road height is fixed */
  fixedY: number | null;
  exitTag?: string;
}

export interface EdgeRef {
  key: string;
  a: string;
  b: string;
  cls: EdgeClass;
  forced: boolean;
  coastal: CoastKind;
  sea: boolean;
  /** optional-edge hash in [0,1) */
  h: number;
  /** R01: metres of sea / lake water along the straight node-to-node chord (0 = dry; > 0 → a bridge crossing) */
  water: number;
  /** R01-b · S08 hook: the mega-bridge across sea `mega` ('halcyon'): an exception to the lattice + water rules */
  mega?: string;
  /** R01-b · Narrows: a sky-high crossing (deck skyDeck over the channel centre (x, z) ± half, ramps on viaducts,
   * straight plan, a cable-stayed main span) */
  sky?: { x: number; z: number; half: number; main: number; name: string; id: string };
  /** R01-c · site spur ending at a viewpoint gate facing (x, z) (ABSOLUTE): turning circle + name board at node a */
  vista?: { x: number; z: number };
  /** ASK-T3 (O02) · island causeway (causeways.ts): low trestle deck + a humpback navigation arch over the middle */
  causeway?: { id: string; name: string; island: string; gap: number };
  /** T5-N09 · Switchback Pass (pass.ts): a forced hairpin-ladder route over a highway tunnel; bbox ABSOLUTE */
  pass?: { id: string; name: string; alt: number; minX: number; minZ: number; maxX: number; maxZ: number };
  /** T5-N07 · Sea Tube (seatube.ts): this lattice edge crosses too much water for a bridge and goes UNDER it (an
   *  immersed-tube motorway). wa / wb = chord metres from node a to the first / last wet sample. */
  tube?: { id: string; name: string; wa: number; wb: number };
}

/** How an edge leaves a node. */
export interface EdgeEnd {
  dir: V2; // unit departure direction (into the edge)
  grade: number; // rise per metre moving away from the node along the edge
  lin: number; // m of exactly linear profile (and straight plan for main edges) from the node
  main: boolean; // through road (straight start) vs branch (peels off)
  fork: number; // m of fork zone (no median / barriers / markings, flat, unbanked) — junctions only
  lanes: number; // lanes per direction at the node
  exit: boolean; // node is a city exit (world road continues)
  /** R01: m of the edge start covered by the crossing road (no pavement mesh there: T-junctions / side roads) */
  trim?: number;
}

export interface EdgeDesc {
  ref: EdgeRef;
  a: MNode;
  b: MNode;
  ya: number;
  yb: number;
  endA: EdgeEnd;
  endB: EdgeEnd;
  lanes: number;
}

/** City exits (absolute) — must match the world module's CityData.exits (verified at runtime). */
export const EXITS: Record<string, { x: number; y: number; z: number; dir: V2; tag: string; name: string }> = {
  xN: { x: 0, y: 0.03, z: -420, dir: { x: 0, z: -1 }, tag: 'north', name: 'Coastline North' },
  xE: { x: 420, y: 0.03, z: -150, dir: { x: 1, z: 0 }, tag: 'east', name: 'Coastline East' },
  xCE: { x: 420, y: 0, z: 272, dir: { x: 1, z: 0 }, tag: 'coastEast', name: 'Beach Boulevard' },
  xW: { x: -420, y: 0.03, z: -150, dir: { x: -1, z: 0 }, tag: 'west', name: 'Coastline West' },
  xA: { x: -700, y: 1.2, z: 145, dir: { x: 1, z: 0 }, tag: 'airport', name: 'Airport' },
};

const PLACE_NAMES = [
  'Saltmere', 'Pinecrest', 'Cobalt Bay', 'Highridge', 'Larkspur', 'Marlow Pass', 'Vista Alta', 'Driftwood',
  'Coral Point', 'Ember Falls', 'Northgate', 'Sundown', 'Gullhaven', 'Brightwater', 'Juniper Gap', 'Stonebrook',
  'Aster Vale', 'Redcliff', 'Moonharbor', 'Fernwick', 'Glassmere', 'Kestrel Rock', 'Lumen Ridge', 'Oakhollow',
  'Pebble Cove', 'Quillon', 'Ravensford', 'Silverpine', 'Tidewater', 'Umber Flats', 'Velvet Hills', 'Willowmere',
  'Yarrow Heights', 'Zephyr Point', 'Amberlee', 'Bluehaven', 'Cinder Peak', 'Dunmore', 'Elderglen', 'Foxbridge',
  'Granite Run', 'Hollowell', 'Ivory Coast Rd', 'Jasper Lake', 'Kingsfold', 'Lowtide', 'Mistral', 'Nettlefield',
];

export const cfg = () => CONFIG.highway;

const hash01 = (...v: number[]) => hash32(...v) / 4294967296;

export function parseIJ(key: string): [number, number] | null {
  const c = key.indexOf(',');
  if (c < 0) return null;
  return [Number(key.slice(0, c)), Number(key.slice(c + 1))];
}

/** Lattice junction key of (i, j). */
export const ij = (i: number, j: number) => `${i},${j}`;

/** The Lake City shore keeps its part-3 coastal nodes on row 0 up to this column / on column −1 up to this row. */
const SHORE_I1 = 2;
const SHORE_J1 = 2;

/** True when lattice junction (i, j) exists (dry land, clear of the city / home airport; memoized). */
export function nodeExistsIJ(i: number, j: number): boolean {
  return getNode(ij(i, j)) !== null;
}

/** Lattice column of the coastal-bridge edge (row 0). */
const bridgeCol = () => Math.max(1, Math.floor(cfg().bridgeCenterX / cfg().cell));

// ───────────────────────────── caches ─────────────────────────────
const nodeCache = new Map<string, MNode | null>();
const incidentCache = new Map<string, EdgeRef[]>();
const rescueCache = new Map<string, Set<string>>();
const presentCache = new Map<string, EdgeRef[]>();
const yCache = new Map<string, number>();
const frameCache = new Map<string, Map<string, EdgeEnd>>();
const descCache = new Map<string, EdgeDesc>();
const waterCache = new Map<string, number>();
const megaCache = new Map<string, MegaBridge | null>();
onSeedChange(() => {
  nodeCache.clear();
  incidentCache.clear();
  rescueCache.clear();
  presentCache.clear();
  yCache.clear();
  frameCache.clear();
  descCache.clear();
  waterCache.clear();
  megaCache.clear();
});
function trimCaches(): void {
  // bounded memory for endless travel (workers keep these forever otherwise). ASK-T1 (Z08-f): every map is checked on
  // every insert (it was only when nodeCache passed 12000: a 10-min flight never got there, the edge maps just grew);
  // the working set is ~50 junctions around the focus (4 km cells, 7.5 km route radius) + site / nav look-ups
  const lim = 2500;
  for (const m of [nodeCache, incidentCache, rescueCache, presentCache, yCache, frameCache, descCache, waterCache] as Map<string, unknown>[]) {
    if (m.size > lim) {
      let n = m.size - lim * 0.75;
      for (const k of m.keys()) {
        m.delete(k);
        if (--n <= 0) break;
      }
    }
  }
}

// ───────────────────────────── nodes ─────────────────────────────
export function getNode(key: string): MNode | null {
  const seed = checkSeed();
  const c = nodeCache.get(key);
  if (c !== undefined) return c;
  const n = buildNode(key, seed);
  nodeCache.set(key, n); // invalid junctions (sea, lake, city) are cached too: they cost 25 terrain samples
  trimCaches();
  return n;
}

/** Inside the city / home-airport rectangles grown by m. */
export function nearHome(x: number, z: number, m: number): boolean {
  const cb = CONFIG.world.cityBounds, ab = CONFIG.world.airportBounds;
  if (x > cb.minX - m && x < cb.maxX + m && z > cb.minZ - m && z < cb.maxZ + m) return true;
  return x > ab.minX - m && x < ab.maxX + m && z > ab.minZ - m && z < ab.maxZ + m;
}

function buildNode(key: string, seed: number): MNode | null {
  const C = cfg();
  const ex = EXITS[key];
  if (ex) {
    const y = key === 'xA' ? (CONFIG.world as { airportElevation?: number }).airportElevation ?? ex.y : ex.y;
    return { key, x: ex.x, z: ex.z, baseY: y, kind: 'exit', name: ex.name, i: NaN, j: NaN, fixedDir: ex.dir, fixedY: y, exitTag: ex.tag };
  }
  if (key === 'bCB') {
    const x = C.bridgeCenterX;
    const z = coastZAt(x) + C.bridgeOffshore;
    return { key, x, z, baseY: H(x, z), kind: 'bridge', name: 'Coastal Bridge', i: NaN, j: NaN, fixedDir: null, fixedY: C.bridgeDeckY };
  }
  if (key === 'jCE') {
    const x = 1750;
    const z = Math.max(-400, Math.min(60, coastZAt(x) - 300));
    return { key, x, z, baseY: H(x, z), kind: 'junction', name: 'Seaview Junction', i: NaN, j: NaN, fixedDir: null, fixedY: null };
  }
  const p = parseIJ(key);
  if (!p || key.charCodeAt(0) === 99 /* 'c' */) return null;
  const [i, j] = p;
  if (!Number.isFinite(i) || !Number.isFinite(j) || (i === 0 && j === 0)) return null; // (0,0) is the city
  const cell = C.cell;
  const name = PLACE_NAMES[hash32(seed, 0x4e41, i, j) % PLACE_NAMES.length];
  // the Lake City shore: the part-3 coastal nodes (the old coastlines are kept exactly around the city by W01)
  if (j === 0 && i >= 1 && i <= SHORE_I1) {
    const x = i * cell + (hash01(seed, 21, i) * 2 - 1) * 0.08 * cell;
    const z = coastZAt(x) - C.coastInland;
    return { key, x, z, baseY: H(x, z), kind: 'coast', name, i, j, fixedDir: null, fixedY: null };
  }
  if (i === -1 && j >= 1 && j <= SHORE_J1) {
    const z = C.rowZ0 - j * cell + (hash01(seed, 22, j) * 2 - 1) * 0.08 * cell;
    const x = coastXAt(z) + C.coastInland;
    return { key, x, z, baseY: H(x, z), kind: 'coast', name, i, j, fixedDir: null, fixedY: null };
  }
  let jit = C.jitter;
  if (i === 0 && j === 1) jit *= 0.3;
  let x0 = i * cell + (hash01(seed, 11, i, j) * 2 - 1) * jit * cell;
  let z0 = C.rowZ0 - j * cell + (hash01(seed, 12, i, j) * 2 - 1) * jit * cell;
  const R = C.lowSearch * (i === 0 && j === 1 ? 0.5 : 1);
  const minSea = C.nodeMinSea ?? 150, clear = C.nodeClear ?? 1000;
  let best = Infinity, bx = x0, bz = z0, by = 0;
  for (let a = -2; a <= 2; a++) {
    for (let b = -2; b <= 2; b++) {
      const px = x0 + (a * R) / 2, pz = z0 + (b * R) / 2;
      const h = H(px, pz);
      const v = h + 0.05 * len2(a, b) * (R / 2);
      // never in (or right by) the sea, a lake, a river, the city or the home airport
      if (v >= best || h < 2 || nearHome(px, pz, clear) || !dryLand(px, pz, minSea)) continue;
      if (nearTableObstacle(px, pz, TABLE_CLEAR + 220)) continue; // ASK-T4 (B21): never under a chair / beside a table leg
      best = v;
      bx = px;
      bz = pz;
      by = h;
    }
  }
  if (best === Infinity) return null; // no dry land around this junction: it does not exist (W01)
  x0 = bx;
  z0 = bz;
  return { key, x: x0, z: z0, baseY: by, kind: 'lattice', name, i, j, fixedDir: null, fixedY: null };
}

// ───────────────────────────── edges ─────────────────────────────
function mkEdge(a: string, b: string, cls: EdgeClass, forced: boolean, coastal: CoastKind, sea: boolean, h: number, water = 0): EdgeRef {
  return { key: `${a}>${b}`, a, b, cls, forced, coastal, sea, h, water };
}

/** Metres of sea / lake along the straight chord a → b (sampled every 50 m; memoized per edge key). */
export function chordWater(key: string, A: { x: number; z: number }, B: { x: number; z: number }): number {
  const c = waterCache.get(key);
  if (c !== undefined) return c;
  const L = len2(B.x - A.x, B.z - A.z);
  const n = Math.max(2, Math.ceil(L / 50));
  let wet = 0;
  for (let k = 1; k < n; k++) {
    const x = A.x + ((B.x - A.x) * k) / n, z = A.z + ((B.z - A.z) * k) / n;
    const l = lakeAt(x, z);
    if (seaDist(x, z) < 0 || l === l) wet++;
  }
  const w = (wet * L) / n;
  waterCache.set(key, w);
  trimCaches();
  return w;
}

// ───────────────────────────── S08 hook: mega-bridges (R01-b) ─────────────────────────────
export interface MegaBridge {
  /** sea id ('halcyon') */
  sea: string;
  name: string;
  /** edge key "a>b" (a < b) and its two lattice junctions */
  key: string;
  a: string;
  b: string;
  /** chord length and metres of water along it */
  len: number;
  water: number;
}

type Lobe = { x: number; z: number; rx: number; rz: number };

/**
 * S08 hook · the ONE mega-bridge across a big sea (R01 adds it as an exception to the lattice + water rules): the
 * narrowest crossing ≤ `megaMaxLen` between two valid lattice junctions whose straight chord runs through the sea's
 * MIDDLE (lattice columns / rows over the central half of each basin lobe, so never a short hop across a tip), never
 * through the city or the home airport. PURE, deterministic per seed, memoized (~40 junction builds once).
 * Only the Halcyon Sea for now (noise seas far away: S08 follow-up, it would need a local search per sea).
 */
export function megaBridgeFor(seaId: string): MegaBridge | null {
  checkSeed();
  const c = megaCache.get(seaId);
  if (c !== undefined) return c;
  megaCache.set(seaId, null); // re-entrancy guard
  let res: MegaBridge | null = null;
  try {
    if (seaId === 'halcyon') res = searchHalcyon();
  } catch {
    res = null;
  }
  megaCache.set(seaId, res);
  return res;
}

/** Every mega-bridge (the list is tiny: one per big sea). */
export function megaBridges(): MegaBridge[] {
  const m = megaBridgeFor('halcyon');
  return m ? [m] : [];
}

/** From lattice cell (i, j) step (di, dj) over the sea: the first junction that exists (null when the walk hits land
 * without a junction — the city, the airport, a lake — or the lobe centre itself is land). */
function seaWalk(i: number, j: number, di: number, dj: number): string | null {
  const C = cfg();
  for (let k = 0; k <= 7; k++) {
    const ii = i + di * k, jj = j + dj * k;
    const key = ij(ii, jj);
    if (getNode(key)) return k === 0 ? null : key;
    if (k > 0 && seaDist(ii * C.cell, C.rowZ0 - jj * C.cell) > 0) return null;
  }
  return null;
}

function searchHalcyon(): MegaBridge | null {
  const geo = (CONFIG as unknown as { terrain?: { geo?: { homeSouth?: Lobe; homeWest?: Lobe } } }).terrain?.geo;
  const C = cfg();
  const maxLen = C.megaMaxLen ?? 20000, minWater = C.megaMinWater ?? 5000;
  const cell = C.cell;
  let best: MegaBridge | null = null;
  const consider = (ka: string | null, kb: string | null) => {
    if (!ka || !kb || ka === kb) return;
    const A = getNode(ka), B = getNode(kb);
    if (!A || !B) return;
    const len = len2(B.x - A.x, B.z - A.z);
    if (len > maxLen) return;
    for (let k = 1; k < 100; k++) {
      const t = k / 100;
      if (nearHome(A.x + (B.x - A.x) * t, A.z + (B.z - A.z) * t, 250)) return;
    }
    const a = ka < kb ? ka : kb, b = ka < kb ? kb : ka;
    const key = `${a}>${b}`;
    const water = chordWater(key, A, B);
    if (water < minWater || water < 0.6 * len) return;
    if (!best || water < best.water || (water === best.water && key < best.key)) best = { sea: 'halcyon', name: 'Halcyon Bridge', key, a, b, len, water };
  };
  for (const L of [geo?.homeSouth, geo?.homeWest]) {
    if (!L) continue;
    const ic = Math.round(L.x / cell), jc = Math.round((C.rowZ0 - L.z) / cell);
    // north–south crossings: lattice columns over the lobe's middle half
    for (let i = Math.ceil((L.x - 0.5 * L.rx) / cell); i <= Math.floor((L.x + 0.5 * L.rx) / cell); i++) consider(seaWalk(i, jc, 0, 1), seaWalk(i, jc, 0, -1));
    // east–west crossings: lattice rows over the lobe's middle half
    for (let j = Math.ceil((C.rowZ0 - L.z - 0.5 * L.rz) / cell); j <= Math.floor((C.rowZ0 - L.z + 0.5 * L.rz) / cell); j++) consider(seaWalk(ic, j, 1, 0), seaWalk(ic, j, -1, 0));
  }
  return best;
}

function megaEdge(m: MegaBridge): EdgeRef {
  const e = mkEdge(m.a, m.b, 'trunk', true, null, false, 0, m.water);
  e.mega = m.sea;
  return e;
}

// ───────────────────────────── T5-N07: Sea Tubes ─────────────────────────────
const TUBE_BIRDS = ['Kestrel', 'Heron', 'Osprey', 'Cormorant', 'Tern', 'Petrel', 'Gannet', 'Puffin', 'Albatross', 'Curlew', 'Plover', 'Shearwater', 'Skua', 'Merlin', 'Egret', 'Dunlin'];
const TUBE_WATERS = ['Strait', 'Sound', 'Channel', 'Deep', 'Reach', 'Narrows'];
/** Distance² between segments p0p1 and q0q1 (2D, sampled: cheap enough for one check per tube roll). */
function segDist2(p0: V2, p1: V2, q0: V2, q1: V2): number {
  let best = Infinity;
  for (let k = 0; k <= 16; k++) {
    const t = k / 16, x = p0.x + (p1.x - p0.x) * t, z = p0.z + (p1.z - p0.z) * t;
    const dx = q1.x - q0.x, dz = q1.z - q0.z, l2 = dx * dx + dz * dz;
    let u = l2 > 1e-9 ? ((x - q0.x) * dx + (z - q0.z) * dz) / l2 : 0;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    const ex = q0.x + dx * u - x, ez = q0.z + dz * u - z;
    best = Math.min(best, ex * ex + ez * ez);
  }
  return best;
}

/**
 * T5-N07 · a dropped water crossing that goes UNDER the water instead (PURE, seeded per edge): water run within
 * [minWater, maxWater], the hash under `probability`, never through home, never beside the Halcyon mega-bridge, and
 * both junctions far enough from the shore for the portal ramps at `grade`. Cheap: one 50 m chord scan.
 */
/** Probe counters (why candidates were rejected). */
export const tubeStats = { cand: 0, water: 0, roll: 0, home: 0, dry: 0, ramps: 0, mega: 0, ok: 0 };
function tubeRoll(key: string, A: MNode, B: MNode, water: number, seed: number, i0: number, j0: number, i1: number, j1: number): EdgeRef['tube'] | null {
  const T = cfg().tube;
  tubeStats.cand++;
  if (!T?.on || water < T.minWater || water > T.maxWater) return (tubeStats.water++, null);
  if (hash01(seed, 0x7b0e, i0, j0, i1, j1) >= T.probability) return (tubeStats.roll++, null);
  const L = len2(B.x - A.x, B.z - A.z);
  const n = Math.max(2, Math.ceil(L / 50));
  let first = -1, last = -1, lvl = 0;
  for (let k = 1; k < n; k++) {
    const x = A.x + ((B.x - A.x) * k) / n, z = A.z + ((B.z - A.z) * k) / n;
    if (nearHome(x, z, 300)) return (tubeStats.home++, null);
    const l = lakeAt(x, z);
    if (seaDist(x, z) < 0 || l === l) {
      if (first < 0) {
        first = k;
        lvl = l === l ? l : CONFIG.world.waterLevel;
      }
      last = k;
    }
  }
  if (first < 0) return (tubeStats.dry++, null);
  const wa = ((first - 0.5) * L) / n, wb = ((last + 0.5) * L) / n;
  // the portal may sit right at the shore (the road dives on under the shallows): the ramp only has to get from the
  // junction down to the water surface
  const need = (y: number) => Math.max(0, y - lvl - 2) / (T.grade * 1.4) + 120;
  if (wa < need(A.baseY) || L - wb < need(B.baseY)) return (tubeStats.ramps++, null);
  for (const m of megaBridges()) {
    if (m.a === A.key || m.b === A.key || m.a === B.key || m.b === B.key) return (tubeStats.mega++, null);
    const MA = getNode(m.a), MB = getNode(m.b);
    if (MA && MB && segDist2(A, B, MA, MB) < 3000 * 3000) return (tubeStats.mega++, null);
  }
  tubeStats.ok++;
  const h = hash32(seed, 0x7b0f, i0, j0, i1, j1);
  const name = `${TUBE_BIRDS[h % TUBE_BIRDS.length]} ${TUBE_WATERS[(h >>> 8) % TUBE_WATERS.length]} Tunnel`;
  return { id: key.replace(/,/g, '_').replace('>', '-'), name, wa, wb };
}

function latticeEdge(i0: number, j0: number, i1: number, j1: number, seed: number): EdgeRef | null {
  const a = ij(i0, j0), b = ij(i1, j1);
  const A = getNode(a), B = getNode(b);
  if (!A || !B) return null;
  const h = hash01(seed, 0x5eed, i0, j0, i1, j1);
  const horiz = j0 === j1;
  const key = `${a}>${b}`;
  // W01 water rule: long crossings don't exist (the rescue rule picks another neighbour), short ones are bridges
  const water = chordWater(key, A, B);
  if (water > (cfg().maxWaterCrossing ?? 1200)) {
    // T5-N07: some of the dropped crossings go UNDER the water (a Sea Tube: forced, same class as the edge would be)
    const tube = tubeRoll(key, A, B, water, seed, i0, j0, i1, j1);
    if (!tube) return null;
    const e = mkEdge(a, b, (horiz && j0 === 0 && i0 >= 1) || (!horiz && (i0 === -1 || i0 === 0) && j0 >= 1) ? 'trunk' : 'branch', true, null, false, h, water);
    e.tube = tube;
    return e;
  }
  const shore = A.kind === 'coast' && B.kind === 'coast';
  if (horiz && j0 === 0 && i0 >= 1) return mkEdge(a, b, 'trunk', true, shore ? 'south' : null, false, h, water); // lakeshore trunk → east
  if (!horiz && i0 === -1 && j0 >= 1) return mkEdge(a, b, 'trunk', true, shore ? 'west' : null, false, h, water); // west shore → north
  if (horiz && i0 === -1 && j0 === 1) return mkEdge(a, b, 'trunk', true, null, false, h, water); // coastal west past the airport
  if (!horiz && i0 === 0 && j0 >= 1) return mkEdge(a, b, 'trunk', true, null, false, h, water); // mountain highway north
  return mkEdge(a, b, 'branch', false, null, false, h, water);
}

/** All potential edges touching a node (present or not). */
export function incident(key: string): EdgeRef[] {
  const seed = checkSeed();
  const c = incidentCache.get(key);
  if (c) return c;
  const out: EdgeRef[] = [];
  const ib = bridgeCol();
  switch (key) {
    case 'xN':
      out.push(mkEdge('xN', '0,1', 'trunk', true, null, false, 0));
      break;
    case 'xE':
      out.push(mkEdge('xE', 'jCE', 'trunk', true, null, false, 0));
      break;
    case 'xCE':
      out.push(mkEdge('xCE', 'jCE', 'link', true, null, false, 0));
      break;
    case 'xW':
    case 'xA':
      out.push(mkEdge('xW', 'xA', 'link', true, null, false, 0)); // city west exit ↔ airport access road
      break;
    case 'jCE':
      out.push(mkEdge('xE', 'jCE', 'trunk', true, null, false, 0));
      out.push(mkEdge('jCE', '1,0', 'trunk', true, 'south', false, 0));
      out.push(mkEdge('xCE', 'jCE', 'link', true, null, false, 0));
      break;
    case 'bCB':
      out.push(mkEdge(ij(ib, 0), 'bCB', 'trunk', true, 'south', true, 0));
      out.push(mkEdge('bCB', ij(ib + 1, 0), 'trunk', true, 'south', true, 0));
      break;
    default: {
      const p = parseIJ(key);
      if (!p || !getNode(key)) break;
      const [i, j] = p;
      // right
      if (j === 0 && i === ib) out.push(mkEdge(key, 'bCB', 'trunk', true, 'south', true, 0));
      else {
        const e = latticeEdge(i, j, i + 1, j, seed);
        if (e) out.push(e);
      }
      // left
      if (j === 0 && i - 1 === ib) out.push(mkEdge('bCB', key, 'trunk', true, 'south', true, 0));
      else if (j === 0 && i === 1) out.push(mkEdge('jCE', key, 'trunk', true, 'south', false, 0));
      else {
        const e = latticeEdge(i - 1, j, i, j, seed);
        if (e) out.push(e);
      }
      // up (north = j + 1)
      {
        const e = latticeEdge(i, j, i, j + 1, seed);
        if (e) out.push(e);
      }
      // down
      if (i === 0 && j === 1) out.push(mkEdge('xN', key, 'trunk', true, null, false, 0));
      else {
        const e = latticeEdge(i, j - 1, i, j, seed);
        if (e) out.push(e);
      }
      // R01-b · S08 hook: the mega-bridge across the Halcyon Sea (an exception edge between two far junctions)
      for (const m of megaBridges()) if (m.a === key || m.b === key) out.push(megaEdge(m));
    }
  }
  incidentCache.set(key, out);
  trimCaches();
  return out;
}

function rescueSet(key: string): Set<string> {
  const c = rescueCache.get(key);
  if (c) return c;
  const chance = cfg().edgeChance;
  const inc = incident(key);
  let deg0 = 0;
  const absent: EdgeRef[] = [];
  for (const e of inc) {
    if (e.forced || e.h < chance) deg0++;
    else absent.push(e);
  }
  const set = new Set<string>();
  if (deg0 < 2) {
    absent.sort((a, b) => a.h - b.h);
    for (let k = 0; k < Math.min(2 - deg0, absent.length); k++) set.add(absent[k].key);
  }
  rescueCache.set(key, set);
  trimCaches();
  return set;
}

export function edgePresent(e: EdgeRef): boolean {
  if (e.forced) return true;
  if (e.h < cfg().edgeChance) return true;
  return rescueSet(e.a).has(e.key) || rescueSet(e.b).has(e.key);
}

/** Present edges touching a node. */
export function presentIncident(key: string): EdgeRef[] {
  checkSeed();
  const c = presentCache.get(key);
  if (c) return c;
  const out = incident(key).filter(edgePresent);
  presentCache.set(key, out);
  trimCaches();
  return out;
}

export function otherEnd(e: EdgeRef, key: string): string {
  return e.a === key ? e.b : e.a;
}

/** Edge by key (null if it does not exist / is not present). */
export function edgeByKey(key: string): EdgeRef | null {
  const k = key.indexOf('>');
  if (k < 0) return null;
  const a = key.slice(0, k);
  for (const e of presentIncident(a)) if (e.key === key) return e;
  return null;
}

// ───────────────────────────── heights ─────────────────────────────
const RELAX_ROUNDS = 4;

function initialY(n: MNode): number {
  if (n.fixedY !== null) return n.fixedY;
  let y = n.baseY;
  if (n.kind === 'coast' || n.key === 'jCE') y = Math.max(y, cfg().coastMinY);
  return Math.max(y, 3);
}

/** Road height at a node (relaxed so neighbouring nodes are reachable within the grade limit). */
export function nodeY(key: string, round = RELAX_ROUNDS): number {
  checkSeed();
  const ck = key + '#' + round;
  const c = yCache.get(ck);
  if (c !== undefined) return c;
  const n = getNode(key)!;
  let y: number;
  if (round === 0 || n.fixedY !== null) y = initialY(n);
  else {
    const y0 = nodeY(key, round - 1);
    let lo = -Infinity, hi = Infinity;
    const G = cfg().designGrade * 0.85;
    for (const e of presentIncident(key)) {
      const o = getNode(otherEnd(e, key));
      if (!o) continue;
      const d = Math.max(200, len2(o.x - n.x, o.z - n.z) * 1.02 - 480);
      const yo = nodeY(o.key, round - 1);
      lo = Math.max(lo, yo - G * d);
      hi = Math.min(hi, yo + G * d);
    }
    // pull high nodes down (tunnels under mountains) rather than lifting valley nodes onto viaducts
    y = Math.min(y0, hi);
    if (lo <= hi && y < lo) y = lo;
  }
  yCache.set(ck, y);
  trimCaches();
  return y;
}

// ───────────────────────────── node frames ─────────────────────────────
const CLASS_RANK: Record<EdgeClass, number> = { trunk: 2, branch: 1, link: 0, country: -1, spur: -2 };

/**
 * Departure direction/grade/linear-zone of every present edge at a node. EMPTY for a junction without present edges
 * (every neighbour across water / missing and nothing to rescue: an isolated junction) or a key that is no node:
 * callers (T-links, spur joins, edge descriptors) read that as "no highway here" — a pure query never throws.
 */
export function nodeFrame(key: string): Map<string, EdgeEnd> {
  checkSeed();
  const c = frameCache.get(key);
  if (c) return c;
  const out = new Map<string, EdgeEnd>();
  const n = getNode(key);
  if (!n) return out;
  const C = cfg();
  const lanesOf = (e: EdgeRef) => (e.cls === 'link' ? 2 : C.lanes);
  const u: { e: EdgeRef; o: MNode; x: number; z: number; d: number }[] = [];
  for (const e of presentIncident(key)) {
    const o = getNode(otherEnd(e, key));
    if (!o) continue;
    const dx = o.x - n.x, dz = o.z - n.z, l = len2(dx, dz) || 1;
    u.push({ e, o, x: dx / l, z: dz / l, d: l });
  }
  if (u.length === 0) {
    // isolated junction: no frame (the 3+ branch below would read u[0] / u[1])
  } else if (n.fixedDir) {
    for (const it of u) out.set(it.e.key, { dir: n.fixedDir, grade: 0, lin: key === 'xW' || key === 'xA' ? 25 : 170, main: true, fork: 0, lanes: 2, exit: true });
  } else if (u.length === 1) {
    out.set(u[0].e.key, { dir: { x: u[0].x, z: u[0].z }, grade: 0, lin: 120, main: true, fork: 0, lanes: lanesOf(u[0].e), exit: false });
  } else if (u.length === 2) {
    const [p, q] = u;
    let tx = q.x - p.x, tz = q.z - p.z;
    let tl = len2(tx, tz);
    if (tl < 1e-3) {
      tx = -p.z;
      tz = p.x;
      tl = 1;
    }
    tx /= tl;
    tz /= tl;
    const yp = nodeY(p.o.key), yq = nodeY(q.o.key);
    const g = Math.max(-0.03, Math.min(0.03, (yq - yp) / (p.d + q.d)));
    out.set(q.e.key, { dir: { x: tx, z: tz }, grade: g, lin: 90, main: true, fork: 0, lanes: lanesOf(q.e), exit: false });
    out.set(p.e.key, { dir: { x: -tx, z: -tz }, grade: -g, lin: 90, main: true, fork: 0, lanes: lanesOf(p.e), exit: false });
  } else {
    // junction: main pair = highest class, most opposite
    let best = -Infinity, bp = 0, bq = 1;
    for (let a = 0; a < u.length; a++)
      for (let b = a + 1; b < u.length; b++) {
        const score = (CLASS_RANK[u[a].e.cls] + CLASS_RANK[u[b].e.cls]) * 10 - (u[a].x * u[b].x + u[a].z * u[b].z);
        if (score > best) {
          best = score;
          bp = a;
          bq = b;
        }
      }
    const p = u[bp], q = u[bq];
    let tx = q.x - p.x, tz = q.z - p.z;
    const tl = len2(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    const FORK = 260;
    out.set(q.e.key, { dir: { x: tx, z: tz }, grade: 0, lin: FORK, main: true, fork: FORK, lanes: lanesOf(q.e), exit: false });
    out.set(p.e.key, { dir: { x: -tx, z: -tz }, grade: 0, lin: FORK, main: true, fork: FORK, lanes: lanesOf(p.e), exit: false });
    const branches = u.filter((_, k) => k !== bp && k !== bq);
    // each branch peels off along +t or −t (whichever is closer to its chord); two branches take opposite sides
    const pref = branches.map((b) => b.x * tx + b.z * tz);
    const sides: number[] = pref.map((d) => (d >= 0 ? 1 : -1));
    if (branches.length >= 2 && sides[0] === sides[1]) {
      if (Math.abs(pref[0]) < Math.abs(pref[1])) sides[0] = -sides[0];
      else sides[1] = -sides[1];
    }
    branches.forEach((b, k) => {
      out.set(b.e.key, { dir: { x: tx * sides[k], z: tz * sides[k] }, grade: 0, lin: FORK, main: false, fork: FORK, lanes: lanesOf(b.e), exit: false });
    });
  }
  frameCache.set(key, out);
  trimCaches();
  return out;
}

export function edgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const c = descCache.get(key);
  if (c) return c;
  const ref = edgeByKey(key);
  if (!ref) return null;
  const a = getNode(ref.a), b = getNode(ref.b);
  if (!a || !b) return null;
  const endA = nodeFrame(a.key).get(key), endB = nodeFrame(b.key).get(key);
  if (!endA || !endB) return null;
  const d: EdgeDesc = { ref, a, b, ya: nodeY(a.key), yb: nodeY(b.key), endA, endB, lanes: ref.cls === 'link' ? 2 : cfg().lanes };
  descCache.set(key, d);
  trimCaches();
  return d;
}

/** Lattice index range covering an absolute rectangle (inclusive). */
export function latticeRange(minX: number, minZ: number, maxX: number, maxZ: number): { i0: number; i1: number; j0: number; j1: number } {
  const C = cfg();
  return {
    i0: Math.floor(minX / C.cell) - 1,
    i1: Math.ceil(maxX / C.cell) + 1,
    j0: Math.floor((C.rowZ0 - maxZ) / C.cell) - 1,
    j1: Math.ceil((C.rowZ0 - minZ) / C.cell) + 1,
  };
}

/**
 * ASK-T1 (Z09-d) · `edgesNearRect(rect, reach).filter((e) => test(nodeA, nodeB))`, EXACTLY, but the test runs before
 * the edge's presence: presence = the rescue rule = the neighbours' neighbours (most of a cold region's lattice
 * cost), so chords the caller doesn't care about (far from an airport pad / a country junction) never pay it.
 * `first`: stop at the first hit (an "any" query). Order may differ from edgesNearRect. Falls back to the full
 * query near the south-coast rows (special edges), the city exits and a mega-bridge.
 */
export function edgesNearRectWhere(
  minX: number, minZ: number, maxX: number, maxZ: number, reach: number, test: (a: MNode, b: MNode) => boolean, first = false,
): EdgeRef[] {
  checkSeed();
  const out: EdgeRef[] = [];
  const x0 = minX - reach, z0 = minZ - reach, x1 = maxX + reach, z1 = maxZ + reach;
  const r = latticeRange(x0, z0, x1, z1);
  let slow = r.j0 <= 1 || (x0 < 9000 && x1 > -1500 && z0 < 1500 && z1 > -3500);
  if (!slow) {
    for (const m of megaBridges()) {
      const A = getNode(m.a), B = getNode(m.b);
      if (!A || !B) continue;
      const p = reach + 1500;
      const near = !(Math.max(A.x, B.x) + p < minX || Math.min(A.x, B.x) - p > maxX || Math.max(A.z, B.z) + p < minZ || Math.min(A.z, B.z) - p > maxZ);
      const ia = parseIJ(m.a), ib = parseIJ(m.b);
      const inR = (q: [number, number] | null) => !!q && q[0] >= r.i0 - 1 && q[0] <= r.i1 + 1 && q[1] >= r.j0 - 1 && q[1] <= r.j1 + 1;
      if (near || inR(ia) || inR(ib)) slow = true;
    }
  }
  if (slow) {
    for (const e of edgesNearRect(minX, minZ, maxX, maxZ, reach)) {
      const a = getNode(e.a), b = getNode(e.b);
      if (a && b && test(a, b)) {
        out.push(e);
        if (first) break;
      }
    }
    return out;
  }
  const done = new Set<string>();
  // one lattice chord a → b (a = the lower / left junction, like latticeEdge): edgesNearRect's pad filter, the
  // caller's test, then presence
  const chord = (aKey: string, bKey: string): boolean => {
    const key = `${aKey}>${bKey}`;
    if (done.has(key)) return false;
    done.add(key);
    const a = getNode(aKey), b = getNode(bKey);
    if (!a || !b) return false;
    const len = len2(b.x - a.x, b.z - a.z);
    const pad = reach + 0.42 * len + 900;
    if (Math.max(a.x, b.x) + pad < minX || Math.min(a.x, b.x) - pad > maxX) return false;
    if (Math.max(a.z, b.z) + pad < minZ || Math.min(a.z, b.z) - pad > maxZ) return false;
    if (!test(a, b)) return false;
    for (const e of incident(aKey)) if (e.key === key) {
      if (!edgePresent(e)) return false;
      out.push(e);
      return true;
    }
    return false; // no such edge (a long water crossing)
  };
  for (let j = r.j0; j <= r.j1; j++)
    for (let i = r.i0; i <= r.i1; i++) {
      const k = ij(i, j);
      if (!getNode(k)) continue;
      const hit = chord(k, ij(i + 1, j));
      if (hit && first) return out;
      const hit2 = chord(ij(i - 1, j), k);
      if (hit2 && first) return out;
      const hit3 = chord(k, ij(i, j + 1));
      if (hit3 && first) return out;
      const hit4 = chord(ij(i, j - 1), k);
      if (hit4 && first) return out;
    }
  return out;
}

/** Keys of all present edges whose endpoints' lattice cells intersect the (expanded) rectangle. */
export function edgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, reach: number): EdgeRef[] {
  checkSeed();
  const r = latticeRange(minX - reach, minZ - reach, maxX + reach, maxZ + reach);
  const seen = new Map<string, EdgeRef>();
  const consider = (key: string) => {
    for (const e of presentIncident(key)) if (!seen.has(e.key)) seen.set(e.key, e);
  };
  for (let j = r.j0; j <= r.j1; j++)
    for (let i = r.i0; i <= r.i1; i++) if (nodeExistsIJ(i, j)) consider(ij(i, j));
  // specials near the city / south coast
  if (minX - reach < 9000 && maxX + reach > -1500 && minZ - reach < 1500 && maxZ + reach > -3500) {
    for (const k of ['xN', 'xE', 'xCE', 'xW', 'xA', 'jCE', 'bCB']) consider(k);
  }
  // R01-b: a mega-bridge whose junctions lie far outside the rectangle still crosses it (the pad filter below decides)
  for (const m of megaBridges()) {
    const A = getNode(m.a), B = getNode(m.b);
    if (!A || !B || seen.has(m.key)) continue;
    const p = reach + 1500;
    if (Math.max(A.x, B.x) + p < minX || Math.min(A.x, B.x) - p > maxX || Math.max(A.z, B.z) + p < minZ || Math.min(A.z, B.z) - p > maxZ) continue;
    consider(m.a);
  }
  const out: EdgeRef[] = [];
  for (const e of seen.values()) {
    const a = getNode(e.a), b = getNode(e.b);
    if (!a || !b) continue;
    const len = len2(b.x - a.x, b.z - a.z);
    const pad = reach + 0.42 * len + 900;
    if (Math.max(a.x, b.x) + pad < minX || Math.min(a.x, b.x) - pad > maxX) continue;
    if (Math.max(a.z, b.z) + pad < minZ || Math.min(a.z, b.z) - pad > maxZ) continue;
    out.push(e);
  }
  return out;
}
