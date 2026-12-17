import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { oceanDistanceAbs } from '../../terrain/gen/height';
import { seaDepthAbs, shippingInRectSteps, type Shipping } from '../../terrain/gen/water';
import { WC } from './config';
import type { FieldState } from './types';

/**
 * T7-N08 · where the oil fields are: deterministic from the seed in ABSOLUTE coordinates. The first field always
 * stands `firstOffshore` (7 km) off the city's south coast; then one candidate per 12 km cell (`Rng.from(seed, cx,
 * cz, salt)`), accepted when the sea depth is 60–300 m, the coast > 3 km away and no shipping-lane centre within 1 km
 * (O01 `shippingInRectSteps`, sliced through ctx.tasks: a cold 8 km sea cell costs ~20 ms).
 */

/** One field (ABSOLUTE). Mutable state lives here, so a field you left burning still burns when you come back. */
export interface FieldRec {
  id: string;
  /** 1 = the city field */
  n: number;
  ax: number;
  az: number;
  depth: number;
  /** platform yaw (rad) */
  yaw: number;
  name: string;
  state: FieldState;
  /** burning sea: ABSOLUTE centre, radius (m), fuel (1 = fed by a column / tank, decays after the snuff) */
  seaAx: number;
  seaAz: number;
  seaR: number;
  seaBurn: number;
  seaFed: boolean;
  /** N08-b: an unlit crude sheen stays this long (s) waiting for a spark (seaBurn ≤ 0.05 while it lasts) */
  seaSheenT: number;
  /** N08-b: slicks / barrels / spills that joined the sea (agent state) */
  seaJoins: number;
  /** legs alive (bit i = leg i) */
  legs: number;
  ruptured: boolean;
  /** valve index of the rupture (-1 none) */
  valve: number;
  boilBurnT: number;
  capped: boolean;
  /** wellbay destroyed (the well keeps blowing gas until capped) */
  wellOpen: boolean;
  /** seconds since the state began (game time) */
  stateT: number;
}

const SALT = 0x0c1f;

export class FieldIndex {
  readonly list: FieldRec[] = [];
  private cells = new Map<string, 'pending' | 'done'>();
  private queue: [number, number][] = [];
  private busy = false;
  private first: FieldRec | null = null;
  version = 0;

  constructor(private ctx: GameContext) {}

