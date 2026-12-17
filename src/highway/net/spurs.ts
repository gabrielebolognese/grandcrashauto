import { CONFIG } from '../../config';
import { airportGate, airportSitesInRect, knownAirportSitesInRect, type AirportSite } from '../../features/airports/gen';
import { checkSeed, onSeedChange } from './terrainSample';
import { chordWater, getNode, latticeRange, presentIncident, type EdgeClass, type EdgeDesc, type EdgeEnd, type EdgeRef, type MNode } from './lattice';
import { cNodeFrame, cNodeY, ccfg, countryCellKeys, countryHalf, getCNode, hwJunctionTangent, isCountryNode } from './country';
import { len2 } from '../../core/math';

/**
 * R01 slice C · Spurs (PURE, worker-safe, ABSOLUTE): every structure site with a gate gets an access road from its
 * gate to the nearest country junction (or highway junction) within `CONFIG.highway.spur.maxLen` (country-road
 * geometry; the next candidate when the first one is too steep or across water).
 *  - Gate sources: S02 airports (built in) + `registerSpurSource()`: R01-b Narrows bridgeheads (narrows.ts), R01-c
 *    structure sites (siteGates.ts: S01 / W05 `sitesInRect` gates; the main thread primes them from netWorker.ts).
 *  - Keys: gate node "g:<source>.<id>", spur edge "g:<source>.<id>>c3,4". The spur never changes the target
 *    junction's own frame (it joins as a side road with a trim), so the rest of the network is independent of sites.
 */

export interface SpurGate {
  /** "g:<source>.<id>" (no '>' or ',' inside) */
  key: string;
  x: number;
  z: number;
  /** road height at the gate */
  y: number;
  /** unit direction out of the site */
  dirX: number;
  dirZ: number;
  name: string;
  /** road class of its access road (default 'spur', a dead end; R01-b Narrows bridgeheads: 'country', a through road) */
  cls?: EdgeClass;
  /** R01-c · a viewpoint gate (wonders, landmarks): the point it faces (ABSOLUTE site centre) → turning circle + board */
  vista?: { x: number; z: number };
  /** m of straight, flat lead out of the gate (default 30; B19 wall gates: through the tunnel) */
  lin?: number;
  /** min cosine between dir and the direction to the target junction (default -0.2: anything not behind the site) */
  front?: number;
}

/** A PURE gate source: push the gates of every site whose gate lies in the ABSOLUTE rectangle. `known` = the main
 * thread asks: only return sites that are cheap to know right now (never run an expensive placement). */
export type SpurSource = (minX: number, minZ: number, maxX: number, maxZ: number, out: SpurGate[], known: boolean) => void;

const sources: SpurSource[] = [];

/** Register a PURE gate source at module load of a worker-safe gen file (workers + main thread must agree). */
export function registerSpurSource(fn: SpurSource): void {
  sources.push(fn);
}

const clean = (s: string) => s.replace(/[>,]/g, '_');

const AIRPORTS: SpurSource = (minX, minZ, maxX, maxZ, out, known) => {
  const list: AirportSite[] = known ? knownAirportSitesInRect(minX - 2500, minZ - 2500, maxX + 2500, maxZ + 2500) : airportSitesInRect(minX - 2500, minZ - 2500, maxX + 2500, maxZ + 2500);
  for (const s of list) {
    if (s.kind === 'branch') continue; // T4 hook (B16): no road spur up to a branch airstrip on a titan limb
    if (s.kind === 'island') continue; // T3 hook (O02-b): resort island airstrips are offshore (no road across the sea)
    const g = airportGate(s);
    const x = g.x + g.dirX * 14, z = g.z + g.dirZ * 14; // just outside the gate arm
    if (x < minX || x > maxX || z < minZ || z > maxZ) continue;
    out.push({ key: `g:apt.${clean(s.id)}`, x, z, y: g.y, dirX: g.dirX, dirZ: g.dirZ, name: s.name });
  }
};
sources.push(AIRPORTS);

