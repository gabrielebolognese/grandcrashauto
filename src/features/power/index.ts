/**
 * S11 · Wind farms & power lines (feature `power`, slot postVehicle, `ctx.features.power`): the countryside's tall
 * things become physical. Turbines fold at the waist and throw their blades like boomerangs (they cut what they hit);
 * a jet through a rotor disc shears the rotor off; pylons go over when hit hard enough and their cables drag the next
 * one down, and the next, arcs crackling along the line; the town the line fed goes dark street by street.
 * Runtime: PowerSystem.ts · wreck parts: parts.ts · cables: Ropes.ts · line lattice: lines.ts · sounds: sound.ts.
 * Commands: `power`, `power break pylon|turbine`, `power clip`, `power watch`, `power go line|farm`, `power reset`.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { registerStructureBuilder } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { FARM, FARM_TYPE, farmSitesInRect, layoutCached } from './gen';
import { linesNear } from './lines';
import { PowerSystem } from './PowerSystem';
import { HUB_Y } from './parts';

const NAME = 'power';

/** Public API (ctx.features.power). */
export interface PowerApi {
  breakNearest(what: 'pylon' | 'turbine'): string;
  reset(): number;
  readonly stats: PowerSystem['stats'];
}

declare module '../../game/features' {
  interface FeatureMap {
    power: PowerApi;
  }
}

let sys: PowerSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S11'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new PowerSystem(ctx);
    ctx.features.power = {
      breakNearest: (w) => (w === 'pylon' ? sys!.breakPylonCmd() : sys!.breakTurbineCmd()),
      reset: () => sys!.reset(),
      get stats() {
        return sys!.stats;
      },
    };
    return sys;
  },
});

registerStructureBuilder(FARM_TYPE, {
  viewDistance: () => (sys ? (gctx?.quality.level === 'low' ? 3200 : 5200) : 0),
  build: (site: StructureSite) => (sys?.windFarms ? sys.windFarms.build(site) : none()),
});

function* none(): Generator<void, null, void> {
  return null;
}

// ─────────────────────────────── helpers ───────────────────────────────
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];

function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const o = ctx.origin.offset;
  return { x: f.x + o.x, z: f.z + o.z };
}

/** Known wind farms (settled lattice cells only) nearest first. */
function knownFarms(ctx: GameContext, r = 40000): { site: StructureSite; dist: number }[] {
  const f = focusAbs(ctx);
  try {
    return farmSitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, [], true)
      .map((site) => ({ site, dist: Math.sqrt((site.ax - f.x) ** 2 + (site.az - f.z) ** 2) }))
      .sort((a, b) => a.dist - b.dist);
  } catch {
    return [];
  }
}

/** The turbine of a farm nearest to its centre (ABSOLUTE base + hub height), from its layout when known. */
function farmAim(site: StructureSite): { x: number; z: number; y: number } {
  const L = layoutCached(site.key);
  if (L && L.turbines.length) {
    let best = L.turbines[0], bd = Infinity;
    for (const t of L.turbines) {
      const d = (t.ax - site.ax) ** 2 + (t.az - site.az) ** 2;
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return { x: best.ax, z: best.az, y: best.ay + HUB_Y * L.scale };
  }
  return { x: site.ax, z: site.az, y: Math.max(0, site.ay) + HUB_Y * FARM.landScale };
}

let lastAim: { x: number; z: number; y: number } | null = null;

function goFarm(ctx: GameContext, words: string[]): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const q = words.filter((w) => w !== 'air' && w !== 'farm' && w !== 'farms').join(' ').trim().replace(/^windfarm-/, '');
  const all = knownFarms(ctx);
  const e = (q && all.find((x) => x.site.key === q || x.site.name.toLowerCase().includes(q))) || all[0];
  if (!e) return 'error: no wind farm known within 40 km yet (the lattice is still settling: try again in a few seconds)';
  const s = e.site;
  const offshore = s.ay === 0;
  const a = s.yaw + Math.PI / 2;
  const x = s.ax + Math.sin(a) * 900, z = s.az + Math.cos(a) * 900;
  const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
  const air = offshore || words.includes('air');
  return tp.go({ name: s.name, icon: '⚡', ax: x, az: z, heading }, air ? { alt: 160, heading } : { alt: 'ground', heading });
}

/** Teleport 300 m beside the nearest power line's nearest pylon, facing it (ground; `air`: 250 m up). */
function goLine(ctx: GameContext, air: boolean): string {
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const f = focusAbs(ctx);
  const L = linesNear(f.x, f.z, 2)[0];
  if (!L) return 'error: no power line within ~10 km';
  const dx = L.bx - L.ax, dz = L.bz - L.az;
  const l = Math.sqrt(dx * dx + dz * dz) || 1;
  // beside the line, 300 m out, on the side we come from
  let sx = -dz / l, sz = dx / l;
  if ((f.x - L.px) * sx + (f.z - L.pz) * sz < 0) {
    sx = -sx;
    sz = -sz;
  }
  const x = L.px + sx * 300, z = L.pz + sz * 300;
  const heading = ((Math.atan2(L.px - x, -(L.pz - z)) * 180) / Math.PI + 360) % 360;
  return tp.go({ name: 'Power line', icon: '⚡', ax: x, az: z, heading }, air ? { alt: 250, heading } : { alt: 'ground', heading });
}

