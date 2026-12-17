/**
 * O02 · Islands everywhere — the feature side. The islands themselves are terrain (src/terrain/gen/islands.ts, read by
 * height.ts' sea branch: colliders, shading, scatter, the horizon ring, the ocean's shallows all see them); this
 * feature plugs them into the god menu and the video maker:
 *  - `islands [n] [type]` lists the nearest (key, name, type, distance, bearing, size);
 *  - `island [key | name | type | nearest] [go | air | info | land [plane]]` (go = the arrival pose: black-sand beach
 *    under a volcano, a resort's runway threshold, the end of a sandbar, a cliff top, an islet beach; land = a plane on
 *    final approach to the sandbar / the resort strip, gear down, idle: `gear` raises it for the belly slide);
 *  - Teleport → Islands: a place per island within 30 km (`island.<key>`), so every island is a `fly … target`;
 *  - targets `island [type|name]`, `sandbar`, `archipelago` (a volcano aims into its crater);
 *  - Codex O02, gca.json().features.islands.
 * E01 (T4) wraps the volcanic islands through `ctx.terrain.islandsInRect` (erupt island → a flank into the sea).
 */
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { homeVolcano, ISLAND_ICONS, ISLAND_TYPES, islandByKey, islandHarbourSite, islandsInRect, islandsNear, QUAY_IN, type Island, type IslandType } from '../../terrain/gen/islands';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { RUNWAYS, SITE_SIZE, headingOfYaw } from '../../world/gen/airportSite';
import { registerAirportSource, type AirportSite } from '../airports/gen';
import '../../terrain/api';
import '../../world/env/api';
import { VolcanoPlumes } from './Plumes';
import { IslandStructures } from './Structures';

const NAME = 'islands';
/** Places / targets reach (m). */
const REACH = 30000;

// ─────────────────────────────── helpers ───────────────────────────────

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
/** Heading in degrees (0 = north = −Z, 90 = east) of a direction. */
const headingOf = (dx: number, dz: number) => Math.round(((((Math.atan2(dx, -dz) * 180) / Math.PI) % 360) + 360) % 360);

function playerAbs(ctx: GameContext): { x: number; z: number; y: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z, y: p.y };
}

const INFO = newInfo();
const ground = (x: number, z: number) => sampleTerrain(x, z, INFO);

function sizeText(I: Island): string {
  switch (I.type) {
    case 'volcanic':
      return `cone ${km(I.R * 2)} across, crater rim ${Math.round(I.rimY)} m`;
    case 'sandbar':
      return `${km(I.R * 2)} long, ${Math.round(I.width * 2)} m wide, 1.5 m high`;
    case 'cliff':
      return `cliffs ${Math.round(I.top)} m high${I.harbour ? ', ferry quay at the foot' : ''}`;
    case 'resort':
      return `${km(I.R * I.elong * 2)} long, airstrip ${km(I.runHalf * 2)}, ferry quay`;
    default:
      return `${(I.islets?.length ?? 0) / 4} islets over ${km(I.R * 2)}`;
  }
}

/** Parse a type word ('volcano', 'sandbars', 'resorts'…). */
function typeWord(w: string): IslandType | null {
  const s = w.toLowerCase().replace(/s$/, '');
  if (s === 'volcano' || s === 'volcanic' || s === 'volcanoe' || s === 'cone') return 'volcanic';
  if (s === 'sandbar' || s === 'bar' || s === 'shoal' || s === 'sand') return 'sandbar';
  if (s === 'cliff' || s === 'rock' || s === 'stack' || s === 'plateau' || s === 'lighthouse') return 'cliff';
  if (s === 'resort' || s === 'hotel' || s === 'runway' || s === 'key') return 'resort';
  if (s === 'archipelago' || s === 'islet' || s === 'atoll' || s === 'palm') return 'archipelago';
  return (ISLAND_TYPES as readonly string[]).includes(s) ? (s as IslandType) : null;
}

/** Search radii (m): near first (cells are memoized; a 120 km square is ~3,600 new cells the first time). */
const RADII = [25000, 60000, 120000];

