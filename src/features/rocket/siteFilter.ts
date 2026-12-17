/**
 * S12 rocket launch site · placement filter (ASK-T3-mxqtk81x, written ahead of S12).
 *
 * Pure, hash-only, ABSOLUTE coordinates, worker-safe. S12's gen.ts must run every candidate pad centre through
 * `launchSiteClear` before accepting it, so a launch complex never lands on a B05 salt basin or open-pit mine:
 *  - rejected within (basin.a + 600 m + padR) of a salt-basin centre (a = the basin's long semi-axis),
 *  - rejected within (1.2 km + padR) of a mine centre.
 * Biomes for `place.rocket`: B05 'desert' (def key 'desert.launchSite', weight 3) and B11 salt flats.
 * No index.ts here yet: loadFeatures only picks up `src/features/<name>/index.ts`, so this file is inert until S12.
 */
import { basinsNear, minesNear, DESERT_SITES, type SaltBasin, type MineSite } from '../../terrain/gen/desertSites';

/** Clearances asked for by T3 (B05). */
export const LAUNCH_SITE_CLEARANCE = { basinPad: 600, mineR: 1200 } as const;

/** Biome keys a `place.rocket` site may use (B05 red desert + B11 salt flats). */
export const LAUNCH_SITE_BIOMES = ['desert', 'saltflats'] as const;

const basins: SaltBasin[] = [];
const mines: MineSite[] = [];

/**
 * True when a launch pad centred at ABSOLUTE (ax, az) with radius `padR` (m) keeps clear of every salt basin and
 * mine. Deterministic for a seed; allocation-free after the first calls (reuses module arrays).
 */
export function launchSiteClear(ax: number, az: number, seed: number, padR = 700): boolean {
  const C = LAUNCH_SITE_CLEARANCE;
  const reachB = DESERT_SITES.basin.aMax + C.basinPad + padR;
  basinsNear(ax, az, reachB, seed, basins);
  for (let k = 0; k < basins.length; k++) {
    const B = basins[k];
    const r = B.a + C.basinPad + padR;
    if ((B.cx - ax) ** 2 + (B.cz - az) ** 2 < r * r) return false;
  }
  const reachM = C.mineR + padR;
  minesNear(ax, az, reachM, seed, mines);
  return mines.length === 0;
}
