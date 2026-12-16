import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { playerPose } from '../../game/coreCommands';
import type { Highways } from '../../highway/Highways';
import { laneStart, laneWOf, lanesAt, K_BRIDGE, K_TUNNEL, type EdgeRoute } from '../../highway/net/route';

/**
 * R01 · Endless road network — the player-facing side: video-maker commands (`roads`, `drive road …`, `route …`),
 * the Codex entry, god-menu shortcuts and the junction cards ("🛣️ Pinecrest junction") while you drive.
 * The network itself is src/highway (pure generation in src/highway/net: lattice.ts highways, country.ts country
 * roads + T-links, spurs.ts site access roads, net.ts the dispatcher).
 */

const NAME = 'roads';
type Net = 'highway' | 'country' | 'spur';
const NET_ICON: Record<Net, string> = { highway: '🛣️', country: '🌾', spur: '🚧' };

let ctxRef: GameContext | null = null;
const hwOf = (ctx: GameContext): Highways | null => (ctx.highways as unknown as Highways | undefined) ?? null;

const km = (m: number) => `${(m / 1000).toFixed(1)} km`;
const deg = (yaw: number) => Math.round(((((Math.PI - yaw) * 180) / Math.PI) % 360 + 360) % 360);
const roadName = (r: EdgeRoute) => `${r.desc.a.name || r.desc.a.key} → ${r.desc.b.name || r.desc.b.key}`;
const structAt = (r: EdgeRoute, s: number) => {
  const k = r.kind[Math.max(0, Math.min(r.n, Math.round(s / r.ds)))];
  return k === K_BRIDGE ? 'bridge' : k === K_TUNNEL ? 'tunnel' : k === 3 ? 'gallery' : 'road';
};

/** The player's ABSOLUTE position + yaw. */
function me(ctx: GameContext): { ax: number; az: number; yaw: number } {
  const p = playerPose(ctx);
  return { ax: p.position.x + ctx.origin.offset.x, az: p.position.z + ctx.origin.offset.z, yaw: p.yaw };
}

/** Travel side along a route for a wanted yaw: +1 = along +s (lanes at +l), −1 = against. */
function sideFor(r: EdgeRoute, s: number, yaw: number): 1 | -1 {
  const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
  return r.tx[i] * Math.sin(yaw) + r.tz[i] * Math.cos(yaw) >= 0 ? 1 : -1;
}

// ───────────────────────────── commands ─────────────────────────────
function cmdRoads(args: string[], _raw: string, ctx: GameContext): string {
  const hw = hwOf(ctx);
  if (!hw) return 'error: no road network';
  const { ax, az, yaw } = me(ctx);
  const R = Math.max(1, parseFloat(args.find((a) => /^\d/.test(a)) ?? '9')) * 1000;
  const c = hw.routeCounts();
  const lines = [`roads near you (routed: ${c.highway} highway · ${c.country} country · ${c.spur} spur edges · ${c.km} km):`];
  for (const net of ['highway', 'country', 'spur'] as Net[]) {
    const h = hw.nearestRoad(ax, az, R, net);
    if (!h) {
      lines.push(`${NET_ICON[net]} ${net} · none routed within ${km(R)}`);
      continue;
    }
    const r = h.r;
    const side = sideFor(r, h.s, yaw);
    const next = side > 0 ? r.desc.b : r.desc.a;
    const toNext = side > 0 ? r.L - h.s : h.s;
    const i = Math.max(0, Math.min(r.n, Math.round(h.s / r.ds)));
    const head = deg(Math.atan2(r.tx[i] * side, r.tz[i] * side));
    lines.push(
      `${NET_ICON[net]} ${net} · ${roadName(r)} · ${km(h.d)} away · ${structAt(r, h.s)} · ${r.lanes} lane${r.lanes > 1 ? 's' : ''} each way · heading ${head}° your way · next: ${next.name || next.key} in ${km(toNext)}${r.style ? ` · style ${r.style}` : ''} · edge ${r.key}`,
    );
  }
  return lines.join('\n');
}

