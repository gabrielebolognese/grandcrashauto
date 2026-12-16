/**
 * T3 · W06 · Terrain at real scale — the runtime side of the relief (the land itself is pure generation code:
 * src/terrain/gen/relief.ts used by the B04 alpine / B05 desert defs).
 *  - `relief` readout (ground, slope, regional base, canyon depth, nearest arch), Teleport → Places "Summit",
 *    "Deepest canyon" (found once per seed by a sliced background search around the nearest alpine / desert site).
 *  - Slice B: stone arches, overhangs, cave mouths, rockfall (overlays.ts / rockfall.ts).
 */
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { genFromInfo, newGen, newInfo, sampleTerrain } from '../../terrain/gen/height';
import { desertRef } from '../../terrain/biomes/defs/b05-desert'; // after height.ts (registry → defs first)
import { len2 } from '../../core/math';

const NAME = 'relief';

export interface ReliefSpot {
  ax: number;
  az: number;
  h: number;
  yaw: number;
  /** Canyon: depth below the table land (m). */
  depth: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    relief: ReliefApi;
  }
}
export interface ReliefApi {
  /** The highest summit near the nearest alpine site (null while searching / none). ABSOLUTE. */
  summit(): ReliefSpot | null;
  /** The deepest canyon floor near the nearest desert site. ABSOLUTE. */
  canyon(): ReliefSpot | null;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const fmt = (m: number) => Math.round(m).toLocaleString('en-US');

/** Sliced scan of a square for the best-scoring point (≤ `per` samples per task slice), then a finer pass. */
class Scan {
  best = -1e18;
  bx = 0;
  bz = 0;
  private i = 0;
  private phase = 0;
  done = false;
  constructor(
    private cx: number,
    private cz: number,
    private half: number,
    private step: number,
    private score: (ax: number, az: number) => number,
    private fineHalf: number,
    private fineStep: number,
  ) {}
  /** One slice; true when finished. */
  run(per: number): boolean {
    for (let k = 0; k < per; k++) {
      const half = this.phase === 0 ? this.half : this.fineHalf;
      const step = this.phase === 0 ? this.step : this.fineStep;
      const cx = this.phase === 0 ? this.cx : this.bx0;
      const cz = this.phase === 0 ? this.cz : this.bz0;
      const n = Math.floor((2 * half) / step) + 1;
      if (this.i >= n * n) {
        if (this.phase === 1) {
          this.done = true;
          return true;
        }
        this.phase = 1;
        this.i = 0;
        this.bx0 = this.bx;
        this.bz0 = this.bz;
        continue;
      }
      const x = cx - half + (this.i % n) * step;
      const z = cz - half + Math.floor(this.i / n) * step;
      this.i++;
      const s = this.score(x, z);
      if (s > this.best) {
        this.best = s;
        this.bx = x;
        this.bz = z;
      }
    }
    return false;
  }
  private bx0 = 0;
  private bz0 = 0;
}

class ReliefSystem implements FeatureSystem, ReliefApi {
  readonly name = NAME;
  private info = newInfo();
  private gen = newGen();
  private summitSpot: ReliefSpot | null = null;
  private canyonSpot: ReliefSpot | null = null;
  private searching = false;
  private searchT = 0;

  constructor(readonly ctx: GameContext) {}

  init(): void {}

  update(dt: number): void {
    // the place search starts a few seconds into the session (background slices, ≤ ~1.5 ms each)
    if (this.searching || this.summitSpot || !this.ctx.terrain?.findBiome) return;
    this.searchT += dt;
    if (this.searchT > 4) this.startSearch();
  }

  summit(): ReliefSpot | null {
    return this.summitSpot;
  }

  canyon(): ReliefSpot | null {
    return this.canyonSpot;
  }

  /** Height of the natural ground (ABSOLUTE). */
  private h(ax: number, az: number): number {
    return sampleTerrain(ax, az, this.info);
  }

  /** Direction (yaw) from a point toward the lowest of 8 neighbours at `d` m (the view / the canyon's run). */
  private openYaw(ax: number, az: number, d: number, along = false): number {
    let best = Infinity;
    let yaw = 0;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const sx = Math.sin(a);
      const sz = Math.cos(a);
      // along a canyon: the direction whose ground stays lowest for 2 steps
      const v = along ? this.h(ax + sx * d, az + sz * d) + this.h(ax + sx * d * 2, az + sz * d * 2) : this.h(ax + sx * d, az + sz * d);
      if (v < best) {
        best = v;
        yaw = a;
      }
    }
    return yaw;
  }

