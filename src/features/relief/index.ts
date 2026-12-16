/**
 * T3 · W06 · Terrain at real scale — the runtime side of the relief (the land itself is pure generation code:
 * src/terrain/gen/relief.ts used by the B04 alpine / B05 desert defs).
 *  - `relief` readout (ground, slope, regional base, canyon depth, nearest arch), Teleport → Places "Summit",
 *    "Deepest canyon" (found once per seed by a sliced background search around the nearest alpine / desert site).
 *  - Slice B: stone arches, overhangs, cave mouths, rockfall (overlays.ts / rockfall.ts).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { genFromInfo, newGen, newInfo, sampleTerrain } from '../../terrain/gen/height';
import { desertRef } from '../../terrain/biomes/defs/b05-desert'; // after height.ts (registry → defs first)
import { len2 } from '../../core/math';
import { ARCH_CELL, archAtCell, canyonWalk } from '../../terrain/overlays/sites';
import type { ArchInfo } from '../../terrain/overlays/Overlays';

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
  /** The Great Arch: the widest stone arch within 25 km of the nearest desert site (null while searching / none). */
  greatArch(): ArchInfo | null;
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
  private great: { id: string; i: number; j: number } | null = null;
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

  greatArch(): ArchInfo | null {
    const G = this.great;
    if (!G) return null;
    const a = archAtCell(G.i, G.j);
    return a ? (this.ctx.terrain.overlays?.info(a) ?? null) : null;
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
    // Great Arch: every 3 km arch cell within 25 km of the desert site (≤ ~0.3 ms per cold cell)
    const cells: [number, number][] = [];
    if (des) {
      const r = 25000;
      for (let j = Math.floor((des.az - r) / ARCH_CELL); j <= Math.floor((des.az + r) / ARCH_CELL); j++) {
        for (let i = Math.floor((des.ax - r) / ARCH_CELL); i <= Math.floor((des.ax + r) / ARCH_CELL); i++) cells.push([i, j]);
      }
    }
    let ci = 0;
    let bestSpan = 0;
    this.ctx.tasks.enqueue(NAME, () => {
      for (const j of jobs) {
        if (j.done) continue;
        if (!j.run(160)) return false;
      }
      const t0 = performance.now();
      while (ci < cells.length && performance.now() - t0 < 1.2) {
        const [i, j] = cells[ci++];
        const a = archAtCell(i, j);
        if (a && a.span > bestSpan) {
          bestSpan = a.span;
          this.great = { id: a.id, i, j };
        }
      }
      if (ci < cells.length) return false;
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
  const g = sys?.greatArch();
  if (g) {
    const p = archApproach(g);
    out.push({ id: 'relief.arch', name: `Great Arch · ${g.name}`, icon: '🌉', category: 'site', feature: NAME, ax: p.x, az: p.z, ring: 1, blurb: `${fmt(g.span)} m span, ${fmt(g.rise)} m high, in a ${fmt(g.depth)} m canyon · facing it`, arrive: { agl: 2, heading: p.heading } });
  }
  return out;
}, { feature: NAME }));

/** A pose on the canyon floor ~1.3 spans before an arch, facing it (walks the centreline: canyons bend). */
function archApproach(a: ArchInfo): { x: number; z: number; heading: number } {
  const hr = (a.heading * Math.PI) / 180;
  const dx = Math.sin(hr);
  const dz = -Math.cos(hr);
  const w = canyonWalk(a.ax, a.az, -dx, -dz, Math.max(380, a.span * 1.3));
  const fx = a.ax - w.x;
  const fz = a.az - w.z;
  const heading = ((Math.atan2(fx, -fz) * 180) / Math.PI + 360) % 360;
  return { x: w.x, z: w.z, heading };
}

