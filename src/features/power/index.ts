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
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { linesNear } from './lines';
import { PowerSystem } from './PowerSystem';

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

// ─────────────────────────────── helpers ───────────────────────────────
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const compass = (dx: number, dz: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) / 45) % 8];

function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const o = ctx.origin.offset;
  return { x: f.x + o.x, z: f.z + o.z };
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
  return [
    `⚡ power · ${line}`,
    `near you: ${S.pylons} pylons, ${S.turbines} turbines standing · down: ${S.pylonsDown} pylons, ${S.turbinesDown} turbines, ${S.rotorsOff} rotors sheared · longest domino ${S.maxDomino}`,
    `wreck bodies ${S.bodies}, cables whipping ${S.ropes} · towns dark: ${dark.length ? dark.join(', ') : 'none (all powered)'}`,
  ].join('\n');
}

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: power is off (?no=power)';
  const a0 = (args[0] ?? '').toLowerCase();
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
      if (a1 === 'line' || a1 === 'pylon' || a1 === 'lines' || a1 === '') return goLine(ctx, args.includes('air'));
      return 'error: power go line [air]';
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
    'power reset (everything stands again, towns relit)',
  { feature: NAME, aliases: ['pylons', 'turbines'] },
);

registerTargetProvider((words, ctx) => {
  try {
    const w = words.join(' ').toLowerCase();
    if (!/pylon|power ?line|turbine|windmill|wind turbine/.test(w)) return null;
    const f = focusAbs(ctx);
    if (/turbine|windmill/.test(w) && sys) {
      const t = sys.nearestTurbine(6000);
      if (t) return { x: t.ax, z: t.az, name: 'wind turbine' };
    }
    const L = linesNear(f.x, f.z, 2)[0];
    return L ? { x: L.px, z: L.pz, name: 'power line' } : null;
  } catch {
    return null;
  }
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
  tryIt: 'night; power go line; wait 5; power break pylon nearest; power watch',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  return { ...sys.stats, townsDark: sys.townsDark() };
});
