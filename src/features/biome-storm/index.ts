/**
 * B25 · Storm realm (T4) — the live module of the def src/terrain/biomes/defs/b25-storm.ts (Codex 'B25'). A thunderstorm
 * that never ends, south-east in ring 4: the realm strike scheduler feeding E03 (core.ts: `stormCoreAt`, the tall
 * targets offered to E03's targeting, `realmWeight` = the hand-off E03 + W07 read), glass scars fused by superbolts
 * (glass.ts, W06 `glass` craters), fulgurite glow waves (reactions.ts), places, commands, Codex, god items.
 * Feature name `biomeStorm` = `ctx.features.biomeStorm` (E03 / W07 read `realmWeight` there).
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { BS } from './config';
import { RealmCore, realmWeightAt, stormCoreAt } from './core';
import { GlassScars } from './glass';
import { Reactions } from './reactions';
import { nearestBowl, nearestGate, nearestTesla, nearestTree, searchFrom } from './sites';
import { ANVIL_BOTTOM } from './models';
import { ArcMesh } from './arcs';
import { stormMaterial } from './models';
import { TeslaLines, type Tower } from './tesla';
import { Anvils } from './anvils';
import { LightningTrees } from './tree';
import { RoadRods } from './roads';
import { WallCloud } from './wall';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';

const NAME = 'biomeStorm';
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('stormtest');

declare module '../../core/events' {
  interface GameEvents {
    /** B25: a superbolt fused a glass scar into the storm realm (LOCAL centre, radius m, scars so far). */
    'biomeStorm.glass': { position: THREE.Vector3; radius: number; count: number };
    /** B25: a tesla tower overloaded and blew (LOCAL head, towers blown so far this session). */
    'biomeStorm.tesla': { position: THREE.Vector3; count: number };
    /** B25: a shot-down anvil hit the plain (LOCAL impact, its length m). */
    'biomeStorm.anvil': { position: THREE.Vector3; size: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    biomeStorm: StormRealm;
  }
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _tp = new THREE.Vector3();

export class StormRealm implements FeatureSystem {
  readonly name = NAME;
  readonly core: RealmCore;
  readonly glass: GlassScars;
  readonly react: Reactions;
  readonly arcs = new ArcMesh();
  readonly tesla: TeslaLines;
  readonly anvils: Anvils;
  readonly trees: LightningTrees;
  readonly rods: RoadRods;
  readonly wall: WallCloud;
  private offs: (() => void)[] = [];
  /** The realm's things are drawn (near the realm). */
  private on = false;
  private spans = { core: -1, tesla: -1, anvils: -1, trees: -1, rods: -1, wall: -1 };

  constructor(readonly ctx: GameContext) {
    this.core = new RealmCore(ctx);
    this.glass = new GlassScars(ctx);
    this.react = new Reactions(ctx);
    this.tesla = new TeslaLines(ctx, this.core, this.arcs);
    this.anvils = new Anvils(ctx, this.arcs);
    this.trees = new LightningTrees(ctx, this.arcs);
    this.rods = new RoadRods(ctx);
    this.wall = new WallCloud(ctx);
    this.core.sources.push(() => this.tesla.targets, () => this.anvils.targets, () => this.trees.targets, () => this.rods.targets);
    this.core.roadTarget = () => {
      const p = this.core.player(_tp);
      return this.rods.ahead(p.x, p.z);
    };
    this.core.treeTarget = () => {
      const p = this.core.player(_tp);
      return this.trees.hotTarget(p.x, p.z);
    };
  }

  /** W02 weight of the storm realm at the player: E03's storm scheduler + W07's sky bolts defer above 0.5. */
  get realmWeight(): number {
    return this.core.realmWeight;
  }

  /** Core weight 0..1 at an ABSOLUTE point (1 beyond 2 km inside the border). */
  coreAt(ax: number, az: number): number {
    return stormCoreAt(ax, az);
  }

