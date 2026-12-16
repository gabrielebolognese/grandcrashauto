/**
 * S06 · Stadiums & arenas (feature `arenas`, slot postVehicle): stadiums with 12,000 fans doing the wave, a live match
 * and a scoreboard hanging on cables; racetracks; demolition-derby bowls. S01 lattice sites (gen.ts: placement, pads,
 * layouts) built by the structure streamer; the engine is ArenaSystem.ts (+ Stadium.ts, Match.ts, Crowd.ts, kit.ts).
 * Public API: ctx.features.arenas. Commands: `arenas`, `arena go|scoreboard|blackout|wave|goal|info`, `arenas reset`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import type { CommandTarget, ICommands } from '../../game/commands';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { guaranteedStructureSites, siteByKey } from '../structures/lattice';
import { registerStructureBuilder, type StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { ArenaSystem, type ArenasApi } from './ArenaSystem';
import { ARENAS } from './config';
import { ARENA_ICON, ARENA_KINDS, ARENA_LABEL, STADIUM, arenaKindOf, arenaSitesInRect, arenaTypeId, type ArenaKind } from './gen';
import type { Stadium } from './Stadium';
import type { Arena } from './types';

const NAME = 'arenas';

declare module '../../game/features' {
  interface FeatureMap {
    arenas: ArenasApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** S06: part of an arena broke (a stand section, a floodlight, the scoreboard). position LOCAL. */
    arenaBroken: { id: string; part: string; position: THREE.Vector3 };
  }
}

/** Kinds that have a builder today (the others still get their pads, roads and list entries). */
const BUILT: ReadonlySet<ArenaKind> = new Set<ArenaKind>(['stadium', 'track', 'derby']);

let sys: ArenaSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['S06'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new ArenaSystem(ctx);
    ctx.features.arenas = sys;
    return Object.assign(sys, { uiUpdate: () => wrapAgent(ctx) });
  },
});

// ─────────────────────────────── S01 builders ───────────────────────────────
function* none(): Generator<void, StructureInstance | null, void> {
  return null;
}
for (const k of ARENA_KINDS) {
  registerStructureBuilder(arenaTypeId(k), {
    viewDistance: () => (BUILT.has(k) ? (ARENAS.view[k] ?? 4000) * (gctx?.quality.level === 'low' ? ARENAS.lowMul : 1) : 0),
    build: (site: StructureSite) => (sys && BUILT.has(k) ? sys.build(site) : none()),
  });
}

// ─────────────────────────────── helpers ───────────────────────────────
const focusAbs = (ctx: GameContext) => {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
};
const fmtKm = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

const KIND_WORDS: Record<string, ArenaKind> = {
  stadium: 'stadium', stadiums: 'stadium', football: 'stadium', soccer: 'stadium', pitch: 'stadium', match: 'stadium', bowl: 'stadium', arena: 'stadium',
  track: 'track', racetrack: 'track', 'race track': 'track', circuit: 'track', race: 'track', raceway: 'track', speedway: 'track',
  derby: 'derby', 'derby bowl': 'derby', 'demolition derby': 'derby', demolition: 'derby', 'derby arena': 'derby',
};

