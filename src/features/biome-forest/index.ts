/**
 * B03 · Temperate forest & hills (ring 0): the live module of the forest biome (src/terrain/biomes/defs/b03-forest.ts).
 *  - Logging camps (camps.ts): piles of 12 m logs above a skidway down the hill; a hit (or `timber`) starts the TIMBER
 *    SLIDE: up to 60 pooled log bodies thunder down onto the road below (logs.ts), then freeze where they stop.
 *  - Fire lookout towers on the hilltops (lookouts.ts): they collapse when destroyed or when a wildfire (D05) reaches
 *    their legs.
 *  - The forest's side of a wildfire (fire.ts): `forest fire` fronts, burning trees that come down and throw spot
 *    fires where their crowns land. D05 (`ctx.fire`) is the fire itself.
 *  - Smoke from the lakeside cabins' chimneys.
 * Sites come from the pure lattice src/terrain/gen/forestSites.ts (the scatter keeps the trees clear of them).
 * Commands: timber, lookouts, forest · places: lookouts and logging camps near you · Codex B03.
 */
import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { installForestSites as installSampler } from '../../terrain/gen/forestSitesSampler';
import { LOOKOUT } from '../../terrain/models/lookoutGeo';
import { Camps } from './camps';
import { CFG } from './config';
import { ForestFire } from './fire';
import { Logs } from './logs';
import { Lookouts } from './lookouts';

const NAME = 'forest';

const _f = new THREE.Vector3();
const _p = new THREE.Vector3();
const NEAR: number[] = [];

class Forest implements FeatureSystem {
  readonly name = NAME;
  readonly mat: THREE.MeshStandardMaterial;
  readonly logs: Logs;
  readonly camps: Camps;
  readonly lookouts: Lookouts;
  readonly fire: ForestFire;
  private offs: (() => void)[] = [];
  private built = false;
  private activeT = 0;
  /** The forest is within reach (biome weight within 5 km): scans run. */
  active = false;
  private smokeT = 0;
  /** `timber` waiting for its camp to load (key, seconds left). */
  pendingTimber: { key: string; t: number; wait?: number } | null = null;

  constructor(private ctx: GameContext) {
    // one program for the camps, the lookouts and the logs (vertex colours × instance colour): the farmland props' twin
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0, flatShading: true });
    this.mat.name = 'forest.props';
    this.logs = new Logs(ctx, this.mat);
    this.camps = new Camps(ctx, this.mat, this.logs);
    this.lookouts = new Lookouts(ctx, this.mat);
    this.fire = new ForestFire(ctx, this.lookouts);
  }

  init(): void {
    installSampler();
    this.logs.build();
    this.lookouts.build();
    this.fire.build();
    this.built = true;
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.logs.originShift(delta.x, delta.z);
        this.lookouts.originShift();
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return; // a partial restore (one chain site) is not ours
        this.fire.clear();
        this.logs.clear();
        this.camps.restore();
        this.lookouts.restore();
      }),
    );
  }

  warmup(): void {
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color', shadow: true }, { material: this.mat, instanced: true, shadow: true }, { material: this.mat, shadow: true }]);
  }

  postStep(): void {
    if (this.built) this.logs.postStep();
  }

  /** Where the player is (LOCAL): the controllable while playing, else the camera. */
  here(): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus;
    return f ? _f.copy(f) : _f.copy(this.ctx.engine.camera.position);
  }

  update(dt: number, alpha: number): void {
    if (!this.built) return;
    const ctx = this.ctx;
    this.activeT -= dt;
    if (this.activeT <= 0) {
      this.activeT = 1;
      this.active = (ctx.terrain?.biomeWeightNear?.('forest', Math.max(CFG.lookout.drawR, CFG.camp.buildR)) ?? 0) > 0;
    }
    const cam = ctx.engine.camera.position;
    const focus = this.here();
    this.camps.update(dt, cam, focus, this.active);
    this.lookouts.update(dt, cam, focus, this.active);
    this.camps.flush();
    this.logs.update(dt, alpha);
    this.fire.update(dt);
    if (this.pendingTimber) {
      const P = this.pendingTimber;
      P.t -= dt;
      if (this.camps.ready(P.key)) {
        // a beat after the world has streamed in, so you see it go
        P.wait = (P.wait ?? CFG.camp.delayS) - dt;
        if (P.wait <= 0) {
          this.camps.release(P.key);
          this.pendingTimber = null;
        }
      } else if (P.t <= 0) this.pendingTimber = null;
    }
    if (this.active) this.chimneys(dt);
  }

  /** Smoke curling out of the nearest lakeside cabins' chimneys. */
  private chimneys(dt: number): void {
    this.smokeT -= dt;
    if (this.smokeT > 0) return;
    const C = CFG.chimneys;
    this.smokeT = C.every;
    const T = this.ctx.terrain;
    if (!T?.scatterNear) return;
    const n = T.scatterNear('cabin', this.ctx.engine.camera.position, C.radius, NEAR, Math.max(1, C.max | 0));
    for (let i = 0; i < n; i++) {
      const yaw = NEAR[i * 5 + 3];
      const s = NEAR[i * 5 + 4] || 1;
      // the cabin's chimney: near its back corner, above the roof
      _p.set(NEAR[i * 5] + (Math.cos(yaw) * 1.6 - Math.sin(yaw) * 1.2) * s, NEAR[i * 5 + 1] + 5.6 * s, NEAR[i * 5 + 2] + (-Math.sin(yaw) * 1.6 - Math.cos(yaw) * 1.2) * s);
      this.ctx.fx.smoke(_p, 0.35);
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.fire.dispose();
    this.camps.dispose();
    this.lookouts.dispose();
    this.logs.dispose();
    this.mat.dispose();
    this.built = false;
  }
}