function archCmd(args: string[], _raw: string, ctx: GameContext): string {
  const ov = ctx.terrain?.overlays;
  if (!ov) return 'error: terrain overlays not ready';
  const P = playerPose(ctx).position;
  const o = ctx.origin.offset;
  const ax = P.x + o.x;
  const az = P.z + o.z;
  const sub = (args[0] ?? 'list').toLowerCase();
  // B14: in / near the violet forest `arch` means its Lavender Arch (unless a stone arch is right here)
  if (sub === 'lavender') return ctx.commands.exec(`lavender ${args.slice(1).join(' ')}`.trim());
  if (ctx.commands.has('lavender') && (ctx.terrain?.biomeWeightNear?.('violet', 6000) ?? 0) > 0 && !ov.archesNear(ax, az, 6000, 1).length) {
    return ctx.commands.exec(`lavender ${args.join(' ')}`.trim());
  }
  const pick = (): ArchInfo | null => {
    if (args[1] === 'great') return sys?.greatArch() ?? null;
    const near = ov.archesNear(ax, az, 24000, 8);
    const n = Math.max(1, Math.min(8, Number(args[1]) || 1));
    return near[n - 1] ?? sys?.greatArch() ?? null;
  };
  if (sub === 'go' || sub === 'fly') {
    const a = pick();
    if (!a) return 'error: no stone arch within 24 km (they span the red desert\'s canyons: biome go desert first) and the Great Arch is still unknown';
    const p = archApproach(a);
    if (sub === 'fly') {
      // a Viper on the canyon floor's approach, 40 m up, flying at the opening
      if (ctx.control?.active?.mode !== 'plane') ctx.commands.exec('become viper');
      const r = ctx.commands.exec(`teleport at ${Math.round(p.x)} ${Math.round(p.z)} agl 40 heading ${Math.round(p.heading)} speed 150`);
      return `${r}\n🌉 ${a.name}: thread the ${fmt(a.span)} m opening (${fmt(a.rise)} m high), ${km(len2(a.ax - p.x, a.az - p.z))} ahead`;
    }
    const r = ctx.commands.exec(`teleport at ${Math.round(p.x)} ${Math.round(p.z)} agl 2 heading ${Math.round(p.heading)}`);
    return `${r}\n🌉 ${a.name}: ${fmt(a.span)} m span, opening ${fmt(a.rise)} m high, ${fmt(a.depth)} m deep canyon · ahead of you, ${km(len2(a.ax - p.x, a.az - p.z))} · fly under it: fly viper agl 40 speed 220 heading ${Math.round(p.heading)}`;
  }
  if (sub === 'collapse' || sub === 'break') {
    const a = pick();
    if (!a) return 'error: no stone arch near';
    const d = len2(a.ax - ax, a.az - az);
    if (d > CFG_COLLAPSE_RANGE) return `error: ${a.name} is ${km(d)} away (get within ${km(CFG_COLLAPSE_RANGE)}: arch go)`;
    return ov.collapse(a.id) ? `🪨 ${a.name}: the keystone goes, the span falls in 3 pieces` : `error: ${a.name} is already down or not built yet (fly closer)`;
  }
  if (sub === 'info' || sub === 'list') {
    const near = ov.archesNear(ax, az, 24000, 8);
    const g = sys?.greatArch();
    const lines = near.map((a, i) => `${i + 1}. ${a.name} · ${fmt(a.span)} m span, ${fmt(a.rise)} m high · ${km(len2(a.ax - ax, a.az - az))} ${compass(a.ax - ax, a.az - az)} · canyon runs ${Math.round(a.heading)}°${a.broken ? ' · COLLAPSED' : ''}`);
    if (g) lines.push(`Great Arch: ${g.name} · ${fmt(g.span)} m span · ${km(len2(g.ax - ax, g.az - az))} ${compass(g.ax - ax, g.az - az)} (arch go great / teleport relief.arch)`);
    return lines.length ? [`stone arches (arch go [n] → on the canyon floor facing it):`, ...lines].join('\n') : 'no stone arches within 24 km (they span the red desert\'s canyons: biome go desert, then arch go)';
  }
  return 'error: arch [list|go [n|great]|fly [n|great]|collapse [n]|lavender …]';
}
const CFG_COLLAPSE_RANGE = 9000;

