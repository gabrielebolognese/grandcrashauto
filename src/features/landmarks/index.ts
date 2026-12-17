/**
 * T3 · W05 · Landmark density guarantee: every 3 × 3 km cell of the world holds exactly one landmark chosen by its
 * biome (guyed radio masts, stone viaducts, grain elevators, ski-jump towers, balanced-rock arches, temple pyramids,
 * colossal skulls, neon pyramids… sea stacks / buoy towers / lighthouses on the water). The lattice is pure
 * (src/terrain/sites), the W04 giants runtime draws them to the horizon (instanced near / mid / far bands), collides
 * and breaks them (D01 / D03); this feature names them, logs discoveries and ruins (system.ts), lists them in
 * Teleport → Landmarks and on the map (ruins with a struck-through name), and speaks the command language:
 * `landmarks [n]`, `landmark go | random | info | fell | beacon | ruins`, the `landmark <…>` target phrase.
 */
import type { ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { LANDMARK_TYPES } from '../../terrain/sites/landmarkTypes';
import { LATTICE_STATS, landmarkAtCell, landmarkByKey } from '../../terrain/sites/lattice';
import type { LandmarkSite } from '../../terrain/sites/types';
import { compass, km, LandmarksSystem, type LiveLandmark } from './system';
import { len2 } from '../../core/math';

const NAME = 'landmarks';

declare module '../../game/features' {
  interface FeatureMap {
    landmarks: LandmarksSystem;
  }
}

let sys: LandmarksSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['W05'],
  slot: 'postVehicle',
  order: 3,
  create(ctx: GameContext) {
    sys = new LandmarksSystem(ctx);
    ctx.features.landmarks = sys;
    wrapLater(ctx);
    return sys;
  },
});

// ─────────────────────────────── resolving a landmark ───────────────────────────────

/** A landmark a command names: live (W04 knows it) or computed from the lattice (far / not loaded). */
interface Target {
  key: string;
  name: string;
  typeId: string;
  label: string;
  icon: string;
  biome: string;
  ax: number;
  ay: number;
  az: number;
  height: number;
  state: string;
  /** W04 display id (giant id) for fell. */
  id: string;
  live: LiveLandmark | null;
}

function fromLive(l: LiveLandmark): Target {
  const t = l.meta.type;
  return { key: l.meta.key, name: l.meta.name, typeId: t.id, label: t.label, icon: t.icon, biome: l.meta.biomeKey, ax: l.view.ax, ay: l.view.ay, az: l.view.az, height: l.view.height, state: l.view.state, id: l.view.id, live: l };
}

function fromSite(s: LandmarkSite): Target {
  const t = s.type;
  return { key: s.key, name: s.name, typeId: t.id, label: t.label, icon: t.icon, biome: s.biomeKey, ax: s.ax, ay: s.ay, az: s.az, height: s.height, state: sys?.ruins.has(s.key) ? 'ruin' : 'standing', id: Math.round(s.id).toString(36), live: null };
}

/** Make sure the live list is filled around the player (right after a teleport the W04 job may still be running). */
function liveList(ctx: GameContext): readonly LiveLandmark[] {
  if (!sys) return [];
  if (!sys.live.length) {
    const p = sys.playerAbs();
    ctx.terrain?.giants?.ensureAround(p.x, p.z, true); // 9 km on the main thread, only while the worker job is elsewhere
    sys.scan();
  }
  return sys.live;
}

const typeMatch = (q: string, l: LiveLandmark) => {
  const t = l.meta.type;
  return t.id.toLowerCase() === q || t.id.toLowerCase().includes(q) || t.label.toLowerCase().includes(q) || t.noun.toLowerCase() === q;
};

/** The landmark a phrase names, nearest first: nearest · lm-<i>_<j> · a type word (mast, arch…) · (part of) a name. */
function resolve(ctx: GameContext, words: readonly string[], standingOnly = false): Target | null {
  const q = words.join(' ').trim().toLowerCase().replace(/^lm\./, 'lm-');
  const L = liveList(ctx);
  const ok = (l: LiveLandmark) => !standingOnly || l.view.state === 'standing';
  if (!q || q === 'nearest' || q === 'near' || q === 'any' || q === 'next') {
    const l = L.find(ok);
    return l ? fromLive(l) : null;
  }
  if (/^lm-(-?\d+)_(-?\d+)$/.test(q)) {
    const l = L.find((x) => x.meta.key === q);
    if (l) return fromLive(l);
    const s = landmarkByKey(q);
    return s ? fromSite(s) : null;
  }
  let l = L.find((x) => ok(x) && typeMatch(q, x));
  if (!l && q.length >= 3) l = L.find((x) => ok(x) && x.meta.name.toLowerCase().includes(q));
  if (!l && q.length >= 3) l = L.find((x) => x.meta.name.toLowerCase().includes(q));
  return l ? fromLive(l) : null;
}