// ───────────────────────────── caches ─────────────────────────────
const gates = new Map<string, SpurGate>();
const targets = new Map<string, EdgeRef | null>();
const descs = new Map<string, EdgeDesc>();
/** R01-b: highway junction → gate keys of the spurs that join it (their guardrail / median gaps; main thread) */
const hwJoins = new Map<string, Set<string>>();
onSeedChange(() => {
  gates.clear();
  targets.clear();
  descs.clear();
  hwJoins.clear();
});
function bound(m: Map<string, unknown>, lim: number): void {
  if (m.size <= lim) return;
  let n = m.size - lim * 0.75;
  for (const k of m.keys()) {
    m.delete(k);
    if (--n <= 0) break;
  }
}

/** Gates in the rectangle (every source); remembered so their spur keys resolve later. */
export function gatesInRect(minX: number, minZ: number, maxX: number, maxZ: number, known: boolean): SpurGate[] {
  checkSeed();
  const out: SpurGate[] = [];
  for (const fn of sources) {
    const n0 = out.length;
    try {
      fn(minX, minZ, maxX, maxZ, out, known);
    } catch {
      out.length = n0;
    }
  }
  for (const g of out) gates.set(g.key, g);
  bound(gates, 4000);
  return out;
}

/** The gate node of a spur (fixed height and departure direction). */
export function gateNode(key: string): MNode | null {
  const g = gates.get(key);
  if (!g) return null;
  return { key, x: g.x, z: g.z, baseY: g.y, kind: 'gate', name: g.name, i: NaN, j: NaN, fixedDir: { x: g.dirX, z: g.dirZ }, fixedY: g.y };
}

/** The spur edge of a gate (memoized): nearest suitable junction in front of the gate, else null. */
export function spurOf(g: SpurGate): EdgeRef | null {
  const c = targets.get(g.key);
  if (c !== undefined) return c;
  const R = CONFIG.highway.spur.maxLen;
  const G = ccfg().designGrade * 0.8;
  const cand: { key: string; n: MNode; d: number }[] = [];
  for (const k of countryCellKeys(g.x - R, g.z - R, g.x + R, g.z + R)) {
    const n = getCNode(k);
    if (n) cand.push({ key: k, n, d: len2(n.x - g.x, n.z - g.z) });
  }
  const lr = latticeRange(g.x - R, g.z - R, g.x + R, g.z + R);
  for (let j = lr.j0; j <= lr.j1; j++)
    for (let i = lr.i0; i <= lr.i1; i++) {
      const k = `${i},${j}`;
      const n = getNode(k);
      // highway junctions only as a fallback (a country junction is preferred: no guardrail in the way)
      if (n && (n.kind === 'lattice' || n.kind === 'coast')) cand.push({ key: k, n, d: len2(n.x - g.x, n.z - g.z) + 1500 });
    }
  cand.sort((a, b) => a.d - b.d || (a.key < b.key ? -1 : 1));
  let res: EdgeRef | null = null;
  for (const c2 of cand) {
    const d = len2(c2.n.x - g.x, c2.n.z - g.z);
    if (d > R || d < 160) continue;
    // in front of the gate (a spur never wraps around its own site)
    if ((c2.n.x - g.x) * g.dirX + (c2.n.z - g.z) * g.dirZ < (g.front ?? -0.2) * d) continue;
    if (Math.abs(cNodeY(c2.key) - g.y) > G * Math.max(0, d - 80)) continue; // too steep: next candidate
    // an isolated highway junction (every highway edge absent) is no way out: next candidate
    if (!isCountryNode(c2.key) && presentIncident(c2.key).length === 0) continue;
    const key = `${g.key}>${c2.key}`;
    const water = chordWater(key, g, c2.n);
    if (water > 260) continue;
    res = { key, a: g.key, b: c2.key, cls: g.cls ?? 'spur', forced: true, coastal: null, sea: false, h: 0, water, vista: g.vista };
    break;
  }
  targets.set(g.key, res);
  bound(targets, 4000);
  if (res && !isCountryNode(res.b)) {
    let s = hwJoins.get(res.b);
    if (!s) hwJoins.set(res.b, (s = new Set()));
    s.add(g.key);
    bound(hwJoins, 2000);
  }
  return res;
}

/**
 * R01-b · directions (unit, away from the junction) of the spurs known to join HIGHWAY junction hKey: the highway
 * chunks there open their guardrail / median for them (like the country T-links). Only spurs already resolved here
 * (main thread: Highways rebuilds the junction's end chunks when a new one registers).
 */
