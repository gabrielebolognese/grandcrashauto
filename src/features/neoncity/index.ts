/**
 * B27 · Neon metropolis (feature `neoncity`, Codex B27): a megacity of light in ring 4 beside the Neon Realm. Needle
 * towers to 1.2 km outlined in glowing edges, stepped ziggurats, twisted slabs, ringed spires; windows pumping like a
 * giant equalizer on the beat; three-level expressways full of light-trail traffic; the power plant on the plaza.
 * Generation: gen.ts (pure, ABSOLUTE, per 1 km cell); ground: the biome def (src/terrain/biomes/defs/b27-neoncity.ts);
 * drawing / physics / D02: NeonCity.ts. Commands: `neoncity`. Places: plaza, tower top, expressway, power plant,
 * the five districts.
 */
import type { CorridorQuery } from '../../highway/net/corridors';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_ICONS, NEON_DISTRICT_KEYS, NEON_DISTRICT_NAMES, neonDistrictIndex } from '../../terrain/neon/kit';
import { cellKey, CELL, genCell, KIND_NAMES, LEVEL_Y, nearestMetro, nearestWayPoint, PLAZA_R, wayPoint, K_SLAB, K_ZIG, type Metro, type TowerCell } from './gen';
import { NeonCity } from './NeonCity';
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { HOLO_KINDS, type HoloKind } from './Holograms';
import { bindNeonChaos } from './chaos';

const NAME = 'neoncity';

declare module '../../game/features' {
  interface FeatureMap {
    neoncity: NeonCity;
  }
}

let sys: NeonCity | null = null;
bindNeonChaos(() => sys);
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('nctest');