let sys: Forest | null = null;
registerFeature({ name: NAME, ids: ['B03'], slot: 'postVehicle', create: (ctx) => (sys = new Forest(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
/** The player's ABSOLUTE x/z. */
function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = sys ? sys.here() : ctx.engine.camera.position;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z };
}
/** Heading (deg, 0 = north = −Z) of the direction (dx, dz). */
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
/** The `forest` status line of the wildfire (D05's cells + this module's burning trees / spot fires / lookouts). */
function fireLine(ctx: GameContext, S: Forest): string {
  const F = S.fire.stats;
  const w = ctx.fire?.stats;
  const ours = `burning trees down ${F.felled} · spot fires ${F.spots} · lookouts burnt ${F.lookouts}`;
  return w ? `wildfire: ${w.burning} cells burning · ${w.burnt} burnt · ${w.clusters} fire${w.clusters === 1 ? '' : 's'} · ${ours}` : `wildfire: off (?no=wildfire) · ${ours}`;
}

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  'timber',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the forest module is not running';
    const sub = args[0] ?? '';
    const p = playerAbs(ctx);
    if (sub === 'list') {
      const list = S.camps.sitesNear(p.x, p.z, 14000);
      if (!list.length) return 'error: no logging camp within 14 km (they sit on the forest slopes, 1 per 4 km): biome go forest first';
      return [
        `🪵 ${list.length} logging camp${list.length > 1 ? 's' : ''} within 14 km (nearest first):`,
        ...list.slice(0, 6).map((s, i) => `  ${i + 1}. ${km(len2(s.x - p.x, s.z - p.z))} ${compass(s.x - p.x, s.z - p.z)} · yard at ${Math.round(s.x)} ${Math.round(s.z)} · ${Math.round(s.fall)} m fall${s.road < 160 ? ' · road at the foot' : ''}`),
        '(timber = the nearest one goes · timber now = without moving you)',
      ].join('\n');
    }
    const list = S.camps.sitesNear(p.x, p.z, 14000);
    const s = list[0];
    if (!s) return 'error: no logging camp within 14 km (they sit on the forest slopes, 1 per 4 km): biome go forest first';
    const d = len2(s.x - p.x, s.z - p.z);
    if (sub === 'now' || sub === 'here') {
      if (!S.camps.loaded(s.key)) return `error: the nearest camp is ${km(d)} away and not built yet (timber takes you there)`;
      const n = S.camps.release(s.key);
      return n ? `🪵 TIMBER! ${n} logs rolling down the skidway ${km(d)} ${compass(s.x - p.x, s.z - p.z)} of you` : 'error: that camp\'s piles are empty (Tab → World → Restore destruction refills them)';
    }
    // take the player to the foot of the skidway (the road below), facing up the hill, and let it go
    const foot = S.camps.footOf(s);
    const dx = foot.x - s.x;
    const dz = foot.z - s.z;
    const l = len2(dx, dz) || 1;
    const vx = foot.x + (dx / l) * 22;
    const vz = foot.z + (dz / l) * 22;
    if (len2(vx - p.x, vz - p.z) > 60) {
      const res = ctx.commands.exec(`teleport at ${Math.round(vx)} ${Math.round(vz)} agl 2 heading ${headingOf(-dx, -dz)}`);
      if (res.startsWith('error')) return res;
    }
    S.pendingTimber = { key: s.key, t: 12 };
    return `🪵 the logging camp ${km(d)} ${compass(s.x - p.x, s.z - p.z)}: you are at the foot of its skidway, facing up the hill · TIMBER in a moment (60 logs, 12 m each)`;
  },
  'timber [now | list] · the TIMBER SLIDE: takes you to the foot of the nearest logging camp\'s skidway (the road below, facing up the hill) and releases its log piles: up to 60 logs (12 m, 2.6 t each) thunder down the hill, bowling over cars, fences and trees, then lie where they stopped · timber now = release without moving you (camp built nearby) · timber list = the camps within 14 km · shooting / ramming / bombing the piles or the skidway does the same',
  { feature: NAME, aliases: ['logs'] },
);

