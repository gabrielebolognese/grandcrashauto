/**
 * B18 · Pastel Sugarlands (T4) — the live module of the def src/terrain/biomes/defs/b18-candy.ts (Codex 'B18'). East-
 * south-east in ring 3 the world melts into sugar: this module fizzes the soda lakes (`soda.ts`), erupts them into
 * foam geysers that throw cars and boats into the sky (`geysers.ts`), pops lollipop discs off their sticks as rolling
 * wheels (`lolly.ts`), makes the squashy world jiggle after every blast (`jelly.ts`) and owns the candy sounds
 * (`sound.ts`). Feature `candy` = `ctx.features.candy`.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CAKE_CELL, GLOBE, SODA, cakesInRect, globePadLevel, tierR, type CakeSite, type GlobeSite } from '../../terrain/candy/kit';
import { lakeWobble } from '../../terrain/gen/height';
import { noiseFor } from '../../terrain/gen/noise';
import { CC } from './config';
import { CakeCollapse } from './cake';
import { Geysers } from './geysers';
import { GumballGlobe } from './gumballs';
import { JellyWobble } from './jelly';
import { Lighthouses } from './lighthouse';
import { LollyDiscs } from './lolly';
import { SodaLakes, candyAt, type SodaLake } from './soda';
import { CandySound } from './sound';

const NAME = 'candy';
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('candytest');

declare module '../../game/features' {
  interface FeatureMap {
    candy: CandySystem;
  }
}

const _v = new THREE.Vector3();

export class CandySystem implements FeatureSystem {
  readonly name = NAME;
  readonly sound: CandySound;
  readonly soda: SodaLakes;
  readonly geysers: Geysers;
  readonly discs: LollyDiscs;
  readonly jelly: JellyWobble;
  readonly globe: GumballGlobe;
  readonly cake: CakeCollapse;
  readonly lighthouses: Lighthouses;
  /** The sugarlands are within 9 km (checked every second). */
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  private testT = TEST ? 0 : -1;

  constructor(readonly ctx: GameContext) {
    this.sound = new CandySound(ctx);
    this.soda = new SodaLakes(ctx);
    this.geysers = new Geysers(ctx, this.soda, this.sound);
    this.discs = new LollyDiscs(ctx, this.sound);
    this.jelly = new JellyWobble(ctx, this.sound);
    this.globe = new GumballGlobe(ctx, this.sound);
    this.cake = new CakeCollapse(ctx, this.sound);
    this.lighthouses = new Lighthouses(ctx, this.soda);
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.soda.mesh, this.geysers.mesh, this.discs.mesh, this.globe.group, this.globe.shardMesh, this.globe.flood.mesh, this.cake.group, this.lighthouses.tower, this.lighthouses.lamp, this.lighthouses.beam);
    this.discs.hook();
    const ev = ctx.events;
    this.offs.push(
      ev.on('blast', (e) => {
        if (!this.near) return;
        this.jelly.onBlast(e.position, e.radius);
        this.sodaHit(e.position, e.tier === 'small' ? 0.6 : 1);
        if (e.source !== 'candy.cake') this.cake.onBlast(e.position, e.radius);
      }),
      ev.on('explosion', (e) => {
        if (this.near) this.sodaHit(e.position, 1);
      }),
      ev.on('waterEntry', (e) => {
        if (!this.near || e.kind !== 'lake') return;
        if (e.mass < 200 && e.velocity.length() < 12) return;
        this.sodaHit(e.position, 1, true);
      }),
      ev.on('planeImpact', (e) => {
        if (!this.near || e.replay) return;
        this.sodaHit(e.position, 1, true);
        // a plane into the Gumball Globe
        if (this.globe.site && !this.globe.broken.has(this.globe.site.key) && e.position.distanceTo(this.globe.centre(_v)) < GLOBE.R + 25) this.globe.shatter(e.position);
      }),
      ev.on('impact', (e) => {
        if (this.near && e.speed > 22 && this.globe.isGlass(e.other)) this.globe.shatter(e.position);
      }),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.globe.restore();
        this.cake.restore();
        this.lighthouses.restore();
      }),
      ev.on('originShift', (e) => {
        this.soda.onOriginShift();
        this.globe.onOriginShift(e.delta.x, e.delta.z);
        this.lighthouses.onOriginShift();
      }),
      ev.on('physicsBudget.cleanup', () => {
        this.discs.clear();
        this.globe.flood.clear();
      }),
    );
  }

  warmup(): void {
    warmMaterials(this.ctx, [
      { material: this.soda.material },
      { material: this.geysers.material, instanced: 'color', geometry: this.geysers.mesh.geometry },
      { material: this.discs.mesh.material as THREE.Material, instanced: 'color', geometry: this.discs.mesh.geometry },
      ...this.globe.materials(),
      { material: this.cake.material },
      ...this.lighthouses.materials(),
    ]);
  }

  /** Something hit the water / blew up at a LOCAL point: a soda lake there erupts (cooldown unless `water`). */
  private sodaHit(p: THREE.Vector3, k: number, water = false): void {
    const lake = this.soda.lakeAtLocal(p.x, p.z);
    if (!lake) return;
    if (!water && p.y > lake.level + CC.blastHeight * k) return;
    const o = this.ctx.origin.offset;
    this.geysers.erupt(lake, p.x + o.x, p.z + o.z);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.(NAME, 9000) ?? 0;
      } catch {
        w = 0;
      }
      this.near = w > 0;
      this.discs.hook();
    }
    const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    this.soda.update(dt, this.near && !suspended);
    if (this.near && !suspended) this.geysers.fields(dt, this.soda.lakes.values());
    this.geysers.update(dt);
    this.discs.update(dt);
    this.globe.update(dt, realDt, this.near && !suspended);
    this.cake.update(dt, realDt);
    this.lighthouses.update();
    // ?candytest: the chain after autostart (the one smoke run)
    if (this.testT >= 0 && ctx.game.state === 'driving' && (this.testT += realDt) > 1.5) {
      this.testT = -1;
      console.warn('[candy] candytest:', ctx.commands.run('day; soda go car; wait 8; geyser; wait 5; globe go air; wait 8; gumballs; wait 10; cake go air; wait 8; cake collapse; wait 10; candy status'));
    }
  }

  status(): Record<string, unknown> {
    return {
      near: this.near,
      sodaLakes: [...this.soda.lakes.values()].map((l) => `${l.name} ${Math.round(l.r0 * 2)} m`),
      soda: { ...this.soda.stats },
      geysers: { ...this.geysers.stats, columns: this.geysers.active },
      discs: { ...this.discs.stats },
      jelly: { ...this.jelly.stats },
      globe: { site: this.globe.site?.key ?? null, broken: this.globe.broken.size, ...this.globe.stats },
      gumballs: { ...this.globe.flood.stats },
      cake: { collapsed: this.cake.collapsed.size, ...this.cake.stats },
      lighthouses: { ...this.lighthouses.stats },
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.geysers.dispose();
    this.discs.dispose();
    this.globe.dispose();
    this.cake.dispose();
    this.lighthouses.dispose();
    this.soda.dispose();
    this.sound.dispose();
  }
}

