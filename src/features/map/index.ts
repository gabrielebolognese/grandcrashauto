/**
 * T2 · U02 · Map 2.0 (slice A: the biome map + teleport anywhere). The map itself lives in src/ui/map + src/nav; this
 * feature adds its Codex entry, the video-maker command `map` and gca.json().features.map. No per-frame work.
 *  - Tiles paint the W02 biome field (farColor, blended where biomes meet) + biome signatures (neon grid, voxel,
 *    candy, salt, crystals, lava) and dashed ring borders; zoom out to ~5,000 km (CONFIG.nav.mapMinPpm 0.0002).
 *  - Every registry place (biomes, airports, seas…) is a pin; the list groups them (biomes by ring); nothing is gated.
 *  - Right-click / long-press / pad A on empty ground drops a pin (biome + ring + distance); the card teleports at
 *    Ground · 500 m · 3 km · 10 km (in the car an altitude means "fly in" by jet).
 */
import { CONFIG } from '../../config'; // T3 hook (IN rings ×10): world view centre from the ring radii
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { Nav } from '../../nav/Nav';
import { BIOMES } from '../../terrain/biomes/registry';

const NAME = 'map';

class MapFeature implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {}
  init(): void {}
}

registerFeature({ name: NAME, ids: ['U02'], slot: 'postCamera', create: (ctx) => new MapFeature(ctx) });

registerCodex({
  id: 'U02',
  title: 'Map 2.0',
  pitch: 'See the whole world, tap anything, be there in a second.',
  category: 'Travel',
  feature: NAME,
  controls: {
    pc: 'N map · wheel out (or Home / 🌍) to the whole world: 27 biomes in colour, ring borders · click a pin → card · right-click anywhere (or P) drops a pin · V arrival height (Ground · 500 m · 3 km · 10 km) · T / Enter teleport · G directions · L places (biomes by ring) · 🎲 surprise me',
    pad: 'MAP · left stick pan · triggers zoom · A select, teleport, or drop a pin at the centre · D-pad ←/→ arrival height · Y directions · X recentre',
    phone: 'MAP top-right · 🌍 the whole world · tap a pin · long-press anywhere drops a pin · height chips on the card · Teleport · 🎲 a random biome',
  },
  tryIt: 'map world',
});

// ─────────────────────────────── video maker ───────────────────────────────

const nav = (ctx: GameContext) => ctx.nav as unknown as Nav;
const num = (s: string | undefined) => (s === undefined ? NaN : parseFloat(s));

/** Open the map (starting play first when on the title / menu). */
function openMap(ctx: GameContext): string | null {
  const n = nav(ctx);
  if (n.mapOpen) return null;
  if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') ctx.game.play();
  n.openMap();
  return n.mapOpen ? null : 'error: the map cannot open now';
}

/** "1200 -800" or a map entry / registry place / biome key → ABSOLUTE point (+ the entry id when it is one). */
function resolve(ctx: GameContext, args: string[]): { ax: number; az: number; id?: string; name: string; rest: string[] } | null {
  const x = num(args[0]);
  const z = num(args[1]);
  if (Number.isFinite(x) && Number.isFinite(z)) return { ax: x, az: z, name: `${Math.round(x)} ${Math.round(z)}`, rest: args.slice(2) };
  const q = (args[0] ?? '').toLowerCase();
  if (!q) return null;
  const n = nav(ctx);
  n.refreshPlaces();
  const all = n.entries();
  const p =
    all.find((e) => e.id === q) ??
    all.find((e) => e.id === `biome.${q}`) ??
    all.find((e) => e.id.endsWith('.' + q) || e.id.endsWith('-' + q)) ??
    all.find((e) => e.name.toLowerCase().includes(q));
  if (p) return { ax: p.ax, az: p.az, id: p.id, name: p.name, rest: args.slice(1) };
  // a biome by key / name that is not listed yet
  const d = BIOMES.find((b) => b.key === q || b.id.toLowerCase() === q || b.name.toLowerCase().includes(q));
  if (d) {
    const f = n.focusAbs();
    const s = ctx.terrain?.findBiome?.(d.key, f.x, f.z, d.ring >= 4 ? 220 : 150);
    if (s) return { ax: s.ax, az: s.az, name: d.name, rest: args.slice(1) };
  }
  return null;
}

/** "ground" | "500" | "3000" | "10000" | "3k" | "agl N" → metres (undefined = the place's own). */
function parseAlt(rest: string[]): number | undefined {
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === 'ground') return 0;
    if (w === 'agl' || w === 'alt') {
      const v = num(rest[i + 1]);
      if (Number.isFinite(v)) return Math.max(0, v);
    }
    const k = /^(\d+(?:\.\d+)?)k$/.exec(w);
    if (k) return parseFloat(k[1]) * 1000;
    const v = num(w);
    if (Number.isFinite(v)) return Math.max(0, v);
  }
  return undefined;
}