/** Resolve "nearest", a key ('3_-7'), a type word or a name phrase around the player. */
function pick(ctx: GameContext, words: readonly string[]): Island | null {
  const p = playerAbs(ctx);
  const q = words.join(' ').trim().toLowerCase();
  const byKey = q ? islandByKey(q.replace(/^island\./, '')) : null;
  if (byKey) return byKey;
  const any = !q || q === 'nearest' || q === 'near' || q === 'any';
  const t = any ? null : typeWord(words[0] ?? '');
  for (const r of RADII) {
    const list = islandsNear(p.x, p.z, r, 400);
    const hit = any
      ? list[0]
      : t
        ? list.find((e) => e.island.type === t)
        : (list.find((e) => e.island.name.toLowerCase() === q) ?? list.find((e) => e.island.name.toLowerCase().includes(q)));
    if (hit) return hit.island;
    if (!any && !t && r >= 60000) break; // names: the 60 km around you
  }
  return null;
}

// ─────────────────────────────── arrival poses ───────────────────────────────

interface Pose {
  x: number;
  z: number;
  /** facing (unit, x / z) */
  fx: number;
  fz: number;
  what: string;
}
const poses = new Map<string, Pose>();

/** March from (x, z) along (dx, dz) until the ground is below `level`; the last point above it (back `back` m). */
function marchToShore(x: number, z: number, dx: number, dz: number, level: number, back: number, maxSteps = 120): { x: number; z: number } {
  let px = x;
  let pz = z;
  for (let k = 0; k < maxSteps; k++) {
    const nx = px + dx * 10;
    const nz = pz + dz * 10;
    if (ground(nx, nz) < level) break;
    px = nx;
    pz = nz;
  }
  return { x: px - dx * back, z: pz - dz * back };
}

/** Where `island go` / the place puts you (ABSOLUTE), cached per island. */
function poseOf(I: Island): Pose {
  const hit = poses.get(I.key);
  if (hit) return hit;
  let pose: Pose;
  // direction from the island toward the city (the side you sail in from)
  let tx = -I.ax;
  let tz = -I.az;
  const tl = Math.sqrt(tx * tx + tz * tz) || 1;
  tx /= tl;
  tz /= tl;
  switch (I.type) {
    case 'resort': {
      const r = I.runway!;
      const dx = r.ax1 - r.ax0;
      const dz = r.az1 - r.az0;
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      pose = { x: r.ax0 + (dx / L) * 40, z: r.az0 + (dz / L) * 40, fx: dx / L, fz: dz / L, what: 'on the runway threshold' };
      break;
    }
    case 'sandbar': {
      const u = -0.82 * I.R;
      const f = u / I.R;
      const v = I.bend * I.R * (f * f - 0.33);
      pose = { x: I.ax + u * I.cr - v * I.sr, z: I.az + u * I.sr + v * I.cr, fx: I.cr, fz: I.sr, what: 'at the end of the bar, looking along it' };
      break;
    }
    case 'cliff': {
      // on the plateau near the far edge, looking out to sea (away from the city)
      const s = marchToShore(I.ax, I.az, -tx, -tz, I.top * 0.7, 70, 120);
      pose = { x: s.x, z: s.z, fx: -tx, fz: -tz, what: 'on the cliff top, facing the open sea' };
      break;
    }
    case 'volcanic': {
      // the black-sand beach on the city side, looking up at the cone
      const s = marchToShore(I.ax + tx * I.R * 0.7, I.az + tz * I.R * 0.7, tx, tz, 1.6, 22, 160);
      pose = { x: s.x, z: s.z, fx: -tx, fz: -tz, what: 'on the black-sand beach under the cone' };
      break;
    }
    default: {
      // the biggest islet's beach, looking across the channel at the others
      const L = I.islets!;
      let ox = I.ax - L[0];
      let oz = I.az - L[1];
      const ol = Math.sqrt(ox * ox + oz * oz);
      if (ol < 30) {
        ox = I.cr;
        oz = I.sr;
      } else {
        ox /= ol;
        oz /= ol;
      }
      const s = marchToShore(L[0], L[1], ox, oz, 1.4, 12, 60);
      pose = { x: s.x, z: s.z, fx: ox, fz: oz, what: 'on an islet beach, looking across the channel' };
    }
  }
  if (poses.size > 400) poses.clear();
  poses.set(I.key, pose);
  return pose;
}