/** Arrive to look at it: `back` m out on the player's side, facing it. */
function viewpoint(t: Target, from: { x: number; z: number }, back: number): { x: number; z: number; heading: number } {
  let dx = from.x - t.ax;
  let dz = from.z - t.az;
  const l = len2(dx, dz);
  if (l < 1) {
    dx = 0;
    dz = 1;
  } else {
    dx /= l;
    dz /= l;
  }
  const x = t.ax + dx * back;
  const z = t.az + dz * back;
  const heading = ((Math.atan2(t.ax - x, -(t.az - z)) * 180) / Math.PI + 360) % 360;
  return { x, z, heading: Math.round(heading) };
}

function line(t: Target, d: number, bearing: number): string {
  return `${t.key}  ${t.icon} ${t.name} · ${t.label} · ${t.biome} · ${km(d)} ${compass(bearing)} (${Math.round(bearing)}°) · ${Math.round(t.height)} m · ${t.state === 'standing' ? 'standing' : 'ruin'}`;
}

// ─────────────────────────────── commands ───────────────────────────────

function landmarksCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: landmarks not available';
  // T1 hook (HEALTH-511): a kind word (`landmarks arch`) is G12's catalogue, now the `sights` command
  if (args[0] && !/^\d+$/.test(args[0]) && ctx.commands.has('sights')) return ctx.commands.exec(`sights ${args.join(' ')}`);
  const n = Math.max(1, Math.min(40, parseInt(args[0] ?? '5', 10) || 5));
  const L = liveList(ctx);
  const rows = L.slice(0, n).map((l) => line(fromLive(l), l.d, l.bearing));
  const S = sys.stats;
  const head = `landmarks: ${S.live} live within ${km(CONFIG.terrain.sites.reach)} (one per ${km(CONFIG.terrain.sites.cell)} cell) · discovered ${S.discovered} · ruins ${S.destroyed} · smoking ${S.smoking}`;
  if (!rows.length) return `${head}\nnone loaded here yet (the terrain is still streaming, or this is a flat world): try again in a second`;
  return [head, ...rows].join('\n');
}

function go(ctx: GameContext, t: Target, args: string[]): string {
  const p = sys!.playerAbs();
  const ai = args.indexOf('agl');
  const car = args.includes('car') || args.includes('ground');
  const jet = args.includes('jet') || args.includes('viper');
  const agl = ai >= 0 && Number.isFinite(parseFloat(args[ai + 1] ?? '')) ? Math.max(0, parseFloat(args[ai + 1])) : car ? 0 : 300;
  const v = viewpoint(t, p, car ? Math.max(500, t.height * 3) : 2000);
  let r: string;
  if (jet) r = ctx.commands.exec(`fly viper agl ${Math.max(60, Math.round(agl))} heading ${v.heading} at ${Math.round(v.x)} ${Math.round(v.z)}`);
  else {
    if (car && ctx.control?.active?.id !== 'car') ctx.commands.exec('become car');
    r = ctx.commands.exec(`teleport at ${Math.round(v.x)} ${Math.round(v.z)} agl ${Math.round(agl)} heading ${v.heading}`);
  }
  if (r.startsWith('error')) return r;
  return `${t.icon} facing ${t.name} (${t.label}, ${Math.round(t.height)} m, ${t.key}) from ${km(len2(v.x - t.ax, v.z - t.az))}, ${Math.round(agl)} m up${jet ? ' in a Viper' : ''}`;
}

/** A random landmark within km (≥ 4 km away): live ones first, else a random lattice cell (computed here). */
function randomTarget(ctx: GameContext, kmMax: number): Target | null {
  const p = sys!.playerAbs();
  const R = kmMax * 1000;
  const L = liveList(ctx).filter((l) => l.view.state === 'standing' && l.d >= 4000 && l.d <= R);
  // beyond the live reach: half of the time (or when nothing is live) a cell further out
  if (L.length && (R <= CONFIG.terrain.sites.reach || Math.random() < 0.5)) return fromLive(L[Math.floor(Math.random() * L.length)]);
  const C = CONFIG.terrain.sites.cell;
  for (let k = 0; k < 10; k++) {
    const a = Math.random() * Math.PI * 2;
    const r = 4000 + Math.sqrt(Math.random()) * Math.max(0, R - 4000);
    const s = landmarkAtCell(Math.floor((p.x + Math.sin(a) * r) / C), Math.floor((p.z - Math.cos(a) * r) / C));
    if (s && !sys!.ruins.has(s.key)) return fromSite(s);
  }
  return L.length ? fromLive(L[0]) : null;
}