  init(): void {
    const { ctx } = this;
    const S = this.spans;
    S.core = ctx.perf.id('biomeStorm.core');
    S.tesla = ctx.perf.id('biomeStorm.tesla');
    S.anvils = ctx.perf.id('biomeStorm.anvils');
    S.trees = ctx.perf.id('biomeStorm.trees');
    S.rods = ctx.perf.id('biomeStorm.rods');
    S.wall = ctx.perf.id('biomeStorm.wall');
    const ev = ctx.events;
    ctx.engine.scene.add(this.arcs.mesh, this.tesla.group, this.anvils.group, this.trees.group, this.rods.mesh, this.wall.mesh);
    this.arcs.setQuality(ctx.quality.level === 'low');
    this.offs.push(
      ev.on('strike', (e) => this.onStrike(e.position, e.target, e.superbolt)),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.glass.clear();
        this.tesla.restoreAll();
        this.anvils.restoreAll();
        this.trees.restoreAll();
      }),
      ev.on('originShift', ({ delta }) => {
        this.arcs.shift(delta.x, delta.z);
        this.anvils.shift(delta.x, delta.z);
        this.rods.shift(delta.x, delta.z);
      }),
      ev.on('qualityChanged', () => this.arcs.setQuality(ctx.quality.level === 'low')),
    );
  }

  warmup(): void {
    this.arcs.warm(this.ctx);
    this.wall.warm();
    warmMaterials(this.ctx, [{ material: stormMaterial(), instanced: true, geometry: this.tesla.geometries()[0] }]);
  }

  private onStrike(p: THREE.Vector3, target: string, superbolt: boolean): void {
    if (this.core.nearWeight <= 0) return;
    const o = this.ctx.origin.offset;
    if (realmWeightAt(p.x + o.x, p.z + o.z) < 0.5) return;
    let gy = p.y;
    try {
      gy = this.ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    // high in the air (planes, anvils): only the fulgurites right under it answer
    const air = p.y - gy > 40;
    this.tesla.onStrike(p);
    this.anvils.onStrike(p);
    this.trees.onStrike(p);
    this.rods.onStrike(p);
    this.react.strike(_v.set(p.x, air ? gy : p.y, p.z), superbolt && !air);
    if (superbolt && !air && target !== 'water' && target !== 'plane') this.glass.add(_w.set(p.x, gy, p.z), 'superbolt');
  }

  private testT = TEST ? 0 : -1;
  private testT2 = 0;

  update(dt: number): void {
    const { ctx } = this;
    // ?stormtest: the whole realm chain after autostart (one smoke run)
    if (this.testT2 > 0 && (this.testT2 -= dt) <= 0) console.warn('[biomeStorm] stormtest status:', JSON.stringify(this.status()));
    if (this.testT >= 0 && ctx.game.state === 'driving' && (this.testT += dt) > 1.5) {
      this.testT = -1;
      this.testT2 = 21;
      console.warn('[biomeStorm] stormtest:', ctx.commands.run('storm go agl 600 viper; wait 4; tesla go agl 300; wait 3; tesla topple nearest; wait 3; storm tree go agl 500; wait 3; storm tree strike super; wait 1; anvilgate go viper; wait 2; anvil drop nearest; wait 1; glass here; storm superbolt; wait 2; storm status'));
    }
    // ASK-T1-mxr54ybz: one perf span per part (`perf hitches` names the culprit inside biomeStorm)
    const P = ctx.perf;
    const S = this.spans;
    P.begin(S.core);
    this.core.update(dt);
    this.glass.update(dt);
    P.end(S.core);
    const near = this.core.nearWeight > 0 && !(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (near) {
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      const o = ctx.origin.offset;
      const p = this.core.player(_v);
      P.begin(S.tesla);
      this.tesla.update(dt, f.x + o.x, f.z + o.z, p.x, p.y, p.z);
      P.end(S.tesla);
      P.begin(S.anvils);
      this.anvils.update(dt, f.x + o.x, f.z + o.z);
      P.end(S.anvils);
      P.begin(S.trees);
      this.trees.update(dt, f.x + o.x, f.z + o.z);
      P.end(S.trees);
      P.begin(S.rods);
      this.rods.update(dt, p.x, p.z, this.core.realmWeight > 0.3);
      P.end(S.rods);
      this.on = true;
    } else if (this.on) {
      this.on = false;
      this.tesla.clear();
      this.anvils.clear();
      this.trees.clear();
      this.rods.clear();
    }
    // the wall cloud on the horizon: only out in the farthest ring (no storm realm is nearer than ring 4)
    const pw = this.core.player(_tp);
    const o2 = ctx.origin.offset;
    const ax = pw.x + o2.x;
    const az = pw.z + o2.z;
    const r4 = CONFIG.terrain.rings.radii[3] ?? 700000;
    if (len2(ax, az) > r4 - 120000 || this.wall.shown) {
      P.begin(S.wall);
      this.wall.update(dt, ax, az, this.core.realmWeight);
      P.end(S.wall);
    }
    this.arcs.update(dt, ctx.engine.camera);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.core.dispose();
    this.glass.clear();
    this.tesla.dispose();
    this.anvils.dispose();
    this.trees.dispose();
    this.rods.dispose();
    this.wall.dispose();
    this.arcs.dispose();
  }

  status(): Record<string, unknown> {
    const p = focusAbs(this.ctx);
    return {
      ...this.core.status(),
      coreHere: Math.round(stormCoreAt(p.x, p.z) * 100) / 100,
      glass: this.glass.list.length,
      glassCap: BS.glassCap,
      fulguritesLit: this.react.lit,
      tesla: { ...this.tesla.stats },
      anvils: { ...this.anvils.stats },
      trees: { ...this.trees.stats },
      rods: this.rods.stats.rods,
      wallCloud: this.wall.shown,
      arcs: this.arcs.alive,
    };
  }
}

let sys: StormRealm | null = null;
registerFeature({ name: NAME, ids: ['B25'], slot: 'fx', order: 6, create: (ctx) => (sys = new StormRealm(ctx)) });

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
  return '';
}