export function spurDirsAt(hKey: string): { x: number; z: number }[] {
  const s = hwJoins.get(hKey);
  if (!s || !s.size) return [];
  const n = getNode(hKey);
  if (!n) return [];
  const out: { x: number; z: number }[] = [];
  for (const gk of s) {
    const g = gates.get(gk);
    const e = g ? targets.get(gk) : null;
    if (!g || !e || e.b !== hKey) continue;
    out.push(joinEnd(n, g).dir);
  }
  return out;
}

/** Spur edges whose gate lies within maxLen of the rectangle (`known`: main thread, never place sites). */
export function spursNearRect(minX: number, minZ: number, maxX: number, maxZ: number, known: boolean): EdgeRef[] {
  const R = CONFIG.highway.spur.maxLen;
  const out: EdgeRef[] = [];
  for (const g of gatesInRect(minX - R, minZ - R, maxX + R, maxZ + R, known)) {
    const e = spurOf(g);
    if (!e) continue;
    const n = isCountryNode(e.b) ? getCNode(e.b) : getNode(e.b);
    if (!n) continue;
    const p = 300;
    if (Math.max(g.x, n.x) + p < minX || Math.min(g.x, n.x) - p > maxX || Math.max(g.z, n.z) + p < minZ || Math.min(g.z, n.z) - p > maxZ) continue;
    out.push(e);
  }
  return out;
}

/** How a spur joins its junction: a side road off the through road (country) or square off the highway. */
function joinEnd(target: MNode, g: SpurGate): EdgeEnd {
  let ux = g.x - target.x, uz = g.z - target.z;
  const ul = len2(ux, uz) || 1;
  ux /= ul;
  uz /= ul;
  let t: { x: number; z: number } | null = null;
  let trim = 0;
  if (isCountryNode(target.key)) {
    for (const e of cNodeFrame(target.key).values()) if (e.main && !(e.trim! > 0)) {
      t = e.dir;
      break;
    }
    trim = countryHalf() + 0.8;
  } else {
    // square off the highway (perpendicular to its through direction), after its paved width
    const C = CONFIG.highway;
    trim = C.medianHalf + C.innerShoulder + C.lanes * C.laneW + C.outerShoulder + 1.2;
    const th = hwJunctionTangent(target.key);
    if (th) {
      let px = -th.z, pz = th.x;
      if (px * ux + pz * uz < 0) {
        px = -px;
        pz = -pz;
      }
      return { dir: { x: px, z: pz }, grade: 0, lin: 25 + trim, main: true, fork: 0, lanes: 1, exit: false, trim };
    }
  }
  if (t) {
    const along = ux * t.x + uz * t.z;
    if (Math.abs(along) > Math.SQRT1_2) {
      const s = Math.sign(along);
      let px = -t.z, pz = t.x;
      if (px * ux + pz * uz < 0) {
        px = -px;
        pz = -pz;
      }
      ux = (t.x * s + px) * Math.SQRT1_2;
      uz = (t.z * s + pz) * Math.SQRT1_2;
    }
  }
  return { dir: { x: ux, z: uz }, grade: 0, lin: 30 + trim, main: true, fork: 0, lanes: 1, exit: false, trim };
}

/** Descriptor of a spur edge key (null when its gate is unknown here or it has no spur). */
export function spurEdgeDesc(key: string): EdgeDesc | null {
  checkSeed();
  const c = descs.get(key);
  if (c) return c;
  const k = key.indexOf('>');
  if (k < 0) return null;
  const g = gates.get(key.slice(0, k));
  if (!g) return null;
  const ref = spurOf(g);
  if (!ref || ref.key !== key) return null;
  const a = gateNode(g.key), b = isCountryNode(ref.b) ? getCNode(ref.b) : getNode(ref.b);
  if (!a || !b) return null;
  const endA: EdgeEnd = { dir: { x: g.dirX, z: g.dirZ }, grade: 0, lin: g.lin ?? 30, main: true, fork: 0, lanes: 1, exit: false, trim: 0 };
  const d: EdgeDesc = { ref, a, b, ya: g.y, yb: cNodeY(b.key), endA, endB: joinEnd(b, g), lanes: 1 };
  descs.set(key, d);
  bound(descs, 3000);
  return d;
}
