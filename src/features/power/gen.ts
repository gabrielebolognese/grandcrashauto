import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureProbe, StructureSite } from '../structures/types';

/**
 * S11 · Wind farms: the PURE part (no three.js, no DOM).
 *  - S01 lattice type `place.windfarm` (rings 0–2, one per ~12 km cell with weight 0.8): on open land (ridges,
 *    plains, farmland, salt flats: anything dry, below 700 m and not too rough) or offshore where the sea is 8–25 m
 *    deep. LOWEST priority of every type (−5): it never removes another site, so the terrain workers (which don't
 *    import this file) agree with the main thread about every other site. No pad, no gate.
 *  - `farmLayout`: 1–3 staggered rows of 10–30 turbines, 300 m apart along the row, 420 m between rows, every turbine
 *    settled on its own ground (natural height; dry, level enough, clear of highways / country roads / lakes /
 *    rivers) or on a monopile in 5–30 m of water. Computed as a sliced job (country-road lookups can build junctions).
 * ABSOLUTE metres; site frame: local +X → (cos yaw, −sin yaw), local +Z → (sin yaw, cos yaw).
 */

export const FARM_TYPE = 'place.windfarm';
export const FARM = { spacing: 300, rowGap: 420, landScale: 1.45, seaScale: 1.6, roadClear: 55, pileTop: 12, maxDepth: 30, minDepth: 5 } as const;

const INFO = newInfo();

function acceptFarm(ax: number, az: number, _yaw: number, p: StructureProbe): number {
  if (nearHome(ax, az, 3500)) return NaN;
  const c = p.coast(ax, az);
  const h = p.height(ax, az);
  if (c < -150) {
    // offshore: 8–25 m of water at the centre
    return h <= -8 && h >= -25 ? 0 : NaN;
  }
  if (c < 300 || !p.dry(ax, az, 250)) return NaN;
  if (!(h > 3) || h > 700) return NaN;
  // open enough: 4 probes 600 m out within 120 m of the centre
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + 0.3;
    const hh = p.height(ax + Math.cos(a) * 600, az + Math.sin(a) * 600);
    if (!(hh > 1) || Math.abs(hh - h) > 120) return NaN;
  }
  return Math.round(h * 10) / 10;
}

const SUFFIX = ['Wind Farm', 'Wind Park', 'Windfield', 'Turbine Ridge', 'Wind Array'];
export function farmName(seed: number): string {
  return `${nameOf(seed, 9)} ${SUFFIX[Math.floor(hash2(seed, 3, 9, 91) * SUFFIX.length)]}`;
}

registerStructureType({
  id: FARM_TYPE, family: 'place', rings: [0, 2], weight: 0.8, spacing: 12000, radius: 900, priority: -5,
  accept: (ax, az, yaw, p) => acceptFarm(ax, az, yaw, p),
  name: farmName,
});

const TYPES = [FARM_TYPE];
/** Farm sites in an ABSOLUTE rect (cachedOnly: never settles a cell). */
export function farmSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = true): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, TYPES, cachedOnly);
}

// ─────────────────────────────── layout ───────────────────────────────
export interface FarmTurbine {
  ax: number;
  ay: number;
  az: number;
  /** Seabed below (m, offshore) else NaN. */
  bed: number;
}

export interface FarmLayout {
  key: string;
  name: string;
  offshore: boolean;
  /** Turbine facing (rad): every rotor faces the same wind. */
  yaw: number;
  scale: number;
  turbines: FarmTurbine[];
  cx: number;
  cz: number;
}

const layouts = new Map<string, FarmLayout>();
export function layoutCached(key: string): FarmLayout | null {
  return layouts.get(key) ?? null;
}