registerFeature({
  name: NAME,
  ids: ['B27'],
  slot: 'postVehicle',
  order: 4,
  create(ctx: GameContext) {
    sys = new NeonCity(ctx);
    ctxRef = ctx;
    // ?nctest: the whole chain after autostart (goto → drones → koi → blackout → topple → status)
    let testT = TEST ? 0 : -1;
    let step = 0;
    sys.onUpdate = (dt) => {
      if (testT < 0 || ctx.game.state !== 'driving') return;
      testT += dt;
      if (step === 0 && testT > 1.5) {
        step = 1;
        console.info('[neoncity] nctest goto:', ctx.commands.run('neoncity goto plaza air 300 viper'));
      } else if (step === 1 && testT > 12) {
        step = 2;
        console.info('[neoncity] nctest show:', ctx.commands.run('droneshow koi; hologram koi here; hologram dancer here'));
      } else if (step === 2 && testT > 20) {
        step = 3;
        console.info('[neoncity] nctest blackout + topple:', ctx.commands.run('blackout here; neoncity topple tallest'));
      } else if (step === 3 && testT > 30) {
        step = 4;
        testT = -1;
        console.info('[neoncity] nctest status:', ctx.commands.run('neoncity status'));
      }
    };
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

const _f = new THREE.Vector3();
function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
}

/** The metropolis to work with: the active one, else the nearest. */
function metroFor(ctx: GameContext): Metro | null {
  if (sys?.metro) return sys.metro;
  const p = focusAbs(ctx);
  return nearestMetro(p.x, p.z);
}

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
/** Heading (deg, 0 = north = −Z) of a direction. */
const headingOf = (dx: number, dz: number) => ((((Math.atan2(dx, -dz) * 180) / Math.PI) % 360) + 360) % 360;

/** Cells of a metropolis around a point: the live system's when it runs that city, else generated now (memo). */
const cellMemo = new Map<number, TowerCell | null>();
let memoMetro = '';
function cellAt(m: Metro, i: number, j: number): TowerCell | null {
  const k = cellKey(i, j);
  if (sys?.metro === m) {
    const c = sys.cells.get(k);
    if (c) return c.cell;
  }
  if (memoMetro !== m.key) {
    cellMemo.clear();
    memoMetro = m.key;
  }
  if (cellMemo.has(k)) return cellMemo.get(k) ?? null;
  // ASK-T5-mxr4ft9z: cached highway routes only (commands never stall on cold routes); provisional = not memoized
  const c = genCell(m, i, j, undefined, MEMO_Q);
  if (!(MEMO_Q.misses! > 0)) cellMemo.set(k, c);
  return c;
}
const MEMO_Q: CorridorQuery = { cachedOnly: true, misses: 0 };

/** The tallest tower within r of the centre (flat = slabs / ziggurats only: a roof you can stand on). */
function tallestTower(m: Metro, r: number, flat: boolean): { x: number; z: number; h: number; kind: number; w: number; d: number; yaw: number; y: number } | null {
  let best: { x: number; z: number; h: number; kind: number; w: number; d: number; yaw: number; y: number } | null = null;
  for (let i = Math.floor((m.ax - r) / CELL); i <= Math.floor((m.ax + r) / CELL); i++) {
    for (let j = Math.floor((m.az - r) / CELL); j <= Math.floor((m.az + r) / CELL); j++) {
      const c = cellAt(m, i, j);
      if (!c) continue;
      for (let q = 0; q < c.n; q++) {
        if (flat && c.kind[q] !== K_SLAB && c.kind[q] !== K_ZIG) continue;
        if ((c.x[q] - m.ax) ** 2 + (c.z[q] - m.az) ** 2 > r * r) continue;
        if (!best || c.h[q] > best.h) best = { x: c.x[q], z: c.z[q], h: c.h[q], kind: c.kind[q], w: c.w[q], d: c.d[q], yaw: c.yaw[q], y: c.y };
      }
    }
  }
  return best;
}

const DQ = newNeonDistrict();
/** The centre of the nearest district of a colour inside the city (search on a ring of probes). */
function districtSpot(m: Metro, k: number): { x: number; z: number } | null {
  let best: { x: number; z: number } | null = null;
  let bd = Infinity;
  for (let r = 1500; r <= m.R * 0.85; r += 700) {
    for (let a = 0; a < 24; a++) {
      const t = (a / 24) * Math.PI * 2;
      const x = m.ax + Math.sin(t) * r;
      const z = m.az + Math.cos(t) * r;
      const d = neonDistrictAt(x, z, DQ, CONFIG.game.seed);
      if (d.index !== k || d.edge < 200) continue;
      if (r < bd) {
        bd = r;
        best = { x: d.sx, z: d.sz };
        const ds = Math.sqrt((d.sx - m.ax) ** 2 + (d.sz - m.az) ** 2);
        if (ds > m.R * 0.9) best = { x, z };
      }
    }
    if (best) break;
  }
  return best;
}

// ─────────────────────────────── places ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces).
// Entering another city (sys.metro changes) invalidates it.
function* ncPlaceSteps(_ctx: GameContext, ax: number, az: number): PlaceSteps {
  const m = sys?.metro ?? nearestMetro(ax, az);
  yield;
  if (!m) return [];
  const list: PlaceDef[] = [];
  const toPlant = headingOf(m.plantX - m.ax, m.plantZ - m.az);
  list.push({
    id: 'neoncity.plaza', name: 'Neon metropolis · the plaza', icon: '🌆', category: 'biome', feature: NAME, ax: m.ax, az: m.az + PLAZA_R * 0.6, ring: 4,
    blurb: 'The heart of the city of light: a 600 m glass plaza under 1 km needle towers, the reactor glowing beside it',
    arrive: { agl: 300, heading: toPlant },
  });
  const t = tallestTower(m, 2500, false);
  yield;
  if (t) {
    list.push({
      id: 'neoncity.top', name: 'Neon metropolis · tower top', icon: '🗼', category: 'biome', feature: NAME, ax: t.x + 600, az: t.z + 600, ring: 4,
      blurb: `Level with the tip of the tallest ${KIND_NAMES[t.kind]} (${Math.round(t.h)} m): the whole skyline below you`,
      arrive: { agl: Math.round(t.h + 150), heading: headingOf(-600, -600) },
    });
  }
  // the outer ring expressway at the point nearest the plaza's south side, heading along it
  const w = m.ways[1] ?? m.ways[0];
  if (w) {
    const P = wayPoint(w, w.len * 0.5, { x: 0, y: 0, z: 0, dx: 0, dz: 1 });
    list.push({
      id: 'neoncity.expressway', name: 'Neon metropolis · expressway', icon: '🛣️', category: 'road', feature: NAME, ax: P.x + P.dz * 4, az: P.z - P.dx * 4,
      ay: P.y + 2, ring: 4,
      blurb: `${LEVEL_Y[w.level]} m up on the ring expressway, in the river of light trails`,
      arrive: { heading: headingOf(P.dx, P.dz), speed: 25 },
    });
  }
  list.push({
    id: 'neoncity.powerplant', name: 'Neon metropolis · power plant', icon: '⚡', category: 'biome', feature: NAME, ax: m.plantX + 900, az: m.plantZ + 900, ring: 4,
    blurb: 'The reactor that lights the whole city. Bomb it and the skyline goes dark in a wave',
    arrive: { agl: 350, heading: headingOf(-900, -900) },
  });
  for (let k = 0; k < 5; k++) {
    const s = districtSpot(m, k);
    yield;
    if (!s) continue;
    list.push({
      id: `neoncity.district.${NEON_DISTRICT_KEYS[k]}`, name: `Neon metropolis · ${NEON_DISTRICT_NAMES[k]} district`, icon: NEON_DISTRICT_ICONS[k], category: 'biome', feature: NAME,
      ax: s.x, az: s.z, ring: 4, blurb: `Towers outlined in ${NEON_DISTRICT_KEYS[k]} light, the street grid turned its own way`, arrive: { agl: 250, heading: headingOf(m.ax - s.x, m.az - s.z) },
    });
  }
  return list;
}
let placesMetro = '';
const ncPlaces = lazyPlaces({
  feature: NAME,
  reuse: 5000,
  ready: () => {
    const k = sys?.metro?.key ?? '';
    if (k !== placesMetro) {
      placesMetro = k;
      ncPlaces.invalidate();
    }
    return true;
  },
  steps: ncPlaceSteps,
});
registerPlace(ncPlaces);

// ─────────────────────────────── commands ───────────────────────────────

const GOTO_WORDS = ['plaza', 'top', 'expressway', 'highway', 'road', 'powerplant', 'plant', 'reactor', 'power'];

function gotoCmd(args: string[], ctx: GameContext): string {
  const m = metroFor(ctx);
  if (!m) return 'error: no neon metropolis found (ring 4, SSW: biome go neoncity)';
  sys?.forceMetro(m);
  const w = args;
  const where = w.find((x) => GOTO_WORDS.includes(x) || neonDistrictIndex(x) >= 0 || x === 'violet') ?? 'plaza';
  const ground = w.includes('ground') || w.includes('roof') || w.includes('foot');
  let agl = NaN;
  for (let i = 0; i < w.length; i++) {
    const v = parseFloat(w[i]);
    if (Number.isFinite(v) && v >= 10 && v < 20000 && w[i - 1] !== 'speed') agl = v;
  }
  const si = w.indexOf('speed');
  const speedArg = si >= 0 ? parseFloat(w[si + 1] ?? '') : NaN;
  const as = w.includes('viper') ? ' as plane.viper' : w.includes('wraith') ? ' as plane.wraith' : w.includes('hammerhead') ? ' as plane.hammerhead' : w.includes('jet') ? ' as plane.viper' : w.includes('car') ? ' as car' : w.includes('foot') ? ' foot' : '';
  const jet = / as plane\./.test(as);
  let x: number;
  let z: number;
  let heading: number;
  let tail = '';
  let what: string;
  if (where === 'expressway' || where === 'highway' || where === 'road') {
    const f = focusAbs(ctx);
    const NW = { way: 0, s: 0, d: 0 };
    const inCity = Math.sqrt((f.x - m.ax) ** 2 + (f.z - m.az) ** 2) < m.R;
    nearestWayPoint(m, inCity ? f.x : m.ax + m.R * 0.5, inCity ? f.z : m.az, NW);
    const way = m.ways[NW.way];
    const P = wayPoint(way, NW.s, { x: 0, y: 0, z: 0, dx: 0, dz: 1 });
    // right-hand lanes: 4 m right of the centreline, along the way
    x = P.x - P.dz * 4;
    z = P.z + P.dx * 4;
    heading = headingOf(P.dx, P.dz);
    if (ground || !w.includes('air')) {
      sys?.ensureCells(x, z, 700);
      const spd = Number.isFinite(speedArg) ? speedArg : 25;
      tail = ` exact y ${(P.y + 1.5).toFixed(1)} heading ${Math.round(heading)} speed ${Math.round(spd)}${as || ' as car'}`;
      what = `on the level-${way.level + 1} expressway (${Math.round(P.y - m.y)} m up), in the light trails`;
    } else {
      tail = ` agl ${Math.round(Number.isFinite(agl) ? agl : 120)} heading ${Math.round(heading)}${as}${jet ? ' speed 160' : ''}`;
      what = 'above the expressway';
    }
  } else if (where === 'top') {
    const t = tallestTower(m, 2500, ground);
    if (!t) return 'error: no tower found near the plaza';
    if (ground) {
      // on the roof of the tallest flat-topped tower
      x = t.x;
      z = t.z;
      heading = headingOf(m.ax - t.x, m.az - t.z);
      sys?.ensureCells(x, z, 400);
      tail = ` exact y ${(t.y + t.h + 2).toFixed(1)} heading ${Math.round(heading)}${as}`;
      what = `on the roof of a ${Math.round(t.h)} m ${KIND_NAMES[t.kind]}`;
    } else {
      x = t.x + 500;
      z = t.z + 500;
      heading = headingOf(-500, -500);
      const a = Number.isFinite(agl) ? agl : t.h + 150;
      tail = ` agl ${Math.round(a)} heading ${Math.round(heading)}${as}${jet ? ' speed 170' : ''}`;
      what = `${Math.round(a)} m up beside the tallest ${KIND_NAMES[t.kind]} (${Math.round(t.h)} m)`;
    }
  } else if (where === 'powerplant' || where === 'plant' || where === 'reactor' || where === 'power') {
    const d = ground ? 260 : 1100;
    x = m.plantX + d * 0.7;
    z = m.plantZ + d * 0.7;
    heading = headingOf(m.plantX - x, m.plantZ - z);
    tail = ground ? ` alt ground heading ${Math.round(heading)}${as}` : ` agl ${Math.round(Number.isFinite(agl) ? agl : 380)} heading ${Math.round(heading)}${as}${jet ? ' speed 160' : ''}`;
    what = 'facing the power plant (bomb it: the whole city goes dark)';
  } else if (where === 'plaza') {
    x = m.ax;
    z = m.az + PLAZA_R * 0.7;
    heading = headingOf(m.plantX - m.ax, m.plantZ - m.az);
    sys?.ensureCells(x, z, 1200);
    tail = ground ? ` alt ground heading ${Math.round(heading)}${as}` : ` agl ${Math.round(Number.isFinite(agl) ? agl : 300)} heading ${Math.round(heading)}${as}${jet ? ' speed 150' : ''}`;
    what = ground ? 'on the plaza' : `${Math.round(Number.isFinite(agl) ? agl : 300)} m over the plaza`;
  } else {
    const k = where === 'violet' ? 4 : neonDistrictIndex(where);
    const s = k >= 0 ? districtSpot(m, k) : null;
    if (!s) return `error: no ${where} district in this city`;
    x = s.x;
    z = s.z;
    heading = headingOf(m.ax - s.x, m.az - s.z);
    sys?.ensureCells(x, z, 1000);
    tail = ground ? ` alt ground heading ${Math.round(heading)}${as}` : ` agl ${Math.round(Number.isFinite(agl) ? agl : 250)} heading ${Math.round(heading)}${as}${jet ? ' speed 150' : ''}`;
    what = `${NEON_DISTRICT_ICONS[k]} the ${NEON_DISTRICT_NAMES[k]} district`;
  }
  const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)}${tail}`);
  if (rep.startsWith('error')) return rep;
  return `🌆 Neon metropolis: ${what} · city ${km(m.R)} radius, ${km(Math.sqrt((m.ax - focusAbs(ctx).x) ** 2 + (m.az - focusAbs(ctx).z) ** 2))} from you before the jump`;
}

function status(): Record<string, unknown> {
  const s = sys;
  if (!s) return { on: false };
  const m = s.metro;
  return {
    metro: m ? { key: m.key, x: Math.round(m.ax), z: Math.round(m.az), R: Math.round(m.R) } : null,
    towersStanding: s.towerCount() - s.towersDown,
    towersDown: s.towersDown,
    towersDrawn: s.drawn,
    cellsPending: s.pending,
    powerOn: !s.power.cityDark && s.power.blackoutT() === 0,
    blackoutT: Number.isFinite(s.power.blackoutT()) ? +s.power.blackoutT().toFixed(1) : -1,
    reactor: s.power.sites[0] ? (s.power.sites[0].dead ? 'down' : 'up') : 'none',
    substationsDown: s.power.sites.filter((x) => x.id > 0 && x.dead).length,
    blackouts: s.power.blackouts,
    droneShow: s.drones.active ? s.drones.current : 'off',
    dronesDown: s.drones.downed,
    streaks: s.ways.streaks?.count ?? 0,
    decks: s.ways.drawn,
    billboards: s.billboards.standing(),
    billboardsDrawn: s.billboards.drawn,
    billboardBursts: s.billboards.bursts,
    hologramHits: s.holograms.hits,
    toppled: s.columns.toppled,
    fallingTowers: s.columns.live.length,
    spansDown: s.ways.spansDown,
    skylineCities: s.skyline.cities,
    skylineDrawn: s.skyline.drawn,
    worker: s.cellClient.ok ? { cells: s.cellClient.stats.cells, skylines: s.cellClient.stats.skylines, avgMs: +s.cellClient.stats.avgMs.toFixed(1) } : 'main thread',
  };
}

function holoKind(w: string | undefined): HoloKind | null {
  const x = (w ?? '').toLowerCase();
  if (x.startsWith('koi') || x === 'fish') return 'koi';
  if (x.startsWith('jelly') || x === 'medusa') return 'jellyfish';
  if (x.startsWith('danc') || x === 'idol' || x === 'giant') return 'dancer';
  return null;
}

/** hologram <koi|jellyfish|dancer> here|plaza: move a hologram creature to you (or back to its city route). */
function hologramCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon metropolis is not running';
  const kind = holoKind(args[0]);
  if (!kind) return `error: hologram <${HOLO_KINDS.join('|')}> [here|home] · creatures: ${sys.holograms.creatures.map((c) => `${c.kind} ${c.mesh.visible ? 'on' : 'off'}`).join(', ')}`;
  const m = sys.metro;
  if (!m) return 'error: no neon metropolis around (neoncity goto plaza first)';
  const where = args[1] ?? 'here';
  if (where === 'home' || where === 'plaza' || where === 'city') {
    sys.holograms.setMetro(m);
    return `✨ the ${kind} hologram is back on its route over the city`;
  }
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const o = ctx.origin.offset;
  // ahead of you, at your height (the dancer stands on the floor in front of you)
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(ctx.engine.camera.quaternion).setY(0).normalize();
  const ahead = kind === 'dancer' ? 260 : kind === 'koi' ? 50 : 500;
  const ax = f.x + o.x + fwd.x * ahead;
  const az = f.z + o.z + fwd.z * ahead;
  sys.holograms.moveTo(kind, ax, Math.max(m.y + 80, f.y), az);
  return `✨ the ${kind} hologram (${kind === 'koi' ? 200 : kind === 'jellyfish' ? 150 : 400} m) is ${kind === 'dancer' ? 'dancing' : 'swimming'} right in front of you: fly through it`;
}

/** neoncity topple [nearest|tallest] [onto expressway|me|away]: bring a needle / twisted / ring tower down (D03). */
function toppleCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon metropolis is not running';
  const m = sys.metro;
  if (!m) return 'error: no neon metropolis around (neoncity goto plaza first)';
  const f = focusAbs(ctx);
  const list = sys.columns.candidates(f.x, f.z, 1700);
  if (!list.length) return 'error: no needle / twisted / ring tower within 1.7 km (they become destructible as you get near)';
  const tallest = args.includes('tallest') || args.includes('biggest');
  let pick = list[0];
  if (tallest) for (const x of list) if (x.c.cell.h[x.q] > pick.c.cell.h[pick.q]) pick = x;
  const cell = pick.c.cell;
  const tx = cell.x[pick.q];
  const tz = cell.z[pick.q];
  let dx: number;
  let dz: number;
  if (args.includes('me') || args.includes('toward') && args.includes('me')) {
    dx = f.x - tx;
    dz = f.z - tz;
  } else if (args.includes('away')) {
    dx = tx - f.x;
    dz = tz - f.z;
  } else {
    // default: across the nearest expressway
    const NW = { way: 0, s: 0, d: 0 };
    nearestWayPoint(m, tx, tz, NW);
    const P = wayPoint(m.ways[NW.way], NW.s, { x: 0, y: 0, z: 0, dx: 0, dz: 1 });
    dx = P.x - tx;
    dz = P.z - tz;
  }
  const h = cell.h[pick.q];
  if (!sys.columns.activate(pick.c, pick.q, 2, dx, dz)) return 'error: that tower is already down';
  return `🗼 the ${(h / 1000).toFixed(2)} km ${KIND_NAMES[cell.kind[pick.q]]} ${Math.round(pick.d)} m away snaps low and topples ${args.includes('me') ? 'toward you' : args.includes('away') ? 'away from you' : 'across the expressway'} (~${Math.round(Math.sqrt(h / 4.9) * 1.4)} s to land)`;
}

/** blackout [here|city|<x> <z>|restore]: cut the power in a wave (here / a point), or take the reactor down (city). */
function blackoutCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon metropolis is not running';
  const m = sys.metro;
  if (!m) return 'error: no neon metropolis around (neoncity goto plaza first)';
  const a = args[0] ?? 'here';
  if (a === 'restore' || a === 'off' || a === 'on') {
    sys.power.reviveAll();
    return '💡 power restored: the reactor, the substations, every light in the city';
  }
  if (a === 'city' || a === 'total' || a === 'reactor' || a === 'plant') {
    const r = sys.power.sites[0];
    if (!r) return 'error: no reactor';
    if (r.dead) return 'the reactor is already down (powercut restore brings it back)';
    if (r.handle) r.handle.kill();
    else sys.power.kill(r);
    return `⚡ the reactor blows: the blackout rolls across the whole city at 400 m/s (${(m.R / 1000).toFixed(1)} km) and it stays dark until restore`;
  }
  let ax: number;
  let az: number;
  const x = parseFloat(args[0] ?? '');
  const z = parseFloat(args[1] ?? '');
  if (Number.isFinite(x) && Number.isFinite(z)) {
    ax = x;
    az = z;
  } else {
    const f = focusAbs(ctx);
    ax = f.x;
    az = f.z;
  }
  const rr = parseFloat(args.find((w, i) => i > 0 && /^\d+$/.test(w) && !(Number.isFinite(x) && i === 1)) ?? '');
  const R = Number.isFinite(rr) && rr >= 200 ? Math.min(8000, rr) : 2500;
  sys.blackoutAt(ax, az, R);
  return `⚡ blackout: every light within ${(R / 1000).toFixed(1)} km dies as the wave rolls out at 400 m/s, then flickers back after 6–10 s`;
}

registerAgentCommand('powercut', (args, _raw, ctx) => blackoutCmd(args, ctx), 'powercut [here|city|<x> <z>|restore] [radius m] (also `blackout here|city|restore|<x> <z>`: the planes avionics command hands these on) — B27 neon metropolis power cut: here = a wave from you (2.5 km at 400 m/s, lights back in 6–10 s), city = the reactor blows and the whole city stays dark until restore, x z = ABSOLUTE point', { feature: NAME });

/** droneshow [heart|skull|koi|car|stop]: the drone show over the plaza now (facing you). */
function droneCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon metropolis is not running';
  const m = sys.metro;
  if (!m) return 'error: no neon metropolis around (neoncity goto plaza first)';
  const a = args[0] ?? '';
  if (a === 'stop' || a === 'off') {
    sys.drones.stop();
    return 'drone show stopped';
  }
  const shape = (['heart', 'skull', 'koi', 'car'] as const).find((s) => s === a || (s === 'car' && (a === 'vehicle' || a === 'me' || a === 'plane')));
  const f = focusAbs(ctx);
  sys.drones.vehicle = sys.vehicleKind();
  sys.drones.start(m, f.x, f.z, shape);
  return `🛸 drone show over the plaza: ${sys.drones.mesh?.count ?? 0} drones take off${shape ? `, first shape: ${shape === 'car' ? `your ${sys.drones.vehicle}` : shape}` : ''} (heart → skull → koi → your vehicle → burst → landing, ~60 s). Shoot them or fly through: they fall sparking`;
}

registerAgentCommand('droneshow', (args, _raw, ctx) => droneCmd(args, ctx), 'droneshow [heart|skull|koi|car|stop] — B27: 1500 light drones over the neon metropolis plaza draw a heart, a skull, a koi and YOUR vehicle (~60 s, facing you); blasts / a plane through the swarm knock them down sparking', { feature: NAME, aliases: ['drones'] });

const chaosItem = (id: string, label: string, icon: string, cmd: string, run: (ctx: GameContext) => string) =>
  registerGodItem({
    id: `neoncity.${id}`, tab: 'chaos', section: 'Neon metropolis', label, icon, feature: NAME, kind: 'button', command: cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (ctx) ctx.events.emit('toast', { text: run(ctx) });
    },
  });
chaosItem('blackout', 'Blackout here', '⚡', 'powercut here', (c) => blackoutCmd(['here'], c));
chaosItem('blackoutcity', 'Blackout: blow the reactor', '☢️', 'powercut city', (c) => blackoutCmd(['city'], c));
chaosItem('power', 'Power back on', '💡', 'powercut restore', (c) => blackoutCmd(['restore'], c));
chaosItem('droneshow', 'Drone show', '🛸', 'droneshow', (c) => droneCmd([], c));

registerAgentCommand('hologram', (args, _raw, ctx) => hologramCmd(args, ctx), 'hologram <koi|jellyfish|dancer> [here|home] — move a B27 hologram creature (200 m koi, 150 m jellyfish, 400 m dancer) in front of you (fly through it: screen glitch) or back to its route over the neon metropolis', { feature: NAME, aliases: ['holo'] });

for (const k of HOLO_KINDS) {
  registerGodItem({
    id: `neoncity.holo.${k}`,
    tab: 'chaos',
    section: 'Neon metropolis',
    label: `Hologram ${k} here`,
    icon: k === 'koi' ? '🐟' : k === 'jellyfish' ? '🪼' : '💃',
    feature: NAME,
    kind: 'button',
    onPress: () => {
      const ctx = ctxRef;
      if (ctx) ctx.events.emit('toast', { text: hologramCmd([k, 'here'], ctx) });
    },
    command: `hologram ${k} here`,
  });
}
let ctxRef: GameContext | null = null;

function neoncityCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon metropolis is not running (?no=neoncity)';
  const sub = args[0] ?? 'status';
  if (sub === 'goto' || sub === 'go' || sub === 'tp') return gotoCmd(args.slice(1), ctx);
  if (GOTO_WORDS.includes(sub)) return gotoCmd(args, ctx);
  if (sub === 'status' || sub === 'info') return JSON.stringify(status());
  if (sub === 'restore') {
    sys.restoreAll();
    return '🌆 every neon tower stands again';
  }
  if (sub === 'hologram' || sub === 'holo') return hologramCmd(args.slice(1), ctx);
  if (sub === 'blackout') return blackoutCmd(args.slice(1), ctx);
  if (sub === 'topple' || sub === 'fell' || sub === 'collapse') return toppleCmd(args.slice(1), ctx);
  if (sub === 'droneshow' || sub === 'drones') return droneCmd(args.slice(1), ctx);
  return 'error: neoncity goto [plaza|top|expressway|powerplant|pink|green|cyan|orange|violet] [air|ground] [agl] [viper|car|foot] · neoncity status · neoncity restore · powercut [here|city] · droneshow [shape] · hologram <kind> here';
}

registerAgentCommand(
  'neoncity',
  neoncityCmd,
  'neoncity goto [plaza|top|expressway|powerplant|pink|green|cyan|orange|violet] [air|ground] [agl] [viper|wraith|car|foot] · neoncity topple [nearest|tallest] [me|away] (default: across the nearest expressway) · neoncity status → {towersStanding, towersDown, powerOn, blackoutT, streaks} · neoncity restore — the B27 neon metropolis (ring 4, SSW): 1.2 km needle towers outlined in light, equalizer windows on the beat, three-level expressways of light trails',
  { feature: NAME, aliases: ['metropolis'] },
);

registerAgentState(NAME, () => status());

registerCodex({
  id: 'B27',
  title: 'Neon metropolis',
  pitch: 'A city made of light. Turn the lights off. Permanently.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'Fly, drive the expressways, shoot, bomb, crash. Tab → Teleport → Neon metropolis (plaza, tower top, expressway, power plant)',
    pad: 'GOD → Teleport → Neon metropolis',
    phone: '☰ GOD → Teleport → Neon metropolis',
  },
  tryIt: 'neoncity goto plaza air 300 viper; wait 2; droneshow koi; weapon guided',
});