function report(ctx: GameContext): string {
  if (!sys) return 'error: power is off (?no=power)';
  const S = sys.stats;
  const f = focusAbs(ctx);
  const L = linesNear(f.x, f.z, 1)[0];
  const line = L ? `nearest line ⚡${L.id} ${km(L.d)} ${compass(L.px - f.x, L.pz - f.z)}` : 'no power line within ~5 km';
  const dark = sys.townsDark();
  const farms = knownFarms(ctx);
  const fa = farms[0];
  const live = sys.windFarms?.live() ?? [];
  const farm = fa
    ? `nearest wind farm windfarm-${fa.site.key} "${fa.site.name}"${fa.site.ay === 0 ? ' (offshore)' : ''} ${km(fa.dist)} ${compass(fa.site.ax - f.x, fa.site.az - f.z)}`
    : 'no wind farm known within 40 km yet';
  const lf = live[0];
  const lfs = lf ? ` · built: ${live.length} farm(s), nearest ${lf.L.turbines.length} turbines, ${lf.standing.filter((b) => b & 1).length} standing` : '';
  return [
    `⚡ power · ${line}`,
    `🌀 ${farm}${lfs}`,
    `near you: ${S.pylons} pylons, ${S.turbines} turbines standing · down: ${S.pylonsDown} pylons, ${S.turbinesDown} turbines, ${S.rotorsOff} rotors sheared · longest domino ${S.maxDomino}`,
    `wreck bodies ${S.bodies}, cables whipping ${S.ropes} · towns dark: ${dark.length ? dark.join(', ') : 'none (all powered)'}`,
  ].join('\n');
}

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  const a0 = (args[0] ?? '').toLowerCase();
  // T1 hook (HEALTH-694): 'power' is also the built-in plane throttle word (power 80 / +10 / max / idle): forward those
  if (/^[+-]?\d/.test(a0) || a0 === 'max' || a0 === 'full' || a0 === 'idle') return ctx.commands.exec(`throttle ${args.join(' ')}`);
  if (!sys) return 'error: power is off (?no=power)';
  const a1 = (args[1] ?? '').toLowerCase();
  switch (a0) {
    case '':
    case 'info':
    case 'status':
      return report(ctx);
    case 'break':
    case 'drop':
    case 'fell':
      if (a1 === 'turbine' || a1 === 'windmill' || a1 === 'tower') return sys.breakTurbineCmd();
      if (a1 === 'pylon' || a1 === 'line' || a1 === '') return sys.breakPylonCmd();
      return 'error: power break pylon|turbine [nearest]';
    case 'clip':
    case 'rotor':
      return sys.clipCmd();
    case 'watch':
      return sys.watch(Math.max(4, Math.min(60, parseFloat(a1) || 16)));
    case 'go':
      if (a1.startsWith('windfarm-')) return goFarm(ctx, args.slice(1));
      if (a1 === 'farm' || a1 === 'windfarm' || a1 === 'wind') return goFarm(ctx, args.slice(2));
      if (a1 === 'line' || a1 === 'pylon' || a1 === 'lines' || a1 === '') return goLine(ctx, args.includes('air'));
      return 'error: power go line|farm [air]';
    case 'reset':
    case 'restore': {
      const n = sys.reset();
      return `⚡ power restored: ${n} broken pieces stand again, every town has its lights back`;
    }
    default:
      return 'error: power [break pylon|turbine] [clip] [watch [s]] [go line [air]] [reset]';
  }
}

registerAgentCommand(
  'power',
  cmd,
  'power · nearest power line, pylons / turbines standing and down, towns dark · power break pylon [nearest] (it falls, its cables snap and drag the line down: ~8 pylons) · ' +
    'power break turbine (folds, blades fly) · power clip (shear the nearest rotor off) · power watch [s] (camera follows the falling line) · power go line [air] (300 m beside a pylon line) · ' +
    'power go farm [name|windfarm-<key>] [air] (a wind farm, 900 m out; offshore ones in the air) · power reset (everything stands again, towns relit)',
  { feature: NAME, aliases: ['pylons', 'turbines'], override: true }, // T1 hook (HEALTH-694): replaces the built-in plane 'power' (= throttle), forwarded above
);

