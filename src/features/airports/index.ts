import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import type { AirportData, AirportKind } from '../../world/types';
import { KIND_LABEL } from '../../world/gen/airportSite';
import { AirportSystem, KIND_ICON, PLANE_LABEL, type AirportsApi } from './AirportSystem';
import { AIRPORTS } from './config';

/**
 * S02 · Airports everywhere. Wherever you are, an airport is a short drive or flight away: international hubs, regional
 * fields, desert air bases, military bases (+ altiports, island and branch strips in later slices), each with runway
 * lights, terminal / hangars / jet shelters and planes parked on every stand, boardable with F. Placement is pure
 * (gen.ts: `airportsNear` for P04's sky traffic), the runtime streams the nearest ones (AirportSystem.ts).
 * Public API: ctx.airports / ctx.features.airports (list, nearest, runwayFor, flyAt, resolve, data).
 */

declare module '../../game/features' {
  interface FeatureMap {
    airports: AirportsApi;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** S02: the airport registry (list / nearest / runwayFor / flyAt). Absent with ?no=airports. */
    airports?: AirportsApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A remote airport was built near the player (data ABSOLUTE): S09 bases, P05 helipads, P04 approaches. */
    'airports.loaded': { id: string; kind: AirportKind; data: AirportData };
    'airports.unloaded': { id: string };
  }
}

let sys: AirportSystem | null = null;
let ctxRef: GameContext | null = null;
const toast = (text: string) => ctxRef?.events.emit('toast', { text, ms: 2400 });

registerFeature({
  name: 'airports',
  ids: ['S02'],
  slot: 'postVehicle',
  create(ctx: GameContext) {
    sys = new AirportSystem(ctx);
    ctxRef = ctx;
    ctx.features.airports = sys;
    ctx.airports = sys;
    return sys;
  },
});

// ── Teleport → Airports: the car park, and "on the runway" (G02/G03 start there) ──
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const out: PlaceDef[] = [];
  for (const p of sys.places()) {
    const label = p.id === 'home' ? 'home airport' : KIND_LABEL[p.kind].toLowerCase();
    out.push({ id: `airport-${p.id}`, name: p.name, icon: KIND_ICON[p.kind], category: 'airport', feature: 'airports', ax: p.ax, az: p.az, ay: p.ay, yaw: p.yaw, ring: p.ring, blurb: `${label} · car park by the apron` });
    if (p.rwy) {
      out.push({
        id: `airport-${p.id}-rwy`, name: `${p.name} · runway`, icon: '🛫', category: 'airport', feature: 'airports', ax: p.rwy.ax, az: p.rwy.az, ay: p.rwy.ay, ring: p.ring,
        arrive: { agl: 0, speed: 0, heading: p.rwy.heading }, blurb: 'on the runway threshold, lined up',
      });
    }
  }
  return out;
}, { feature: 'airports' }));

// ── video maker ──
const km = (m: number) => `${(m / 1000).toFixed(1)} km`;
const compass = (deg: number) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];

registerAgentCommand('airports', (args) => {
  if (!sys) return 'error: airports feature off';
  const n = args.find((a) => /^\d+$/.test(a));
  const kinds = ['hub', 'regional', 'desert', 'altiport', 'island', 'branch', 'military'];
  const kind = args.find((a) => kinds.includes(a));
  const list = sys.list(n ? Math.max(5, parseInt(n, 10)) : 30).filter((a) => !kind || a.kind === kind);
  if (!list.length) return `no airports${kind ? ` (${kind})` : ''} within ${n ?? 30} km`;
  const jets = (r: string[]) => ['viper', 'hammerhead', 'wraith'].filter((j) => r.includes(j));
  return [
    `airports within ${n ?? 30} km (fly <type> at <id> = on its runway · airport go <id> = car park):`,
    ...list.map((a) => {
      const j = jets(a.ready);
      return `${a.id} · ${a.kind} · ${a.name} · ${km(a.distance)} ${compass(a.bearing)} (${Math.round(a.bearing)}°) · ${Math.round(a.elevation)} m · jets ready: ${j.length ? j.join(' ') : 'none yet'} · parked: ${a.ready.length}${a.loaded ? ' · loaded' : ''}`;
    }),
  ].join('\n');
}, 'airports [km] [kind] · airports around you: id, type, name, distance, bearing, jets ready (kinds: hub regional desert military altiport island branch)', { feature: 'airports' });