function placeOf(I: Island): PlaceDef {
  const P = poseOf(I);
  return {
    id: `island.${I.key}`,
    name: I.name,
    icon: ISLAND_ICONS[I.type],
    category: 'island',
    feature: NAME,
    ax: P.x,
    az: P.z,
    yaw: Math.atan2(P.fx, P.fz),
    ring: I.ring,
    blurb: `${I.type} island · ${sizeText(I)} · ${P.what}`,
    arrive: { heading: headingOf(P.fx, P.fz) },
  };
}

// ─────────────────────────────── feature ───────────────────────────────

class IslandsFeature implements FeatureSystem {
  readonly name = NAME;
  /** Steam plumes over the nearest volcanic islands (one draw). */
  plumes: VolcanoPlumes | null = null;
  /** Cliff lighthouses (D03 topple) + resort hotels / pools / marina / runway (src/features/islands/Structures.ts). */
  structures: IslandStructures | null = null;
  constructor(readonly ctx: GameContext) {}
  init(): void {
    this.plumes = new VolcanoPlumes(this.ctx);
    this.structures = new IslandStructures(this.ctx);
  }
  update(dt: number): void {
    const S = this.structures;
    if (S) {
      // the camera is the streaming focus (no per-frame allocation; structures are what you see)
      const c = this.ctx.engine.camera.position;
      const o = this.ctx.origin.offset;
      S.update(dt, c.x + o.x, c.z + o.z);
    }
    const P = this.plumes;
    if (!P) return;
    if (this.ctx.env?.worldProfile?.profile === 'flat') {
      P.mesh.visible = false; // G07 flat worlds: no sea, no islands
      return;
    }
    P.update(dt);
  }
  dispose(): void {
    poses.clear();
    this.plumes?.dispose();
    this.plumes = null;
    this.structures?.dispose();
    this.structures = null;
  }
}

let feature: IslandsFeature | null = null;
registerFeature({ name: NAME, ids: ['O02'], slot: 'postVehicle', create: (ctx) => (feature = new IslandsFeature(ctx)) });

// ─────────────────────────────── S02 · resort island airstrips (O02-b) ───────────────────────────────

/**
 * Every resort island is an S02 'island' airport: islands.ts levels the pad (2 × 0.44 km, runway on the long axis,
 * apron + terminal on the side away from the hotels) and S02 builds the airstrip, stands and planes there. Main-thread
 * source (like B16's branch strips): the island lattice is memoized, a site record is built once per island.
 */
const SITES = new Map<string, AirportSite>();
const ISL_TMP: Island[] = [];
function islandAirport(I: Island): AirportSite | null {
  const P = I.pad;
  if (!P) return null;
  const key = `${I.key}:${I.seed}`;
  let site = SITES.get(key);
  if (site) return site;
  const size = SITE_SIZE.island;
  const th = P.yaw - Math.PI / 2;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  site = {
    id: `isl.${I.key}`, kind: 'island', name: `${I.name} Airstrip`, ax: P.ax, az: P.az, yaw: P.yaw, elevation: P.elevation,
    hl: size.hl, hw: size.hw, ring: I.ring, seed: I.seed,
    runways: RUNWAYS.island.map((r) => ({ ax: P.ax + (r.x ?? 0) * c + r.z * sn, az: P.az - (r.x ?? 0) * sn + r.z * c, headingDeg: headingOfYaw(P.yaw), length: r.len, width: r.w })),
    reach: len2(size.hl, size.hw) + 10, blend: 0,
  };
  if (SITES.size > 400) SITES.clear();
  SITES.set(key, site);
  return site;
}
registerAirportSource((minX, minZ, maxX, maxZ, out) => {
  if (!CONFIG.terrain.islands.on) return;
  const R = 200; // the pad centre sits 110 m off the island centre
  ISL_TMP.length = 0;
  for (const I of islandsInRect(minX - R, minZ - R, maxX + R, maxZ + R, CONFIG.game.seed, ISL_TMP)) {
    const P = I.pad;
    if (!P || P.ax < minX || P.ax > maxX || P.az < minZ || P.az > maxZ) continue;
    const s = islandAirport(I);
    if (s) out.push(s);
  }
  ISL_TMP.length = 0;
});