/** Lattice arena sites known around the focus (cachedOnly: no terrain probes), nearest first. */
function known(ctx: GameContext, r = 60000): { site: StructureSite; kind: ArenaKind; dist: number }[] {
  const f = focusAbs(ctx);
  let list: StructureSite[] = [];
  try {
    list = arenaSitesInRect(f.x - r, f.z - r, f.x + r, f.z + r, [], true);
    const seen = new Set(list.map((s) => s.key));
    for (const g of guaranteedStructureSites()) if (arenaKindOf(g.type) && !seen.has(g.key) && Math.abs(g.ax - f.x) < r && Math.abs(g.az - f.z) < r) list.push(g);
  } catch {
    return [];
  }
  const out: { site: StructureSite; kind: ArenaKind; dist: number }[] = [];
  for (const site of list) {
    const kind = arenaKindOf(site.type);
    if (kind) out.push({ site, kind, dist: Math.sqrt((site.ax - f.x) ** 2 + (site.az - f.z) ** 2) });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

/** A site from a phrase: its key / place id, a kind word, 'nearest', a name part. */
function resolve(ctx: GameContext, words: readonly string[]): { site: StructureSite; kind: ArenaKind; dist: number } | null {
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  const all = known(ctx);
  if (!q || q === 'arenas' || q === 'arena') return all.find((e) => BUILT.has(e.kind)) ?? all[0] ?? null;
  const id = q.replace(/^arena-/, '');
  const exact = all.find((e) => e.site.key === id);
  if (exact) return exact;
  const kind = KIND_WORDS[q];
  if (kind) return all.find((e) => e.kind === kind) ?? null;
  const byName = all.find((e) => e.site.name.toLowerCase().includes(q));
  if (byName) return byName;
  try {
    const s = siteByKey(id);
    const k = s ? arenaKindOf(s.type) : null;
    if (s && k) {
      const f = focusAbs(ctx);
      return { site: s, kind: k, dist: Math.sqrt((s.ax - f.x) ** 2 + (s.az - f.z) ** 2) };
    }
  } catch {
    /* not a key */
  }
  return null;
}

const liveOf = (key: string): Arena | null => sys?.arenas.get(key) ?? null;
const nearestLive = (kind: ArenaKind): Arena | null => sys?.live().find((e) => e.arena.kind === kind)?.arena ?? null;

/** Site frame → ABSOLUTE. */
function siteAbs(s: StructureSite, x: number, z: number): { x: number; z: number } {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  return { x: s.ax + x * c + z * n, z: s.az - x * n + z * c };
}

/** Heading (deg, 0 = north = −Z) of a site-frame direction. */
function siteHeading(s: StructureSite, dx: number, dz: number): number {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  const wx = dx * c + dz * n, wz = -dx * n + dz * c;
  return ((Math.atan2(wx, -wz) * 180) / Math.PI + 360) % 360;
}

/** Where you arrive at an arena (site frame point + facing). */
function arrival(kind: ArenaKind, wrong = false): { x: number; z: number; dx: number; dz: number } {
  if (kind === 'stadium') return { x: 0, z: -STADIUM.pitchHZ - 2.5, dx: 0, dz: 1 };
  // track: the pit lane exit (the pack comes down the main straight toward +X) · wrong: ON the main straight facing the pack
  if (kind === 'track') return wrong ? { x: 260, z: 150, dx: -1, dz: 0 } : { x: -120, z: 132, dx: 1, dz: 0 };
  return { x: 0, z: 74, dx: 0, dz: -1 };
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'arenas — stadiums (a live match, 12,000 fans doing the wave), racetracks and demolition-derby bowls near you: distance + live state · ' +
  'arena go <stadium|track|derby|id> [air] — teleport there (stadium: on the touchline at halfway · track: the pit lane exit · derby: at the gate) · ' +
  'arena go track wrongway — on the main straight facing the pack (12 cars at 200 km/h) · ' +
  'arena scoreboard [cable 1-4] — shoot a cable: the giant scoreboard swings, drops onto the pitch and the floodlights die one tower at a time · ' +
  'arena blackout — the floodlights flicker out (lights on: arenas reset) · arena wave — start the wave now · arena goal — the home side scores · ' +
  'arenas reset — rebuild stands, floodlights, the scoreboard and every fan · arena info [id] · ' +
  'targets: target stadium (the pitch) · target scoreboard · target grandstand / stand · target floodlight · target racetrack · target derby';

function listArenas(ctx: GameContext): string {
  const all = known(ctx);
  if (!all.length) return 'no arenas known yet within 60 km (the scan is still settling: try again in a few seconds)';
  const lines: string[] = [];
  const per: Record<string, number> = {};
  for (const e of all) {
    per[e.kind] = (per[e.kind] ?? 0) + 1;
    if (per[e.kind] > 3) continue;
    const live = liveOf(e.site.key);
    const st = live ? live.state() : BUILT.has(e.kind) ? 'not loaded' : 'grounds ready (opening soon)';
    lines.push(`${ARENA_ICON[e.kind]} arena-${e.site.key} · ${e.site.name} · ${ARENA_LABEL[e.kind]} · ${fmtKm(e.dist)} · ${st}`);
  }
  return lines.join('\n');
}

function goArena(ctx: GameContext, words: string[]): string {
  const air = words.includes('air') || words.includes('sky');
  const wrong = words.includes('wrongway') || words.includes('wrong');
  const w = words.filter((x) => x !== 'air' && x !== 'sky' && x !== 'wrongway' && x !== 'wrong' && x !== 'way');
  const tp = ctx.features.teleport;
  if (!tp) return 'error: teleport is off (?no=teleport)';
  const e = resolve(ctx, w);
  if (!e) return `error: no ${w.join(' ') || 'arena'} known within 60 km (arenas)`;
  const s = e.site;
  if (air) {
    const a = s.yaw + Math.PI * 0.8;
    const x = s.ax + Math.sin(a) * 700, z = s.az + Math.cos(a) * 700;
    const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
    return tp.go({ name: s.name, icon: ARENA_ICON[e.kind], ax: x, az: z, heading }, { alt: 260, heading });
  }
  const A = arrival(e.kind, wrong);
  const p = siteAbs(s, A.x, A.z);
  const heading = siteHeading(s, A.dx, A.dz);
  return tp.go({ name: s.name, icon: ARENA_ICON[e.kind], ax: p.x, az: p.z, ay: s.ay, heading }, { alt: 'ground', heading, exact: true, y: s.ay });
}

function stadiumFor(ctx: GameContext, words: string[]): Stadium | string {
  const e = words.length ? resolve(ctx, words) : null;
  const a = e ? liveOf(e.site.key) : nearestLive('stadium');
  if (!a || a.kind !== 'stadium') return 'error: no stadium loaded near you (arena go stadium)';
  return a as Stadium;
}

function cmd(args: string[], raw: string, ctx: GameContext): string {
  if (!sys) return 'error: arenas are off (?no=arenas)';
  const plural = /^\s*arenas\b/i.test(raw);
  const a0 = args[0] ?? '';
  if (a0 === 'reset' || a0 === 'restore') return `♻️ ${sys.reset()} arena${sys.arenas.size === 1 ? '' : 's'} rebuilt`;
  if (plural && !a0) return listArenas(ctx);
  switch (a0) {
    case '':
    case 'list':
      return listArenas(ctx);
    case 'go':
    case 'teleport':
      return goArena(ctx, args.slice(1));
    case 'scoreboard':
    case 'board':
    case 'drop': {
      const s = stadiumFor(ctx, []);
      if (typeof s === 'string') return s;
      const n = parseInt(args[args.indexOf('cable') + 1] ?? '', 10);
      const k = Number.isFinite(n) && n >= 1 && n <= 4 ? n - 1 : Math.floor(Math.random() * 4);
      if (s.board !== 'hung') return `the scoreboard of ${s.name} is already ${s.board} (arenas reset)`;
      s.cutCable(k);
      return `🔩 cable ${k + 1} of ${s.name}'s scoreboard cut: it swings… then drops (the floodlights go one tower at a time)`;
    }
    case 'blackout':
    case 'lights': {
      const s = stadiumFor(ctx, []);
      if (typeof s === 'string') return s;
      s.blackoutNow();
      return `💡 ${s.name}: the floodlights flicker out one tower at a time (arenas reset brings them back)`;
    }
    case 'wave': {
      const s = stadiumFor(ctx, []);
      if (typeof s === 'string') return s;
      s.startWave();
      return `🌊 ${s.name}: 12,000 fans start the wave`;
    }
    case 'goal': {
      const s = stadiumFor(ctx, []);
      if (typeof s === 'string') return s;
      return s.forceGoal();
    }
    case 'info': {
      const e = resolve(ctx, args.slice(1));
      if (!e) return 'error: no such arena (arenas)';
      const live = liveOf(e.site.key);
      return `${ARENA_ICON[e.kind]} arena-${e.site.key} · ${e.site.name} · ${ARENA_LABEL[e.kind]} · ${fmtKm(e.dist)} · ring ${e.site.ring} · ${e.site.biome}${live ? ` · ${live.state()} · ${JSON.stringify(live.stats())}` : ''}`;
    }
    default: {
      // "arena stadium" = go
      const e = resolve(ctx, args);
      if (e) return goArena(ctx, args);
      return `error: ${DOC}`;
    }
  }
}

registerAgentCommand('arenas', cmd, DOC, { feature: NAME, aliases: ['arena', 'stadium', 'stadiums'] });

// ─────────────────────────────── targets (findTarget / towers.aimAt) ───────────────────────────────
/**
 * `target stadium` (the pitch centre) · `target scoreboard` · `target grandstand|stand` · `target floodlight` ·
 * `target racetrack|track` · `target derby` · `target arena-<key>`: a wrapper over Z00's findTarget (+ towers.aimAt for
 * the aim height), like the chain / farm / town words. TODO(Z00): a target registry.
 */
function wrapAgent(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __s06?: boolean }) | undefined;
  if (cmds && !cmds.__s06 && typeof cmds.findTarget === 'function') {
    cmds.__s06 = true;
    const of = cmds.findTarget.bind(cmds);
    cmds.findTarget = (words: readonly string[]) => {
      try {
        const t = arenaTarget(ctx, words);
        if (t) return t;
      } catch {
        /* fall through */
      }
      return of(words);
    };
  }
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __s06?: boolean }) | undefined;
  if (tw && !tw.__s06 && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const l = lastAim;
      if (l && Math.abs(l.x - ax) < 30 && Math.abs(l.z - az) < 30) return l.y;
      return oa(ax, az);
    };
    tw.__s06 = true;
  }
}