function cmdDrive(args: string[], _raw: string, ctx: GameContext): string {
  // `drive` / `car` without "road": the Agent's built-in (back in the car)
  if (args[0] !== 'road') {
    if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.mode === 'plane') ctx.planes.backToCar();
    else if (ctx.game.mode !== 'car') void ctx.control.become('car');
    return 'back in the car';
  }
  const hw = hwOf(ctx);
  if (!hw) return 'error: no road network';
  const rest = args.slice(1);
  const net: Net = rest.includes('country') ? 'country' : rest.includes('spur') ? 'spur' : 'highway';
  let speed = 25;
  const si = rest.indexOf('speed');
  if (si >= 0) {
    const v = parseFloat(rest[si + 1] ?? '');
    if (Number.isFinite(v)) speed = rest[si + 2] === 'kmh' || rest[si + 2] === 'km/h' ? v / 3.6 : v;
  }
  speed = Math.max(0, Math.min(140, speed));
  const pose = me(ctx);
  const compass: Record<string, number> = { north: 0, east: 90, south: 180, west: 270 };
  const cw = rest.find((a) => a in compass);
  const wantYaw = cw ? Math.PI - (compass[cw] * Math.PI) / 180 : pose.yaw;
  const h = hw.nearestRoad(pose.ax, pose.az, 9000, net);
  if (!h) return `error: no ${net} road routed within 9 km yet (they stream in around you — try again in a second, or "roads")`;
  const r = h.r;
  // clear of junction zones, T-junction trims and city exit tapers
  const lo = Math.min(r.L / 2, Math.max(r.forkA, r.trimA, r.exitA ? 300 : 0) + 60);
  const hi = Math.max(r.L / 2, r.L - Math.max(r.forkB, r.trimB, r.exitB ? 300 : 0) - 60);
  const s = Math.max(lo, Math.min(hi, h.s));
  const side = sideFor(r, s, wantYaw);
  const lanes = lanesAt(r, s);
  const laneIdx = Math.max(0.5, Math.min(lanes - 0.5, Math.round(lanes / 2) - 0.5));
  const l = side * (laneStart(r.cls) + laneIdx * laneWOf(r.cls));
  const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
  const o = ctx.origin.offset;
  const x = r.x[i] - r.tz[i] * l - o.x, z = r.z[i] + r.tx[i] * l - o.z;
  const y = hw.roadY(r, s, l) + 0.7;
  const yaw = Math.atan2(r.tx[i] * side, r.tz[i] * side);
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    try {
      hw.debugFlush(1200, x, z); // the deck + its colliders there, behind the fade
      const hd = blankHandoff();
      hd.position.set(x, y, z);
      hd.yaw = yaw;
      hd.grounded = true;
      hd.agl = 0;
      hd.velocity.set(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed);
      ctx.control.place(hd);
      ctx.fx.clearAll();
    } catch (err) {
      console.error('[roads] drive road failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const next = side > 0 ? r.desc.b : r.desc.a;
  return `driving the ${net} ${roadName(r)} · heading ${deg(yaw)}° · ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · next: ${next.name || next.key} in ${km(side > 0 ? r.L - s : s)}`;
}

function cmdRoute(args: string[], _raw: string, ctx: GameContext): string {
  const nav = ctx.nav as unknown as {
    entries?(): { id: string; name: string; ax: number; az: number }[];
    setPin?(ax: number, az: number): { id: string; name: string };
  } & GameContext['nav'];
  const q = args.join(' ').trim();
  if (!q) {
    const d = ctx.nav.destination;
    return d ? `directions to ${d.name}${ctx.nav.route ? ` · ${km(routeLen(ctx))}` : ''}` : 'no directions set (route <place> · route off)';
  }
  if (q === 'off' || q === 'clear' || q === 'cancel' || q === 'none') {
    ctx.nav.setDestination(null);
    return 'directions cleared';
  }
  const list = nav.entries?.() ?? [];
  let hit = list.find((p) => p.id === q) ?? list.find((p) => p.name.toLowerCase() === q) ?? list.find((p) => p.name.toLowerCase().includes(q));
  // "nearest airport [kind]" / "airport <id>": S02's resolver → its place id
  const ai = args.indexOf('airport');
  if (!hit && ai >= 0 && ctx.airports) {
    const site = ctx.airports.resolve(args.filter((_, k) => k !== ai).join(' ') || 'nearest');
    if (site) hit = list.find((p) => p.id === `airport-${site.id}`) ?? { id: '', name: site.name, ax: site.ax, az: site.az };
    if (hit && !hit.id && nav.setPin) hit = { ...hit, id: nav.setPin(hit.ax, hit.az).id };
  }
  if (!hit) {
    const t = ctx.commands.findTarget(args[0] === 'at' ? args.slice(1) : args);
    if (t && nav.setPin) {
      const pin = nav.setPin(t.x, t.z);
      hit = { id: pin.id, name: t.name || pin.name, ax: t.x, az: t.z };
    }
  }
  if (!hit) return `error: no place "${q}" (places lists them; route at <X> <Z> works too)`;
  ctx.nav.setDestination(hit.id);
  const { ax, az } = me(ctx);
  const len = routeLen(ctx);
  return `directions to ${hit.name} · straight ${km(Math.hypot(hit.ax - ax, hit.az - az))}${len > 0 ? ` · route ${km(len)} (it extends as the network generates ahead)` : ''} · follow the ribbon / turn card`;
}

function routeLen(ctx: GameContext): number {
  const r = ctx.nav.route;
  if (!r) return 0;
  let L = 0;
  for (let i = 1; i < r.length; i++) L += Math.hypot(r[i].x - r[i - 1].x, r[i].z - r[i - 1].z);
  return L;
}

registerAgentCommand('roads', cmdRoads, 'roads [km] · the nearest highway, country road and site spur: name, distance, bridge/tunnel, heading your way, next junction · how many edges are routed around you', { feature: NAME });
registerAgentCommand('drive', cmdDrive, 'drive road [highway|country|spur] [north|east|south|west] [speed N [kmh]] · put the car on the nearest road of that class (middle lane, facing your way or the compass word) at N m/s (default 25) · plain "drive" = back in the car', { feature: NAME, override: true });
registerAgentCommand('route', cmdRoute, 'route <place | id | at X Z> · set map directions (ribbon + turn card) to any place: airports, towns, wonders, biomes, coordinates · route off', { feature: NAME });

// ───────────────────────────── junction cards + state ─────────────────────────────
class RoadsSystem implements FeatureSystem {
  readonly name = NAME;
  private t = 0;
  private lastNode = '';
  private nearCache: { t: number; highway: number; country: number } = { t: -1, highway: -1, country: -1 };

  constructor(private ctx: GameContext) {}

  init(): void {
    /* the network streams itself (src/highway); nothing to build here */
  }

  update(): void {
    const ctx = this.ctx;
    this.t -= ctx.engine.realDt;
    if (this.t > 0 || ctx.game.state !== 'driving' || ctx.game.mode !== 'car') return;
    this.t = 0.5;
    const hw = hwOf(ctx);
    if (!hw) return;
    const { ax, az, yaw } = me(ctx);
    const h = hw.nearestRoad(ax, az, 25);
    if (!h || h.r.net !== 'highway') return;
    const r = h.r;
    const side = sideFor(r, h.s, yaw);
    const node = side > 0 ? r.desc.b : r.desc.a;
    const toNode = side > 0 ? r.L - h.s : h.s;
    // a card ~350 m before a highway junction: where it goes from here
    if (toNode > 400 || toNode < 150 || node.key === this.lastNode || node.kind !== 'lattice') return;
    this.lastNode = node.key;
    ctx.events.emit('toast', { text: `🛣️ ${node.name} junction ahead`, ms: 2200 });
  }

  state(): Record<string, unknown> {
    const ctx = this.ctx;
    const hw = hwOf(ctx);
    if (!hw) return { ready: false };
    const now = performance.now() / 1000;
    if (now - this.nearCache.t > 1) {
      const { ax, az } = me(ctx);
      this.nearCache.t = now;
      this.nearCache.highway = Math.round(hw.nearestRoad(ax, az, 9000, 'highway')?.d ?? -1);
      this.nearCache.country = Math.round(hw.nearestRoad(ax, az, 9000, 'country')?.d ?? -1);
    }
    return { routed: hw.routeCounts(), nearestHighwayM: this.nearCache.highway, nearestCountryM: this.nearCache.country };
  }
}

let sys: RoadsSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['R01'],
  slot: 'postVehicle',
  create(ctx: GameContext) {
    ctxRef = ctx;
    sys = new RoadsSystem(ctx);
    return sys;
  },
});