/** Landmarks computed on the main thread for commands (aim heights for far targets W04 hasn't loaded yet). */
const aimCache = new Map<string, { ax: number; az: number; y: number }>();
function remember(t: Target): void {
  if (aimCache.size > 40) aimCache.clear();
  aimCache.set(`${Math.round(t.ax)}|${Math.round(t.az)}`, { ax: t.ax, az: t.az, y: t.ay + t.height * 0.6 });
}

function landmarkCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: landmarks not available';
  const sub = (args[0] ?? '').toLowerCase();
  const rest = args.slice(1);
  const keys = ['agl', 'jet', 'car', 'viper', 'ground', 'n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west'];
  const phrase = (a: string[]) => {
    const out: string[] = [];
    for (let i = 0; i < a.length; i++) {
      if (keys.includes(a[i])) {
        if (a[i] === 'agl') i++;
        continue;
      }
      out.push(a[i]);
    }
    return out;
  };
  const p = sys.playerAbs();
  if (sub === 'go' || sub === 'goto' || sub === 'tp' || sub === 'view') {
    const t = resolve(ctx, phrase(rest));
    if (!t) return 'error: no landmark like that within reach ("landmarks" lists them: key, name or a type word like mast, arch, viaduct)';
    return go(ctx, t, rest);
  }
  if (sub === 'random') {
    const k = Math.max(5, Math.min(200, parseFloat(rest[0] ?? '50') || 50));
    const t = randomTarget(ctx, k);
    if (!t) return 'error: no landmark found within that range';
    remember(t);
    const d = len2(t.ax - p.x, t.az - p.z);
    const r = ctx.commands.exec(`fly viper target ${Math.round(t.ax)} ${Math.round(t.az)} in 12`);
    if (r.startsWith('error')) return r;
      return `🎯 ${t.icon} ${t.name} (${t.label}, ${Math.round(t.height)} m, ${t.key}) · ${km(d)} from you · Viper diving at it, impact in ~12 s`;
  }
  if (sub === 'fell' || sub === 'topple' || sub === 'down' || sub === 'destroy' || sub === 'blow') {
    const t = resolve(ctx, phrase(rest), true);
    if (!t || !t.live) return 'error: no standing landmark like that within reach (landmarks lists them)';
    // W05-b: structure proxies break through their own module (the real thing is built within a few km)
    const px = t.live.meta.type.proxy;
    if (px) {
      const how = px === 'arch' ? 'arch go; arch collapse' : px === 'garden' ? 'pillars go; pillars topple' : px === 'riverboat' ? 'riverboat go; riverboat blast' : px === 'liftbridge' ? 'liftbridge go; liftbridge blow' : 'ropebridge go; ropebridge cut';
      return `${t.icon} ${t.name} is a ${t.label.toLowerCase()} built where you are: "${how}" brings it down (it joins the ruin log)`;
    }
    const DIRS: Record<string, [number, number]> = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [0.7071, -0.7071], nw: [-0.7071, -0.7071], se: [0.7071, 0.7071], sw: [-0.7071, 0.7071], north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
    const dw = rest.find((x) => DIRS[x]);
    const [dx, dz] = dw ? DIRS[dw] : [0, 0];
    const g = ctx.terrain?.giants?.fell(t.id, dx, dz, p.x, p.z);
    if (!g) return `error: ${t.name} could not be brought down (already ${t.state}?)`;
    const how = t.live.meta.type.rule.breaks === 'shatter' ? 'shatters' : `goes over ${dw ? dw.toUpperCase() : 'away from you'}`;
    return `💥 ${t.icon} ${t.name} (${t.label}, ${km(t.live.d)} ${compass(t.live.bearing)}): the base blows and it ${how} · it joins the ruin log`;
  }
  if (sub === 'beacon' || sub === 'flare') {
    const t = resolve(ctx, phrase(rest));
    if (!t || !t.live) return 'error: no landmark like that within reach';
    sys.flare(t.live);
    return `🔆 beacon over ${t.name} (${km(t.live.d)} ${compass(t.live.bearing)})`;
  }
  if (sub === 'ruins' || sub === 'log') {
    const list = Array.from(sys.ruins.values());
    if (!list.length) return 'ruin log: empty (bring a landmark down: "landmark fell nearest", or fly into one)';
    return [`ruin log: ${list.length}`, ...list.map((e) => `${e.key}  ☠ ${e.name} · ${e.type} · ${km(len2(e.ax - p.x, e.az - p.z))} away · down ${Math.round(sys!.ruinAge(e))} s ago${sys!.ruinAge(e) < 600 ? ' · smoking' : ''}`)].join('\n');
  }
  if (sub === 'types') return `landmark types: ${LANDMARK_TYPES.map((t) => `${t.icon} ${t.id} (${t.label})`).join(' · ')}`;
  // `landmark info <q>` / `landmark <q>`
  const t = resolve(ctx, phrase(sub === 'info' ? rest : args));
  if (!t) return 'error: landmark go <key | name | type | nearest> [agl N] [jet | car] · landmark random [km] · landmark fell <…> [n|e|s|w] · landmark info <…> · landmark beacon <…> · landmark ruins · landmark types';
  const d = len2(t.ax - p.x, t.az - p.z);
  const b = ((Math.atan2(t.ax - p.x, -(t.az - p.z)) * 180) / Math.PI + 360) % 360;
  return line(t, d, b);
}