let lastAim: { x: number; y: number; z: number } | null = null;

const PART_WORDS: Record<string, string> = {
  scoreboard: 'scoreboard', jumbotron: 'scoreboard', screen: 'scoreboard', 'score board': 'scoreboard',
  grandstand: 'grandstand', stand: 'stand', stands: 'stand', 'the stands': 'stand', 'north stand': 'stand',
  floodlight: 'floodlight', floodlights: 'floodlight', 'floodlight tower': 'floodlight', 'light tower': 'floodlight',
  pitch: 'pitch', 'centre circle': 'pitch', 'center circle': 'pitch',
};

function arenaTarget(ctx: GameContext, words: readonly string[]): CommandTarget | null {
  const q = words.join(' ').trim().toLowerCase().replace(/^the /, '').replace(/^nearest /, '');
  if (!q) return null;
  const part = PART_WORDS[q];
  const kind = KIND_WORDS[q];
  const byId = q.startsWith('arena-') ? q.slice(6) : null;
  if (!part && !kind && !byId) return null;
  // a loaded arena knows its parts (live scoreboard pose, standing floodlights)
  if (part || kind === 'stadium') {
    const s = nearestLive('stadium');
    if (s) {
      const t = s.aim(part ?? 'pitch');
      if (t) {
        lastAim = { x: t.x, y: t.y, z: t.z };
        return { x: t.x, z: t.z, name: t.name };
      }
    }
    if (part === 'scoreboard' || part === 'floodlight') {
      // not loaded: the board hangs over the centre circle of the nearest stadium site
      const e = known(ctx).find((x) => x.kind === 'stadium');
      if (!e) return null;
      lastAim = { x: e.site.ax, y: e.site.ay + STADIUM.boardY, z: e.site.az };
      return { x: e.site.ax, z: e.site.az, name: `${e.site.name} scoreboard` };
    }
  }
  if (kind && kind !== 'stadium') {
    const a = nearestLive(kind);
    const t = a?.aim(kind === 'track' ? 'track' : 'ring');
    if (t) {
      lastAim = { x: t.x, y: t.y, z: t.z };
      return { x: t.x, z: t.z, name: t.name };
    }
  }
  const e = byId ? resolve(ctx, [byId]) : resolve(ctx, [q]);
  if (!e) return null;
  lastAim = { x: e.site.ax, y: e.site.ay, z: e.site.az };
  return { x: e.site.ax, z: e.site.az, name: e.site.name };
}

