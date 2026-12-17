/**
 * S03 · Big farms (feature `farms`, slot postVehicle, `ctx.features.farms`): working farms across the farmland
 * (B02, weight 1), the savanna ranches (B07, 0.5: no silos, more horses + fences), the fields around Lake City (0.3)
 * and one guaranteed farm 3–6 km from the centre. Each: a red gambrel barn (12 D03 sections that come apart), a row
 * of 2–4 steel silos (grain-dust chain: fireball, flying roof, the body topples into the next one, a 120 m column of
 * burning grain whose embers set the field alight in a ring), a white farmhouse with a porch, a machine shed, a
 * wind pump turning into the wind, troughs, yard lamps that glow at night, parked tractors + a combine.
 * Pure placement + layout: gen.ts · models: models.ts · render: render.ts (1 BatchedMesh) + Glows.ts (1 draw) ·
 * runtime: Farm.ts / FarmSystem.ts. Commands: `farms`, `farms go|ignite|reset|find`; targets `farm`, `silo`, `barn`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CommandTarget, ICommands } from '../../game/commands';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { findBiome } from '../../terrain/gen/field';
import type { Farm } from './Farm';
import { FarmSystem } from './FarmSystem';
import { farmByKey, farmsInRect, fieldFuelAt, guaranteedFarmSite, type FarmSite } from './gen';
import { len2 } from '../../core/math';

const NAME = 'farms';

/** Public API (ctx.features.farms). */
export interface FarmsApi {
  /** Loaded farms nearest first. */
  nearest(): Farm[];
  /** Restore every loaded farm (or one): barns, silos, roofs, bales, fences, machines. */
  restore(farm?: Farm): number;
  /** S03 / D05 data: how well an ABSOLUTE point burns (0..1, −1 = not a field, 0 in a farm yard). */
  fieldFuelAt(ax: number, az: number): number;
  /** C05 stampedes / any sweep: snap farm fence panels within r of a LOCAL point (vel = what hit them). */
  breakFences(p: THREE.Vector3, r: number, vel?: THREE.Vector3 | null): number;
  /** D05 / fires: light the hay bales within r of a LOCAL point. */
  igniteBales(p: THREE.Vector3, r: number): number;
}

declare module '../../game/features' {
  interface FeatureMap {
    farms: FarmsApi;
  }
}

let sys: FarmSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S03'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new FarmSystem(ctx);
    ctx.features.farms = {
      nearest: () => sys!.nearest(),
      restore: (f) => sys!.restore(f),
      fieldFuelAt: (ax, az) => fieldFuelAt(ax, az),
      breakFences: (p, r, vel) => sys!.fences.breakNear(p, r, vel ?? null),
      igniteBales: (p, r) => sys!.bales.igniteNear(p, r),
    };
    return Object.assign(sys, { uiUpdate: () => wrapAgent(ctx) });
  },
});

// ─────────────────────────────── helpers ───────────────────────────────
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);

function animalsOf(_s: FarmSite, f?: Farm | null): number {
  return f ? f.animals() : 0;
}

/** Known farms nearest first; when none is within 8 km, a search around the nearest farmland (synchronous: commands). */
function farmList(ctx: GameContext, search: boolean): { site: FarmSite; dist: number; farm: Farm | null }[] {
  if (!sys) return [];
  let list = sys.knownNearest(16);
  if (search && (!list.length || list[0].dist > 8000)) {
    const f = sys.focusAbs({ x: 0, z: 0 });
    const b = findBiome('farmland', f.x, f.z);
    const cx = b ? b.ax : f.x, cz = b ? b.az : f.z;
    const R = 3600;
    for (const s of farmsInRect(cx - R, cz - R, cx + R, cz + R)) sys.known.set(s.key, s);
    list = sys.knownNearest(16);
  }
  return list.map((e) => ({ ...e, farm: sys!.farms.get(e.site.key) ?? null }));
}