// ─────────────────────────────── ferry quays (O01 harbour records) ───────────────────────────────

/** Teleport place on a resort / cliff island's ferry quay: on the deck, facing the berths and the open sea. */
function ferryPlaceOf(I: Island): PlaceDef | null {
  const Q = I.harbour;
  const H = islandHarbourSite(I);
  if (!Q || !H) return null;
  const a = QUAY_IN + 4; // on the deck (terrain), 4 m in from its landward edge
  return {
    id: `island.${I.key}.ferry`,
    name: `${I.name} ferry quay`,
    icon: '⛴️',
    category: 'island',
    feature: NAME,
    ax: Q.ax + Q.nx * a,
    az: Q.az + Q.nz * a,
    yaw: Math.atan2(Q.nx, Q.nz),
    ring: I.ring,
    blurb: `${I.type} island ferry quay · ${H.berths.length} berths, ${Q.depth} m deep · facing the sea`,
    arrive: { heading: headingOf(Q.nx, Q.nz) },
  };
}

// ─────────────────────────────── targets (`fly jumbo target lighthouse in 10`) ───────────────────────────────

registerTargetProvider((words, ctx) => {
  const w0 = words[0] ?? '';
  if (w0 === 'lighthouse' || w0 === 'hotel' || (w0 === 'island' && (words[1] === 'lighthouse' || words[1] === 'hotel'))) {
    const what = w0 === 'island' ? words[1] : w0;
    const p = playerAbs(ctx);
    // the nearest cliff / resort island within 30 km: its lighthouse spot / tallest hotel (built or not: the spot is pure)
    const I = islandsNear(p.x, p.z, REACH, 64).find((e) => e.island.type === (what === 'lighthouse' ? 'cliff' : 'resort'))?.island;
    if (!I) return null;
    if (what === 'lighthouse') {
      const s = IslandStructures.lighthouseSpot(I);
      return { x: s.x, z: s.z, name: `${I.name} lighthouse` };
    }
    const b = feature?.structures?.built.get(I.key);
    let best: { ax: number; az: number; H: number } | null = null;
    for (const h of b?.hotels ?? []) if (!best || h.H > best.H) best = h;
    return best ? { x: best.ax, z: best.az, name: `${I.name} hotel (${Math.round(best.H)} m)` } : { x: I.ax, z: I.az, name: `${I.name} (resort)` };
  }
  let I: Island | null = null;
  if (w0 === 'island' || w0 === 'isle' || w0 === 'islands') I = pick(ctx, words.slice(1));
  else if (w0 === 'sandbar' || w0 === 'archipelago' || w0.startsWith('island.')) I = pick(ctx, words);
  return I ? { x: I.ax, z: I.az, name: `${I.name} (${I.type} island)` } : null;
}, NAME);

registerAimProvider((ax, az) => feature?.structures?.aimAt(ax, az) ?? null, NAME);

// ─────────────────────────────── commands ───────────────────────────────

