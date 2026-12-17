import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { playerPose } from '../../game/coreCommands';
import type { Highways } from '../../highway/Highways';
import { getNode, megaBridgeFor } from '../../highway/net/lattice';
import { narrowsKnownNear } from '../../highway/net/narrows';
import { causewayRef, causewaysNear, type Causeway } from '../../highway/net/causeways';
import { getRoute, laneStart, laneWOf, lanesAt, K_BRIDGE, K_TUNNEL, type EdgeRoute } from '../../highway/net/route';
import { SITE_CELL, siteGateCellCompute, siteGatesKnownNear } from '../../highway/net/siteGates';
import { gatesInRect, spurOf, type SpurGate } from '../../highway/net/spurs';
import { sitesInRect, structureType } from '../structures/lattice';
import type { StructureSite } from '../structures/types';
import { earthHidden, flatHint, leaveFlatWorld } from '../../world/flat';
import { cmdRoadStyle, driveStyle } from './styles';
import { placeOn } from './place';
import { len2 } from '../../core/math';

/**
 * R01 · Endless road network — the player-facing side: video-maker commands (`roads`, `drive road …`, `route …`),
 * the Codex entry, god-menu shortcuts and the junction cards ("🛣️ Pinecrest junction") while you drive.
 * The network itself is src/highway (pure generation in src/highway/net: lattice.ts highways, country.ts country
 * roads + T-links, spurs.ts site access roads, narrows.ts the sky-high Narrows crossings, net.ts the dispatcher).
 * R01-b: the Halcyon Bridge (lattice.ts `megaBridgeFor`, the S08 hook) and the Narrows crossings are Teleport places,
 * `drive road bridge|halcyon` puts the car on one, `roads` lists them.
 * R01-c: every wonder (S01) / landmark (W05) gate has a spur ending at a viewpoint (siteGates.ts): `drive road vista`
 * puts the car on the nearest one, driving in with the wonder ahead.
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
  lines.push(skyLine(ax, az));
  lines.push(vistaLine(ax, az));
  lines.push(causewayLine(ax, az));
  return lines.join('\n');
}

/** ASK-T3 (O02): the island causeways known around you (the network worker evaluates island cells within 9 km). */
function causewayLine(ax: number, az: number): string {
  const parts = causewaysNear(ax, az, 30000)
    .slice(0, 3)
    .map((c) => `${c.name} · ${Math.round(c.gap)} m of water · ${km(len2(c.mx - ax, c.mz - az))} away (teleport causeway-${c.id})`);
  return `🏝️ causeways: ${parts.length ? `${parts.join(' · ')} (drive road causeway)` : 'none known yet (drive road causeway finds the nearest)'}`;
}

/** R01-c: the viewpoint spurs known around you (wonders / landmarks). */
function vistaLine(ax: number, az: number): string {
  const parts = siteGatesKnownNear(ax, az, 30000, true)
    .slice(0, 3)
    .map((g) => `${g.name} · ${km(len2(g.x - ax, g.z - az))}`);
  return `🔭 viewpoints: ${parts.length ? `${parts.join(' · ')} (drive road vista)` : 'none known yet (drive road vista finds the nearest wonder)'}`;
}

/** R01-b: the sky-high crossings: the Halcyon Bridge + the Narrows known around you. */
function skyLine(ax: number, az: number): string {
  const parts: string[] = [];
  const m = megaBridgeFor('halcyon');
  const A = m ? getNode(m.a) : null, B = m ? getNode(m.b) : null;
  if (m && A && B) {
    const d = Math.min(len2(A.x - ax, A.z - az), len2(B.x - ax, B.z - az));
    parts.push(`${m.name} · ${km(m.len)} over the Halcyon Sea, deck 55 m · nearest end ${km(d)} away (drive road halcyon · teleport bridge-halcyon)`);
  }
  for (const c of narrowsKnownNear(ax, az, 30000).slice(0, 3)) {
    parts.push(`${c.name} Bridge · ${Math.round(c.width)} m strait, cable-stayed ${Math.round(2 * c.mainHalf)} m main span · ${km(len2(c.cx - ax, c.cz - az))} away (teleport bridge-${c.id})`);
  }
  return `🌉 sky-high: ${parts.length ? parts.join(' · ') : 'none known yet'}`;
}