/** Teleport to an ABSOLUTE point (air: agl + heading + speed). */
function go(ctx: GameContext, x: number, z: number, heading: number, w: string[], defAgl: number, ground = false): string {
  const agl = numAfter(w, 'agl');
  const speed = numAfter(w, 'speed');
  const as = vehicleOf(w);
  const air = !ground && !w.includes('ground') && !w.includes('car');
  const spd = Number.isFinite(speed) ? speed : as && air ? 180 : 0;
  return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${air ? `agl ${Math.round(Number.isFinite(agl) ? agl : defAgl)}` : 'alt ground'} heading ${Math.round(heading)}${spd > 0 ? ` speed ${Math.round(spd)}` : ''}${as}`);
}

// ─────────────────────────────── commands ───────────────────────────────

function bowlGo(ctx: GameContext, w: string[]): string {
  const p = focusAbs(ctx);
  const from = searchFrom(ctx, p.x, p.z);
  if (!from) return 'error: no storm realm found (biome go storm)';
  const b = nearestBowl(from.x, from.z);
  if (!b) return 'error: no Glass Bowl near the storm realm';
  const back = b.r * 2.6;
  const x = b.ax - back * 0.7;
  const z = b.az + back * 0.7;
  const rep = go(ctx, x, z, deg(b.ax - x, b.az - z), w, 120, w.includes('ground') || w.includes('car'));
  if (rep.startsWith('error')) return rep;
  return `💠 the Glass Bowl: a ${Math.round(b.r * 2)} m crater fused into blue glass by one colossal bolt`;
}

function stormCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(s.status());
  if (sub === 'go' || sub === 'goto') {
    // the nearest storm realm's centre (W02 site: deep inside, core 1), heading on to the south-east
    const p = focusAbs(ctx);
    const site = ctx.terrain?.findBiome?.('storm', p.x, p.z);
    if (!site) return 'error: no storm realm within reach (biome go storm)';
    const rep = go(ctx, site.ax, site.az, 135, w, 800);
    if (rep.startsWith('error')) return rep;
    return `⛈️ the storm realm · ${Math.round(len2(site.ax - p.x, site.az - p.z) / 1000)} km away · ${rep}`;
  }
  if (sub === 'core') {
    const p = focusAbs(ctx);
    return `⛈️ realm weight ${s.realmWeight.toFixed(2)} · core ${stormCoreAt(p.x, p.z).toFixed(2)} here (1 = deep inside: bolts every 0.8–2.5 s, superbolt 1 in 8)`;
  }
  if (sub === 'glass') return glassCommand(w, ctx);
  if (sub === 'bowl') return bowlGo(ctx, w[0] === 'go' ? w.slice(1) : w);
  if (sub === 'tesla') return teslaCommand(w, ctx);
  if (sub === 'tree' || sub === 'lightningtree') return treeCommand(w, ctx);
  if (sub === 'anvil' || sub === 'anvils') return anvilCommand(w, ctx);
  if (sub === 'anvilgate' || sub === 'gate') return anvilGateCommand(w, ctx);
  if (sub === 'bolt' || sub === 'strike' || sub === 'superbolt') {
    const S = ctx.features.stormstrike;
    if (!S) return 'error: E03 (stormstrike) is not running';
    const sup = sub === 'superbolt' || w.includes('super');
    return s.core.bolt(S, sup) ? `⚡ realm bolt${sup ? ' (superbolt)' : ''}` : 'error: no bolt slot free';
  }
  return `error: storm ${sub}? (${DOC})`;
}

function glassCommand(w: string[], ctx: GameContext): string {
  // T6 hook (D06): `glass wave|shoot|blast|stats|restore` are the window-breaking verbs of src/features/glass
  if (ctx.glass && ['wave', 'shoot', 'blast', 'stats', 'restore', 'reset', 'clear'].includes(w[0] ?? '')) return ctx.glass.command(w);
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  if (w[0] === 'here' || w[0] === 'fuse') {
    const p = s.core.player(_v);
    let gy = p.y;
    try {
      gy = ctx.world.groundHeightAt(p.x, p.z);
    } catch {
      /* keep */
    }
    const g = s.glass.add(_v.set(p.x + 60, gy, p.z), 'command');
    return g ? `💠 glass scar r ${Math.round(g.r)} m fused 60 m east of you` : 'error: glass cap reached (or no terrain)';
  }
  const p = focusAbs(ctx);
  return s.glass.describe(p.x, p.z);
}

/** Where to watch a tesla line from: 1.3 km beside its middle, facing it (ABSOLUTE). */
function teslaView(L: NonNullable<ReturnType<typeof nearestTesla>>): { x: number; z: number; heading: number; mx: number; mz: number } {
  const e = L.along[L.count - 1];
  const mx = L.ax + L.dx * e * 0.5;
  const mz = L.az + L.dz * e * 0.5;
  const x = mx + L.dz * 1300;
  const z = mz - L.dx * 1300;
  return { x, z, heading: deg(mx - x, mz - z), mx, mz };
}

function teslaCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  const p = focusAbs(ctx);
  if (sub === 'status' || sub === 'info') return JSON.stringify(s.tesla.stats);
  if (sub === 'go' || sub === 'goto') {
    const from = searchFrom(ctx, p.x, p.z);
    if (!from) return 'error: no storm realm found (biome go storm)';
    const L = nearestTesla(from.x, from.z);
    if (!L) return 'error: no tesla line near the storm realm';
    const v = teslaView(L);
    const rep2 = go(ctx, v.x, v.z, v.heading, w, 250, w.includes('ground') || w.includes('car'));
    if (rep2.startsWith('error')) return rep2;
    return `⚡ the Tesla Line: ${L.count} towers ${Math.round(Math.min(...L.heights))}–${Math.round(Math.max(...L.heights))} m tall, 1 km apart · topple one and the whole line overloads (tesla topple nearest)`;
  }
  const t: Tower | null = s.tesla.nearest(p.x, p.z);
  if (sub === 'topple' || sub === 'fell') {
    if (!t) return 'error: no standing tesla tower near (tesla go first)';
    return s.tesla.topple(t);
  }
  if (sub === 'overload' || sub === 'blow') {
    if (!t) return 'error: no standing tesla tower near (tesla go first)';
    s.tesla.overload(t, 'command');
    return `⚡ tesla tower ${t.id} overloaded: the chain runs down the line`;
  }
  return 'error: tesla [status | go [ground|car] [agl N] | topple [nearest] | overload [nearest]]';
}

// ─────────────────────────────── the lightning tree ───────────────────────────────

/** The nearest accepted lightning tree around the realm (lattice), its viewpoint 2.6 km out. */
function treeView(ctx: GameContext): { ax: number; az: number; H: number; x: number; z: number; heading: number } | null {
  const p = focusAbs(ctx);
  const from = searchFrom(ctx, p.x, p.z);
  if (!from) return null;
  const t = nearestTree(from.x, from.z);
  if (!t) return null;
  const a = t.yaw + 1.3;
  const x = t.ax + Math.cos(a) * 2600;
  const z = t.az + Math.sin(a) * 2600;
  return { ax: t.ax, az: t.az, H: t.H, x, z, heading: deg(t.ax - x, t.az - z) };
}

function treeCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  const sub = args[0] ?? 'go';
  const w = args.slice(1);
  if (sub === 'status') return JSON.stringify(s.trees.stats);
  if (sub === 'go' || sub === 'goto') {
    const v = treeView(ctx);
    if (!v) return 'error: no lightning tree near the storm realm';
    const ground = w.includes('ground') || w.includes('car');
    const rep2 = go(ctx, v.x, v.z, v.heading, w, Math.round(v.H * 0.55), ground);
    if (rep2.startsWith('error')) return rep2;
    return `🌩️ the Lightning Tree: ${Math.round(v.H)} m of charred wood and blue glass, struck every few seconds · 2.6 km ahead${ground ? '' : `, ${Math.round(numAfter(w, 'agl') || v.H * 0.55)} m up`}`;
  }
  if (sub === 'fell' || sub === 'topple') {
    const p = focusAbs(ctx);
    const t = s.trees.nearest(p.x, p.z);
    if (!t) return 'error: no standing lightning tree near (storm tree go first)';
    return s.trees.fell(t, p.x, p.z);
  }
  if (sub === 'strike' || sub === 'bolt') {
    const S = ctx.features.stormstrike;
    const p = s.core.player(_v);
    const T = s.trees.hotTarget(p.x, p.z);
    if (!S || !T) return 'error: no lightning tree within 6 km (or no E03)';
    s.core.boltTo(S, T, w.includes('super'), 'command');
    return '⚡ a bolt into the Lightning Tree';
  }
  return 'error: storm tree [go [air|ground] [agl N] [viper|jumbo] | fell | strike [super] | status]';
}

// ─────────────────────────────── anvil gates ───────────────────────────────

interface GateView {
  /** Gate midpoint (ABSOLUTE x / z, y = altitude m), approach point 2.5 km out, heading in, the gate's AGL. */
  mx: number;
  my: number;
  mz: number;
  x: number;
  z: number;
  heading: number;
  agl: number;
  span: number;
}

function groundAbs(ctx: GameContext, ax: number, az: number): number {
  try {
    return ctx.world.groundHeightAt(ax - ctx.origin.offset.x, az - ctx.origin.offset.z);
  } catch {
    return 0;
  }
}

/** The nearest Anvil Gate: a live one (built anvils) first, else the lattice around the realm. */
function findGate(ctx: GameContext): GateView | null {
  const p = focusAbs(ctx);
  let ax: number, az: number, ay: number, bx: number, bz: number, by: number;
  const live = sys?.anvils.nearestGate(p.x, p.z);
  if (live && len2((live.a.ax + live.b.ax) / 2 - p.x, (live.a.az + live.b.az) / 2 - p.z) < 6000) {
    ({ ax, ay, az } = live.a);
    ({ ax: bx, ay: by, az: bz } = live.b);
  } else {
    const from = searchFrom(ctx, p.x, p.z);
    if (!from) return null;
    const g = nearestGate(from.x, from.z);
    if (!g) return null;
    const lift = (s: typeof g.a) => {
      const sy = s.size * (0.9 + 0.4 * s.v0);
      return groundAbs(ctx, s.ax, s.az) + Math.max(s.agl, -ANVIL_BOTTOM * sy + 120);
    };
    ax = g.a.ax;
    az = g.a.az;
    ay = lift(g.a);
    bx = g.b.ax;
    bz = g.b.az;
    by = lift(g.b);
  }
  const mx = (ax + bx) / 2;
  const mz = (az + bz) / 2;
  const my = (ay + by) / 2;
  let nx = bz - az;
  let nz = -(bx - ax);
  const l = len2(nx, nz) || 1;
  nx /= l;
  nz /= l;
  const x = mx + nx * 2500;
  const z = mz + nz * 2500;
  return { mx, my, mz, x, z, heading: deg(mx - x, mz - z), agl: Math.max(150, my - groundAbs(ctx, x, z)), span: len2(bx - ax, bz - az) };
}

function anvilGateCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  const sub = args[0] ?? 'go';
  const w = args.slice(1);
  if (sub === 'status') return JSON.stringify(s.anvils.stats);
  if (sub === 'go' || sub === 'goto') {
    const g = findGate(ctx);
    if (!g) return 'error: no anvil gate near the storm realm (storm go first)';
    const agl = numAfter(w, 'agl');
    const ww = Number.isFinite(agl) ? w : [...w, 'agl', String(Math.round(g.agl))];
    const rep2 = go(ctx, g.x, g.z, g.heading, ww, g.agl);
    if (rep2.startsWith('error')) return rep2;
    return `⛓️ the Anvil Gate: two floating anvils ${Math.round(g.span)} m apart, ${Math.round(g.my)} m up, a live arc between them · 2.5 km ahead of you: fly through it and a bolt WILL hit you`;
  }
  return 'error: anvilgate [go [viper|jumbo|wraith] [agl N] [speed S] | status]';
}

function anvilCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the storm realm is not running';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(s.anvils.stats);
  if (sub === 'drop' || sub === 'fall' || sub === 'shoot') {
    const p = focusAbs(ctx);
    const a = s.anvils.nearest(p.x, p.z);
    if (!a) return 'error: no floating anvil near (storm go first)';
    s.anvils.drop(a);
    return `⛰️ anvil ${a.key} (${Math.round(a.sx)} m) drops ${Math.round(a.ay - a.ground)} m onto the plain`;
  }
  if (sub === 'gate') return anvilGateCommand(args.slice(1), ctx);
  return 'error: anvil [status | drop [nearest] | gate go]';
}

const DOC =
  'storm [status | go [agl N] [jet|jumbo|car] | core | bolt [super] | superbolt | glass [here] | bowl go [ground]] · the storm realm (B25, ring 4 south-east): ' +
  'a storm that never ends; inside it bolts land every 0.8–2.5 s (superbolt 1 in 8: each fuses a glowing glass crater, ≤ 40), fulgurites glow in waves after every strike. ' +
  'E03 does the plane damage: lightning magnet on, lightning strike plane [super], lightning status';
registerAgentCommand('storm', (a, _r, ctx) => stormCommand(a, ctx), DOC, { feature: NAME, aliases: ['stormrealm'] });
registerAgentCommand(
  'tesla',
  (a, _r, ctx) => teslaCommand(a, ctx),
  'tesla [status | go [ground|car] [agl N] | topple [nearest] | overload [nearest]] · the storm realm\'s tesla lines (B25): 4–10 lattice towers 300–600 m tall, 1 km apart, zapping anything within 400 m. Topple one (or strike it twice in 10 s) and it overloads: the neighbours arc to it and blow one after another down the line (≤ 8), each nova calling a bolt onto its stump',
  { feature: NAME },
);
registerAgentCommand(
  'anvilgate',
  (a, _r, ctx) => anvilGateCommand(a, ctx),
  'anvilgate [go [viper|jumbo|wraith] [agl N] [speed S] | status] · the storm realm\'s Anvil Gate (B25): two floating anvils < 600 m apart with a permanent arc between them. go = 2.5 km in front of it at its altitude, heading in: flying through = exactly one guaranteed E03 bolt per crossing. Also a target: fly viper target anvilgate',
  { feature: NAME, aliases: ['gate'] },
);
registerAgentCommand('lightningtree', (a, _r, ctx) => treeCommand(a, ctx), 'lightningtree [go [air|ground] [agl N] [viper|jumbo] | fell | strike [super] | status] · the storm realm\'s Lightning Tree (B25; also `storm tree …`: `tree` belongs to the tree finder): a 1.1–1.3 km dead tree of charred wood and blue glass, struck every 2–4 s while you are within 6 km; fell = D03 topple away from you', { feature: NAME, aliases: ['stormtree'] });
registerAgentCommand('anvil', (a, _r, ctx) => anvilCommand(a, ctx), 'anvil [status | drop [nearest] | gate go] · the floating anvils of the storm realm (B25): shoot one (or anvil drop) and it tumbles ~1 km onto the plain: crater, storm blast, shock ring', { feature: NAME, aliases: ['anvils'] });
registerTargetProvider((words, ctx) => {
  const q = words.join(' ').toLowerCase();
  if (q === 'anvilgate' || q === 'anvil gate' || q === 'gate' || q === 'the anvil gate') {
    const g = findGate(ctx);
    return g ? { x: g.mx, z: g.mz, name: 'the Anvil Gate' } : null;
  }
  if (q === 'lightning tree' || q === 'lightningtree' || q === 'the lightning tree' || q === 'storm tree') {
    const v = treeView(ctx);
    return v ? { x: v.ax, z: v.az, name: 'the Lightning Tree' } : null;
  }
  if (q === 'anvil' || q === 'anvils') {
    const p = focusAbs(ctx);
    const a = sys?.anvils.nearest(p.x, p.z);
    return a ? { x: a.ax, z: a.az, name: 'a floating anvil' } : null;
  }
  if (q === 'tesla' || q === 'tesla tower' || q === 'tesla line') {
    const p = focusAbs(ctx);
    const t = sys?.tesla.nearest(p.x, p.z);
    return t ? { x: t.ax, z: t.az, name: `tesla tower ${t.id}` } : null;
  }
  return null;
}, NAME);
registerAimProvider((ax, az) => {
  const s = sys;
  if (!s || s.core.nearWeight <= 0) return null;
  const g = s.anvils.nearestGate(ax, az);
  if (g && len2((g.a.ax + g.b.ax) / 2 - ax, (g.a.az + g.b.az) / 2 - az) < 250) return (g.a.ay + g.b.ay) / 2;
  const a = s.anvils.nearest(ax, az);
  if (a && len2(a.ax - ax, a.az - az) < a.sx * 0.5) return a.ay;
  const t = s.tesla.nearest(ax, az);
  if (t && len2(t.ax - ax, t.az - az) < t.w0) return t.y + t.H * 0.6;
  const lt = s.trees.nearest(ax, az);
  if (lt && len2(lt.ax - ax, lt.az - az) < lt.H * 0.3) return lt.y + lt.H * 0.6;
  return null;
}, NAME);
registerAgentCommand('glass', (a, _r, ctx) => glassCommand(a, ctx), 'glass [here] · the glass scars superbolts fused into the storm realm (nearest first), or fuse one next to you · glass wave|shoot|blast|stats|restore = D06 windows (see windows)', { feature: NAME });
registerAgentState(NAME, () => (sys ? sys.status() : null));

// ─────────────────────────────── places ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
registerPlace(
  lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!ctx.terrain?.findBiome, steps: function* (ctx: GameContext, ax: number, az: number): PlaceSteps {
    const list: PlaceDef[] = [];
    const from = searchFrom(ctx, ax, az);
    yield;
    if (from) {
      const b = nearestBowl(from.x, from.z);
      if (b) {
        const back = b.r * 2.6;
        list.push({
          id: 'storm.bowl', name: 'Storm realm · the Glass Bowl', icon: '💠', category: 'biome', feature: NAME,
          ax: b.ax - back * 0.7, az: b.az + back * 0.7, ring: 4,
          blurb: 'A 400 m crater fused into blue glass by one colossal bolt, under a storm that never ends.',
          arrive: { agl: 120, speed: 0, heading: deg(b.ax - (b.ax - back * 0.7), b.az - (b.az + back * 0.7)) },
        });
      }
    }
    yield;
    if (from) {
      const tv = treeView(ctx);
      if (tv) {
        list.push({
          id: 'storm.tree', name: 'Storm realm · the Lightning Tree', icon: '🌩️', category: 'biome', feature: NAME, ax: tv.x, az: tv.z, ring: 4,
          blurb: `A ${Math.round(tv.H)} m dead tree of charred wood and blue glass, struck again and again.`,
          arrive: { agl: Math.round(tv.H * 0.55), speed: 0, heading: tv.heading },
        });
      }
      yield;
      const g = findGate(ctx);
      if (g) {
        list.push({
          id: 'storm.anvilGate', name: 'Storm realm · the Anvil Gate', icon: '⛓️', category: 'biome', feature: NAME, ax: g.x, az: g.z, ring: 4,
          blurb: 'Two floating anvils with a live arc between them. Fly through: the bolt is guaranteed.',
          arrive: { agl: Math.round(g.agl), speed: 200, heading: g.heading },
        });
      }
      yield;
      const L = nearestTesla(from.x, from.z);
      if (L) {
        const v = teslaView(L);
        list.push({
          id: 'storm.tesla', name: 'Storm realm · the Tesla Line', icon: '⚡', category: 'biome', feature: NAME, ax: v.x, az: v.z, ring: 4,
          blurb: `${L.count} giant tesla towers in a row, humming and throwing arcs. Knock one down and watch the line blow.`,
          arrive: { agl: 250, speed: 0, heading: v.heading },
        });
      }
    }
    return list;
  } }),
);

// ─────────────────────────────── Codex + god menu ───────────────────────────────

registerCodex({
  id: 'B25',
  title: 'Storm realm',
  pitch:
    'A thunderstorm that never ends: lightning finds your plane and tears it apart. South-east in the farthest ring the sky closes like a lid over black wet plains. Bolts land every second or two, every superbolt fuses a glowing crater of blue glass into the ground (they stay: after an hour the plain is a map of the storm\'s fury), fulgurite sculptures light up in waves after each strike, and lines of giant tesla towers zap anything that comes close: knock one down and the whole line overloads, tower after tower blowing in blue novas. A colossal dead Lightning Tree of charred wood and blue glass is struck again and again. Iron-rock anvils float in the storm with live arcs between them: fly through an Anvil Gate and the bolt is guaranteed; shoot an anvil and it falls a kilometre onto the plain. Fly a jumbo through it and pray.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Storm realm (or Places → the Lightning Tree / the Tesla Line / the Anvil Gate / the Glass Bowl). Shoot or ram a tesla tower to start the chain, shoot an anvil to drop it. Tab → Chaos → Lightning magnet makes YOU the target.',
    pad: 'GOD → Teleport → Biomes → Storm realm · GOD → Chaos → Storm realm (superbolt, Tesla Line, topple a tesla tower, Glass Bowl).',
    phone: '☰ GOD → Teleport → Biomes → Storm realm · ☰ → Chaos → Storm realm (topple a tesla tower).',
  },
  tryIt: 'storm go agl 1500 jumbo speed 180; wait 2; lightning magnet on',
});

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'biomeStorm.go', label: 'Fly into the storm realm', icon: '⛈️', command: 'storm go agl 1500 jumbo' },
  { id: 'biomeStorm.superbolt', label: 'Superbolt near me (glass scar)', icon: '💠', command: 'storm superbolt' },
  { id: 'biomeStorm.bowl', label: 'The Glass Bowl', icon: '🥣', command: 'storm bowl go' },
  { id: 'biomeStorm.treeGo', label: 'The Lightning Tree', icon: '🌩️', command: 'storm tree go' },
  { id: 'biomeStorm.treeFell', label: 'Fell the Lightning Tree', icon: '🪓', command: 'storm tree fell' },
  { id: 'biomeStorm.teslaGo', label: 'The Tesla Line', icon: '🗼', command: 'tesla go' },
  { id: 'biomeStorm.teslaTopple', label: 'Topple the nearest tesla tower (chain)', icon: '⚡', command: 'tesla topple nearest' },
  { id: 'biomeStorm.gate', label: 'The Anvil Gate (fly through it)', icon: '⛓️', command: 'anvilgate go viper speed 220' },
  { id: 'biomeStorm.anvilDrop', label: 'Drop the nearest anvil', icon: '⛰️', command: 'anvil drop nearest' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id, tab: 'chaos', section: 'Storm realm', label: g.label, icon: g.icon, feature: NAME, kind: 'button', command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}