registerAgentCommand('landmarks', landmarksCmd, 'landmarks [n] · the n nearest landmarks (one in every 3 km cell, picked by the biome): key name · type · biome · distance bearing · height · standing / ruin, plus discovered / ruin counts', { feature: NAME });
registerAgentCommand('landmark', landmarkCmd, 'landmark go <key | name | type | nearest> [agl N] [jet | car] · arrive 2 km out facing it (agl 300 default; jet = in a Viper, car = on the ground 500 m+ out) · landmark random [km] · a random one within km (default 50, ≥ 4 km away) and a Viper diving at it (impact ~12 s) · landmark fell <…> [n|e|s|w] · blow its base: masts / towers topple (D03), arches / pyramids / skulls shatter · landmark info <…> · landmark beacon <…> · landmark ruins · landmark types · type words: mast, viaduct, elevator, windmill, tower, stacks, jump, arch, temple, skull, pyramid, spire, needle, stele, buoy, light…', { feature: NAME });

// ─────────────────────────────── target phrase + aim ───────────────────────────────

/**
 * TODO(Z00): a target / aim provider registry. Until then wrap `commands.findTarget` (the `landmark <…>` phrase and
 * landmark names: the plane aims at the landmark, not at the Teleport viewpoint) and `towers.aimAt` (60 % of a far
 * landmark W04 hasn't loaded yet), like the giants feature does.
 */
function wrapLater(ctx: GameContext): void {
  let tries = 0;
  const tick = () => {
    if (wrap(ctx) || ++tries > 600) return;
    setTimeout(tick, 100);
  };
  setTimeout(tick, 0);
}

function wrap(ctx: GameContext): boolean {
  const cmds = ctx.commands as (ICommands & { __w05?: boolean }) | undefined;
  if (cmds && !cmds.__w05 && typeof cmds.findTarget === 'function') {
    const orig = cmds.findTarget.bind(cmds);
    cmds.findTarget = (words: readonly string[]) => {
      const w0 = (words[0] ?? '').toLowerCase();
      if (sys && (w0 === 'landmark' || w0 === 'landmarks' || w0.startsWith('lm-') || w0.startsWith('lm.'))) {
        const t = resolve(ctx, w0.startsWith('lm') ? words : words.slice(1), true);
        if (t) {
          remember(t);
          return { x: t.ax, z: t.az, name: `${t.name} (${t.label.toLowerCase()})` };
        }
      }
      // a landmark's name: the landmark itself (the Teleport place sits at its viewpoint)
      const q = words.join(' ').trim().toLowerCase();
      if (sys && q.length >= 5 && !/^-?\d/.test(q)) {
        const l = sys.live.find((x) => x.meta.name.toLowerCase() === q) ?? sys.live.find((x) => x.meta.name.toLowerCase().includes(q));
        if (l) return { x: l.view.ax, z: l.view.az, name: l.meta.name };
      }
      return orig(words);
    };
    cmds.__w05 = true;
  }
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __w05?: boolean }) | undefined;
  if (tw && !tw.__w05 && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const r = oa(ax, az);
      if (r !== null && r !== undefined) return r;
      for (const e of aimCache.values()) if (Math.abs(e.ax - ax) < 40 && Math.abs(e.az - az) < 40) return e.y;
      return null;
    };
    tw.__w05 = true;
  }
  return !!(cmds?.__w05 && (tw?.__w05 || !ctx.towers));
}

