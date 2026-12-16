/**
 * B25 · Storm realm (T4) — the live module of the def src/terrain/biomes/defs/b25-storm.ts (Codex 'B25'). A thunderstorm
 * that never ends, south-east in ring 4: the realm strike scheduler feeding E03 (core.ts: `stormCoreAt`, the tall
 * targets offered to E03's targeting, `realmWeight` = the hand-off E03 + W07 read), glass scars fused by superbolts
 * (glass.ts, W06 `glass` craters), fulgurite glow waves (reactions.ts), places, commands, Codex, god items.
 * Feature name `biomeStorm` = `ctx.features.biomeStorm` (E03 / W07 read `realmWeight` there).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { BS } from './config';
import { RealmCore, realmWeightAt, stormCoreAt } from './core';
import { GlassScars } from './glass';
import { Reactions } from './reactions';
import { nearestBowl, nearestTesla, searchFrom } from './sites';
import { ArcMesh } from './arcs';
import { stormMaterial } from './models';
import { TeslaLines, type Tower } from './tesla';
import { warmMaterials } from '../../core/warm';

const NAME = 'biomeStorm';

declare module '../../core/events' {
  interface GameEvents {
    /** B25: a superbolt fused a glass scar into the storm realm (LOCAL centre, radius m, scars so far). */
    'biomeStorm.glass': { position: THREE.Vector3; radius: number; count: number };
    /** B25: a tesla tower overloaded and blew (LOCAL head, towers blown so far this session). */
    'biomeStorm.tesla': { position: THREE.Vector3; count: number };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    biomeStorm: StormRealm;
  }
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

export class StormRealm implements FeatureSystem {
  readonly name = NAME;
  readonly core: RealmCore;
  readonly glass: GlassScars;
  readonly react: Reactions;
  readonly arcs = new ArcMesh();
  readonly tesla: TeslaLines;
  private offs: (() => void)[] = [];
  /** The realm's things are drawn (near the realm). */
  private on = false;

  constructor(readonly ctx: GameContext) {
    this.core = new RealmCore(ctx);
    this.glass = new GlassScars(ctx);
    this.react = new Reactions(ctx);
    this.tesla = new TeslaLines(ctx, this.core, this.arcs);
    this.core.sources.push(() => this.tesla.targets);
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
    const ev = ctx.events;
    ctx.engine.scene.add(this.arcs.mesh, this.tesla.group);
    this.arcs.setQuality(ctx.quality.level === 'low');
    this.offs.push(
      ev.on('strike', (e) => this.onStrike(e.position, e.target, e.superbolt)),
      ev.on('damage.restored', (e) => {
        if (e.near) return;
        this.glass.clear();
        this.tesla.restoreAll();
      }),
      ev.on('originShift', ({ delta }) => this.arcs.shift(delta.x, delta.z)),
      ev.on('qualityChanged', () => this.arcs.setQuality(ctx.quality.level === 'low')),
    );
  }

  warmup(): void {
    this.arcs.warm(this.ctx);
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
    this.react.strike(_v.set(p.x, air ? gy : p.y, p.z), superbolt && !air);
    if (superbolt && !air && target !== 'water' && target !== 'plane') this.glass.add(_w.set(p.x, gy, p.z), 'superbolt');
  }

  update(dt: number): void {
    const { ctx } = this;
    this.core.update(dt);
    this.glass.update(dt);
    const near = this.core.nearWeight > 0 && !(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (near) {
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      const o = ctx.origin.offset;
      const p = this.core.player(_v);
      this.tesla.update(dt, f.x + o.x, f.z + o.z, p.x, p.y, p.z);
      this.on = true;
    } else if (this.on) {
      this.on = false;
      this.tesla.clear();
    }
    this.arcs.update(dt, ctx.engine.camera);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.core.dispose();
    this.glass.clear();
    this.tesla.dispose();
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
  if (sub === 'bolt' || sub === 'strike' || sub === 'superbolt') {
    const S = ctx.features.stormstrike;
    if (!S) return 'error: E03 (stormstrike) is not running';
    const sup = sub === 'superbolt' || w.includes('super');
    return s.core.bolt(S, sup) ? `⚡ realm bolt${sup ? ' (superbolt)' : ''}` : 'error: no bolt slot free';
  }
  return `error: storm ${sub}? (${DOC})`;
}

function glassCommand(w: string[], ctx: GameContext): string {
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
registerAgentCommand('glass', (a, _r, ctx) => glassCommand(a, ctx), 'glass [here] · the glass scars superbolts fused into the storm realm (nearest first), or fuse one next to you', { feature: NAME });
registerAgentState(NAME, () => (sys ? sys.status() : null));

// ─────────────────────────────── places ───────────────────────────────

let placeCache: { x: number; z: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign((ctx: GameContext): PlaceDef[] => {
    if (!ctx.game || !ctx.origin || !ctx.terrain?.findBiome) return [];
    const p = focusAbs(ctx);
    if (placeCache && len2(placeCache.x - p.x, placeCache.z - p.z) < 10000) return placeCache.list;
    const list: PlaceDef[] = [];
    const from = searchFrom(ctx, p.x, p.z);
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
    if (from) {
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
    placeCache = { x: p.x, z: p.z, list };
    return list;
  }, { feature: NAME }),
);

// ─────────────────────────────── Codex + god menu ───────────────────────────────

registerCodex({
  id: 'B25',
  title: 'Storm realm',
  pitch:
    'A thunderstorm that never ends: lightning finds your plane and tears it apart. South-east in the farthest ring the sky closes like a lid over black wet plains. Bolts land every second or two, every superbolt fuses a glowing crater of blue glass into the ground (they stay: after an hour the plain is a map of the storm\'s fury), fulgurite sculptures light up in waves after each strike, and lines of giant tesla towers zap anything that comes close: knock one down and the whole line overloads, tower after tower blowing in blue novas. Fly a jumbo through it and pray.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Storm realm (or Places → the Tesla Line / the Glass Bowl). Shoot or ram a tesla tower to start the chain. Tab → Chaos → Lightning magnet makes YOU the target.',
    pad: 'GOD → Teleport → Biomes → Storm realm · GOD → Chaos → Storm realm (superbolt, Tesla Line, topple a tesla tower, Glass Bowl).',
    phone: '☰ GOD → Teleport → Biomes → Storm realm · ☰ → Chaos → Storm realm (topple a tesla tower).',
  },
  tryIt: 'biome go storm agl 1500 jumbo; wait 2; lightning magnet on',
});

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'biomeStorm.go', label: 'Fly into the storm realm', icon: '⛈️', command: 'storm go agl 1500 jumbo' },
  { id: 'biomeStorm.superbolt', label: 'Superbolt near me (glass scar)', icon: '💠', command: 'storm superbolt' },
  { id: 'biomeStorm.bowl', label: 'The Glass Bowl', icon: '🥣', command: 'storm bowl go' },
  { id: 'biomeStorm.teslaGo', label: 'The Tesla Line', icon: '🗼', command: 'tesla go' },
  { id: 'biomeStorm.teslaTopple', label: 'Topple the nearest tesla tower (chain)', icon: '⚡', command: 'tesla topple nearest' },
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
