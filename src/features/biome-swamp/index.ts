/**
 * B10 · Swamp & bayou (ring 1, north-east): the live module of the swamp (def src/terrain/biomes/defs/b10-swamp.ts,
 * land src/terrain/gen/swamp.ts, wetland water src/terrain/gen/wetland.ts → O01).
 *  - mud.ts: the player's car sinks into the mud to the doors (V01 fallback) and gets swallowed when left stuck.
 *  - gasflash.ts: methane pockets bubble under the water; explosions ignite them: a fire sheet rolls over the water.
 *  - wisps.ts: after dark, pale lights lead you to the sunken riverboat (sites.ts); shot, they ignite the gas.
 *  - boat.ts / village.ts (streamed by the jungle's SiteStreamer): the sunken riverboat, the bayou village.
 *  - planes.ts: planes skate on the swamp water (drag, slew, nose-down, wingtips dig in → cartwheel).
 * Zero cost away from the swamp (one biome-weight probe every 0.5 s).
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { noiseFor } from '../../terrain/gen/noise';
import { SWAMP_LAST, swampLand } from '../../terrain/gen/swamp';
import { wetlandAt } from '../../terrain/gen/wetland';
import '../../terrain/api';
import { CFG } from './config';
import { SwampGas } from './gasflash';
import { SwampMud } from './mud';
import { BOAT_CELL, boatCached, gasPocketsInRect, nearestRiverboat, riverboatInCell, VILLAGE_CELL, villageCached, villageInCell, type RiverboatSite, type VillageSite } from './sites';
import { SwampWisps } from './wisps';
import { SiteStreamer, type SiteRef, type SiteSource } from '../biome-jungle/streamer';
import { SunkenRiverboat } from './boat';
import { BayouVillage } from './village';
import { SwampSkid } from './planes';
import { registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';

/** A streamed swamp site (the streamer's ref): a riverboat or a village. */
export interface SwampRef extends SiteRef {
  boat?: RiverboatSite;
  village?: VillageSite;
}
const REFS = new Map<string, SwampRef>();
function refOf(s: RiverboatSite | VillageSite | null, kind: 'boat' | 'village'): SwampRef | null {
  if (!s) return null;
  let r = REFS.get(s.key);
  if (!r) {
    r = kind === 'boat' ? { kind, key: s.key, x: s.x, z: s.z, boat: s as RiverboatSite } : { kind, key: s.key, x: s.x, z: s.z, village: s as VillageSite };
    if (REFS.size > 256) REFS.clear();
    REFS.set(s.key, r);
  }
  return r;
}

const NAME = 'swamp';
const _f = new THREE.Vector3();