registerAgentState(NAME, () => sys?.state() ?? null);

const run = (cmd: string) => {
  const r = ctxRef?.commands.run(cmd);
  void r;
};

registerGodItem({
  id: 'roads.highway', tab: 'world', section: 'Roads', label: 'Drive the nearest highway (200 km/h)', icon: '🛣️', feature: NAME, kind: 'button',
  onPress: () => run('drive road highway speed 55'),
  command: 'drive road highway speed 55',
});
registerGodItem({
  id: 'roads.country', tab: 'world', section: 'Roads', label: 'Drive the nearest country road', icon: '🌾', feature: NAME, kind: 'button',
  onPress: () => run('drive road country speed 22'),
  command: 'drive road country speed 22',
});

registerCodex({
  id: 'R01',
  title: 'Endless road network',
  pitch: 'Every place has a road. Every road goes somewhere.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Drive as usual · N map → pick a place → Directions (ribbon + turn card) · Tab → World → Roads puts you on the nearest highway or country road',
    pad: 'Drive as usual · MAP → pick a place → Directions · GOD → World → Roads',
    phone: 'Drive as usual · MAP (top right) → tap a place → Directions · ☰ GOD → World → Roads',
  },
  tryIt: 'drive road highway west speed 56; wait 1; turbo on',
});