// ─────────────────────────────── places ───────────────────────────────
const placeCache = { t: -1e9, n: -1, list: [] as PlaceDef[] };
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const now = performance.now();
  if (now - placeCache.t < 2500 && placeCache.n === sys.arenas.size) return placeCache.list;
  const out: PlaceDef[] = [];
  const per: Record<string, number> = {};
  for (const e of known(ctx, 80000)) {
    if (!BUILT.has(e.kind)) continue;
    per[e.kind] = (per[e.kind] ?? 0) + 1;
    if (per[e.kind] > 4) continue;
    const s = e.site;
    const A = arrival(e.kind);
    const p = e.kind === 'stadium' ? { x: s.ax, z: s.az } : siteAbs(s, A.x, A.z);
    out.push({
      id: `arena-${s.key}`, name: s.name, icon: ARENA_ICON[e.kind], category: 'site', feature: NAME,
      ax: p.x, az: p.z, ay: s.ay, yaw: s.yaw, ring: s.ring,
      arrive: { heading: siteHeading(s, A.dx, A.dz) },
      blurb:
        e.kind === 'stadium' ? 'Live match · 12,000 fans · the scoreboard hangs on 4 cables'
          : e.kind === 'track' ? '2.2 km circuit · 12 cars racing at 200 km/h · two 300 m grandstands'
            : 'Demolition derby · 10 battered cars ramming nonstop · drive in to join',
    });
  }
  placeCache.t = now;
  placeCache.n = sys.arenas.size;
  placeCache.list = out;
  return out;
});