function cmdDrive(args: string[], _raw: string, ctx: GameContext): string {
  // R02: `drive style <neon|ice|crystal|candy|bone|chain|timber|voxel> [speed N]`
  if (args[0] === 'style') {
    const hwS = hwOf(ctx);
    if (!hwS) return 'error: no road network';
    return driveStyle(ctx, hwS, args.slice(1), speedArg(args.slice(1), 30), placeOn);
  }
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
  if (rest.includes('bridge') || rest.includes('halcyon') || rest.includes('narrows')) return driveSky(ctx, hw, rest, speed);
  if (rest.includes('vista') || rest.includes('viewpoint') || rest.includes('wonder')) return driveVista(ctx, hw, speed);
  if (rest.includes('causeway') || rest.includes('island')) return driveCauseway(ctx, hw, speed);
  const pose = me(ctx);
  const compass: Record<string, number> = { north: 0, east: 90, south: 180, west: 270 };
  const cw = rest.find((a) => a in compass);
  const wantYaw = cw ? Math.PI - (compass[cw] * Math.PI) / 180 : pose.yaw;
  const h = hw.nearestRoad(pose.ax, pose.az, 9000, net);
  if (!h) return `error: no ${net} road routed within 9 km yet (they stream in around you — try again in a second, or "roads")${flatHint(ctx)}`;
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
      leaveFlatWorld(ctx); // G07: from a flat world, Earth comes back first (at full cover)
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

/** `speed N [kmh]` in a word list (m/s, clamped 0..140), else def. */
function speedArg(rest: string[], def: number): number {
  let speed = def;
  const si = rest.indexOf('speed');
  if (si >= 0) {
    const v = parseFloat(rest[si + 1] ?? '');
    if (Number.isFinite(v)) speed = rest[si + 2] === 'kmh' || rest[si + 2] === 'km/h' ? v / 3.6 : v;
  }
  return Math.max(0, Math.min(140, speed));
}

/**
 * R01-b · `drive road bridge` (nearest sky-high crossing routed within 12 km, else the Halcyon Bridge), `drive road
 * narrows` (Narrows only), `drive road halcyon`: the car on the ramp ~600 m before the main span / 1.2 km onto the
 * mega-bridge, facing across. The route is computed behind the fade when it is not streamed yet.
 */
function driveSky(ctx: GameContext, hw: Highways, rest: string[], speed: number): string {
  const { ax, az } = me(ctx);
  let pick: EdgeRoute | null = null;
  if (!rest.includes('halcyon')) {
    let bd = 12000;
    for (const r of hw.trafficRoutes()) {
      if (!r.desc.ref.sky) continue;
      const sk = r.desc.ref.sky;
      const d = len2(sk.x - ax, sk.z - az);
      if (d < bd) {
        bd = d;
        pick = r;
      }
    }
    if (!pick && rest.includes('narrows')) return `error: no Narrows crossing streamed within 12 km (they sit on W01 straits: "sea straits" lists the narrows near you; "teleport bridge-<id>" from "roads")${flatHint(ctx)}`;
  }
  const m = pick ? null : megaBridgeFor('halcyon');
  if (!pick && !m) return 'error: no sky-high bridge in this world';
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    try {
      if (pick) {
        const r = pick;
        const s = r.pylons.length ? Math.max(r.trimA + 60, r.pylons[0] - 600) : r.L * 0.3;
        placeOn(ctx, hw, r, s, 1, speed);
        return;
      }
      const r = getRoute(m!.key);
      if (!r) return;
      // start from the end nearer the city, 1.2 km onto the deck, facing the far shore
      const A = r.desc.a, B = r.desc.b;
      const fromA = len2(A.x, A.z) <= len2(B.x, B.z);
      const s = fromA ? Math.min(r.L / 2, 1200) : Math.max(r.L / 2, r.L - 1200);
      placeOn(ctx, hw, r, s, fromA ? 1 : -1, speed);
    } catch (err) {
      console.error('[roads] drive road bridge failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const name = pick ? `${pick.desc.ref.sky!.name} Bridge` : m!.name;
  return `driving onto ${name} · ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · deck 55 m over the water${pick ? ' · cable-stayed main span ahead' : ` · ${km(m!.len)} of bridge ahead`}`;
}

/**
 * R01-c · wonder / landmark sites whose type declares a gate within 30 km of the player, nearest gate first (the
 * S01 / W05 lattice is memoized: the wonders feature lists ±30 km anyway, so this is cheap).
 */
function vistaSites(ax: number, az: number): StructureSite[] {
  const R = 30000;
  const out: StructureSite[] = [];
  for (const s of sitesInRect(ax - R, az - R, ax + R, az + R)) {
    const t = structureType(s.type);
    if (s.gate && t?.gate && (t.family === 'wonder' || t.family === 'landmark')) out.push(s);
  }
  out.sort((a, b) => len2(a.gate!.ax - ax, a.gate!.az - az) - len2(b.gate!.ax - ax, b.gate!.az - az));
  return out;
}

/** The spur gate of a site (its gate cell computed here once: pure, the same list the network worker primes). */
function vistaGateOf(s: StructureSite): SpurGate | null {
  const g = s.gate;
  if (!g) return null;
  const key = `g:site.${s.key.replace(/[>,]/g, '_')}`;
  return siteGateCellCompute(Math.floor(g.ax / SITE_CELL), Math.floor(g.az / SITE_CELL)).find((q) => q.key === key) ?? null;
}

/**
 * R01-c · `drive road vista`: the car on the access road of the nearest wonder / landmark, ~480 m before its viewpoint
 * turning circle, driving in (the wonder fills the windscreen). Gate, spur and route are computed behind the fade.
 */
function driveVista(ctx: GameContext, hw: Highways, speed: number): string {
  const { ax, az } = me(ctx);
  const sites = vistaSites(ax, az).slice(0, 5);
  if (!sites.length) return 'error: no wonder or landmark within 30 km ("wonders" lists them; teleport to one first)';
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    try {
      for (const site of sites) {
        const g = vistaGateOf(site);
        if (!g) continue;
        gatesInRect(g.x - 1, g.z - 1, g.x + 1, g.z + 1, true); // spurs.ts remembers the gate (its node resolves)
        const e = spurOf(g);
        const r = e ? getRoute(e.key) : null;
        if (!e || !r) continue;
        hw.ensureRoute(e.key, e.a, e.b);
        const s = Math.max(Math.min(30, r.L / 2), Math.min(r.L - r.trimB - 40, 480));
        placeOn(ctx, hw, r, s, -1, speed);
        ctx.events.emit('toast', { text: `🔭 ${g.name} · viewpoint ahead`, ms: 2600 });
        return;
      }
      ctx.events.emit('toast', { text: `🔭 no road reaches a wonder viewpoint near you`, ms: 2600 });
    } catch (err) {
      console.error('[roads] drive road vista failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const first = sites[0];
  return `driving to the viewpoint of ${first.name} (or the next wonder whose gate has a road) · gate ${km(len2(first.gate!.ax - ax, first.gate!.az - az))} from you · ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · the road ends at a turning circle facing it`;
}

/**
 * ASK-T3 (O02) · `drive road causeway`: the car at the mainland end of the nearest island causeway, driving onto it
 * (low trestle, humpback arch in the middle, the island ahead). Unknown island cells within 30 km are evaluated
 * behind the fade (pure, memoized); the route is computed there too.
 */
function driveCauseway(ctx: GameContext, hw: Highways, speed: number): string {
  const { ax, az } = me(ctx);
  let list = causewaysNear(ax, az, 30000);
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.mode === 'plane') ctx.planes.backToCar();
  else if (ctx.game.mode !== 'car') void ctx.control.become('car');
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    try {
      if (!list.length) list = causewaysNear(ax, az, 30000, true);
      for (const c of list.slice(0, 4)) {
        const e = causewayRef(c);
        const r = getRoute(e.key);
        if (!r) continue;
        hw.ensureRoute(e.key, e.a, e.b);
        placeOn(ctx, hw, r, Math.max(r.L / 2, r.L - 50), -1, speed);
        ctx.events.emit('toast', { text: `🏝️ ${c.name} · ${c.island} ahead`, ms: 2800 });
        return;
      }
      ctx.events.emit('toast', { text: '🏝️ no island causeway within 30 km (islands near a coast get one 30 % of the time)', ms: 3000 });
    } catch (err) {
      console.error('[roads] drive road causeway failed', err);
    }
  };
  ctx.ui.fade(go);
  window.setTimeout(go, 1500);
  const c = list[0];
  return c
    ? `driving onto ${c.name} · ${Math.round(c.gap)} m of water to ${c.island} (${c.type}) · ${km(len2(c.mx - ax, c.mz - az))} from you · ${Math.round(speed)} m/s (${Math.round(speed * 3.6)} km/h) · low trestle with a humpback arch in the middle`
    : `looking for the nearest island causeway within 30 km (behind the fade) · ${Math.round(speed)} m/s`;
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
  return `directions to ${hit.name} · straight ${km(len2(hit.ax - ax, hit.az - az))}${len > 0 ? ` · route ${km(len)} (it extends as the network generates ahead)` : ''} · follow the ribbon / turn card`;
}

function routeLen(ctx: GameContext): number {
  const r = ctx.nav.route;
  if (!r) return 0;
  let L = 0;
  for (let i = 1; i < r.length; i++) L += len2(r[i].x - r[i - 1].x, r[i].z - r[i - 1].z);
  return L;
}

registerAgentCommand('roads', cmdRoads, 'roads [km] · the nearest highway, country road and site spur: name, distance, bridge/tunnel, heading your way, next junction · how many edges are routed around you', { feature: NAME });
registerAgentCommand('drive', cmdDrive, 'drive road [highway|country|spur|bridge|narrows|halcyon|vista|causeway] [north|east|south|west] [speed N [kmh]] · put the car on the nearest road of that class (middle lane, facing your way or the compass word) at N m/s (default 25); bridge = the nearest sky-high crossing (Narrows within 12 km, else the 16 km Halcyon Bridge), halcyon = onto the Halcyon Bridge, vista = the access road of the nearest wonder / landmark, ~480 m before its viewpoint, driving in · causeway = the mainland end of the nearest island causeway (30 km), driving onto it · drive style <neon|ice|crystal|candy|bone|chain|timber|voxel> [bridge] [speed N [kmh]] = onto the nearest road of that biome style (bridge = 140 m before the longest bridge of a road of that style, driving toward it: crystal-arch / bone-arch / chain / ice / timber bridges) (R02; within 8 km straight on behind a fade, else the nearest biome of that style is found, a road there routed and you are teleported onto it, arriving in a lane at speed) · plain "drive" = back in the car', { feature: NAME, override: true });
registerAgentCommand('roadstyle', (_a, _r, ctx) => {
  const hw = hwOf(ctx);
  return hw ? cmdRoadStyle(ctx, hw) : 'error: no road network';
}, 'roadstyle · R02 biome road styles: the style of the road under the car (+ tyre surface; neon: its colour district + pulse speed), the styles routed around you with distance / bearing, and the nearest biome of every other style (ice / crystal / candy / bone / chain / timber / voxel / neon: drive style <id>)', { feature: NAME, aliases: ['roadstyles'] });
registerAgentCommand('route', cmdRoute, 'route <place | id | at X Z> · set map directions (ribbon + turn card) to any place: airports, towns, wonders, biomes, coordinates · route off', { feature: NAME });

// ───────────────────────────── junction cards + state ─────────────────────────────
class RoadsSystem implements FeatureSystem {
  readonly name = NAME;
  private t = 0;
  private lastNode = '';
  /** R01-c: the vista spur whose arrival card was shown (re-armed once you drive 400 m back up the road) */
  private lastVista = '';
  /** ASK-T3: the causeway whose entry card was shown */
  private lastCauseway = '';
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
    if (earthHidden(ctx)) return; // G07 flat worlds: no roads, no cards
    const hw = hwOf(ctx);
    if (!hw) return;
    const { ax, az, yaw } = me(ctx);
    const h = hw.nearestRoad(ax, az, 25);
    // R01-c: rolling into a wonder viewpoint's turning circle → its name card, once per visit
    if (h?.r.desc.ref.vista) {
      const cw = h.r.desc.ref.causeway;
      // ASK-T3: rolling onto a causeway from the mainland → its card (once per visit)
      if (cw && h.s > h.r.L - 90 && this.lastCauseway !== h.r.key && sideFor(h.r, h.s, yaw) < 0) {
        this.lastCauseway = h.r.key;
        ctx.events.emit('toast', { text: `🏝️ ${cw.name} · ${Math.round(cw.gap)} m over the water to ${cw.island}`, ms: 3000 });
      } else if (cw && h.s < h.r.L - 400 && h.s > 300) this.lastCauseway = '';
      if (h.s < 40 && this.lastVista !== h.r.key) {
        this.lastVista = h.r.key;
        ctx.events.emit('toast', { text: cw ? `🏝️ Welcome to ${cw.island}` : `🔭 Viewpoint · ${h.r.desc.a.name}`, ms: 3200 });
      } else if (h.s > 400 && this.lastVista === h.r.key) this.lastVista = '';
      return;
    }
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
  ids: ['R01', 'R02'],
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

registerGodItem({
  id: 'roads.vista', tab: 'world', section: 'Roads', label: 'Drive to the nearest wonder viewpoint', icon: '🔭', feature: NAME, kind: 'button',
  onPress: () => run('drive road vista speed 22'),
  command: 'drive road vista speed 22',
});

registerGodItem({
  id: 'roads.neon', tab: 'world', section: 'Roads', label: 'Neon run: a light-trail road in the neon realm (250 km/h)', icon: '🌃', feature: NAME, kind: 'button',
  onPress: () => run('drive style neon speed 70'),
  command: 'drive style neon speed 70',
});
const STYLE_OPTS = [
  { value: 'ice', label: '🧊 Ice road (arctic)' },
  { value: 'crystal', label: '💎 Crystal road (crystal fields)' },
  { value: 'candy', label: '🍭 Candy-stripe road (candy land)' },
  { value: 'bone', label: '🦴 Bone road (bone wastes)' },
  { value: 'chain', label: '⛓️ Plank & chain road (floating isles)' },
  { value: 'timber', label: '🪵 Timber road (titan forest)' },
  { value: 'voxel', label: '🟦 Pixel slab road (voxel lands)' },
  { value: 'neon', label: '🌃 Neon light-trail road' },
];
let styleChoice = 'candy';
registerGodItem({
  id: 'roads.style', tab: 'world', section: 'Roads', label: 'Drive a biome road style', icon: '🎨', feature: NAME, kind: 'choice',
  options: STYLE_OPTS,
  get: () => styleChoice,
  set: (v) => {
    styleChoice = String(v);
    run(`drive style ${styleChoice} speed 32`);
  },
  command: 'drive style candy speed 32',
});
registerGodItem({
  id: 'roads.crystalBridge', tab: 'world', section: 'Roads', label: 'Crystal-arch bridge (blow it up: it shatters)', icon: '💎', feature: NAME, kind: 'button',
  onPress: () => run('drive style crystal bridge speed 18'),
  command: 'drive style crystal bridge speed 18',
});
registerGodItem({
  id: 'roads.chainBridge', tab: 'world', section: 'Roads', label: 'Chain bridge between the floating isles', icon: '⛓️', feature: NAME, kind: 'button',
  onPress: () => run('drive style chain bridge speed 16'),
  command: 'drive style chain bridge speed 16',
});
registerGodItem({
  id: 'roads.halcyon', tab: 'world', section: 'Roads', label: 'Drive onto the Halcyon Bridge (16 km over the sea)', icon: '🌉', feature: NAME, kind: 'button',
  onPress: () => run('drive road halcyon speed 35'),
  command: 'drive road halcyon speed 35',
});
registerGodItem({
  id: 'roads.causeway', tab: 'world', section: 'Roads', label: 'Drive the causeway to the nearest island', icon: '🏝️', feature: NAME, kind: 'button',
  onPress: () => run('drive road causeway speed 30'),
  command: 'drive road causeway speed 30',
});
registerGodItem({
  id: 'roads.bridge', tab: 'world', section: 'Roads', label: 'Drive the nearest sky-high bridge', icon: '🌉', feature: NAME, kind: 'button',
  onPress: () => run('drive road bridge speed 30'),
  command: 'drive road bridge speed 30',
});

// R01-b · Teleport: the Halcyon Bridge (its city-side junction, facing the sea) + the Narrows crossings known nearby
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  const out: PlaceDef[] = [];
  try {
    const m = megaBridgeFor('halcyon');
    const A = m ? getNode(m.a) : null, B = m ? getNode(m.b) : null;
    if (m && A && B) {
      const near = len2(A.x, A.z) <= len2(B.x, B.z) ? A : B, far = near === A ? B : A;
      out.push({
        id: 'bridge-halcyon', name: `${m.name} (${near.name} end)`, icon: '🌉', category: 'road', feature: NAME, ax: near.x, az: near.z,
        yaw: Math.atan2(far.x - near.x, far.z - near.z), blurb: `${km(m.len)} of six-lane highway 55 m over the Halcyon Sea to ${far.name}`,
      });
    }
    const o = ctx.origin.offset;
    const p = playerPose(ctx);
    for (const c of narrowsKnownNear(p.position.x + o.x, p.position.z + o.z, 40000).slice(0, 4)) {
      out.push({
        id: `bridge-${c.id}`, name: `${c.name} Bridge`, icon: '🌉', category: 'road', feature: NAME, ax: c.ax, az: c.az, yaw: Math.atan2(c.dx, c.dz),
        blurb: `sky-high crossing of a ${Math.round(c.width)} m strait: deck 55 m up, cable-stayed ${Math.round(2 * c.mainHalf)} m main span`,
      });
    }
    // ASK-T3 (O02): the island causeways known nearby (mainland end, facing the island)
    for (const c of causewaysNear(p.position.x + o.x, p.position.z + o.z, 40000).slice(0, 4)) out.push(causewayPlace(c));
  } catch {
    /* network not ready */
  }
  return out;
}, { feature: NAME }));

registerCodex({
  id: 'R02',
  title: 'Biome road styles',
  pitch: 'Ice, crystal, candy, neon, bone and chain-bridge roads: every road takes the look of the land it crosses. Crystal fields cross gorges on arches of glowing crystal blocks: blow one up and a glowing fracture net spreads through it before the arch bursts into glittering shards. Bone bridges stand on arched spines, ice bridges drip icicles, and between the floating isles plank decks hang from chains and sway in the wind: shoot both chains and the span drops. Arctic roads are translucent blue ice between snowbanks and orange snow poles, and your tyres slide like on snow. Crystal roads are pink and cyan glass with glowing seams, lined with crystal shards. Candy land has red-and-white stripes, candy-cane rails and lollipop lamps. Bone roads run between giant ribs. The floating isles have plank roads with chain rails. In the voxel lands the road is a smooth grey-blue slab with white pixel dashes and cream cube posts, carving ramps through the block hills. In the neon realm the road turns to black glass, and pulses of light race along every lane at 60 m/s beside you at turbo speed.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Drive as usual · Shift turbo to race the neon pulses · Tab → World → Roads → "Drive a biome road style" / "Neon run" · roadstyle tells you what you drive on',
    pad: 'Drive as usual · A turbo · GOD → World → Roads → Drive a biome road style / Neon run',
    phone: 'Drive as usual · TURBO · ☰ GOD → World → Roads → Drive a biome road style / Neon run',
  },
  tryIt: 'night; drive style neon speed 70; wait 3; turbo on',
});