function report(ctx: GameContext): string {
  const n = nav(ctx);
  const m = n.mapScreen;
  const v = m?.viewState();
  if (!v) return 'map: not built yet (map open)';
  const here = n.describePoint(v.cx, v.cz);
  return `map ${n.mapOpen ? 'open' : 'closed'} · centre ${v.cx} ${v.cz} (${here.name}, ${here.blurb}) · zoom ${v.ppm} px/m (${Math.round(1 / v.ppm)} m per px, tile level ${v.level}) · ${n.entries().length} places${v.selected ? ` · selected ${v.selected}` : ''}`;
}

function mapCmd(args: string[], _raw: string, ctx: GameContext): string {
  const n = nav(ctx);
  const sub = args[0] ?? '';
  if (!sub || sub === 'state' || sub === 'here') return report(ctx);
  if (sub === 'close') {
    n.dismissMap();
    return 'map closed';
  }
  if (sub === 'open' || sub === 'world' || sub === 'center' || sub === 'centre' || sub === 'zoom' || sub === 'pin' || sub === 'show') {
    const err = openMap(ctx);
    if (err) return err;
    const m = n.mapScreen;
    if (!m) return 'error: no map';
    if (sub === 'open') {
      const ppm = num(args[1]);
      if (Number.isFinite(ppm)) {
        const f = n.focusAbs();
        m.setView(f.x, f.z, ppm, false);
      }
      return report(ctx);
    }
    if (sub === 'world') {
      // every ring at once: the 700 km border (ring 4, absurd) fits the shorter side of the screen
      const ppm = num(args[1]);
      if (Number.isFinite(ppm)) m.setView(0, -CONFIG.terrain.rings.radii[3] * 0.057, ppm, false); // T3 hook (IN rings ×10)
      else m.showWorld(false);
      return report(ctx);
    }
    if (sub === 'zoom') {
      const ppm = num(args[1]);
      if (!Number.isFinite(ppm)) return 'error: map zoom <px per metre> (0.0002 = whole world … 5 = street)'; // T3 hook (IN rings ×10)
      const v = m.viewState();
      m.setView(v.cx, v.cz, ppm, false);
      return report(ctx);
    }
    const r = args[1] === 'me' ? (() => {
      const f = n.focusAbs();
      return { ax: f.x, az: f.z, name: 'you', rest: args.slice(2) } as { ax: number; az: number; id?: string; name: string; rest: string[] };
    })() : resolve(ctx, args.slice(1));
    if (!r) return `error: map ${sub} <x> <z> | <place id | name | biome key> [ppm]`;
    if (sub === 'pin') {
      m.setView(r.ax, r.az, undefined, false);
      const p = m.dropPin(r.ax, r.az);
      return `📍 pin at ${Math.round(r.ax)} ${Math.round(r.az)}: ${p.name} · ${p.blurb ?? ''}`;
    }
    const ppm = num(r.rest[0]);
    if (r.id) m.selectEntry(r.id);
    m.setView(r.ax, r.az, Number.isFinite(ppm) ? ppm : undefined, false);
    return report(ctx);
  }
  if (sub === 'go' || sub === 'tp' || sub === 'teleport') {
    const r = resolve(ctx, args.slice(1));
    if (!r) return 'error: map go <x> <z> | <place id | name | biome key> [ground | 500 | 3000 | 10000 | agl N]';
    const alt = parseAlt(r.rest);
    if (r.id) return n.teleport(r.id, alt);
    return n.teleportAbs({ ax: r.ax, az: r.az, agl: alt ?? 0, name: r.name });
  }
  if (sub === 'surprise' || sub === 'random') {
    const ri = args.indexOf('ring');
    const ring = ri >= 0 ? num(args[ri + 1]) : NaN;
    return n.surprise(Number.isFinite(ring) ? Math.max(0, Math.min(4, Math.round(ring))) : undefined);
  }
  if (sub === 'biome') {
    const x = num(args[1]);
    const z = num(args[2]);
    const v = n.mapScreen?.viewState();
    const ax = Number.isFinite(x) ? x : v?.cx ?? 0;
    const az = Number.isFinite(z) ? z : v?.cz ?? 0;
    const d = n.describePoint(ax, az);
    return `${d.icon} ${d.name} · ${d.blurb}`;
  }
  return 'error: map [open [ppm] | close | world | center <x z | place> [ppm] | zoom <ppm> | pin <x z | place> | go <x z | place> [ground|500|3000|10000] | surprise [ring N] | biome [x z]]';
}

registerAgentCommand(
  'map',
  mapCmd,
  'map [open [ppm] | close | world | center <x z|place> [ppm] | zoom <ppm> | pin <x z|place> | go <x z|place> [ground|500|3000|10000] | surprise [ring N] | biome [x z]] · the biome map (zoom out to 5,000 km, 27 biomes in colour, ring borders at 40 · 120 · 300 · 700 km); pins + teleport anywhere at any height (ABSOLUTE coordinates)',
  { feature: NAME },
);

registerAgentState('map', (ctx) => {
  const n = ctx.nav as unknown as Nav;
  const v = n.mapScreen?.viewState();
  return v ? { open: n.mapOpen, cx: v.cx, cz: v.cz, ppm: v.ppm, level: v.level, selected: v.selected, tiles: v.tiles } : { open: false };
});