registerTargetProvider((words, ctx) => {
  try {
    const w = words.join(' ').toLowerCase();
    if (!/pylon|power ?line|turbine|windmill|wind turbine|wind ?farm/.test(w)) return null;
    const f = focusAbs(ctx);
    if (/wind ?farm/.test(w)) {
      const e = knownFarms(ctx)[0];
      if (e) {
        lastAim = farmAim(e.site);
        return { x: lastAim.x, z: lastAim.z, name: e.site.name };
      }
    }
    if (/turbine|windmill/.test(w) && sys) {
      const t = sys.nearestTurbine(6000);
      if (t) {
        lastAim = { x: t.ax, z: t.az, y: t.ay + HUB_Y * t.s };
        return { x: t.ax, z: t.az, name: 'wind turbine' };
      }
    }
    const L = linesNear(f.x, f.z, 2)[0];
    return L ? { x: L.px, z: L.pz, name: 'power line' } : null;
  } catch {
    return null;
  }
}, NAME);

registerAimProvider((ax, az) => {
  const l = lastAim;
  if (l && Math.abs(l.x - ax) < 40 && Math.abs(l.z - az) < 40) return l.y;
  return null;
}, NAME);

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, list: [] as PlaceDef[] };
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const now = performance.now();
  if (now - placeCache.t < 3000) return placeCache.list;
  const out: PlaceDef[] = [];
  try {
    const f = focusAbs(ctx);
    for (const e of knownFarms(ctx).slice(0, 4)) {
      const s = e.site;
      const a = s.yaw + Math.PI / 2;
      const x = s.ax + Math.sin(a) * 900, z = s.az + Math.cos(a) * 900;
      const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
      const off = s.ay === 0;
      out.push({
        id: `windfarm-${s.key}`, name: s.name, icon: '⚡', category: 'site', feature: NAME, ax: x, az: z, ring: s.ring,
        arrive: off ? { agl: 160, heading } : { heading },
        blurb: off ? 'Offshore wind farm: rows of turbines on monopiles out at sea' : 'Wind farm: rows of 90 m turbines; clip a rotor with a jet and the blades fly',
      });
    }
    for (const L of linesNear(f.x, f.z, 2).slice(0, 2)) {
      const dx = L.bx - L.ax, dz = L.bz - L.az;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      const x = L.px - (dz / l) * 300, z = L.pz + (dx / l) * 300;
      const heading = ((Math.atan2(L.px - x, -(L.pz - z)) * 180) / Math.PI + 360) % 360;
      out.push({
        id: `powerline-${L.id}`, name: `Power line ${L.id}`, icon: '⚡', category: 'site', feature: NAME, ax: x, az: z,
        arrive: { heading }, blurb: 'Pylon line across the valley: ram one and the whole line goes down like dominoes',
      });
    }
  } catch {
    /* lattice not ready */
  }
  placeCache.t = now;
  placeCache.list = out;
  return out;
});

// ─────────────────────────────── god menu ───────────────────────────────
const godRun = (script: string) => () => {
  if (gctx) gctx.commands.run(script);
};
const GOD: [string, 'world' | 'chaos', string, string, string][] = [
  ['power.go', 'world', 'Power line: drive up to a pylon line', '⚡', 'power go line'],
  ['power.farm', 'world', 'Wind farm: fly in over the turbines', '🌀', 'power go farm air'],
  ['power.domino', 'chaos', 'Domino line: drop the nearest pylon (camera follows)', '⚡', 'power break pylon nearest; power watch'],
  ['power.turbine', 'chaos', 'Wind turbine: fold it, fling its blades', '🌀', 'power break turbine nearest; power watch 10'],
  ['power.clip', 'chaos', 'Shear the nearest rotor off', '🌀', 'power clip; power watch 8'],
  ['power.reset', 'world', 'Power: everything stands again, towns relit', '♻️', 'power reset'],
];
for (const [id, tab, label, icon, script] of GOD) registerGodItem({ id, tab, section: 'Power', label, icon, feature: NAME, kind: 'button', onPress: godRun(script), command: script });

registerCodex({
  id: 'S11',
  title: 'Wind farms & power lines',
  pitch:
    'Blades like boomerangs, pylons like dominoes. Hit a wind turbine and it folds at the waist; its three blades tear loose and spin away for hundreds of metres, slicing through whatever they hit. ' +
    'Clip a rotor with a jet and it shears clean off the nacelle. Ram the first pylon of a power line: it goes over, its cables snap in blue-white arc flashes and drag the next pylon down, and the next, along the valley. ' +
    'At night the town that line fed flickers, then goes dark street by street.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'No new keys: crash into a pylon (~95 km/h) or a turbine, shoot or blast them. Tab ▸ Teleport ▸ Power line · Tab ▸ Chaos ▸ Power',
    pad: 'No new buttons · GOD ▸ Teleport ▸ Power line · GOD ▸ Chaos ▸ Power',
    phone: 'No new buttons · ☰ GOD ▸ Teleport ▸ Power line · ☰ GOD ▸ Chaos ▸ Power · ⚡ pins on the Map',
  },
  tryIt: 'night; power go line; wait 6; power break pylon nearest; power watch',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  return { ...sys.stats, townsDark: sys.townsDark(), farms: sys.windFarms?.stats ?? null };
});