/** `rockfall`: the nearest steep slope (ny < 0.6) within 500 m lets its boulders go. */
function rockfallCmd(_args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  const rf = t?.overlays?.rockfall;
  if (!t?.steepNear || !rf) return 'error: terrain not ready';
  const P = playerPose(ctx).position;
  let best: { x: number; z: number; d: number } | null = null;
  for (let d = 0; d <= 500 && !best; d += 50) {
    const n = d === 0 ? 1 : 12;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const x = P.x + Math.sin(a) * d;
      const z = P.z + Math.cos(a) * d;
      if (t.steepNear(x, z, 24) > 52) {
        best = { x, z, d };
        break;
      }
    }
  }
  if (!best) return 'no steep slope within 500 m (rock faces of the alps, canyon walls, sea cliffs: biome go alpine / arch go first)';
  _rp.set(best.x, t.heightAt(best.x, best.z), best.z);
  const n = rf.trigger(_rp, 24, true);
  if (!n) return 'error: the boulder field is already moving (≤ 60 live boulders; 4 on low quality)';
  const o = ctx.origin.offset;
  return `🪨 rockfall: ${n} boulders let go ${km(best.d)} ${compass(best.x - P.x, best.z - P.z)} of you (abs ${Math.round(best.x + o.x)} ${Math.round(best.z + o.z)}) · they freeze into rubble within 20 s`;
}
const _rp = new THREE.Vector3();

/** `cave [go [n]]`: the cave mouths cut into the desert canyon walls near you. */
function caveCmd(args: string[], _raw: string, ctx: GameContext): string {
  const cv = ctx.terrain?.overlays?.caves;
  if (!cv) return 'error: terrain overlays not ready';
  const P = playerPose(ctx).position;
  const o = ctx.origin.offset;
  const ax = P.x + o.x;
  const az = P.z + o.z;
  let list = cv.near(ax, az, 9000);
  if (!list.length) {
    // the canyon place's neighbourhood (the nearest red desert)
    const c = sys?.canyon();
    if (c) list = cv.near(c.ax, c.az, 9000);
  }
  if (!list.length) return 'no cave mouths within 9 km (they open in the red desert\'s canyon walls: teleport relief.canyon first)';
  const sub = (args[0] ?? '').toLowerCase();
  if (sub === 'go') {
    const n = Math.max(1, Math.min(list.length, Number(args[1]) || 1));
    const c = list[n - 1];
    const x = c.ax - c.dx * 45;
    const z = c.az - c.dz * 45;
    const heading = ((Math.atan2(c.dx, -c.dz) * 180) / Math.PI + 360) % 360;
    const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl 1 heading ${Math.round(heading)}`);
    return `${r}\n🕳️ a cave mouth ${fmt(c.w)} m wide, ${fmt(c.ceilY - c.floorY)} m high, ${fmt(c.len)} m deep · 45 m ahead of you: drive in (gas)`;
  }
  return [`cave mouths (cave go [n] → 45 m in front, facing in):`, ...list.slice(0, 6).map((c, i) => `${i + 1}. ${fmt(c.w)} m wide, ${fmt(c.ceilY - c.floorY)} m high · ${km(len2(c.ax - ax, c.az - az))} ${compass(c.ax - ax, c.az - az)}`)].join('\n');
}

/** `ledge [go [n]|break [n]]`: rock overhangs jutting over the desert canyons. */
function ledgeCmd(args: string[], _raw: string, ctx: GameContext): string {
  const lg = ctx.terrain?.overlays?.ledges;
  if (!lg) return 'error: terrain overlays not ready';
  const P = playerPose(ctx).position;
  const o = ctx.origin.offset;
  let ax = P.x + o.x;
  let az = P.z + o.z;
  let list = lg.nearest(ax, az, 8000);
  if (!list.length) {
    const c = sys?.canyon();
    if (c) {
      ax = c.ax;
      az = c.az;
      list = lg.nearest(c.ax, c.az, 8000);
    }
  }
  if (!list.length) return 'no rock overhangs within 8 km (they jut over the red desert\'s canyons: teleport relief.canyon first)';
  const sub = (args[0] ?? '').toLowerCase();
  const n = Math.max(1, Math.min(list.length, Number(args[1]) || 1));
  const L = list[n - 1];
  if (sub === 'go') {
    const x = L.ax - L.ox * 35;
    const z = L.az - L.oz * 35;
    const heading = ((Math.atan2(L.ox, -L.oz) * 180) / Math.PI + 360) % 360;
    const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl 1 heading ${Math.round(heading)}`);
    return `${r}\n🪨 on the rim, facing out along an overhang: ${fmt(L.len)} m of rock over a ${fmt(L.drop)} m drop, ${fmt(L.width)} m wide · drive out to the tip (gas), or blow it: ledge break`;
  }
  if (sub === 'break' || sub === 'collapse') {
    const d = len2(L.ax - (P.x + o.x), L.az - (P.z + o.z));
    if (d > 4500) return `error: the nearest overhang is ${km(d)} away (ledge go first)`;
    return lg.breakNear(L.id) ? `🪨 the overhang snaps off at the rim and tips into the canyon (${fmt(L.drop)} m drop); the rim's boulders follow` : 'error: already down, or not built yet (fly closer)';
  }
  return [`rock overhangs (ledge go [n] → on the rim behind it, facing out · ledge break [n]):`, ...list.slice(0, 6).map((q, i) => `${i + 1}. ${fmt(q.len)} m out over a ${fmt(q.drop)} m drop · ${km(len2(q.ax - ax, q.az - az))} ${compass(q.ax - ax, q.az - az)}${lg.isBroken(q.id) ? ' · BROKEN' : ''}`)].join('\n');
}