let sys: CandySystem | null = null;
registerFeature({ name: NAME, ids: ['B18'], slot: 'postVehicle', order: 7, create: (ctx) => (sys = new CandySystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

function focusAbs(ctx: GameContext): { x: number; y: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, y: f.y, z: f.z + ctx.origin.offset.z };
}

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

function numAfter(w: string[], key: string): number {
  const i = w.indexOf(key);
  const v = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  return Number.isFinite(v) ? v : NaN;
}

function vehicleOf(w: string[]): string {
  if (w.includes('car')) return ' as car';
  if (w.includes('jumbo')) return ' as plane.jumbo';
  if (w.includes('wraith') || w.includes('jet')) return ' as plane.wraith';
  if (w.includes('viper')) return ' as plane.viper';
  if (w.includes('hammerhead')) return ' as plane.hammerhead';
  return '';
}

const isAir = (w: string[]) => w.includes('air') || w.some((x) => x === 'viper' || x === 'jet' || x === 'wraith' || x === 'jumbo' || x === 'hammerhead' || x === 'plane');

/** Teleport to an ABSOLUTE point (air: agl + heading [+ speed]; ground: alt ground). */
function go(ctx: GameContext, x: number, z: number, heading: number, w: string[], defAgl: number, ground: boolean): string {
  const agl = numAfter(w, 'agl');
  const speed = numAfter(w, 'speed');
  const as = vehicleOf(w);
  const spd = Number.isFinite(speed) ? speed : as.includes('plane') && !ground ? 180 : 0;
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${ground ? 'alt ground' : `agl ${Math.round(Number.isFinite(agl) ? agl : defAgl)}`} heading ${Math.round(heading)}${spd > 0 ? ` speed ${Math.round(spd)}` : ''}${as}`);
}

/** Where to search: the player when in the sugarlands, else the nearest candy site (W02). */
function searchFrom(ctx: GameContext): { x: number; z: number; far: boolean } | null {
  const p = focusAbs(ctx);
  if (candyAt(p.x, p.z) || (ctx.terrain?.biomeWeightNear?.(NAME, 6000) ?? 0) > 0) return { x: p.x, z: p.z, far: false };
  const s = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
  return s ? { x: s.ax, z: s.az, far: true } : null;
}

// ─────────────────────────────── soda lakes ───────────────────────────────

/** The nearest soda lake (around you, else around the nearest sugarlands). */
function findSoda(ctx: GameContext, quick = false, field = false): { lake: SodaLake; far: boolean } | null {
  const S = sys;
  const from = searchFrom(ctx);
  if (!S || !from) return null;
  // the place list (quick) stays within 3 lattice rings: a cold cell costs ~17 terrain samples
  const lake = S.soda.nearest(from.x, from.z, quick ? 9600 : from.far ? 20000 : 14000, field);
  return lake ? { lake, far: from.far } : null;
}

/** On the shore facing the lake (55 m out of the water, on the side toward `from`). */
function sodaShore(lake: SodaLake, fromX: number, fromZ: number, back = 55): { x: number; z: number; heading: number } {
  let dx = fromX - lake.ax;
  let dz = fromZ - lake.az;
  const l = len2(dx, dz);
  if (l < 1) {
    dx = 0;
    dz = 1;
  } else {
    dx /= l;
    dz /= l;
  }
  const n = noiseFor(CONFIG.game.seed);
  const px = lake.ax + dx * lake.r0;
  const pz = lake.az + dz * lake.r0;
  const wob = lakeWobble(n, lake.L, px, pz);
  const r = lake.r0 * wob + back;
  return { x: lake.ax + dx * r, z: lake.az + dz * r, heading: deg(-dx, -dz) };
}

function sodaCommand(w: string[], ctx: GameContext): string {
  const f = findSoda(ctx, false, w.includes('fizz') || w.includes('field'));
  if (!f) return 'error: no soda lake found (the sugarlands are ring 3, east-south-east: biome go candy first)';
  const { lake } = f;
  const p = focusAbs(ctx);
  const from = f.far ? { x: lake.ax + 1, z: lake.az + 400 } : p;
  const air = isAir(w);
  const s = sodaShore(lake, from.x, from.z, air ? 900 : 55);
  const rep = go(ctx, s.x, s.z, s.heading, w, 70, !air);
  if (rep.startsWith('error')) return rep;
  return `🥤 ${lake.name}: ${Math.round(lake.r0 * 2)} m of fizzing ${SODA[lake.flavour].name.toLowerCase()} soda ahead${lake.field ? ' · a geyser field: it spouts all the time and erupts on its own about once a minute' : ''} · drive in, drop a bomb or crash a plane into it and it erupts (geyser)`;
}

function geyserCommand(_w: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the sugarlands are not running';
  const p = focusAbs(ctx);
  const lake = S.soda.nearest(p.x, p.z, 7000);
  if (!lake) return 'error: no soda lake within 7 km (soda go first)';
  const n = S.geysers.erupt(lake, NaN, NaN, true);
  return `🌋🥤 ${lake.name} erupts: ${n} foam columns up to ${CC.heightMax} m for ${CC.eruption} s · anything within ${CC.pushR} m of a column goes up at ${CC.pushMin}–${CC.pushMax} m/s`;
}

// ─────────────────────────────── cake mountains ───────────────────────────────

function findCake(ctx: GameContext, great: boolean): { cake: CakeSite; far: boolean } | null {
  const from = searchFrom(ctx);
  if (!from) return null;
  const seed = CONFIG.game.seed;
  for (const R of [CAKE_CELL * 2, CAKE_CELL * 5]) {
    const list = cakesInRect(seed, from.x - R, from.z - R, from.x + R, from.z + R, []).filter((c) => candyAt(c.ax, c.az));
    let best: CakeSite | null = null;
    let bv = -Infinity;
    for (const c of list) {
      const v = (great && c.great ? 1e9 : 0) - len2(c.ax - from.x, c.az - from.z);
      if (v > bv) {
        bv = v;
        best = c;
      }
    }
    if (best && (!great || best.great || R > CAKE_CELL * 2)) return { cake: best, far: from.far };
  }
  return null;
}

function cakeName(c: CakeSite): string {
  return c.great ? 'the Great Layer Cake' : `a ${c.n}-tier cake mountain`;
}

function cakeCommand(w: string[], ctx: GameContext): string {
  if (w[0] === 'collapse' || w[0] === 'drop' || w[0] === 'slump') {
    const S = sys;
    if (!S) return 'error: the sugarlands are not running';
    const p = focusAbs(ctx);
    const c = S.cake.nearest(p.x, p.z, 9000);
    if (!c) return 'error: no standing cake mountain within 9 km (cake go first)';
    return S.cake.collapse(c, p.x - c.ax, p.z - c.az);
  }
  const great = w.includes('great') || w.includes('biggest');
  const f = findCake(ctx, great);
  if (!f) return 'error: no cake mountain found (biome go candy first)';
  const c = f.cake;
  const p = focusAbs(ctx);
  let dx = (f.far ? c.ax + 1 : p.x) - c.ax;
  let dz = (f.far ? c.az + 1 : p.z) - c.az;
  const l = Math.max(1, len2(dx, dz));
  dx /= l;
  dz /= l;
  if (w.includes('top')) {
    const r = tierR(c, c.n - 1) * 0.45;
    const rep = go(ctx, c.ax + dx * r, c.az + dz * r, deg(-dx, -dz), w, 3, true);
    return rep.startsWith('error') ? rep : `🎂 on top of ${cakeName(c)}, ${Math.round(c.H)} m above the dunes${c.great ? ' beside the cherry' : ''}`;
  }
  const air = isAir(w);
  const back = air ? c.R + 2600 : c.R * 1.45;
  const rep = go(ctx, c.ax + dx * back, c.az + dz * back, deg(-dx, -dz), w, Math.round(c.H * 0.75), !air);
  if (rep.startsWith('error')) return rep;
  return `🎂 ${cakeName(c)}: ${Math.round(c.H)} m, ${c.n} tiers of sponge and cream, ${Math.round(c.R * 2)} m across · cake go top · blast its bottom tier`;
}

// ─────────────────────────────── the Gumball Globe ───────────────────────────────

function findGlobe(ctx: GameContext): { site: GlobeSite; far: boolean } | null {
  const S = sys;
  const from = searchFrom(ctx);
  if (!S || !from) return null;
  const cur = S.globe.site;
  if (cur && !from.far && len2(cur.ax - from.x, cur.az - from.z) < 16000) return { site: cur, far: false };
  const list = S.globe.around(from.x, from.z, from.far ? 40000 : 30000);
  return list[0] ? { site: list[0], far: from.far } : null;
}

function globeCommand(w: string[], ctx: GameContext): string {
  const f = findGlobe(ctx);
  if (!f) return 'error: no Gumball Globe found (the sugarlands are ring 3, east-south-east: biome go candy first)';
  const g = f.site;
  const p = focusAbs(ctx);
  let dx = (f.far ? g.ax : p.x) - g.ax;
  let dz = (f.far ? g.az + 1 : p.z) - g.az;
  const l = Math.max(1, len2(dx, dz));
  dx /= l;
  dz /= l;
  const air = isAir(w);
  const back = air ? 2200 : 520;
  const rep = go(ctx, g.ax + dx * back, g.az + dz * back, deg(-dx, -dz), w, 260, !air);
  if (rep.startsWith('error')) return rep;
  return `🍬 the Gumball Globe: a 200 m glass sphere full of gumballs on a red stand · gumballs (or crash into the glass) shatters it`;
}

function gumballsCommand(_w: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the sugarlands are not running';
  const f = findGlobe(ctx);
  if (!f || f.far) return 'error: no Gumball Globe near you (globe go first)';
  if (S.globe.site?.key !== f.site.key) S.globe.select(f.site);
  if (S.globe.broken.has(f.site.key)) S.globe.restore();
  if (!S.globe.shatter()) return 'error: the globe could not shatter';
  return `🍬💥 the Gumball Globe shatters: ${ctx.quality.level === 'low' ? 400 : 1500} gumballs pour out and roll across the dunes for 30 s`;
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC_CANDY = 'candy [status | go [air|car] | soda [car|air] | geyser | cake [great] [air|top|collapse] | globe [air] | gumballs | wobble | restore] — B18 Pastel Sugarlands';

function candyCommand(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the sugarlands are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'go' || sub === 'goto') {
    const p = focusAbs(ctx);
    const site = ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!site) return 'error: no sugarlands within reach (biome go candy)';
    const rep = go(ctx, site.ax, site.az, 120, w, 400, w.includes('ground') || w.includes('car'));
    if (rep.startsWith('error')) return rep;
    return `🍭 Pastel Sugarlands · ${Math.round(len2(site.ax - p.x, site.az - p.z) / 1000)} km away · ${rep}`;
  }
  if (sub === 'soda' || sub === 'lake') return sodaCommand(w[0] === 'go' ? w.slice(1) : w, ctx);
  if (sub === 'geyser' || sub === 'erupt' || sub === 'fizz') return geyserCommand(w, ctx);
  if (sub === 'cake') return cakeCommand(w[0] === 'go' ? w.slice(1) : w, ctx);
  if (sub === 'globe') return globeCommand(w[0] === 'go' ? w.slice(1) : w, ctx);
  if (sub === 'gumballs' || sub === 'flood' || sub === 'shatter') return gumballsCommand(w, ctx);
  if (sub === 'restore' || sub === 'stop') {
    S.geysers.stopAll();
    S.discs.clear();
    S.globe.restore();
    return '🍭 geysers off, rolling lollipop discs and gumballs cleared, the Gumball Globe whole again';
  }
  if (sub === 'wobble' || sub === 'jiggle') {
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const n = S.jelly.onBlast(_v.copy(f), 40);
    return `🍮 ${n} squashy things around you jiggle`;
  }
  return `error: candy ${sub}? (${DOC_CANDY})`;
}

registerAgentCommand('candy', (a, _r, ctx) => candyCommand(a, ctx), DOC_CANDY, { feature: NAME, aliases: ['sugarlands'] });
registerAgentCommand('soda', (a, _r, ctx) => sodaCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'soda go [fizz] [car|truck|air|viper] — the nearest soda lake of the Pastel Sugarlands (fizz = the nearest Fizz Lake geyser field): on its shore facing the fizz (car: drive in and it erupts)', { feature: NAME });
registerAgentCommand('geyser', (a, _r, ctx) => geyserCommand(a, ctx), 'geyser — the nearest soda lake (≤ 7 km) erupts now: 5–12 foam columns 80–200 m high for 8 s, throwing cars, boats and planes within 15 m into the air', { feature: NAME, aliases: ['sodageyser'] });
registerAgentCommand('cake', (a, _r, ctx) => cakeCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'cake go [great] [air|top] [viper|car] — the nearest cake mountain of the sugarlands (great = the Great Layer Cake, 1.2 km, 6 tiers, a cherry on top): at its foot, 2.6 km out in the air, or on top · cake collapse — the nearest standing cake (≤ 9 km) slumps toward you like a dropped cake, a frosting avalanche rolls into the valley', { feature: NAME, aliases: ['cakemountain'] });

registerAgentCommand('gumballs', (a, _r, ctx) => gumballsCommand(a, ctx), 'gumballs — the Gumball Globe near you shatters: 1,500 gumballs pour out and roll across the dunes for 30 s, bouncing over cars and down the roads (globe go first)', { feature: NAME, aliases: ['gumballflood'] });
registerAgentCommand('globe', (a, _r, ctx) => globeCommand(a[0] === 'go' ? a.slice(1) : a, ctx), 'globe go [air] [viper|hammerhead|car] — the Gumball Globe of the sugarlands (a 200 m glass sphere full of gumballs): 520 m from it on the ground, or 2.2 km out in the air', { feature: NAME, aliases: ['gumballglobe'] });

registerAgentState(NAME, () => (sys ? { cakesCollapsed: sys.cake.collapsed.size, near: sys.near, sodaLakes: sys.soda.stats.lakes, geysers: sys.geysers.active, eruptions: sys.geysers.stats.eruptions, launched: sys.geysers.stats.launched, discs: sys.discs.stats.rolling, popped: sys.discs.stats.popped, wobbled: sys.jelly.stats.wobbled, globe: sys.globe.site?.key ?? null, globesBroken: sys.globe.broken.size, gumballs: sys.globe.flood.stats.balls, gumballsRapier: sys.globe.flood.stats.rapier, gumballsFrozen: sys.globe.flood.stats.frozen } : null));

// ─────────────────────────────── places, targets ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
registerPlace(
  lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!sys && !!ctx.terrain?.findBiome, steps: function* (ctx: GameContext): PlaceSteps {
    const p = focusAbs(ctx);
    const list: PlaceDef[] = [];
    try {
      const f = findSoda(ctx, true);
      if (f) {
        const from = f.far ? { x: f.lake.ax + 1, z: f.lake.az + 400 } : p;
        const s = sodaShore(f.lake, from.x, from.z);
        list.push({ id: 'candy.soda-lake', name: `Pastel Sugarlands · ${f.lake.name}`, icon: '🥤', category: 'biome', feature: NAME, ax: s.x, az: s.z, ring: 3, blurb: 'A fizzing soda lake. Drive in, drop a bomb or crash a plane into it: foam geysers 200 m high throw everything into the sky.', arrive: { agl: 3, speed: 0, heading: s.heading } });
      }
      yield;
      const fz = [...(sys?.soda.lakes.values() ?? [])].filter((l) => l.field).sort((a, b) => len2(a.ax - p.x, a.az - p.z) - len2(b.ax - p.x, b.az - p.z))[0];
      if (fz) {
        const s = sodaShore(fz, p.x, p.z, 120);
        list.push({ id: 'candy.fizz-lake', name: `Pastel Sugarlands · ${fz.name}`, icon: '⛲', category: 'biome', feature: NAME, ax: s.x, az: s.z, ring: 3, blurb: 'The geyser field: a soda lake that spouts foam all the time and erupts on its own about once a minute.', arrive: { agl: 3, speed: 0, heading: s.heading } });
      }
      yield;
      const c = findCake(ctx, true);
      if (c) {
        const k = c.cake;
        list.push({ id: 'candy.cake-mountain', name: `Pastel Sugarlands · ${k.great ? 'The Great Layer Cake' : 'Cake Mountain'}`, icon: '🎂', category: 'biome', feature: NAME, ax: k.ax, az: k.az + k.R + 2600, ring: 3, blurb: `${k.n} tiers of sponge and cream rising ${Math.round(k.H)} m, icing dripping over every edge${k.great ? ', a cherry the size of a stadium on top' : ''}.`, arrive: { agl: Math.round(k.H * 0.75), speed: 0, heading: 0 } });
      }
      yield;
      const g = findGlobe(ctx);
      if (g) list.push({ id: 'candy.gumball-globe', name: 'Pastel Sugarlands · Gumball Globe', icon: '🍬', category: 'biome', feature: NAME, ax: g.site.ax, az: g.site.az + 1800, ring: 3, blurb: 'A 200 m glass sphere full of gumballs on a red stand. Crash into it and 1,500 gumballs flood the dunes.', arrive: { agl: 60, speed: 0, heading: 0 } });
    } catch {
      /* no terrain yet */
    }
    return list;
  } }),
);

registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'soda' || w0 === 'fizz' || (w0 === 'soda' && words[1] === 'lake')) {
    const f = findSoda(ctx);
    return f ? { x: f.lake.ax, z: f.lake.az, name: f.lake.name } : null;
  }
  if (w0 === 'globe' || w0 === 'gumball' || w0 === 'gumballs' || (w0 === 'gumball' && words[1] === 'globe')) {
    const f = findGlobe(ctx);
    return f ? { x: f.site.ax, z: f.site.az, name: 'the Gumball Globe' } : null;
  }
  if (w0 === 'cake' || w0 === 'layer' || (w0 === 'great' && words[1] === 'cake')) {
    const f = findCake(ctx, true);
    return f ? { x: f.cake.ax, z: f.cake.az, name: cakeName(f.cake) } : null;
  }
  return null;
}, NAME);

registerAimProvider((ax, az) => {
  // a homing plane aimed at the Gumball Globe flies into the middle of the glass
  const s = sys?.globe.site;
  if (!s || len2(s.ax - ax, s.az - az) > 400) return null;
  return globePadLevel(noiseFor(CONFIG.game.seed), s) + GLOBE.baseH + GLOBE.neckH + GLOBE.R * 0.9;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'candy.geyser', label: 'Erupt the nearest soda lake', icon: '🥤', command: 'geyser' },
  { id: 'candy.soda', label: 'Drive into a soda lake', icon: '🚗', command: 'soda go car' },
  { id: 'candy.cake', label: 'Fly to the Great Layer Cake', icon: '🎂', command: 'cake go great air viper speed 160' },
  { id: 'candy.wobble', label: 'Jiggle the candy around you', icon: '🍮', command: 'candy wobble' },
  { id: 'candy.globe', label: 'Go to the Gumball Globe', icon: '🍬', command: 'globe go' },
  { id: 'candy.gumballs', label: 'Shatter the Gumball Globe', icon: '💥', command: 'gumballs' },
  { id: 'candy.cakeCollapse', label: 'Collapse the nearest cake mountain', icon: '🎂', command: 'cake collapse' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Pastel Sugarlands',
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}

registerCodex({
  id: 'B18',
  title: 'Candy pastel land',
  pitch:
    'Pink dunes, cake mountains and soda lakes: everything squishes and sprinkles fly. East-south-east in the fantasy ring the world melts into sugar: pink sugar dunes and pastel meadows, lollipop groves, gumdrop bushes, candy-cane posts, marshmallow boulders, wobbling jelly cubes, cupcake cottages and cotton-candy farms under a candy-floss sky. Cake mountains rise in 3 to 6 tiers of sponge and cream, icing dripping over every edge (the Great Layer Cake stands 1.2 km tall with a cherry the size of a stadium on top): bomb the foot of one and it goes like a dropped cake, the bottom tier squishing, the tiers above sliding off one another, a frosting avalanche rolling into the valley. Soda lakes fizz cola, lime and berry: drive in, drop a bomb or crash a plane into one and it erupts, a dozen foam columns up to 200 m high that throw cars and boats into the sky. Plough through a lollipop grove and the discs pop off their sticks and roll away like wheels; every blast makes the squashy world jiggle, and explosions throw sprinkles and pastel smoke instead of soot. Chocolate rivers wind between the cakes; powdered sugar dusts the tops. And on its checkered pad stands the Gumball Globe, a 200 m glass sphere full of gumballs: crash into it and it shatters, 1,500 gumballs flooding out across the dunes, bouncing over cars and rolling down the roads.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Pastel Sugarlands, or Places → Soda Lake / Cake Mountain / Gumball Globe. Tab → Chaos → Pastel Sugarlands → Erupt the nearest soda lake, Drive into a soda lake, Fly to the Great Layer Cake, Shatter the Gumball Globe.',
    pad: 'GOD → Teleport → Places → Soda Lake · GOD → Chaos → Pastel Sugarlands.',
    phone: '☰ GOD → Teleport → Places → Soda Lake · ☰ → Chaos → Pastel Sugarlands.',
  },
  tryIt: 'day; soda go car; gas; wait 4; geyser',
});