export class Swamp implements FeatureSystem {
  readonly name = NAME;
  /** swamp weight within 3 km of the camera (0..1), refreshed twice a second */
  weight = 0;
  /** the live module is awake (the swamp is near) */
  near = false;
  private weightT = 0;
  mud: SwampMud | null = null;
  gas: SwampGas | null = null;
  wisps: SwampWisps | null = null;
  skid: SwampSkid | null = null;
  sites: SiteStreamer<SwampRef> | null = null;
  private readonly unsub: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    const near = () => this.near;
    this.mud = new SwampMud(ctx);
    this.gas = new SwampGas(ctx, near, (ax, az, r) => this.onBurn(ax, az, r));
    this.wisps = new SwampWisps(ctx, near, (ax, az) => {
      this.gas?.ignite(ax, az, true);
    });
    this.skid = new SwampSkid(ctx);
    const source: SiteSource<SwampRef> = {
      owner: 'swamp.sites',
      kinds: ['boat', 'village'],
      cell: (k) => (k === 'boat' ? BOAT_CELL : VILLAGE_CELL),
      siteOfCell: (k, i, j, seed) => (k === 'boat' ? refOf(riverboatInCell(i, j, seed), 'boat') : refOf(villageInCell(i, j, seed), 'village')),
      cached: (k, i, j) => (k === 'boat' ? boatCached(i, j) : villageCached(i, j)),
      view: (k) => (k === 'boat' ? CFG.boat.view : CFG.village.view) * (ctx.quality.current.particleScale < 0.4 ? 0.75 : 1),
      near: () => this.near,
    };
    const st = (this.sites = new SiteStreamer<SwampRef>(ctx, source));
    st.register('boat', (ref) => (ref.boat ? new SunkenRiverboat(ctx, ref.boat, { onShatter: (b) => this.onBoatShatter(b) }) : null));
    st.register('village', (ref) => (ref.village ? new BayouVillage(ctx, ref.village, { onTank: (_v, p) => this.onTank(p) }) : null));
    this.unsub.push(ctx.events.on('originShift', (e) => this.sites?.shift(e.delta.x, e.delta.z)));
  }

  /** The gas fire reached a circle (ABSOLUTE): village houses inside it catch. */
  onBurn(ax: number, az: number, r: number): void {
    this.sites?.forEachBuilt((s) => {
      if (s.kind === 'village') (s as BayouVillage).burn(ax, az, r);
    });
  }

  /** The bait shop's tank went up (LOCAL point): the gas under the village goes with it. */
  private onTank(p: THREE.Vector3): void {
    const G = this.gas;
    if (!G) return;
    if (G.trigger(p, 40)) return;
    const o = this.ctx.origin.offset;
    // no pocket in reach: the spilt fuel lights the water in front of the village
    G.ignite(p.x + o.x, p.z + o.z, true);
  }

  private onBoatShatter(b: SunkenRiverboat): void {
    const G = this.gas;
    if (!G) return;
    G.ignite(b.site.x, b.site.z, true);
  }

  /** ABSOLUTE focus (player / camera). */
  here(out = _f): THREE.Vector3 {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.weightT -= dt;
    if (this.weightT <= 0) {
      this.weightT = 0.5;
      this.weight = ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
      this.near = this.weight > CFG.nearWeight;
    }
    this.mud?.update(dt, this.near);
    this.gas?.update(dt);
    this.wisps?.update(dt);
    this.sites?.update(dt);
  }

  fixedUpdate(dt: number): void {
    this.skid?.fixedUpdate(dt, this.near);
  }

  /** Refresh the swamp weight now (commands right after a teleport). */
  refreshNear(): boolean {
    this.weight = this.ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
    this.near = this.weight > CFG.nearWeight;
    this.weightT = 0.5;
    return this.near;
  }

  /** The nearest site of a kind (ABSOLUTE search from the focus; far from the swamp: around the nearest swamp). */
  findSite(kind: 'boat' | 'village', radius = 30000): SwampRef | null {
    const p = this.here();
    const st = this.sites;
    if (!st) return null;
    const r = st.nearestSite(kind, p.x, p.z, radius, 600);
    if (r || this.refreshNear()) return r;
    const site = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    if (!site) return null;
    return st.nearestSite(kind, site.ax, site.az, 25000, 900);
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.sites?.dispose();
    this.sites = null;
    this.mud?.dispose();
    this.mud = null;
    this.gas?.dispose();
    this.gas = null;
    this.wisps?.dispose();
    this.wisps = null;
  }
}

let sys: Swamp | null = null;
let ctxRef: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['B10'],
  // after the vehicle's update (the mud lowers the interpolated car root), before the camera
  slot: 'postVehicle',
  create: (ctx) => {
    ctxRef = ctx;
    return (sys = new Swamp(ctx));
  },
});

declare module '../../game/features' {
  interface FeatureMap {
    swamp: Swamp;
  }
}