registerAgentCommand(
  'lookouts',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the forest module is not running';
    const p = playerAbs(ctx);
    const list = S.lookouts.sitesNear(p.x, p.z, 9000);
    if (!list.length) return 'error: no fire lookout within 9 km (they stand on the forest hilltops, 1 per 2.5 km): biome go forest first';
    const sub = args[0] ?? '';
    const k = Math.max(0, Math.min(list.length - 1, (parseInt(args[1] ?? '1', 10) || 1) - 1));
    const s = list[k];
    if (sub === 'go' || sub === 'view' || sub === 'tp') {
      let dx = p.x - s.x;
      let dz = p.z - s.z;
      const l = len2(dx, dz) || 1;
      dx /= l;
      dz /= l;
      const res = ctx.commands.exec(`teleport at ${Math.round(s.x + dx * 70)} ${Math.round(s.z + dz * 70)} agl 3 heading ${headingOf(-dx, -dz)}`);
      if (res.startsWith('error')) return res;
      return `🗼 facing fire lookout ${k + 1} (${s.key}) from 70 m: a ${Math.round(LOOKOUT.height)} m tower on its hilltop (lookouts fell brings it down)`;
    }
    if (sub === 'fell' || sub === 'down' || sub === 'collapse') {
      const ok = S.lookouts.fell(s.key, s.x - p.x, s.z - p.z);
      return ok ? `🗼 lookout ${k + 1} buckles at the legs and comes down away from you (${km(len2(s.x - p.x, s.z - p.z))} ${compass(s.x - p.x, s.z - p.z)})` : `error: lookout ${k + 1} is already down (Tab → World → Restore destruction)`;
    }
    return [
      `🗼 ${list.length} fire lookout${list.length > 1 ? 's' : ''} within 9 km (nearest first):`,
      ...list.slice(0, 8).map((t, i) => `  ${i + 1}. ${km(len2(t.x - p.x, t.z - p.z))} ${compass(t.x - p.x, t.z - p.z)} · ${Math.round(t.y)} m hilltop · at ${Math.round(t.x)} ${Math.round(t.z)}${S.lookouts.isDown(t.key) ? ' · DOWN' : ''}`),
      '(lookouts go [n] · lookouts fell [n])',
    ].join('\n');
  },
  'lookouts [go [n] | fell [n]] · the fire lookout towers (30 m, on the forest hilltops) within 9 km with distance, bearing, hilltop height and absolute x z · go = a view of tower n from 70 m · fell = it buckles at the legs and topples away from you (it also comes down to rockets, planes, rams and a wildfire at its legs: it chars black, then buckles toward the flames)',
  { feature: NAME, aliases: ['lookout'] },
);

registerAgentCommand(
  'forest',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the forest module is not running';
    if (args[0] === 'fire' || args[0] === 'burn') {
      const cam = ctx.engine.camera;
      cam.getWorldDirection(_p);
      const f = S.here();
      const width = Math.max(20, Math.min(400, parseFloat(args[1] ?? '') || 160));
      if (!S.fire.live) return 'error: the wildfire (D05) is off (?no=wildfire): nothing to light';
      const n = S.fire.front(f.x, f.y, f.z, _p.x, _p.z, 90, width);
      return `🔥 a fire front ${Math.round(width)} m wide, 90 m in front of you (${n} ignition points): the wildfire runs downwind and uphill through the trees, burning trees come down and throw spot fires across roads and rivers, lookouts it reaches collapse · burn wind 12 = fire weather · burn out = put it out`;
    }
    const w = ctx.terrain?.biomeWeightNear?.('forest', 3000) ?? 0;
    const p = playerAbs(ctx);
    const camp = S.camps.sitesNear(p.x, p.z, 9000)[0];
    const look = S.lookouts.sitesNear(p.x, p.z, 6000)[0];
    const L = S.logs.stats;
    const C = S.camps.summary();
    return [
      `🌲 forest weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go forest)'}`,
      `nearest logging camp ${camp ? `${km(len2(camp.x - p.x, camp.z - p.z))} ${compass(camp.x - p.x, camp.z - p.z)}` : 'none within 9 km'} · nearest lookout ${look ? `${km(len2(look.x - p.x, look.z - p.z))} ${compass(look.x - p.x, look.z - p.z)}` : 'none within 6 km'}`,
      `camps built ${C.camps} · logs released ${C.released} · rolling ${L.live} · lying ${L.frozen} · slides ${S.camps.stats.slides} · lookouts drawn ${S.lookouts.stats.drawn}, down ${S.lookouts.stats.down}`,
      fireLine(ctx, S),
      'commands: timber [now|list] · lookouts [go|fell] · forest fire [width] · biome go forest',
    ].join('\n');
  },
  'forest [fire [width]] · the B03 status: forest weight around you, the nearest logging camp and lookout, logs released / rolling / lying, lookouts down, the wildfire (cells burning / burnt, fires, burning trees down, spot fires, lookouts burnt) · forest fire [width] = a wildfire front (default 160 m wide, 20–400) 90 m in front of you: D05 spreads it downwind and uphill through the trees for minutes, burning trees come down in flames and light spot fires where their crowns land (the fire jumps roads and rivers), lookouts it reaches char and collapse',
  { feature: NAME },
);

