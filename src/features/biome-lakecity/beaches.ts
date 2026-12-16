import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { southShoreZ } from '../../terrain/gen/geo';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import type { CrowdAreaDef } from '../crowds2/types';
import { CFG } from './config';
import { lakeLayout } from './gen';
import { ferryLane } from './lane';
import { len2 } from '../../core/math';

/**
 * B01 · Beach crowds on the Halcyon shore (C04's `npcs.addCrowdArea` 'beach': sunbathers on towels + a volleyball
 * game per strip). The city's own beach (x ±420) is C04's; this fills the promenade beach east and west of the city,
 * the cove between the ferry terminal and the Fishing Pier, the sands east of the harbour and both sides of the far-
 * shore ferry landing. Strips are found once on the main thread (sliced through ctx.tasks): the real shoreline (h = 0
 * crossing) every 20 m, kept where the sand 3–28 m inland is low and gentle and the water in front is real water,
 * cut into ≤ 240 m polygons (ABSOLUTE). Areas stream in within `beachAdd` m of the player (LOCAL at add time: C04
 * shifts them afterwards) and out beyond `beachAdd + 400` m, in flat worlds and on dispose.
 */

export interface BeachStrip {
  i: number;
  name: string;
  /** Polygon (ABSOLUTE x, z pairs): the wet edge first, then the inland edge back. */
  pts: number[];
  cx: number;
  cz: number;
  radius: number;
  /** Yaw everyone faces (the sea). */
  facing: number;
  density: number;
  /** A spot on the sand for `beaches go` (ABSOLUTE) and the heading (deg, 0 = north) toward the water. */
  view: { ax: number; az: number; heading: number };
  /** C04 area id while streamed in, else -1. */
  area: number;
}

interface Scan {
  name: string;
  /** Base line: origin + t·s, s ∈ [s0, s1]; inland = n. */
  ox: number;
  oz: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  s0: number;
  s1: number;
  /** The south coast: the base point sits on southShoreZ(x) (it wiggles); else on the straight line. */
  south: boolean;
  /** Inland limit (ABSOLUTE z) for the promenade beach: the sea wall's stairs. */
  wallZ: number | null;
  density: number;
}

const STEP = 20;
const INNER = 3; // m inland from the waterline: the wet edge of the towels
const DEPTH = 28; // m inland: the dry edge
const MAX_RUN = 12; // samples per strip (≤ 240 m)
const MIN_RUN = 4;
const WALL_Z = 306; // the sea wall (SEA_WALL_Z 300) + its stairs

const INFO = newInfo();
const h = (x: number, z: number, seed: number) => sampleTerrain(x, z, INFO, seed);

export class Beaches {
  strips: BeachStrip[] = [];
  /** Scan finished (strips complete). */
  ready = false;
  private scans: Scan[] = [];
  private task: { cancel(): void } | null = null;
  private live = 0;

  constructor(private ctx: GameContext) {}

  /** Queue the shoreline scan (sliced, a few samples per frame). */
  start(): void {
    if (this.task || this.ready) return;
    const seed = CONFIG.game.seed;
    const L = lakeLayout(seed);
    const W = CONFIG.world;
    const T = L.terminal;
    const H = L.harbour;
    const south = (name: string, x0: number, x1: number, wall: boolean, density: number): void => {
      if (x1 - x0 < STEP * MIN_RUN) return;
      this.scans.push({ name, ox: 0, oz: 0, tx: 1, tz: 0, nx: 0, nz: -1, s0: x0, s1: x1, south: true, wallZ: wall ? WALL_Z : null, density });
    };
    const d = CFG.beachDensity;
    south('East Promenade Beach', W.cityBounds.maxX + 20, CONFIG.terrain.seaWallEndX - 20, true, d);
    south('West Promenade Beach', W.airportBounds.maxX + 10, W.cityBounds.minX - 20, true, d);
    south('Ferry Cove', T.ax + T.plazaHalf + 25, L.pierX - 45, false, d * 0.85);
    south('Harbour Sands', H.x1 + 45, H.x1 + 1400, false, d * 0.8);
    let k = 0;
    let s = NaN;
    let run: { x: number; z: number; d: number }[] = [];
    let stage = 0; // 0: south scans; 1: far shore queued
    const flush = (sc: Scan): void => {
      // split a run into strips of ≤ MAX_RUN samples (the remainder joins the last one if it is short)
      let a = 0;
      while (run.length - a >= MIN_RUN) {
        let b = Math.min(run.length, a + MAX_RUN);
        if (run.length - b < MIN_RUN) b = run.length;
        this.addStrip(sc, run.slice(a, b));
        a = b;
      }
      run = [];
    };
    this.task = this.ctx.tasks.enqueue(
      'lakecity.beaches',
      () => {
        if (stage === 0 && k >= this.scans.length) {
          // the far shore needs the ferry lane (computed by the ferries); both sides of its landing
          const F = ferryLane(seed).far; // cached (the ferries computed it)
          stage = 1;
          if (F) {
            const tx = -F.dz, tz = F.dx;
            const sc = (name: string, s0: number, s1: number): Scan => ({ name, ox: F.shoreX, oz: F.shoreZ, tx, tz, nx: F.dx, nz: F.dz, s0, s1, south: false, wallZ: null, density: d * 1.25 });
            this.scans.push(sc('Far Shore Beach', 70, 330), sc('Far Shore Beach', -330, -70));
          }
        }
        for (let n = 0; n < 2; n++) {
          const sc = this.scans[k];
          if (!sc) {
            this.ready = true;
            this.task = null;
            return true;
          }
          if (Number.isNaN(s)) s = sc.s0;
          const p = this.sample(sc, s, seed);
          if (p) run.push(p);
          else flush(sc);
          s += STEP;
          if (s > sc.s1) {
            flush(sc);
            k++;
            s = NaN;
          }
        }
        return false;
      },
      -1,
    );
  }