// ─────────────────────────────── commands ───────────────────────────────

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the swamp module is not running';
    const p = S.here();
    const w = ctx.terrain?.biomeWeightNear?.(NAME, 3000) ?? 0;
    const seed = CONFIG.game.seed;
    const land = swampLand(noiseFor(seed), p.x, p.z, seed);
    const wet = wetlandAt(p.x, p.z);
    const o = ctx.origin.offset;
    const wi = ctx.terrain?.waterInfo?.(p.x - o.x, p.z - o.z);
    const od = ctx.terrain?.oceanDistance?.(p.x - o.x, p.z - o.z) ?? 0;
    const M = S.mud;
    const sub = (args[0] ?? '').toLowerCase();
    if (sub === 'mud') {
      if (!M) return 'error: no mud module';
      return `🟫 mud: ${M.onMud ? 'ON (your wheels are in it)' : 'off'} · sunk ${M.sunk.toFixed(2)} m of ${CFG.mud.maxSink} · stuck ${M.stuckT.toFixed(1)} s (swallowed at ${CFG.mud.swallowS} s) · cars swallowed ${M.swallowed}`;
    }
    return [
      `🐊 swamp weight around you ${w.toFixed(2)}${w > 0 ? '' : ' (biome go swamp: ring 1, north-east)'} · wetland here ${wet ? 'yes' : 'no'}`,
      `land ${land.toFixed(2)} m · water ${wi && wi.kind !== 'none' ? `${wi.kind} ${wi.depth.toFixed(2)} m deep` : 'none'} · oceanDistance ${od.toFixed(1)} · bayou ${SWAMP_LAST.chan < 1e8 ? `${Math.round(SWAMP_LAST.chan)} m (half-width ${Math.round(SWAMP_LAST.chanW)})` : '—'} · pond ${SWAMP_LAST.pond < 2 ? `r/R ${SWAMP_LAST.pond.toFixed(2)}` : '—'}`,
      M ? `mud: ${M.onMud ? 'your wheels are in it' : 'not under you'} · sunk ${M.sunk.toFixed(2)} m · swallowed ${M.swallowed}` : '',
      S.gas ? `gas: ${S.gas.pockets.length} pockets bubbling near you · ${S.gas.burning} sheet(s) burning · ${S.gas.flashes} flashes` : '',
      S.wisps ? `wisps: ${S.wisps.phase}${S.wisps.boat ? ` → ${S.wisps.boat.name}` : ''}` : '',
      S.sites ? `sites: ${S.sites.stats.live} built (village / riverboat within ${CFG.village.view} / ${CFG.boat.view} m)` : '',
      S.skid ? `plane skid: ${S.skid.active ? `skating, ${Math.round(S.skid.dist)} m` : `last ${Math.round(S.skid.lastDist)} m`} · cartwheels ${S.skid.cartwheels}` : '',
      'commands: biome go swamp · village go · riverboat go · gasflash · wisps · swamp mud',
    ]
      .filter(Boolean)
      .join('\n');
  },
  'swamp [mud] · B10 the swamp status: swamp weight around you, wetland water here (depth; oceanDistance > 0 on swamp water), the bayou / pond under you, the mud (sunk depth, cars swallowed) · mud = the mud state only. Mud: below 8 m/s off the roads your car settles into the mud to the doors (1.1 m) and drags; full throttle crawls it out onto firmer ground; left stuck without throttle for 10 s the swamp swallows it',
  { feature: NAME, aliases: ['bayou'] },
);

registerAgentCommand(
  'gasflash',
  (args, _raw, ctx) => {
    const S = sys;
    const G = S?.gas;
    if (!S || !G) return 'error: the swamp module is not running';
    if (!S.refreshNear()) return 'error: no swamp near you (biome go swamp first: ring 1, north-east)';
    const p = S.here();
    const R = Math.max(40, Math.min(600, Number(args[0]) || 300));
    G.update(0);
    // the nearest pocket within R of you (or straight in front of you on the water)
    let best: { ax: number; az: number } | null = null;
    let bd = R * R;
    const list = gasPocketsInRect(p.x - R, p.z - R, p.x + R, p.z + R, [], 96);
    for (const q of list) {
      const d = (q.ax - p.x) ** 2 + (q.az - p.z) ** 2;
      if (d < bd && d > 25 * 25) {
        bd = d;
        best = q;
      }
    }
    if (!best) return `error: no gas pocket under the water within ${R} m (swamp water only: try the bayou or a lagoon)`;
    if (!G.ignite(best.ax, best.az, true)) return 'error: that pocket is not under water';
    const d = Math.sqrt(bd);
    const L = G.lastFlash;
    return `🔥 swamp gas ignites ${Math.round(d)} m away: a blue-orange fire sheet rolls across the water ${L ? Math.round(L.R) : 200} m in 3 s, setting the banks and every stilt house it reaches alight`;
  },
  'gasflash [r] · B10 ignite the nearest swamp-gas pocket (within r m, default 300) under the swamp water: a methane whump, then a fire sheet (methane-blue foot, orange tongues) rolls across the water surface 150–250 m in ~3 s, clipped to the water, then burns on along its edge: D05 fire seeds on the banks it reaches, stilt houses and reeds catch, floating fuel fires; slow-mo when you are close. Any explosion, beam or lightning over the swamp within ~45 m of a pocket does the same',
  { feature: NAME, aliases: ['swampgas'] },
);