// ─────────────────────────────── god menu ───────────────────────────────
const godRun = (script: string) => () => {
  if (gctx) gctx.commands.run(script);
};
registerGodItem({ id: 'arenas.stadium', tab: 'world', section: 'Arenas', label: 'Stadium: walk onto the pitch mid-match', icon: '🏟️', feature: NAME, kind: 'button', onPress: godRun('arena go stadium'), command: 'arena go stadium' });
registerGodItem({ id: 'arenas.air', tab: 'world', section: 'Arenas', label: 'Above the stadium', icon: '🪂', feature: NAME, kind: 'button', onPress: godRun('arena go stadium air'), command: 'arena go stadium air' });
registerGodItem({ id: 'arenas.track', tab: 'world', section: 'Arenas', label: 'Racetrack: the pit lane mid-race', icon: '🏁', feature: NAME, kind: 'button', onPress: godRun('arena go track'), command: 'arena go track' });
registerGodItem({ id: 'arenas.derby', tab: 'world', section: 'Arenas', label: 'Derby bowl: drive into the ring', icon: '💥', feature: NAME, kind: 'button', onPress: godRun('arena go derby'), command: 'arena go derby' });
registerGodItem({ id: 'arenas.wave', tab: 'world', section: 'Arenas', label: 'Start the wave', icon: '🌊', feature: NAME, kind: 'button', onPress: godRun('arena wave'), command: 'arena wave' });
registerGodItem({ id: 'arenas.reset', tab: 'world', section: 'Arenas', label: 'Rebuild the arenas', icon: '♻️', feature: NAME, kind: 'button', onPress: godRun('arenas reset'), command: 'arenas reset' });
registerGodItem({ id: 'arenas.board', tab: 'chaos', section: 'Arenas', label: 'Scoreboard drop (cut a cable)', icon: '📺', feature: NAME, kind: 'button', onPress: godRun('arena scoreboard'), command: 'arena scoreboard' });
registerGodItem({ id: 'arenas.wrongway', tab: 'chaos', section: 'Arenas', label: 'Wrong way into the race pack', icon: '🏎️', feature: NAME, kind: 'button', onPress: godRun('arena go track wrongway'), command: 'arena go track wrongway' });
registerGodItem({ id: 'arenas.blackout', tab: 'chaos', section: 'Arenas', label: 'Floodlights out', icon: '💡', feature: NAME, kind: 'button', onPress: godRun('arena blackout'), command: 'arena blackout' });
registerGodItem({
  id: 'arenas.invasion', tab: 'chaos', section: 'Arenas', label: 'Pitch invasion: an airliner onto the pitch (night)', icon: '✈️', feature: NAME, kind: 'button',
  onPress: godRun('night; arena go stadium air; wait 3; fly airliner agl 30 target stadium in 10'),
  command: 'night; arena go stadium air; wait 3; fly airliner agl 30 target stadium in 10',
});

registerCodex({
  id: 'S06',
  title: 'Stadiums & arenas',
  pitch:
    'A full stadium mid-match, a race in progress, a derby that never stops. Every stadium has 12,000 fans doing the wave, 22 players chasing the ball, four 60 m floodlight towers and a giant scoreboard hanging on four cables over the centre circle. ' +
    'Crash an airliner onto the pitch: the players scatter, the stand you clip folds over and the fans fly. Shoot a cable and the scoreboard swings, drops and explodes while the floodlights die one tower at a time.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'No new keys: drive, fly or walk in (drive into the derby ring and the 10 cars come for you too). Tab ▸ Teleport ▸ Arenas · Tab ▸ World ▸ Arenas · Tab ▸ Chaos ▸ Arenas ▸ Wrong way into the race pack · shoot the scoreboard cables (J / left mouse)',
    pad: 'GOD ▸ Teleport ▸ Arenas · FIRE at the cables',
    phone: '☰ GOD ▸ Teleport ▸ Arenas · 🏟️ pins on the Map · FIRE at the cables',
  },
  tryIt: 'night; arena go stadium air; wait 3; fly airliner agl 30 target stadium in 10',
});

registerAgentState(NAME, () => {
  if (!sys) return null;
  const live = sys.live().slice(0, 4).map((e) => ({ id: `arena-${e.arena.key}`, kind: e.arena.kind, dist: Math.round(e.dist), state: e.arena.state() }));
  return { ...sys.stats, live };
});