interface Chord {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

function segDist(px: number, pz: number, c: Chord): number {
  const dx = c.x1 - c.x0, dz = c.z1 - c.z0;
  const L2 = dx * dx + dz * dz;
  const t = L2 > 1e-9 ? Math.max(0, Math.min(1, ((px - c.x0) * dx + (pz - c.z0) * dz) / L2)) : 0;
  const ex = c.x0 + dx * t - px, ez = c.z0 + dz * t - pz;
  return Math.sqrt(ex * ex + ez * ez);
}

/** The layout of a farm site as a sliced job (yields between rows / road lookups). Memoized by key. */
export function* farmLayoutJob(s: StructureSite): Generator<void, FarmLayout, void> {
  const got = layouts.get(s.key);
  if (got) return got;
  const seed = s.seed;
  const offshore = s.ay === 0 && (sampleTerrain(s.ax, s.az, INFO) < -4);
  const N = 10 + Math.floor(hash2(seed, 1, 2, 11) * 21);
  const rows = N > 20 ? 3 : N > 13 ? 2 : 1 + Math.floor(hash2(seed, 2, 2, 12) * 2);
  const per = Math.ceil(N / rows);
  const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const ext = ((per - 1) / 2) * FARM.spacing + FARM.spacing;
  // road chords around the farm (once)
  const chords: Chord[] = [];
  if (!offshore) {
    const R = ext + rows * FARM.rowGap + 200;
    try {
      for (const e of edgesNearRect(s.ax - R, s.az - R, s.ax + R, s.az + R, 0)) {
        const A = getNode(e.a), B = getNode(e.b);
        if (A && B) chords.push({ x0: A.x, z0: A.z, x1: B.x, z1: B.z });
      }
      yield;
      for (const e of countryEdgesNearRect(s.ax - R, s.az - R, s.ax + R, s.az + R, 0)) {
        const A = nodeAny(e.a), B = nodeAny(e.b);
        if (A && B) chords.push({ x0: A.x, z0: A.z, x1: B.x, z1: B.z });
      }
    } catch {
      /* lattice not ready: no road clearance */
    }
    yield;
  }
  const turbines: FarmTurbine[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < per && turbines.length < N; c++) {
      const u = (c - (per - 1) / 2) * FARM.spacing + (r % 2 ? FARM.spacing / 2 : 0) + (hash2(seed, r, c, 21) - 0.5) * 30;
      const v = (r - (rows - 1) / 2) * FARM.rowGap + (hash2(seed, r, c, 22) - 0.5) * 30;
      const x = s.ax + u * cs + v * sn, z = s.az - u * sn + v * cs;
      const h = sampleTerrain(x, z, INFO);
      if (offshore) {
        if (INFO.coast > -120 || h > -FARM.minDepth || h < -FARM.maxDepth) continue;
        turbines.push({ ax: x, ay: FARM.pileTop, az: z, bed: h });
        continue;
      }
      if (!(h > 1.5) || h > 750 || INFO.coast < 120 || INFO.flat < 250) continue;
      if (INFO.lake === INFO.lake && h < INFO.lake + 3) continue;
      if (INFO.riverLevel === INFO.riverLevel && (INFO.river < 60 || h < INFO.riverLevel + 3)) continue;
      // level enough under the plinth
      let lo = h, hi = h;
      for (let k = 0; k < 4; k++) {
        const a = (k * Math.PI) / 2;
        const hh = sampleTerrain(x + Math.cos(a) * 7, z + Math.sin(a) * 7, INFO);
        if (hh < lo) lo = hh;
        if (hh > hi) hi = hh;
      }
      if (hi - lo > 9) continue;
      let clear = true;
      for (const ch of chords)
        if (segDist(x, z, ch) < FARM.roadClear) {
          clear = false;
          break;
        }
      if (!clear) continue;
      turbines.push({ ax: x, ay: lo - 0.3, az: z, bed: NaN });
    }
    yield;
  }
  const L: FarmLayout = {
    key: s.key, name: offshore ? `${s.name.replace(/ (Wind Farm|Wind Park|Windfield|Turbine Ridge|Wind Array)$/, '')} Offshore Wind Farm` : s.name,
    offshore, yaw: s.yaw + Math.PI / 2, scale: offshore ? FARM.seaScale : FARM.landScale, turbines, cx: s.ax, cz: s.az,
  };
  if (layouts.size > 48) layouts.delete(layouts.keys().next().value as string);
  layouts.set(s.key, L);
  return L;
}