registerAgentCommand(
  'wisps',
  (args) => {
    const W = sys?.wisps;
    if (!sys || !W) return 'error: the swamp module is not running';
    const a0 = (args[0] ?? 'on').toLowerCase();
    if (a0 === 'off' || a0 === 'stop') {
      W.stop();
      return '✨ the wisps go out';
    }
    if (a0 === 'info' || a0 === 'status') {
      const p = sys.here();
      const b = W.boat ?? nearestRiverboat(p.x, p.z, CFG.wisps.boatReach);
      return `✨ wisps ${W.phase}${W.forced ? ' (forced)' : ''} · popped ${W.popped} · reached their wreck ${W.arrivals}× · ${b ? `${b.name} ${Math.round(Math.sqrt((b.x - p.x) ** 2 + (b.z - p.z) ** 2))} m away` : 'no riverboat within reach'}`;
    }
    if (!sys.refreshNear()) return 'error: no swamp near you (biome go swamp first)';
    return W.spawn(true);
  },
  'wisps [on|off|info] · B10 the will-o\'-the-wisps: eight pale blue lights drift ~70 m ahead of you over the water (they come out by themselves after dark in the swamp). Follow them: they drift on while you are within ~55 m, wait when you fall behind, come back if you lose them, and always lead to the nearest sunken riverboat, where they swirl up around the wreck and go out. Shoot one (bullet / blast / beam) and it pops into a flash that ignites the swamp gas under it',
  { feature: NAME, aliases: ['wisp'] },
);

function siteGo(ctx: GameContext, ref: SwampRef, mode: string): string {
  const S = sys;
  if (!S?.sites) return 'error: the swamp module is not running';
  S.sites.expect(ref);
  let x: number;
  let z: number;
  let heading: number;
  if (ref.boat) {
    const b = ref.boat;
    const a = b.yaw + 0.7;
    x = b.x + Math.sin(a) * 110;
    z = b.z + Math.cos(a) * 110;
    heading = ((Math.atan2(b.x - x, -(b.z - z)) * 180) / Math.PI + 360) % 360;
  } else {
    const v = ref.village!;
    x = v.x - Math.sin(v.yaw) * 16;
    z = v.z - Math.cos(v.yaw) * 16;
    heading = ((Math.atan2(Math.sin(v.yaw), -Math.cos(v.yaw)) * 180) / Math.PI + 360) % 360;
  }
  const cur = String(ctx.control?.active?.mode ?? ctx.game.mode);
  if (mode === 'air') {
    if (cur !== 'plane') ctx.commands.exec('become viper');
    return ctx.commands.exec(`teleport at ${Math.round(x - Math.sin((heading * Math.PI) / 180) * 500)} ${Math.round(z + Math.cos((heading * Math.PI) / 180) * 500)} agl 80 heading ${Math.round(heading)} speed 60`);
  }
  if (mode === 'foot' || mode === 'hero') {
    if (cur !== mode) ctx.commands.exec(`become ${mode}`);
  } else if (cur === 'plane' || cur === 'ship' || cur === 'heli') ctx.commands.exec('become car');
  return ctx.commands.exec(`teleport at ${x.toFixed(1)} ${z.toFixed(1)} ${ref.boat ? 'agl 25' : 'agl 0.8'} heading ${Math.round(heading)}`);
}

const kmStr = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

registerAgentCommand(
  'village',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S?.sites) return 'error: the swamp module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const p = S.here();
    const ref = S.findSite('village');
    if (!ref?.village) return 'error: no bayou village found within 30 km (the swamp is ring 1, north-east: biome go swamp)';
    const d = Math.sqrt((ref.x - p.x) ** 2 + (ref.z - p.z) ** 2);
    const built = S.sites.get(ref.key) as BayouVillage | null;
    if (sub === 'go') return `${siteGo(ctx, ref, (args[1] ?? '').toLowerCase())}\n🏘️ ${ref.village.name}: ${ref.village.houses} stilt houses on the bayou`;
    if (sub === 'info' || sub === 'status') return built ? built.info() : `🏘️ ${ref.village.name} ${kmStr(d)} away (not built yet: village go)`;
    if (sub === 'burn' || sub === 'fire') {
      if (!built) return 'error: the village is not built here (village go first)';
      built.burnAll();
      return `🔥 ${ref.village.name} is burning: every stilt house is alight; they give way and go over into the water one by one`;
    }
    if (sub === 'tank' || sub === 'fuel') {
      if (!built) return 'error: the village is not built here (village go first)';
      if (!built.blowTank()) return 'the fuel tank is already gone (cleanup restores it)';
      return `💥 the bait shop's fuel tank goes up — fireball, burning fuel on the water, and the swamp gas under the village ignites`;
    }
    if (sub === 'list') {
      const out: string[] = [];
      S.sites.forEachBuilt((s) => {
        if (s.kind === 'village') out.push(s.info());
      });
      return out.length ? out.join('\n') : 'no village built near you';
    }
    return 'usage: village [go [foot|hero|air]|info|burn|tank|list]';
  },
  'village [go [foot|hero|air]|info|burn|tank|list] · B10 the bayou village (one per ~5 km of swamp): 6–14 stilt houses with tin roofs along a bayou bend, a sagging plank boardwalk in front of their porches, jetties with airboats, the bait shop and its red fuel tank · go = teleport to its shore (as a car unless you name foot / hero; air = a Viper 500 m out, 80 m up) · burn = set every house alight (they give way and go over into the water) · tank = blow the fuel tank (fireball + the swamp gas under the village ignites). Houses collapse into the water when blasted, rammed or burnt; a boardwalk section breaks into ≤ 20 tumbling planks',
  { feature: NAME, aliases: ['bayouvillage'] },
);