registerAgentState(NAME, (ctx) => ({
  camps: sys?.camps.summary().camps ?? 0,
  released: sys?.camps.summary().released ?? 0,
  logsLive: sys?.logs.stats.live ?? 0,
  logsFrozen: sys?.logs.stats.frozen ?? 0,
  slides: sys?.camps.stats.slides ?? 0,
  lookouts: sys?.lookouts.stats.drawn ?? 0,
  lookoutsDown: sys?.lookouts.stats.down ?? 0,
  fires: ctx.fire?.stats.burning ?? 0,
  fireFronts: sys?.fire.stats.fronts ?? 0,
  treesDown: sys?.fire.stats.felled ?? 0,
  spotFires: sys?.fire.stats.spots ?? 0,
  lookoutsBurnt: sys?.fire.stats.lookouts ?? 0,
}));

// ─────────────────────────────── Teleport → places ───────────────────────────────

// ASK-T1-mxr31ek4 (Z09-f): answered from the cache; a new region's lattice cells are computed in ctx.tasks steps
// (≤ 2 ms slices, after the arrival) by lazyPlaces, never on the provider call.
registerPlace(
  lazyPlaces({
    feature: NAME,
    reuse: 1500,
    ready: (ctx) => !!sys && !!ctx.origin,
    steps: function* (_ctx: GameContext, ax: number, az: number): PlaceSteps {
      const S = sys;
      if (!S) return [];
      const out: PlaceDef[] = [];
      const looks = yield* S.lookouts.sitesSteps(ax, az, 8000);
      looks.slice(0, 2).forEach((s, i) => {
        out.push({ id: `forest.lookout.${s.key}`, name: i ? 'Fire lookout (2nd)' : 'Fire lookout', icon: '🗼', category: 'biome', feature: NAME, ax: s.x + 70, az: s.z, ring: 0, blurb: `a 30 m tower on a ${Math.round(s.y)} m hilltop`, arrive: { agl: 3, heading: 270 } });
      });
      const camps = yield* S.camps.sitesSteps(ax, az, 12000);
      for (let i = 0; i < Math.min(2, camps.length); i++) {
        yield;
        const s = camps[i];
        const foot = S.camps.footOf(s);
        const dx = foot.x - s.x;
        const dz = foot.z - s.z;
        const l = len2(dx, dz) || 1;
        out.push({ id: `forest.camp.${s.key}`, name: i ? 'Logging camp (2nd)' : 'Logging camp', icon: '🪵', category: 'biome', feature: NAME, ax: foot.x + (dx / l) * 22, az: foot.z + (dz / l) * 22, ring: 0, blurb: 'at the foot of the skidway, facing the log piles (timber now)', arrive: { agl: 2, heading: headingOf(-dx, -dz) } });
      }
      return out;
    },
  }),
);

registerCodex({
  id: 'B03',
  title: 'Temperate forest & hills',
  pitch: 'Endless pines and oaks: crash a plane in and carve a lane of fire.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Temperate forest (or Places → Fire lookout / Logging camp). Skim the canopy in an airliner and the trees topple and burn; shoot a logging camp\'s log piles for a timber slide; bring the lookout towers down.',
    pad: 'No new buttons: GOD → Teleport → Biomes → Temperate forest.',
    phone: 'No new buttons: ☰ GOD → Teleport → Biomes → Temperate forest.',
  },
  tryIt: 'time 20:30; biome go forest agl 60; fly jumbo agl 25 speed 95',
});