  /** The city field (searched once, synchronously: ~100 depth samples). */
  firstField(): FieldRec {
    if (this.first) return this.first;
    const seed = CONFIG.game.seed;
    const z0 = 350 + WC.firstOffshore;
    let best: { x: number; z: number; d: number; s: number } | null = null;
    for (let r = 0; r <= 4000; r += 400) {
      const n = r === 0 ? 1 : Math.ceil((2 * Math.PI * r) / 400);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const x = Math.cos(a) * r;
        const z = z0 + Math.sin(a) * r;
        const d = seaDepthAbs(x, z, seed);
        // prefer the window, then the closest to it; a little distance penalty keeps it near 7 km
        const s = (d < WC.minDepth ? WC.minDepth - d : d > WC.maxDepth ? d - WC.maxDepth : 0) * 10 + r * 0.01;
        if (d > 25 && (!best || s < best.s)) best = { x, z, d, s };
      }
      if (best && best.s < 50) break;
    }
    const b = best ?? { x: 0, z: z0, d: 120, s: 0 };
    const f = this.make(1, b.x, b.z, Math.max(30, b.d), Rng.from(seed, 7, 7, SALT).range(-0.4, 0.4));
    this.first = f;
    this.list.unshift(f);
    this.version++;
    return f;
  }

  private make(n: number, ax: number, az: number, depth: number, yaw: number): FieldRec {
    const NAMES = ['Wildcat Alpha', 'Brimstone', 'Kestrel Deep', 'Saltmarsh', 'Hollow Reach', 'Ember Bank', 'Cinder Shoal', 'Greywater', 'Black Pearl', 'Tern Rock', 'Morrow', 'Galefield'];
    return {
      id: `f${n}`,
      n,
      ax,
      az,
      depth,
      yaw,
      name: n === 1 ? 'Wildcat Alpha' : NAMES[(Math.abs(Math.round(ax / 1000) * 7 + Math.round(az / 1000) * 13) % (NAMES.length - 1)) + 1],
      state: 'calm',
      seaAx: ax,
      seaAz: az,
      seaR: 0,
      seaBurn: 0,
      seaFed: false,
      seaSheenT: 0,
      seaJoins: 0,
      legs: 0xf,
      ruptured: false,
      valve: -1,
      boilBurnT: 0,
      capped: false,
      wellOpen: false,
      stateT: 0,
    };
  }

  /** Discover the cells around an ABSOLUTE point (cheap; real work runs on ctx.tasks). */
  scan(ax: number, az: number, rings = 2): void {
    this.firstField();
    const c = WC.cell;
    const ci = Math.floor(ax / c);
    const cj = Math.floor(az / c);
    for (let dj = -rings; dj <= rings; dj++) {
      for (let di = -rings; di <= rings; di++) {
        const k = `${ci + di},${cj + dj}`;
        if (this.cells.has(k)) continue;
        this.cells.set(k, 'pending');
        this.queue.push([ci + di, cj + dj]);
      }
    }
    if (!this.busy && this.queue.length) this.pump();
  }

  private pump(): void {
    const job = this.queue.shift();
    if (!job) {
      this.busy = false;
      return;
    }
    this.busy = true;
    const [ci, cj] = job;
    const seed = CONFIG.game.seed;
    const c = WC.cell;
    const R = Rng.from(seed, ci, cj, SALT);
    const ax = (ci + 0.15 + 0.7 * R.next()) * c;
    const az = (cj + 0.15 + 0.7 * R.next()) * c;
    const yaw = R.range(-Math.PI, Math.PI);
    let gen: Generator<void, Shipping, void> | null = null;
    let stage = 0;
    let depth = 0;
    const done = () => {
      this.cells.set(`${ci},${cj}`, 'done');
      this.pump();
      return true;
    };
    this.ctx.tasks.enqueue(
      'wildcat',
      () => {
        if (stage === 0) {
          stage = 1;
          const f = this.first!;
          if ((ax - f.ax) * (ax - f.ax) + (az - f.az) * (az - f.az) < 9000 * 9000) return done();
          depth = seaDepthAbs(ax, az, seed);
          if (depth < WC.minDepth || depth > WC.maxDepth) return done();
          if (oceanDistanceAbs(ax, az, seed) < WC.minOffshore) return done();
          const L = WC.laneClear;
          gen = shippingInRectSteps(ax - L, az - L, ax + L, az + L, seed);
          return false;
        }
        const r = gen!.next();
        if (!r.done) return false;
        const L = WC.laneClear;
        for (const l of r.value.lanes) if (segDist(ax, az, l.ax0, l.az0, l.ax1, l.az1) < L) return done();
        const n = this.list.length + 1;
        this.list.push(this.make(n, ax, az, depth, yaw));
        this.version++;
        return done();
      },
      -1,
    );
  }

  nearest(ax: number, az: number): FieldRec | null {
    let best: FieldRec | null = null;
    let bd = Infinity;
    for (const f of this.list) {
      const d = (f.ax - ax) * (f.ax - ax) + (f.az - az) * (f.az - az);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  byId(id: string): FieldRec | null {
    return this.list.find((f) => f.id === id || String(f.n) === id) ?? null;
  }

  dispose(): void {
    this.ctx.tasks.cancel('wildcat');
    this.queue.length = 0;
    this.busy = false;
  }
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const L = dx * dx + dz * dz;
  const t = L > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / L)) : 0;
  const x = ax + dx * t - px;
  const z = az + dz * t - pz;
  return Math.sqrt(x * x + z * z);
}