registerAgentCommand(
  'riverboat',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S?.sites) return 'error: the swamp module is not running';
    const sub = (args[0] ?? 'go').toLowerCase();
    const p = S.here();
    const ref = S.findSite('boat');
    if (!ref?.boat) return 'error: no sunken riverboat found within 30 km (the swamp is ring 1, north-east: biome go swamp)';
    const d = Math.sqrt((ref.x - p.x) ** 2 + (ref.z - p.z) ** 2);
    const built = S.sites.get(ref.key) as SunkenRiverboat | null;
    if (sub === 'go') return `${siteGo(ctx, ref, (args[1] ?? '').toLowerCase())}\n⛴️ ${ref.boat.name}, sunk in her lagoon`;
    if (sub === 'info' || sub === 'status') return built ? built.info() : `⛴️ ${ref.boat.name} ${kmStr(d)} away (not built yet: riverboat go)`;
    if (sub === 'blast' || sub === 'shatter') {
      if (!built) return 'error: the riverboat is not built here (riverboat go first)';
      built.blast();
      return `💥 ${ref.boat.name} shatters: the decks and funnels burst into tumbling debris and the swamp gas under her lights the lagoon`;
    }
    return 'usage: riverboat [go [foot|hero|air]|info|blast]';
  },
  'riverboat [go [foot|hero|air]|info|blast] · B10 the sunken riverboat (one per ~6 km of swamp, in the biggest lagoon): a 60 m stern-wheel paddle steamer settled into the mud, listing, her red wheel half in the water; you can drive / land on her decks; the wisps always lead here · go = teleport 110 m off her bow quarter (25 m up; air = a Viper 500 m out) · blast = shatter her now (every hit also knocks pieces off; enough damage shatters her and lights the gas under her)',
  { feature: NAME, aliases: ['sunkenboat'] },
);

function* swampPlaceSteps(_ctx: GameContext, ax: number, az: number): PlaceSteps {
  const S = sys;
  if (!S?.sites) return [];
  const out: PlaceDef[] = [];
  for (const kind of ['village', 'boat'] as const) {
    yield;
    const r = S.sites.nearestSite(kind, ax, az, 40000, 900);
    if (!r) continue;
    if (r.village) {
      const v = r.village;
      out.push({ id: 'swamp.village', name: `Bayou village · ${v.name}`, icon: '🏘️', category: 'biome', feature: NAME, ax: v.x - Math.sin(v.yaw) * 16, az: v.z - Math.cos(v.yaw) * 16, ring: 1, blurb: `${v.houses} stilt houses on a bayou bend, boardwalks, jetties with airboats, a bait shop with a fuel tank (village go)`, arrive: { agl: 1, heading: ((Math.atan2(Math.sin(v.yaw), -Math.cos(v.yaw)) * 180) / Math.PI + 360) % 360 } });
    } else if (r.boat) {
      const b = r.boat;
      const a = b.yaw + 0.7;
      const x = b.x + Math.sin(a) * 110;
      const z = b.z + Math.cos(a) * 110;
      out.push({ id: 'swamp.riverboat', name: `Sunken riverboat · ${b.name}`, icon: '⛴️', category: 'biome', feature: NAME, ax: x, az: z, ring: 1, blurb: 'a 60 m paddle steamer half sunk in a swamp lagoon — the wisps lead here (riverboat go)', arrive: { agl: 25, heading: ((Math.atan2(b.x - x, -(b.z - z)) * 180) / Math.PI + 360) % 360 } });
    }
  }
  return out;
}
registerPlace(lazyPlaces({ feature: NAME, reuse: 20000, ready: () => !!sys?.sites && !!sys.near, steps: swampPlaceSteps }));