registerCodex({
  id: 'R01b',
  title: 'Sky-high bridges',
  pitch: 'Two kinds of bridge carry you 55 m over the sea. The Halcyon Bridge runs 16 km of six-lane highway straight across the home sea. Every Narrows strait has a cable-stayed crossing with A-frame pylons and a blinking beacon on each crown. The tall ramps make perfect launch humps, and the drop into the water is long.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Drive as usual · Tab → World → Roads → "Drive onto the Halcyon Bridge" / "Drive the nearest sky-high bridge" · Teleport → bridge-halcyon',
    pad: 'Drive as usual · GOD → World → Roads → Halcyon Bridge / nearest sky-high bridge',
    phone: 'Drive as usual · ☰ GOD → World → Roads → Halcyon Bridge / nearest sky-high bridge',
  },
  tryIt: 'drive road halcyon speed 40; wait 1; turbo on',
});

function causewayPlace(c: Causeway): PlaceDef {
  return {
    id: `causeway-${c.id}`, name: c.name, icon: '🏝️', category: 'road', feature: NAME, ax: c.mx, az: c.mz, yaw: Math.atan2(-c.dx, -c.dz),
    blurb: `${Math.round(c.gap)} m of low trestle over the sea to ${c.island} (${c.type}), a humpback arch in the middle`,
  };
}