function islandsCmd(args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  let n = 8;
  let t: IslandType | null = null;
  for (const a of args) {
    const v = parseInt(a, 10);
    if (Number.isFinite(v)) n = Math.max(1, Math.min(40, v));
    else t = typeWord(a) ?? t;
  }
  let list = islandsNear(p.x, p.z, 40000, 400).filter((e) => !t || e.island.type === t);
  if (t && list.length < n) list = islandsNear(p.x, p.z, 120000, 400).filter((e) => e.island.type === t);
  list = list.slice(0, n);
  if (!list.length) return t ? `no ${t} island within 120 km` : 'no island within 40 km (inland: try "biome go …" toward a sea, or "sea")';
  const head = `${list.length} nearest${t ? ` ${t}` : ''} island${list.length > 1 ? 's' : ''}:`;
  const lines = list.map(({ island: I, dist }) => `#${I.key} ${I.name} ${I.type} ${km(dist)} ${compass(I.ax - p.x, I.az - p.z)} · ${sizeText(I)}${I.home ? ' · the home volcano' : ''}`);
  return [head, ...lines, 'island <key|name|type> go | air | info | land · teleport island.<key>'].join('\n');
}

function islandCmd(args: string[], _raw: string, ctx: GameContext): string {
  // T7 hook (B15): `isle cut [nearest]` / `isle bridge drop` are the floating isles' video-maker words
  if (/^(cut|snap|bridge)$/.test(args[0] ?? '') && ctx.commands.has('isles')) return ctx.commands.exec(`isles ${args.join(' ')}`);
  const VERBS = ['go', 'goto', 'tp', 'teleport', 'air', 'fly', 'info', 'land', 'approach', 'topple', 'ferry', 'quay', 'airport', 'airstrip'];
  let verb = 'info';
  const words: string[] = [];
  for (const a of args) {
    const s = a.toLowerCase();
    if (VERBS.includes(s) && verb === 'info') verb = s;
    else words.push(a);
  }
  // `island land airliner` → the plane type is the last word
  let planeType = 'airliner';
  if (verb === 'land' || verb === 'approach') {
    const last = (words[words.length - 1] ?? '').toLowerCase();
    if (['prop', 'jet', 'bizjet', 'airliner', 'jumbo'].includes(last)) planeType = words.pop()!.toLowerCase();
    if (!words.length) words.push('sandbar');
  }
  const I = pick(ctx, words);
  if (!I) return `error: no island "${words.join(' ') || 'nearest'}" near (islands lists them)`;
  const p = playerAbs(ctx);
  const d = Math.sqrt((I.ax - p.x) ** 2 + (I.az - p.z) ** 2);
  if (verb === 'info') {
    const P = poseOf(I);
    return `${ISLAND_ICONS[I.type]} ${I.name} · ${I.type} island #${I.key} · ${km(d)} ${compass(I.ax - p.x, I.az - p.z)} · ${sizeText(I)} · peak ${Math.round(I.peak)} m · ring ${I.ring} (${I.biome})${I.home ? ' · the home volcano' : ''} · centre ${Math.round(I.ax)} ${Math.round(I.az)} · arrival ${P.what}`;
  }
  if (verb === 'land' || verb === 'approach') return landCmd(ctx, I, planeType);
  if (verb === 'ferry' || verb === 'quay') {
    const f = ferryPlaceOf(I);
    if (!f) return `error: ${I.name} is a ${I.type} island: ferry quays are on resort and cliff islands`;
    const r = ctx.commands.exec(`teleport at ${Math.round(f.ax)} ${Math.round(f.az)} agl 0 heading ${f.arrive?.heading ?? 0}`);
    return r.startsWith('error') ? r : `${r} · ${f.name}: on the deck, ${f.blurb}`;
  }
  if (verb === 'airport' || verb === 'airstrip') {
    const s = islandAirport(I);
    if (!s) return `error: ${I.name} is a ${I.type} island: only resort islands have an airstrip`;
    const r0 = s.runways[0];
    return `🛫 ${s.name} · S02 island airport #${s.id} · runway ${Math.round(r0.length)} m heading ${Math.round(r0.headingDeg)}° · pad at ${Math.round(s.elevation)} m · "airport go ${s.id}" (car park) · "airport takeoff ${s.id}" · "island land resort"`;
  }
  if (verb === 'topple') {
    if (I.type !== 'cliff' && I.type !== 'resort') return `error: ${I.name} is a ${I.type} island: topple works on cliff lighthouses and resort hotels`;
    return feature?.structures?.topple(I.key) ?? 'error: islands not ready';
  }
  const P = poseOf(I);
  const agl = verb === 'air' || verb === 'fly' ? 500 : 0;
  const r = ctx.commands.exec(`teleport at ${Math.round(P.x)} ${Math.round(P.z)} agl ${agl} heading ${headingOf(P.fx, P.fz)}`);
  return r.startsWith('error') ? r : `${r} · ${I.name} (${I.type}), ${P.what}`;
}