// ─────────────────────────────── Teleport → Landmarks + map pins ───────────────────────────────

const strike = (s: string) => Array.from(s).map((c) => (c === ' ' ? c : c + '\u0336')).join('');
let placeCache: { t: number; x: number; z: number; ruins: number; list: PlaceDef[] } = { t: -1e9, x: 0, z: 0, ruins: -1, list: [] };

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.game || !ctx.origin) return [];
  const p = sys.playerAbs();
  const now = performance.now();
  const c = placeCache;
  if (now - c.t < 2000 && len2(p.x - c.x, p.z - c.z) < 500 && c.ruins === sys.ruins.size) return c.list;
  const list: PlaceDef[] = [];
  const seen = new Set<string>();
  for (const l of sys.live) {
    if (list.length >= 20) break;
    const t = fromLive(l);
    if (sys.ruins.has(t.key)) continue;
    const v = viewpoint(t, p, 1600);
    seen.add(t.key);
    list.push({
      id: `lm.${t.key.slice(3)}`,
      name: t.name,
      icon: t.icon,
      category: 'site',
      feature: NAME,
      ax: v.x,
      az: v.z,
      ring: l.meta.ring,
      blurb: `${t.label} · ${Math.round(t.height)} m · ${km(l.d)} ${compass(l.bearing)} · ${t.state === 'standing' ? 'standing' : 'ruin'} · arrive 1.6 km out, facing it`,
      arrive: { agl: 300, heading: v.heading },
    });
  }
  // the ruin log: every landmark you brought down, a smoking ruin for 10 minutes, then a cold one
  for (const e of sys.ruins.values()) {
    if (seen.has(e.key)) continue;
    const smoking = sys.ruinAge(e) < 600;
    const d = len2(e.ax - p.x, e.az - p.z);
    list.push({
      id: `lm.${e.key.slice(3)}`,
      name: strike(e.name),
      icon: smoking ? '🔥' : '🏚️',
      category: 'site',
      feature: NAME,
      ax: e.ax + 900,
      az: e.az,
      blurb: `ruin of ${e.name} · ${km(d)} away · ${smoking ? 'still smoking' : 'cold'}`,
      arrive: { agl: 250, heading: 270 }, // 900 m east of it, facing west
    });
  }
  placeCache = { t: now, x: p.x, z: p.z, ruins: sys.ruins.size, list };
  return list;
}, { feature: NAME }));

// ─────────────────────────────── Codex + gca.json ───────────────────────────────

registerCodex({
  id: 'W05',
  title: 'Landmarks everywhere',
  pitch: 'One landmark every 3 km: aim at the horizon, there is always a target. Every 3 × 3 km of the world holds exactly one, picked by the land it stands in: guyed 300 m radio masts, stone viaducts, grain elevators, windmills and cooling towers near the city, ski-jump towers in the alps, balanced-rock arches in the red desert, temple pyramids in the jungle, colossal skulls in the bone wastes, neon pyramids in the neon realm, sea stacks, buoy towers and lighthouses on the water. Each has a name, a silhouette you can read from 20 km and a red light at night. Pass within 2 km and a beacon of light marks your discovery; bring one down and it goes into the ruin log: a smoke column marks it for 10 minutes, a sooty ruin stump stays on the skyline (its embers glow at night) and its map pin turns into a struck-through ruin. Wide ones (cooling towers, pyramids, skulls) stand on levelled terrain pads; the violet forest\'s Lavender Arches and Pillar Gardens and the jungle\'s rope bridges are landmarks too.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · fly or drive at any silhouette on the horizon · Tab → Teleport → Landmarks (the nearest 20, ruins too)',
    pad: 'No new buttons · GOD → Teleport → Landmarks',
    phone: 'No new buttons · ☰ GOD → Teleport → Landmarks, or tap a landmark pin on the map',
  },
  tryIt: 'day; landmark random 30',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  return {
    nearest: sys.live.slice(0, 5).map((l) => ({ key: l.meta.key, name: l.meta.name, type: l.meta.type.id, dist: Math.round(l.d), state: l.view.state })),
    discovered: sys.discovered.size,
    destroyed: sys.ruins.size,
    smoking: sys.stats.smoking,
    live: sys.stats.live,
    suppressed: sys.stats.suppressed,
    lattice: { ...LATTICE_STATS, ms: Math.round(LATTICE_STATS.ms) },
  };
});