  /** The waterline + usable sand depth at s along a scan, or null when it isn't beach. */
  private sample(sc: Scan, s: number, seed: number): { x: number; z: number; d: number } | null {
    let bx = sc.ox + sc.tx * s;
    let bz = sc.oz + sc.tz * s;
    if (sc.south) bz = southShoreZ(bx, seed);
    // march from the sea side inland: the first water → land crossing
    let prev = h(bx - sc.nx * 64, bz - sc.nz * 64, seed);
    let found = NaN;
    for (let q = -60; q <= 60; q += 4) {
      const y = h(bx + sc.nx * q, bz + sc.nz * q, seed);
      if (prev < 0 && y >= 0) {
        found = q - 4 * (y / Math.max(1e-3, y - prev)); // linear in the last step
        break;
      }
      prev = y;
    }
    if (!Number.isFinite(found)) return null;
    bx += sc.nx * found;
    bz += sc.nz * found;
    let depth = DEPTH;
    // the promenade: up to the sea wall's stairs (south coast: inland = −z)
    if (sc.wallZ !== null) depth = Math.min(depth, bz - sc.wallZ);
    if (depth < INNER + 8) return null;
    const hi = h(bx + sc.nx * 8, bz + sc.nz * 8, seed);
    const hd = h(bx + sc.nx * depth, bz + sc.nz * depth, seed);
    const sea = h(bx - sc.nx * 14, bz - sc.nz * 14, seed);
    if (!(hi > 0.08 && hi < 4.5 && hd > 0.08 && hd < 7 && hd - hi < 4 && sea < -0.3)) return null;
    return { x: bx, z: bz, d: depth };
  }

  private addStrip(sc: Scan, run: { x: number; z: number; d: number }[]): void {
    const pts: number[] = [];
    for (const p of run) pts.push(p.x + sc.nx * INNER, p.z + sc.nz * INNER);
    for (let i = run.length - 1; i >= 0; i--) {
      const p = run[i];
      pts.push(p.x + sc.nx * p.d, p.z + sc.nz * p.d);
    }
    let cx = 0, cz = 0;
    const k = pts.length / 2;
    for (let i = 0; i < pts.length; i += 2) {
      cx += pts[i] / k;
      cz += pts[i + 1] / k;
    }
    let radius = 0;
    for (let i = 0; i < pts.length; i += 2) radius = Math.max(radius, len2(pts[i] - cx, pts[i + 1] - cz));
    const mid = run[run.length >> 1];
    const facing = Math.atan2(-sc.nx, -sc.nz); // yaw 0 = +Z; the sea lies opposite to inland
    // heading (0 = north = −Z, clockwise): of the seaward direction (−n)
    const heading = ((Math.atan2(-sc.nx, sc.nz) * 180) / Math.PI + 360) % 360;
    this.strips.push({
      i: this.strips.length,
      name: sc.name,
      pts,
      cx,
      cz,
      radius,
      facing,
      density: sc.density,
      view: { ax: mid.x + sc.nx * (mid.d * 0.75), az: mid.z + sc.nz * (mid.d * 0.75), heading },
      area: -1,
    });
  }

  /** Stream areas in / out around an ABSOLUTE focus (every 0.5 s). `off` = flat world / hidden: everything out. */
  update(fax: number, faz: number, off: boolean): void {
    const npcs = this.ctx.npcs;
    if (!npcs.addCrowdArea || !npcs.removeCrowdArea) return;
    const addR = CFG.beachAdd;
    const o = this.ctx.origin.offset;
    for (const b of this.strips) {
      const d = len2(b.cx - fax, b.cz - faz) - b.radius;
      if (b.area < 0 && !off && d < addR) {
        const pts: number[] = new Array(b.pts.length);
        for (let i = 0; i < b.pts.length; i += 2) {
          pts[i] = b.pts[i] - o.x;
          pts[i + 1] = b.pts[i + 1] - o.z;
        }
        const def: CrowdAreaDef = { shape: { kind: 'polygon', points: pts }, density: b.density, kind: 'beach', facing: b.facing };
        b.area = npcs.addCrowdArea(def);
        if (b.area >= 0) this.live++;
      } else if (b.area >= 0 && (off || d > addR + 400)) this.drop(b);
    }
  }

  private drop(b: BeachStrip): void {
    this.ctx.npcs.removeCrowdArea?.(b.area);
    b.area = -1;
    this.live--;
  }

  get active(): number {
    return this.live;
  }

  /** Drop every area (the strips stay: they stream back in on the next update). */
  clear(): void {
    for (const b of this.strips) if (b.area >= 0) this.drop(b);
  }

  /** Nearest strip to an ABSOLUTE point. */
  nearest(ax: number, az: number, name?: string): BeachStrip | null {
    let best: BeachStrip | null = null;
    let bd = Infinity;
    for (const b of this.strips) {
      if (name && !b.name.toLowerCase().includes(name)) continue;
      const d = len2(b.cx - ax, b.cz - az);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    return best;
  }

  dispose(): void {
    this.task?.cancel();
    this.task = null;
    this.clear();
  }
}