const APPROACH_SPEED: Record<string, number> = { prop: 36, jet: 66, bizjet: 66, airliner: 74, jumbo: 80 };

/**
 * A plane on final approach: to a sandbar's crest (or a resort's strip), 900 m out along its axis, 26 m above the
 * water, gear down, throttle idle. `gear` raises the gear for the belly slide.
 */
function landCmd(ctx: GameContext, I: Island, type: string): string {
  if (I.type !== 'sandbar' && I.type !== 'resort') return `error: ${I.name} is a ${I.type} island: land works on sandbars and resort runways (island land sandbar | island land resort)`;
  const spawn = ctx.planes.spawnAir;
  if (!spawn) return 'error: planes are not ready';
  if (ctx.game.state !== 'driving') ctx.game.play();
  if (ctx.game.state !== 'driving') return 'error: cannot start a flight now';
  let x0: number, z0: number, dx: number, dz: number;
  if (I.type === 'resort' && I.runway) {
    const r = I.runway;
    const L = Math.sqrt((r.ax1 - r.ax0) ** 2 + (r.az1 - r.az0) ** 2) || 1;
    dx = (r.ax1 - r.ax0) / L;
    dz = (r.az1 - r.az0) / L;
    x0 = r.ax0;
    z0 = r.az0;
  } else {
    const u = -0.92 * I.R;
    const f = u / I.R;
    const v = I.bend * I.R * (f * f - 0.33);
    x0 = I.ax + u * I.cr - v * I.sr;
    z0 = I.az + u * I.sr + v * I.cr;
    dx = I.cr;
    dz = I.sr;
  }
  const back = 900;
  const ax = x0 - dx * back;
  const az = z0 - dz * back;
  const o = ctx.origin.offset;
  const g = ground(ax, az);
  const agl = 26 + Math.max(0, -g); // 26 m above the WATER (the ground there is the seabed)
  const t = (type === 'jet' ? 'bizjet' : ['prop', 'bizjet', 'airliner', 'jumbo'].includes(type) ? type : 'airliner') as Parameters<typeof spawn>[0];
  spawn.call(ctx.planes, t, ax - o.x, az - o.z, agl, dx, dz, APPROACH_SPEED[type] ?? 74);
  ctx.planes.gearLock = 1;
  try {
    ctx.commands.exec('throttle idle');
  } catch {
    /* the agent's throttle command is optional */
  }
  return `${type} on final to ${I.name} (${I.type}): ${back} m out, 26 m above the water, gear down, idle · "gear" raises it for a belly slide`;
}

registerAgentCommand(
  'land',
  (args, raw, ctx) => {
    // T1 hook (HEALTH-676): SH05's 'land carrier …' shares this word: carrier / ship words go to its 'landcarrier'
    if (/^(carrier|supercarrier|ship|on)$/.test(args[0] ?? '') && ctx.commands.has('landcarrier')) return ctx.commands.exec(`landcarrier ${raw.trim().replace(/^\S+\s*/, '')}`);
    return islandCmd(['land', ...(args.length ? args : ['sandbar'])], raw, ctx);
  },
  'land [sandbar|resort|<island name>] [prop|jet|airliner|jumbo] · a plane on final approach to the nearest sandbar (default) / resort runway: 900 m out, 26 m above the water, gear down, idle; "gear" then raises the gear for a belly slide',
  { feature: NAME },
);