registerTargetProvider((words) => {
  const S = sys;
  if (!S?.sites) return null;
  const w0 = words[0] ?? '';
  const kind = w0 === 'riverboat' || w0 === 'wreck' ? 'boat' : w0 === 'village' || w0 === 'bayou' ? 'village' : null;
  if (!kind) return null;
  let r: SwampRef | null = null;
  S.sites.forEachBuilt((s) => {
    if (!r && s.kind === kind) r = REFS.get(s.key) ?? null;
  });
  const ref = (r as SwampRef | null) ?? (S.near ? S.findSite(kind, 12000) : null);
  if (!ref) return null;
  return { x: ref.x, z: ref.z, name: ref.boat ? ref.boat.name : `the village of ${ref.village!.name}` };
}, NAME);

// ─────────────────────────────── state ───────────────────────────────

registerAgentState(NAME, () => {
  const S = sys;
  if (!S) return { on: false };
  const M = S.mud;
  return {
    near: S.near,
    weight: Math.round(S.weight * 100) / 100,
    mud: M ? { on: M.onMud, sunk: Math.round(M.sunk * 100) / 100, stuck: Math.round(M.stuckT * 10) / 10, swallowing: M.swallowT !== 0, swallowed: M.swallowed } : null,
    gas: S.gas ? { pockets: S.gas.pockets.length, burning: S.gas.burning, flashes: S.gas.flashes } : null,
    wisps: S.wisps ? { phase: S.wisps.phase, popped: S.wisps.popped, arrivals: S.wisps.arrivals, boat: S.wisps.boat?.name ?? null } : null,
    sites: S.sites ? { live: S.sites.stats.live, built: S.sites.stats.built } : null,
    skid: S.skid ? { active: S.skid.active, dist: Math.round(S.skid.active ? S.skid.dist : S.skid.lastDist), cartwheels: S.skid.cartwheels } : null,
  };
});

// ─────────────────────────────── God → World → Swamp ───────────────────────────────

for (const it of [
  { id: 'go', label: 'Swamp & bayou', icon: '🐊', cmd: 'biome go swamp' },
  { id: 'village', label: 'Bayou village', icon: '🏘️', cmd: 'village go' },
  { id: 'boat', label: 'Sunken riverboat', icon: '⛴️', cmd: 'riverboat go' },
  { id: 'gas', label: 'Ignite the swamp gas', icon: '🔥', cmd: 'gasflash' },
  { id: 'tank', label: 'Blow the bait shop fuel tank', icon: '💥', cmd: 'village tank' },
  { id: 'wisps', label: 'Wisps: follow the lights', icon: '✨', cmd: 'wisps' },
]) {
  registerGodItem({
    id: `swamp.${it.id}`,
    tab: 'world',
    section: 'Swamp',
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = ctx.commands.exec(it.cmd);
      ctx.events.emit('toast', { text: out.split('\n').pop()!.slice(0, 120), ms: 2600 });
    },
  });
}

registerCodex({
  id: 'B10',
  title: 'Swamp & bayou',
  pitch: 'Foggy cypress water, sucking mud and swamp gas that burns on the water. North-east past the farmland the ground sinks into a drowned forest: bald cypresses with grey moss curtains stand in dark green water on their knees, bayous wind between them, lily pads and duckweed on the still water, fishing shacks on stilts, mist on the water morning and night, fireflies after dark. Drive off the road and the mud takes your car: it settles to the doors, and left there it is swallowed. Methane bubbles under the water: any explosion over it lights a blue-orange fire sheet that rolls 200 m across the swamp. After dark pale wisps drift between the cypresses — follow them to the sunken riverboat, or shoot one.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys: Tab → Teleport → Biomes → Swamp (or Tab → World → Swamp). Drive off the levee road into the mud: below 8 m/s the car sinks; floor it (W + Shift) to crawl out onto firmer ground.',
    pad: 'No new buttons: GOD → Teleport → Biomes → Swamp. Full throttle crawls a stuck car out of the mud.',
    phone: 'No new buttons: ☰ GOD → Teleport → Biomes → Swamp. Hold GAS to crawl a stuck car out of the mud.',
  },
  tryIt: 'time 22:00; village go; wait 4; gasflash',
});
