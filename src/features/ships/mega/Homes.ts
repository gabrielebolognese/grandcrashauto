import { CONFIG } from '../../../config';
import { seaDepthAbs } from '../../../terrain/gen/water';
import { SHIP_SPECS } from '../config';
import type { LoopPath } from '../ShipTraffic';
import type { ShipTypeId } from '../types';

/**
 * SH04 · the mega ships' home routes: each mega ship sails a big stadium loop on deep water near a seeded spot
 * (ABSOLUTE, a pure function of the seed: same route every session). Found by a sliced spiral search (ctx.tasks):
 * a candidate fits when 40 samples along the loop + both sides of the hull are ≥ T + 10 m deep.
 */

export interface MegaHome {
  type: ShipTypeId;
  loop: LoopPath;
  /** cruise speed (m/s) */
  speed: number;
}

interface Search {
  type: ShipTypeId;
  cx: number;
  cz: number;
  ring: number;
  i: number;
  done: boolean;
  home: MegaHome | null;
}

/** where each home search starts (ABSOLUTE) + its loop shape */
const SEEDS: Partial<Record<ShipTypeId, { x: number; z: number; Ls: number; R: number; kn: number }>> = {
  megaliner: { x: 6000, z: 9000, Ls: 5000, R: 950, kn: 20 },
  supercarrier: { x: -6000, z: -3000, Ls: 4500, R: 850, kn: 30 },
  // the far seas (30–70 km ring): a slow lap at 8 kn
  driftcity: { x: 20000, z: 36000, Ls: 1500, R: 900, kn: 8 },
};
const STEP = 1000;
const MAX_RING = 18;
const HEADINGS = [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4];

export function makeLoop(x0: number, z0: number, ux: number, uz: number, Ls: number, R: number): LoopPath {
  return { x0, z0, ux, uz, nx: -uz, nz: ux, Ls, R, P: 2 * Ls + 2 * Math.PI * R };
}

function fits(type: ShipTypeId, cx: number, cz: number, h: number, Ls: number, R: number, seed: number): LoopPath | null {
  const spec = SHIP_SPECS[type];
  const need = spec.T + 10;
  const ux = Math.sin(h);
  const uz = Math.cos(h);
  // centred: leg-1 start = centre − u·Ls/2 − n·R
  const nx = -uz;
  const nz = ux;
  const loop = makeLoop(cx - ux * (Ls / 2) - nx * R, cz - uz * (Ls / 2) - nz * R, ux, uz, Ls, R);
  const side = spec.deckB * 0.8 + 60;
  const P = loop.P;
  for (let k = 0; k < 40; k++) {
    const s = (k / 40) * P;
    // the loop position (inline of loopPos: no allocation)
    let x: number;
    let z: number;
    let dx: number;
    let dz: number;
    if (s < Ls) {
      x = loop.x0 + ux * s;
      z = loop.z0 + uz * s;
      dx = ux;
      dz = uz;
    } else if (s < Ls + Math.PI * R) {
      const th = (s - Ls) / R;
      const ccx = loop.x0 + ux * Ls + nx * R;
      const ccz = loop.z0 + uz * Ls + nz * R;
      x = ccx + R * (-nx * Math.cos(th) + ux * Math.sin(th));
      z = ccz + R * (-nz * Math.cos(th) + uz * Math.sin(th));
      dx = ux * Math.cos(th) + nx * Math.sin(th);
      dz = uz * Math.cos(th) + nz * Math.sin(th);
    } else if (s < 2 * Ls + Math.PI * R) {
      const t = s - Ls - Math.PI * R;
      x = loop.x0 + ux * (Ls - t) + nx * 2 * R;
      z = loop.z0 + uz * (Ls - t) + nz * 2 * R;
      dx = -ux;
      dz = -uz;
    } else {
      const th = (s - 2 * Ls - Math.PI * R) / R;
      const ccx = loop.x0 + nx * R;
      const ccz = loop.z0 + nz * R;
      x = ccx + R * (nx * Math.cos(th) - ux * Math.sin(th));
      z = ccz + R * (nz * Math.cos(th) - uz * Math.sin(th));
      dx = -ux * Math.cos(th) - nx * Math.sin(th);
      dz = -uz * Math.cos(th) - nz * Math.sin(th);
    }
    if (seaDepthAbs(x, z, seed) < need) return null;
    if (seaDepthAbs(x - dz * side, z + dx * side, seed) < need) return null;
    if (seaDepthAbs(x + dz * side, z - dx * side, seed) < need) return null;
  }
  return loop;
}

/** Sliced home search for every mega type with a seed; `step()` = one ctx.tasks slice (true = all done). */
export class MegaHomes {
  private searches: Search[] = [];
  private seed = NaN;

  get(type: ShipTypeId): MegaHome | null {
    this.reset();
    return this.searches.find((s) => s.type === type)?.home ?? null;
  }

  get busy(): boolean {
    this.reset();
    return this.searches.some((s) => !s.done);
  }

  private reset(): void {
    const seed = CONFIG.game.seed;
    if (seed === this.seed) return;
    this.seed = seed;
    this.searches = [];
    for (const [type, s] of Object.entries(SEEDS)) {
      if (!s) continue;
      this.searches.push({ type: type as ShipTypeId, cx: s.x, cz: s.z, ring: 0, i: 0, done: false, home: null });
    }
  }

  /** ≤ ~1.5 ms of work: a few candidates of the first unfinished search. */
  step(): boolean {
    this.reset();
    const t0 = performance.now();
    for (const S of this.searches) {
      if (S.done) continue;
      const cfg = SEEDS[S.type]!;
      while (performance.now() - t0 < 1.5) {
        // ring r: the 8r cells of the square ring (r = 0: the centre)
        const r = S.ring;
        const n = r === 0 ? 1 : 8 * r;
        if (S.i >= n) {
          S.ring++;
          S.i = 0;
          if (S.ring > MAX_RING) {
            S.done = true;
            break;
          }
          continue;
        }
        const k = S.i++;
        let gx = 0;
        let gz = 0;
        if (r > 0) {
          const side = Math.floor(k / (2 * r));
          const o = (k % (2 * r)) - r;
          if (side === 0) [gx, gz] = [o, -r];
          else if (side === 1) [gx, gz] = [r, o];
          else if (side === 2) [gx, gz] = [-o, r];
          else [gx, gz] = [-r, -o];
        }
        const cx = S.cx + gx * STEP;
        const cz = S.cz + gz * STEP;
        if (seaDepthAbs(cx, cz, this.seed) < SHIP_SPECS[S.type].T + 20) continue;
        for (const h of HEADINGS) {
          const loop = fits(S.type, cx, cz, h, cfg.Ls, cfg.R, this.seed);
          if (loop) {
            S.home = { type: S.type, loop, speed: cfg.kn * 0.514444 };
            S.done = true;
            break;
          }
        }
        if (S.done) break;
      }
      return false;
    }
    return true;
  }
}