registerAgentCommand('islands', islandsCmd, 'islands [n] [type] · the nearest islands: #key name type distance bearing size (types: archipelago volcanic sandbar cliff resort)', { feature: NAME });
registerAgentCommand(
  'island',
  islandCmd,
  'island [key|name|type|nearest] [info|go|air|ferry|airstrip|topple|land [prop|jet|airliner|jumbo]] · ferry = on the ferry quay deck of a resort / cliff island (O01 harbour record, 2 berths 20 m deep), airstrip = its S02 island airport (every resort island has one), topple = the cliff lighthouse / the tallest resort hotel falls toward the sea (D03), go = the arrival pose (black-sand beach under a volcano, runway threshold, the end of a sandbar, a cliff top, an islet beach), air = 500 m above it, land = a plane on final to the nearest sandbar / resort strip, gear down, idle ("gear" then raises it: belly slide)',
  { feature: NAME, aliases: ['isle'] },
);

// ─────────────────────────────── Teleport → Islands ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  try {
    const p = playerAbs(ctx);
    const near = islandsNear(p.x, p.z, REACH, 12);
    const out = near.map((e) => placeOf(e.island));
    // O02-b: the ferry quays of the 4 nearest resort / cliff islands
    let fq = 0;
    for (const e of near) {
      if (fq >= 4) break;
      const f = ferryPlaceOf(e.island);
      if (f) {
        out.push(f);
        fq++;
      }
    }
    // the home volcano is always listed (E01's island eruption)
    const hv = homeVolcano();
    if (hv) {
      const H = islandsNear(hv.x, hv.z, 10, 1)[0]?.island;
      if (H && !out.some((d) => d.id === `island.${H.key}`)) out.push(placeOf(H));
    }
    return out;
  } catch {
    return []; // generation not ready
  }
}, { feature: NAME }));

// ─────────────────────────────── state + Codex ───────────────────────────────

let stateAt = { x: NaN, z: NaN, t: 0 };
let stateCache: Record<string, unknown> | null = null;
registerAgentState(NAME, (ctx) => {
  if (!ctx.origin) return null;
  const p = playerAbs(ctx);
  const now = performance.now();
  if (stateCache && now - stateAt.t < 2000 && Math.abs(p.x - stateAt.x) < 400 && Math.abs(p.z - stateAt.z) < 400) return stateCache;
  const list = islandsNear(p.x, p.z, 25000, 64);
  const types: Record<string, number> = {};
  for (const e of list) types[e.island.type] = (types[e.island.type] ?? 0) + 1;
  const n0 = list[0];
  const on = ctx.terrain?.islandAt?.(p.x - ctx.origin.offset.x, p.z - ctx.origin.offset.z, 30) ?? null;
  stateCache = {
    within25km: list.length,
    types,
    nearest: n0 ? { key: n0.island.key, name: n0.island.name, type: n0.island.type, dist: Math.round(n0.dist) } : null,
    on: on ? { key: on.key, name: on.name, type: on.type } : null,
    smoking: feature?.plumes?.info2().plumes ?? [],
    built: feature?.structures?.info() ?? null,
  };
  stateAt = { x: p.x, z: p.z, t: now };
  return stateCache;
});

registerCodex({
  id: 'O02',
  title: 'Islands everywhere',
  pitch:
    'Every sea is dotted with islands to land on, crash into or blow up: strings of palm islets threaded by channels a liner fits through, dark volcanic cones with a crater on top, white sandbars kilometres long and 1.5 m high, sheer cliff islands, and resort islands with pastel hotel towers, glowing pools, a marina, a ferry quay and a real island airport (runway, apron, terminal, parked jets: take off from it like any airport). Cliff islands get a ferry quay at the foot of the cliffs. They are real ground: drive them, belly-land on them, plough into them. Hit a cliff-island lighthouse and it falls into the sea with its beam still turning; hotels topple like any tower. The volcano south-west of the city erupts on cue (E01: erupt island).',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → Teleport → Islands (or fly / sail there) · "islands" lists the nearest',
    pad: 'No new buttons · GOD → Teleport → Islands',
    phone: 'No new buttons · ☰ GOD → Teleport → Islands',
  },
  tryIt: 'land sandbar; wait 3; gear',
});

export { feature as islandsFeature };