registerAgentCommand('airport', (args, _raw, ctx) => {
  if (!sys) return 'error: airports feature off';
  const sub = args[0] ?? 'info';
  if (sub === 'fly') {
    // airport fly <type> <ref…> [stand]
    const type = args[1] ?? 'bizjet';
    const rest = args.slice(2);
    return sys.flyAt(type, rest.filter((x) => x !== 'stand' && x !== 'runway').join(' ') || 'nearest', rest);
  }
  if (sub === 'go') {
    const site = sys.resolve(args.slice(1).join(' ') || 'nearest');
    if (!site) return 'error: no such airport (airports lists them)';
    const p = sys.places().find((q) => q.id === site.id);
    if (!p) return `error: ${site.name} isn't placed yet — try again in a second`;
    const heading = ((Math.PI - p.yaw) * 180) / Math.PI;
    return ctx.commands.exec(`teleport at ${p.ax.toFixed(1)} ${p.az.toFixed(1)} heading ${(((heading % 360) + 360) % 360).toFixed(0)}`) + ` · ${site.name} car park`;
  }
  if (sub === 'ignite' || sub === 'burn' || sub === 'finale') return sys.ignite();
  if (sub === 'takeoff' || sub === 'take-off' || sub === 'depart') {
    // airport takeoff [<id|nearest [kind]>] [type]: fade, lined up on the active runway (map card "Take off here")
    const types = Object.keys(PLANE_LABEL).concat(['fighter', 'striker', 'stealth', 'liner', 'jet']);
    const rest = args.slice(1);
    const type = rest.find((a) => types.includes(a));
    return sys.takeOff(rest.filter((a) => a !== type).join(' ') || 'nearest', type);
  }
  if (sub === 'board') {
    // board the nearest parked plane of a type at a loaded airport (the car drives there by teleport first)
    const type = args[1] ?? 'airliner';
    return sys.boardNearest(type);
  }
  const site = sys.resolve(args.slice(sub === 'info' ? 1 : 0).join(' ') || 'nearest');
  if (!site) return 'error: no such airport';
  const rw = sys.runwayFor(site.id);
  const d = sys.data(site.id);
  return `${site.id} · ${site.kind} · ${site.name} · elevation ${Math.round(site.elevation)} m · runways ${site.runways.map((r) => `${Math.round(r.length)}×${r.width} m hdg ${Math.round(r.headingDeg)}°`).join(', ')}${rw ? ` · active ${rw.designator}` : ''}${d ? ` · stands ${d.stands.map((s) => s.type).join(' ')}` : ' · not loaded'}`;
}, 'airport [info|go|fly|board|ignite|takeoff] … · airport go <id|nearest [kind]> (car park) · airport fly <type> <id|nearest [kind]> [stand] (runway or stand) · airport board <type> (nearest parked one) · airport ignite (the nearest loaded fuel farm blows; the fire walks down the parked planes) · airport takeoff [<id|nearest [kind]>] [type] (fade, lined up on the active runway into the wind in the take-off plane: the map card\'s "Take off here")', { feature: 'airports' });

registerGodItem({
  id: 'airports.takeoff', tab: 'world', section: 'Airports', label: 'Take off at the nearest airport', icon: '🛫', feature: 'airports', kind: 'button',
  onPress: () => {
    sys?.takeOff('nearest');
  },
  command: 'airport takeoff nearest',
});

registerGodItem({
  id: 'airports.takeoffType', tab: 'world', section: 'Airports', label: 'Take-off plane (map "Take off here")', icon: '✈️', feature: 'airports', kind: 'choice',
  options: Object.entries(PLANE_LABEL).map(([value, label]) => ({ value, label })),
  get: () => sys?.takeOffType ?? 'viper',
  set: (v) => {
    if (sys) sys.takeOffType = String(v);
  },
  command: 'airport takeoff nearest <type>',
});

registerGodItem({
  id: 'airports.ignite', tab: 'chaos', section: 'Airports', label: 'Fuel farm finale (nearest airport)', icon: '⛽', feature: 'airports', kind: 'button',
  onPress: () => {
    const r = sys?.ignite() ?? 'error: airports off';
    if (r.startsWith('error')) toast(r.slice(7));
  },
  command: 'airport ignite',
});

registerAgentState('airports', () => sys?.state() ?? null);

registerCodex({
  id: 'S02',
  title: 'Airports everywhere',
  pitch: 'Seven kinds of airport, every jet parked and fuelled.',
  category: 'Places',
  feature: 'airports',
  controls: {
    pc: 'Drive up to a parked plane and press F to board · Tab → Teleport → Airports (car park or "runway") · N map → click an airport pin → 🛫 Take off here (or F) · Tab → World → Airports picks the plane',
    pad: 'INTERACT next to a parked plane boards it · GOD → Teleport → Airports · MAP → A selects an airport pin → RB takes off there · GOD → World → Airports',
    phone: 'BOARD button next to a parked plane · ☰ GOD → Teleport → Airports · MAP → tap an airport pin → 🛫 Take off here',
  },
  tryIt: 'sunset; fly wraith at nearest hub',
});

void AIRPORTS;