function pick(ctx: GameContext, arg: string | undefined): { site: FarmSite; dist: number; farm: Farm | null } | null {
  const list = farmList(ctx, true);
  if (!list.length) return null;
  if (!arg) return list[0];
  const n = parseInt(arg, 10);
  if (Number.isFinite(n) && String(n) === arg) return list[Math.max(0, Math.min(list.length - 1, n - 1))] ?? null;
  const id = arg.startsWith('farm-') ? arg : `farm-${arg}`;
  const hit = list.find((e) => e.site.key === id);
  if (hit) return hit;
  // any farm by id (pure lattice lookup: settles that cell now)
  const s = farmByKey(id);
  if (!s || !sys) return null;
  sys.known.set(s.key, s);
  const f = sys.focusAbs({ x: 0, z: 0 });
  return { site: s, dist: len2(s.ax - f.x, s.az - f.z), farm: sys.farms.get(s.key) ?? null };
}

// ─────────────────────────────── command ───────────────────────────────
const DOC =
  'farms [go [n|id] | ignite [n|id] | reset [id] | find] · big farms (barn, 2–4 silos, farmhouse, machine shed, wind pump, troughs, yard lamps, tractors + a combine, pens): nearest first with id, distance, bearing, silos intact, barn state, animals · ' +
  'farms go [n] = teleport to farm n\'s gate, facing the yard · farms ignite [n] = light the first silo (grain-dust chain: each silo blows, its roof flies, the body topples into the next, a 120 m column of burning grain rains embers that set the field alight in a ring) · ' +
  'farms reset [id] = rebuild barns, silos, roofs · farms find = search the nearest farmland · targets for fly: target farm | target silo | target barn';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: the farms feature is not running';
    const sub = args[0] ?? '';
    if (sub === 'reset' || sub === 'restore' || sub === 'rebuild') {
      const e = args[1] ? pick(ctx, args[1]) : null;
      if (args[1] && !e?.farm) return `error: farm "${args[1]}" is not loaded (farms lists them)`;
      const n = sys.restore(e?.farm ?? undefined);
      return n ? `♻️ ${n === 1 && e ? e.site.name : `${n} farm${n > 1 ? 's' : ''}`} rebuilt: barns, silos and roofs back` : 'no farm loaded';
    }
    if (sub === 'go' || sub === 'tp' || sub === 'view') {
      const e = pick(ctx, args[1]);
      if (!e) return 'error: no farm found (farms find searches the nearest farmland)';
      const g = e.site.gate;
      const x = g ? g.ax : e.site.ax, z = g ? g.az : e.site.az;
      const air = args.includes('air');
      const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)}${air ? ' agl 60' : ''} heading ${Math.round(g?.heading ?? 0)}`);
      if (r.startsWith('error')) return r;
      sys.poke();
      return `🚜 at the gate of ${e.site.name} (${e.site.key}), facing the yard: barn, ${e.site.kind === 'ranch' ? 'corrals' : 'silo row'}, farmhouse`;
    }
    if (sub === 'ignite' || sub === 'light' || sub === 'blast') {
      const e = pick(ctx, args[1]);
      const f = e?.farm ?? sys.nearest()[0] ?? null;
      if (!f) return 'error: no farm loaded nearby (farms go first)';
      if (!f.silos.length) return `error: ${f.site.name} is a ranch: no silos (farms go 2 for another farm)`;
      const k = f.silos.findIndex((s) => s.state === 0);
      if (k < 0 || !f.ignite(k)) return `error: every silo of ${f.site.name} already went up (farms reset)`;
      return `🔥 ${f.site.name}: silo ${k + 1} of ${f.silos.length} is lit · grain-dust blast in 0.8 s, the row follows`;
    }
    const list = farmList(ctx, true);
    if (!list.length) return 'error: no farms found near you or around the nearest farmland';
    const f0 = sys.focusAbs({ x: 0, z: 0 });
    const lines = list.slice(0, 8).map((e, i) => {
      const s = e.site;
      const f = e.farm;
      const silos = s.kind === 'ranch' ? 'ranch (no silos)' : f ? `silos ${f.silosIntact}/${f.silos.length}` : 'silos ?';
      const barn = f ? (f.structs[0]?.handle?.broken ? 'barn down' : 'barn standing') : 'not loaded';
      const an = f ? ` · animals ${animalsOf(s, f)} · bales ${f.baleSet.n} · fence ${Math.round(f.L.fenceLength)} m` : '';
      return `  ${i + 1}. ${s.name} (${s.key}) · ${km(e.dist)} ${compass(s.ax - f0.x, s.az - f0.z)} · ${silos} · ${barn}${an} · at ${Math.round(s.ax)} ${Math.round(s.az)}`;
    });
    const st = sys.stats;
    const B = sys.bales.stats, Fs = sys.fences.stats;
    return [
      `🚜 ${list.length} farm${list.length > 1 ? 's' : ''} known (nearest first) · loaded ${st.loaded}, full detail ${st.detailed} · silos blown ${st.silosBlown} · chains ${st.chains} · bales ${B.attached} (physical ${B.bodies}, burning ${B.burning}) · fence panels broken ${Fs.broken}/${Fs.panels}`,
      ...lines,
      '(farms go [n] · farms ignite [n] · farms reset · fly hammerhead target silo in 8)',
    ].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['farm'] },
);

// ─────────────────────────────── targets (fly … target farm | silo | barn) ───────────────────────────────
let lastAim: { x: number; y: number; z: number } | null = null;
const _a = new THREE.Vector3();

function farmTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  const isSilo = q === 'silo' || q === 'silos' || q === 'silo row' || q === 'grain silo';
  const isFarm = q === 'farm' || q === 'farms' || q === 'big farm' || q === 'barn' || q === 'ranch';
  const byId = /^farm-/.test(q) ? q : '';
  if (!isSilo && !isFarm && !byId) return null;
  const o = ctx.origin.offset;
  // loaded farms first (exact aim), then any known farm
  for (const f of sys.nearest()) {
    if (byId && f.key !== byId) continue;
    if (isSilo && !f.silos.some((s) => s.state === 0)) continue;
    if (f.dist > 9000) break;
    if (q === 'barn') _a.set(f.L.barn.x - o.x, f.gy + 9, f.L.barn.z - o.z);
    else f.aim(_a);
    lastAim = { x: _a.x + o.x, y: _a.y, z: _a.z + o.z };
    return { x: lastAim.x, z: lastAim.z, name: isSilo ? `the silo row of ${f.site.name}` : f.site.name };
  }
  if (isSilo) return null; // B02's scatter silos answer next
  const e = farmList(ctx, true).find((x) => !byId || x.site.key === byId);
  if (!e) return null;
  lastAim = { x: e.site.ax, y: e.site.ay + 12, z: e.site.az };
  return { x: e.site.ax, z: e.site.az, name: e.site.name };
}

/** findTarget + towers.aimAt wrappers (TODO(Z00): an aim registry). Re-wraps once if another lane wrapped later. */
function wrapAgent(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __s03?: unknown }) | undefined;
  // T1 hook (Z08-f): wrap ONCE. "Re-wrap if another lane wrapped later" ping-ponged with towns every frame
  // (uiUpdate): 2 closures + a bind per frame, an endless findTarget chain (leak + stack overflow).
  if (cmds && typeof cmds.findTarget === 'function' && !cmds.__s03) {
    const of = cmds.findTarget.bind(cmds);
    const mine = (words: readonly string[]) => {
      try {
        const t = farmTarget(ctx, words);
        if (t) return t;
      } catch {
        /* fall through */
      }
      return of(words);
    };
    cmds.findTarget = mine;
    cmds.__s03 = mine;
  }
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __s03?: boolean }) | undefined;
  if (tw && !tw.__s03 && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const l = lastAim;
      if (l && Math.abs(l.x - ax) < 30 && Math.abs(l.z - az) < 30) return l.y;
      return oa(ax, az);
    };
    tw.__s03 = true;
  }
}

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, n: -1, list: [] as PlaceDef[] };

registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      if (!sys || !ctx.origin) return [];
      const now = performance.now();
      if (now - placeCache.t < 2000 && placeCache.n === sys.known.size) return placeCache.list;
      const out: PlaceDef[] = [];
      const near = sys.knownNearest(8).map((e) => e.site);
      // the farm by the city (farm-g) is always on the list
      const g = guaranteedFarmSite(undefined, true);
      if (g && !near.includes(g)) near.push(g);
      for (const s of near) {
        const g = s.gate;
        out.push({
          id: s.key, name: s.name, icon: '🚜', category: 'site', feature: NAME,
          ax: g ? g.ax : s.ax, az: g ? g.az : s.az, ring: s.ring,
          arrive: g ? { heading: g.heading } : { agl: 120 },
          blurb: s.kind === 'ranch' ? '🐎 ranch · barn, corrals, wind pump' : '🌾 big farm · barn, silo row, farmhouse, tractors',
        });
      }
      placeCache.t = now;
      placeCache.n = sys.known.size;
      placeCache.list = out;
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── state, god menu, codex ───────────────────────────────
registerAgentState(NAME, () => {
  if (!sys) return null;
  const farms = sys.nearest().slice(0, 6).map((f) => ({
    id: f.key, name: f.site.name, kind: f.site.kind, dist: Math.round(f.dist), detailed: f.detailed, physics: f.physics,
    silos: f.silos.length, silosIntact: f.silosIntact, sectionsDown: f.stats.sectionsDown, bales: f.L.bales.length / 3,
    fence: Math.round(f.L.fenceLength), animals: animalsOf(f.site, f),
  }));
  return { ...sys.stats, bales: { ...sys.bales.stats }, fences: { ...sys.fences.stats }, embers: sys.glows.launched, farms };
});

registerGodItem({
  id: 'farms.go', tab: 'world', section: 'Farms', label: 'Go to the nearest big farm', icon: '🚜', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.events.emit('toast', { text: gctx.commands.exec('farms go').replace(/^error: /, '⚠️ ').slice(0, 140), ms: 2600 }),
  command: 'farms go',
});
registerGodItem({
  id: 'farms.ignite', tab: 'world', section: 'Farms', label: 'Light the nearest silo row', icon: '🔥', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.events.emit('toast', { text: gctx.commands.exec('farms ignite').replace(/^error: /, '⚠️ ').slice(0, 140), ms: 2600 }),
  command: 'farms ignite',
});
registerGodItem({
  id: 'farms.reset', tab: 'world', section: 'Farms', label: 'Rebuild the farms', icon: '♻️', feature: NAME, kind: 'button',
  onPress: () => sys?.restore(),
  command: 'farms reset',
});
registerGodItem({
  id: 'farms.harvestmoon', tab: 'chaos', section: 'Farms', label: 'Harvest moon (night silo chain)', icon: '🌕', feature: NAME, kind: 'button',
  onPress: () => gctx && gctx.commands.run('night; farms go air; wait 6; farms ignite'),
  command: 'night; farms go air; wait 6; farms ignite',
});

registerCodex({
  id: 'S03',
  title: 'Big farms',
  pitch:
    'Barns, silos, hay and herds: the calmest place to cause chaos. Red gambrel barns that come apart section by section, rows of steel grain silos that blow one after another (the roof flies, the body topples into the next one, a column of burning grain rains embers that set the wheat alight in a ring), farmhouses with porches, machine sheds, wind pumps turning into the wind, tractors and combines in the yard. At night the yard lamps light the silos.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'No new keys: drive, fly, shoot, crash. Tab → Teleport → 🚜 farms, or Tab → World → Farms.',
    pad: 'No new buttons: GOD → Teleport → 🚜 farms, or GOD → World → Farms.',
    phone: 'No new buttons: ☰ GOD → Teleport → 🚜 farms; 🚜 pins on the Map.',
  },
  tryIt: 'sunset; farms go; wait 2; fly hammerhead agl 120 target silo in 8',
});