registerCodex({
  id: 'R01d',
  title: 'Island causeways',
  pitch: 'Some islands close to the coast are joined to the mainland by a causeway: a low trestle road just above the waves, with a humpback arch in the middle for boats to pass under. Crest the arch at turbo speed with the island filling the windscreen. The road ends in a turning circle on the island facing its peak, cliff or lagoon. Blow up the trestle and the island is cut off again.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Drive as usual · Tab → World → Roads → "Drive the causeway to the nearest island" · Teleport → causeway-<island> · roads lists them',
    pad: 'Drive as usual · GOD → World → Roads → Drive the causeway to the nearest island',
    phone: 'Drive as usual · ☰ GOD → World → Roads → Drive the causeway to the nearest island',
  },
  tryIt: 'day; drive road causeway speed 34; wait 2; turbo on',
});

registerCodex({
  id: 'R01c',
  title: 'Roads to the wonders',
  pitch: 'Every wonder has its own road. Brown signs at the junction point the way, and the road ends at a viewpoint: a turning circle with a stone parapet, telescopes and a bench, facing the wonder. The last kilometre aims straight at it.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Drive as usual · Tab → World → Roads → "Drive to the nearest wonder viewpoint" · N map → a wonder → Directions',
    pad: 'Drive as usual · GOD → World → Roads → nearest wonder viewpoint · MAP → a wonder → Directions',
    phone: 'Drive as usual · ☰ GOD → World → Roads → nearest wonder viewpoint · MAP → a wonder → Directions',
  },
  tryIt: 'day; drive road vista speed 24',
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