registerAgentCommand('ledge', ledgeCmd, 'ledge [go [n]|break [n]] · rock overhangs jutting 40–120 m over the red desert\'s canyons: list / onto the rim behind one facing out (drive to the tip) / snap it off (it tips into the canyon, the rim\'s boulders follow)', { feature: NAME, aliases: ['overhang', 'ledges'] });

registerAgentCommand('cave', caveCmd, 'cave [go [n]] · cave mouths cut into the red desert\'s canyon walls (20–40 m wide, 60 m deep, a rock roof 13–22 m up): list / teleport 45 m in front of one facing in (drive inside)', { feature: NAME, aliases: ['caves'] });

registerAgentCommand('rockfall', rockfallCmd, 'rockfall · the nearest steep slope (within 500 m) lets its boulder field go: 10–30 boulders bounce down the fall line, smashing trees and cars (blasts and crashes near rock faces do it too)', { feature: NAME, aliases: ['boulders'] });

registerAgentCommand('arch', archCmd, 'arch [list|go [n|great]|fly [n|great]|collapse [n]] · natural stone arches over the desert canyons: list the nearest, teleport onto the canyon floor facing one, a Viper 40 m up flying at it, bring its keystone down (in the violet forest: its Lavender Arch, see lavender)', { feature: NAME, aliases: ['arches'] });

// ─────────────────────────────── video-maker commands ───────────────────────────────

function reliefCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.reliefAt) return 'error: terrain not ready';
  const P = playerPose(ctx).position;
  const o = ctx.origin.offset;
  const r = t.reliefAt(P.x, P.z);
  const ax = P.x + o.x;
  const az = P.z + o.z;
  const arch = t.overlays?.archesNear(ax, az, 12000, 1)[0];
  const parts = [`ground ${fmt(r.ground)} m`, `slope ${Math.round(r.slope)}°`, `regional base ${fmt(r.regionalBase)} m`, arch ? `nearest arch ${km(len2(arch.ax - ax, arch.az - az))}` : 'no arch within 12 km', `canyon depth here ${fmt(r.canyonDepth)} m`];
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
  pitch: '6 km peaks, 1 km canyons, stone arches, and ground that scars. The alps rise 2–5 km with 6 km needles, glaciers and snow; the red desert is table land cut by kilometre-deep canyons with banded walls, natural arches spanning them, rock ledges jutting over the drop and dark cave mouths at their feet. Blow an arch\'s keystone and the span crashes down in 3 pieces; blasts, crashes and low fast jets shake boulders loose from every rock face; craters and trenches cut the real ground and stay.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → Teleport → Places → Summit / Deepest canyon / Great Arch · Tab → World → Restore destruction heals the ground',
    pad: 'No new buttons · GOD → Teleport → Places → Summit / Deepest canyon / Great Arch',
    phone: 'No new buttons · ☰ GOD → Teleport → Places → Summit / Deepest canyon / Great Arch',
  },
  tryIt: 'day; arch fly',
});