  startSearch(): void {
    if (this.searching) return;
    this.searching = true;
    const t = this.ctx.terrain;
    const alp = t.findBiome?.('alpine', 0, 0) ?? null;
    const des = t.findBiome?.('desert', 0, 0) ?? null;
    const jobs: Scan[] = [];
    let summit: Scan | null = null;
    let canyon: Scan | null = null;
    if (alp) jobs.push((summit = new Scan(alp.ax, alp.az, 18000, 600, (x, z) => this.h(x, z), 700, 40)));
    if (des) {
      const g = this.gen;
      const score = (x: number, z: number) => {
        const h = sampleTerrain(x, z, this.info);
        genFromInfo(g, x, z, this.info, g.seed);
        // depth below the table land, a little bonus for a wide (flat) floor
        return desertRef(g) - h;
      };
      jobs.push((canyon = new Scan(des.ax, des.az, 15000, 300, score, 400, 25)));
    }
    this.ctx.tasks.enqueue(NAME, () => {
      for (const j of jobs) {
        if (j.done) continue;
        if (!j.run(160)) return false;
      }
      if (summit && summit.done) {
        const h = this.h(summit.bx, summit.bz);
        this.summitSpot = { ax: summit.bx, az: summit.bz, h, yaw: this.openYaw(summit.bx, summit.bz, 400), depth: 0 };
      }
      if (canyon && canyon.done) {
        const h = this.h(canyon.bx, canyon.bz);
        this.canyonSpot = { ax: canyon.bx, az: canyon.bz, h, yaw: this.openYaw(canyon.bx, canyon.bz, 300, true), depth: canyon.best };
      }
      return true;
    }, -1);
  }

  dispose(): void {
    this.ctx.tasks.cancel(NAME);
  }
}

let sys: ReliefSystem | null = null;
registerFeature({
  name: NAME,
  ids: ['W06'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new ReliefSystem(ctx);
    ctx.features.relief = sys;
    return sys;
  },
});

// ─────────────────────────────── Teleport → Places ───────────────────────────────

registerPlace(Object.assign((_ctx: GameContext): PlaceDef[] => {
  const out: PlaceDef[] = [];
  const s = sys?.summit();
  if (s) out.push({ id: 'relief.summit', name: `Summit (${(s.h / 1000).toFixed(1)} km)`, icon: '🏔️', category: 'site', feature: NAME, ax: s.ax, az: s.az, yaw: s.yaw, ring: 1, blurb: `the highest peak of the nearest alps · ${fmt(s.h)} m`, arrive: { agl: 1 } });
  const c = sys?.canyon();
  if (c) out.push({ id: 'relief.canyon', name: 'Deepest canyon', icon: '🏜️', category: 'site', feature: NAME, ax: c.ax, az: c.az, yaw: c.yaw, ring: 1, blurb: `${fmt(c.depth)} m deep · facing along the floor`, arrive: { agl: 1 } });
  return out;
}, { feature: NAME }));

// ─────────────────────────────── video-maker commands ───────────────────────────────

function reliefCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.reliefAt) return 'error: terrain not ready';
  const P = playerPose(ctx).position;
  const o = ctx.origin.offset;
  const r = t.reliefAt(P.x, P.z);
  const ax = P.x + o.x;
  const az = P.z + o.z;
  const parts = [`ground ${fmt(r.ground)} m`, `slope ${Math.round(r.slope)}°`, `regional base ${fmt(r.regionalBase)} m`, `canyon depth here ${fmt(r.canyonDepth)} m`];
  const lines = [parts.join(' · ')];
  const s = sys?.summit();
  const c = sys?.canyon();
  if ((args[0] ?? '') === 'search' && sys) sys.startSearch();
  if (s) lines.push(`summit ${fmt(s.h)} m · ${km(len2(s.ax - ax, s.az - az))} ${compass(s.ax - ax, s.az - az)} (teleport relief.summit)`);
  if (c) lines.push(`deepest canyon ${fmt(c.depth)} m deep · ${km(len2(c.ax - ax, c.az - az))} ${compass(c.ax - ax, c.az - az)} (teleport relief.canyon)`);
  if (!s && !c) lines.push('summit / canyon places: still searching (a few seconds after start)');
  return lines.join('\n');
}

registerAgentCommand('relief', reliefCmd, 'relief · the ground under you: height, slope, regional base, canyon depth; where the highest summit and the deepest canyon are (teleport relief.summit / relief.canyon)', { feature: NAME });

registerAgentState(NAME, (ctx) => {
  const s = sys?.summit();
  const c = sys?.canyon();
  return {
    regionalBase: Math.round((ctx.terrain as { regionalGround?: number } | undefined)?.regionalGround ?? 0),
    summit: s ? { ax: Math.round(s.ax), az: Math.round(s.az), h: Math.round(s.h) } : null,
    canyon: c ? { ax: Math.round(c.ax), az: Math.round(c.az), depth: Math.round(c.depth) } : null,
  };
});

registerCodex({
  id: 'W06',
  title: 'Terrain at real scale',
  pitch: '6 km peaks, 1 km canyons, and ground that scars. The alps rise 2–5 km with rare 6 km needles, glaciers and snow above 2.2 km; the red desert is table land cut by canyons a kilometre deep with banded strata walls; from a summit the view reaches the horizon. And the ground can be wounded for real: craters and trenches (a felled giant digs one as long as its trunk) cut the heightfield and its colliders, you can drive down into them; they stay until Restore destruction.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → Teleport → Places → Summit / Deepest canyon · Tab → World → Restore destruction heals the ground',
    pad: 'No new buttons · GOD → Teleport → Places → Summit / Deepest canyon',
    phone: 'No new buttons · ☰ GOD → Teleport → Places → Summit / Deepest canyon',
  },
  tryIt: 'day; teleport relief.canyon; wait 2; fly viper agl 40 speed 220',
});
