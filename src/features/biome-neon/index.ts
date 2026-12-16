/**
 * B23 · Neon realm (feature `neon`, folder biome-neon = the def's `live` module). Due south past 700 km: eternal night,
 * a glowing grid in five colour districts, the bass drop on every big explosion, grid burns. The look of the ground
 * and scatter is the biome def (src/terrain/biomes/defs/b23-neon.ts + src/terrain/neon). Commands: `neon`, `district`,
 * `drop`. Places: one per colour district of the nearest realm. Codex B23. State: gca.json().features.neon.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, type PlaceDef } from '../../game/registry';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { nearestDistrictOf, neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_ICONS, NEON_DISTRICT_KEYS, NEON_DISTRICT_NAMES, neonDistrictIndex } from '../../terrain/neon/kit';
import type { ICommands } from '../../game/commands';
import { NEON_CFG } from './config';
import { KIND_GRAND, KIND_PYRAMID, KIND_RING, nearestGrand, nearestItem, type NeonItem } from './gen';
import { NeonRealm, type NeonRealmApi } from './realm';

const NAME = 'neon';

declare module '../../game/features' {
  interface FeatureMap {
    neon: NeonRealmApi;
  }
}

let sys: NeonRealm | null = null;

registerFeature({
  name: NAME,
  ids: ['B23'],
  slot: 'fx',
  order: 5,
  create(ctx: GameContext) {
    sys = new NeonRealm(ctx);
    // after the wonders' own wrap (their first update runs before ours): neon phrases answer first
    sys.onFirst = () => wrapNeonTargets(ctx);
    ctx.features.neon = sys;
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

const NEON_IDX = biomeIndexOf('neon');
const MIX = newBiomeMix();
const DQ = newNeonDistrict();

/** Focus (controlled thing, else camera), ABSOLUTE. */
function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
}

/** Is an ABSOLUTE point solidly inside the neon realm? (forced worlds: everywhere) */
function inNeon(ax: number, az: number): boolean {
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === NEON_IDX && m.t < 0.4;
}

/**
 * The realm to work in: the player's own spot when they are in it, else the nearest neon realm site (terrain's
 * findBiome, cached there). ABSOLUTE, null when no realm is known.
 */
function realmFrom(ctx: GameContext): { x: number; z: number; here: boolean } | null {
  const p = focusAbs(ctx);
  if (inNeon(p.x, p.z)) return { x: p.x, z: p.z, here: true };
  const s = ctx.terrain?.findBiome?.('neon', p.x, p.z);
  return s ? { x: s.ax, z: s.az, here: false } : null;
}

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const DOUT = { x: 0, z: 0, i: 0, j: 0 };

/** The nearest district of a colour inside the realm (ABSOLUTE site), or null. */
function districtSite(ctx: GameContext, index: number): { x: number; z: number; dist: number; from: { x: number; z: number; here: boolean } } | null {
  const r = realmFrom(ctx);
  if (!r) return null;
  const d = nearestDistrictOf(index, r.x, r.z, DOUT, CONFIG.game.seed, inNeon);
  if (d < 0) return null;
  return { x: DOUT.x, z: DOUT.z, dist: d, from: r };
}

// ─────────────────────────────── places: the colour districts ───────────────────────────────

let placeCache: { x: number; z: number; list: PlaceDef[] } | null = null;
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = focusAbs(ctx);
  if (placeCache && Math.hypot(placeCache.x - p.x, placeCache.z - p.z) < 5000) return placeCache.list;
  const list: PlaceDef[] = [];
  for (let k = 0; k < 5; k++) {
    const s = districtSite(ctx, k);
    if (!s) continue;
    list.push({
      id: `neon.district.${NEON_DISTRICT_KEYS[k]}`,
      name: `Neon realm · ${NEON_DISTRICT_NAMES[k]} district`,
      icon: NEON_DISTRICT_ICONS[k],
      category: 'biome',
      feature: NAME,
      ax: s.x,
      az: s.z,
      ring: 4,
      blurb: `The ${NEON_DISTRICT_NAMES[k].toLowerCase()} quarter of the neon realm: its grid, palms and pylons glow ${NEON_DISTRICT_KEYS[k]}`,
      arrive: { agl: 300, heading: 180 },
    });
  }
  placeCache = { x: p.x, z: p.z, list };
  return list;
}, { feature: NAME }));

// ─────────────────────────────── places: the landmarks ───────────────────────────────

let landCache: { x: number; z: number; list: PlaceDef[] } | null = null;
registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = focusAbs(ctx);
  if (landCache && Math.hypot(landCache.x - p.x, landCache.z - p.z) < 5000) return landCache.list;
  const list: PlaceDef[] = [];
  const r = realmFrom(ctx);
  const g = r ? nearestGrand(r.x, r.z, 3) : null;
  if (g) {
    list.push({
      id: 'neon.grandPyramid', name: 'Neon Grand Pyramid', icon: '🔺', category: 'biome', feature: NAME,
      ax: g.grand.ax, az: g.grand.az - 4500, ring: 4,
      blurb: 'A 1.2 km glass pyramid, all five district colours stacked, the retro sun behind it',
      arrive: { agl: 600, heading: 180 },
    });
    if (g.gate) {
      list.push({
        id: 'neon.sunGate', name: 'Sun Gate', icon: '🌅', category: 'biome', feature: NAME,
        ax: g.gate.ax, az: g.gate.az - 1300, ring: 4,
        blurb: 'A 460 m neon arch that frames the retro sun when you look south through it',
        arrive: { agl: 120, heading: 180 },
      });
    }
    if (g.road) {
      // dropped onto the deck (5 m up) heading east along the ring, rolling
      list.push({
        id: 'neon.ringRoad', name: 'Neon Ring Road', icon: '⭕', category: 'biome', feature: NAME,
        ax: g.road.ax, az: g.road.az + g.road.size, ay: g.road.ay + 5, ring: 4,
        blurb: 'A 3 km ring road floating 55 m above the glass on glowing pylons: drive it, blow a gap in it, jump it',
        arrive: { heading: 90, speed: 25 },
      });
    }
    if (g.well) {
      list.push({
        id: 'neon.lightwell', name: 'Lightwell', icon: '🔦', category: 'biome', feature: NAME,
        ax: g.well.ax - 1800, az: g.well.az + 1800, ring: 4,
        blurb: 'A beam of white light 5 km into the sky (fly through it)',
        arrive: { agl: 300, heading: 45 },
      });
    }
  }
  landCache = { x: p.x, z: p.z, list };
  return list;
}, { feature: NAME }));

/** Where to look for things: the player in the realm, else the realm centre. */
function refPoint(ctx: GameContext): { x: number; z: number; here: boolean } | null {
  return realmFrom(ctx);
}

/** The pyramid a phrase means: 'grand' → the Grand Pyramid; else the biggest pyramid ≤ 4 km away, else the nearest. */
function pickPyramid(ctx: GameContext, words: readonly string[]): NeonItem | null {
  const r = refPoint(ctx);
  if (!r) return null;
  if (words.includes('grand') || words.includes('great')) return nearestGrand(r.x, r.z, 3)?.grand ?? null;
  let best: NeonItem | null = null;
  const C = 1500;
  for (let i = Math.floor((r.x - 4000) / C); i <= Math.floor((r.x + 4000) / C); i++) {
    for (let j = Math.floor((r.z - 4000) / C); j <= Math.floor((r.z + 4000) / C); j++) {
      const it = nearestItem(KIND_PYRAMID, (i + 0.5) * C, (j + 0.5) * C, 0);
      if (!it || sys?.kit.broken.has(it.key)) continue;
      if (Math.hypot(it.ax - r.x, it.az - r.z) > 4000) continue;
      if (!best || it.size > best.size) best = it;
    }
  }
  if (best) return best;
  const n = nearestItem(KIND_PYRAMID, r.x, r.z, 6);
  return n && !sys?.kit.broken.has(n.key) ? n : null;
}

// ─────────────────────────────── commands ───────────────────────────────

function neonCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon realm is not running';
  const sub = args[0] ?? 'status';
  if (sub === 'sky') {
    const m = args[1];
    if (m === 'on' || m === 'off' || m === 'auto') {
      NEON_CFG.sky = m;
      return `neon sky ${m}${m === 'on' ? ' (eternal night everywhere)' : m === 'off' ? ' (the real time of day, even in the realm)' : ' (the neon biomes)'}`;
    }
    return 'error: neon sky on|off|auto';
  }
  if (sub === 'pulse' || sub === 'beat') {
    const m = args[1];
    if (m === 'on' || m === 'off') {
      NEON_CFG.pulse = m === 'on';
      return `realm pulse ${m}`;
    }
    return 'error: neon pulse on|off';
  }
  if (sub === 'burns' && args[1] === 'clear') {
    sys.burn.clear();
    return 'grid burns cleared';
  }
  if (sub === 'bpm') {
    const v = parseFloat(args[1] ?? '');
    if (!(v >= 30 && v <= 240)) return 'error: neon bpm <30..240>';
    NEON_CFG.bpm = v;
    return `realm beat ${v} BPM`;
  }
  const p = focusAbs(ctx);
  const d = neonDistrictAt(p.x, p.z, DQ);
  const here = inNeon(p.x, p.z);
  const r = here ? null : ctx.terrain?.findBiome?.('neon', p.x, p.z);
  const st = sys.state();
  return [
    here ? `🌃 in the neon realm · ${NEON_DISTRICT_ICONS[d.index]} ${NEON_DISTRICT_NAMES[d.index]} district (border ${km(Math.max(0, d.edge))} away)` : r ? `🌃 the neon realm is ${km(Math.hypot(r.ax - p.x, r.az - p.z))} away (biome go neon)` : '🌃 no neon realm found',
    `sky ${st.sky} (${st.skyMode}) · beat ${st.bpm} BPM · drops ${st.drops} · grid burns ${st.burns}`,
    'neon [status | sky on|off|auto | bpm N | pulse on|off | burns clear] · district <colour> · drop [boom] · pyramid [go|break] · whale [go]',
  ].join('\n');
}

function districtCmd(args: string[], _raw: string, ctx: GameContext): string {
  const w = args[0];
  if (!w) {
    const p = focusAbs(ctx);
    const d = neonDistrictAt(p.x, p.z, DQ);
    return `${NEON_DISTRICT_ICONS[d.index]} ${NEON_DISTRICT_NAMES[d.index]} (${NEON_DISTRICT_KEYS[d.index]})${inNeon(p.x, p.z) ? '' : ' — you are not in the neon realm (district <colour> takes you there)'}`;
  }
  const k = neonDistrictIndex(w);
  if (k < 0) return 'error: district <pink|green|cyan|orange|uv> [agl N]';
  const ai = args.indexOf('agl');
  const agl = ai >= 0 ? Math.max(0, parseFloat(args[ai + 1] ?? '') || 0) : 300;
  const s = districtSite(ctx, k);
  if (!s) return 'error: no neon realm found';
  const rep = ctx.commands.exec(`teleport at ${Math.round(s.x)} ${Math.round(s.z)} agl ${Math.round(agl)} heading 180`);
  if (rep.startsWith('error')) return rep;
  return `${NEON_DISTRICT_ICONS[k]} ${NEON_DISTRICT_NAMES[k]} district · ${km(s.dist)} from ${s.from.here ? 'you' : 'the realm centre'} · ${Math.round(agl)} m up, facing the retro sun`;
}

const _fw = new THREE.Vector3();
const _pt = new THREE.Vector3();

/** Where the camera looks: the first ground point along its forward ray (≤ 4 km), else 400 m ahead. LOCAL. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_fw);
  // solid things first (the Ring Road's deck, pyramids, buildings), then the terrain
  let solid = Infinity;
  try {
    const hit = ctx.physics.raycast(cam.position, _fw, 4000);
    if (hit && hit.toi > 15) solid = hit.toi;
  } catch {
    /* physics not ready */
  }
  for (let d = 20; d <= Math.min(4000, solid); d += d < 400 ? 10 : 40) {
    out.copy(cam.position).addScaledVector(_fw, d);
    let g = -1e9;
    try {
      g = ctx.world.groundHeightAt(out.x, out.z);
    } catch {
      break;
    }
    if (out.y <= g) {
      out.y = g;
      return out;
    }
  }
  if (solid < Infinity) return out.copy(cam.position).addScaledVector(_fw, solid);
  out.copy(cam.position).addScaledVector(_fw.setY(0).normalize(), 400);
  try {
    out.y = ctx.world.groundHeightAt(out.x, out.z);
  } catch {
    /* keep */
  }
  return out;
}

function dropCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon realm is not running';
  const p = crosshair(ctx, _pt);
  const boom = args.includes('boom') || args.includes('blast');
  if (boom && ctx.fx.blast) {
    ctx.fx.blast({ position: p.clone(), tier: 'huge', style: 'neon', source: 'neon.drop' });
  }
  // the blast drops the bass by itself in the realm; force it anyway (outside the realm, or no F01)
  sys.drop(p, boom ? 120 : 80);
  const d = ctx.engine.camera.position.distanceTo(p);
  return `💥 bass drop ${km(d)} ahead${boom ? ' with a neon blast' : ''} · the grid ripples out at ${NEON_CFG.waveSpeed} m/s${sys.weight < 0.5 ? ' (outside the realm: no grid to ripple; biome go neon)' : ''}`;
}

registerAgentCommand('neon', neonCmd, 'neon [status | sky on|off|auto | bpm N | pulse on|off | burns clear] · the neon realm (B23): where it is, your colour district, the sky (the W07 eternal neon night), the beat, bass drops and grid burns', { feature: NAME });
registerAgentCommand('district', districtCmd, 'district [pink|green|cyan|orange|uv] [agl N] · the neon realm\'s colour districts: no argument = the one you are in; a colour = teleport into it, 300 m up, facing the retro sun', { feature: NAME, aliases: ['districts'] });
registerAgentCommand('drop', dropCmd, 'drop [boom] · force a neon bass drop at the crosshair: white-magenta flash, the grid ripples out at 300 m/s, everything pulses, the screen glitches (boom = with a huge neon blast)', { feature: NAME });

function pyramidCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon realm is not running';
  const sub = args[0] ?? 'status';
  const it = pickPyramid(ctx, args);
  if (sub === 'go' || sub === 'goto' || sub === 'tp') {
    if (!it) return 'error: no neon pyramid found (biome go neon first)';
    const grand = it.kind === KIND_GRAND;
    const dist = grand ? 4500 : Math.max(900, it.size * 4.5);
    // come in from the north, so the retro sun stands behind it
    const x = it.ax;
    const z = it.az - dist;
    const agl = grand ? 600 : Math.max(60, it.size * 0.45);
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.round(agl)} heading 180`);
    if (rep.startsWith('error')) return rep;
    return `🔺 ${grand ? 'the Neon Grand Pyramid' : `a ${Math.round(it.size)} m neon pyramid`} ${km(dist)} ahead, ${Math.round(agl)} m up (fly into it: fly jumbo target pyramid)`;
  }
  if (sub === 'break' || sub === 'hit' || sub === 'shatter') {
    if (!it) return 'error: no neon pyramid found';
    const ok = sys.kit.shatter(it, null);
    return ok ? `💥 ${it.kind === KIND_GRAND ? 'the Neon Grand Pyramid' : `the ${Math.round(it.size)} m pyramid`} shatters into ${sys.kit.sticks.cap} glowing sticks` : 'error: already broken (damage restore brings it back)';
  }
  const p = focusAbs(ctx);
  const st = sys.kit.stats();
  return [
    it ? `🔺 nearest ${it.kind === KIND_GRAND ? 'Grand Pyramid' : `pyramid (${Math.round(it.size)} m)`} ${km(Math.hypot(it.ax - p.x, it.az - p.z))} away` : '🔺 no neon pyramid near (biome go neon)',
    `drawn: ${st.items} things (${st.bodies} pyramids, ${st.rings} rings, ${st.tubes} neon tubes) · solid ${st.solid} · shattered ${st.shattered} · rings flown through ${st.ringPasses}`,
    'pyramid [go [grand] | break [grand]]',
  ].join('\n');
}

function whaleCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon realm is not running';
  const sub = args[0] ?? 'status';
  const r = realmFrom(ctx);
  if (!r) return 'error: no neon realm found (biome go neon)';
  const w = sys.whales.locate(r.x, r.z);
  if (!w) return 'error: no hologram whale near (they swim above the neon realm)';
  const p = focusAbs(ctx);
  if (sub === 'go' || sub === 'goto' || sub === 'tp') {
    // 1.4 km off its flank, at its altitude, looking at it
    const hr = (w.heading * Math.PI) / 180;
    const fx = Math.sin(hr);
    const fz = -Math.cos(hr);
    const x = w.x - fz * 1400 + fx * 500;
    const z = w.z + fx * 1400 + fz * 500;
    const heading = Math.round(((Math.atan2(w.x - x, -(w.z - z)) * 180) / Math.PI + 360) % 360);
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(x - ctx.origin.offset.x, z - ctx.origin.offset.z);
    } catch {
      g = 0;
    }
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${Math.max(50, Math.round(w.y - g))} heading ${heading}`);
    if (rep.startsWith('error')) return rep;
    return `🐋 a 1 km hologram whale ${km(1500)} ahead, ${Math.round(w.y)} m up, swimming at heading ${Math.round(w.heading)}° · fly through it and it glitches apart (back in 20 s)`;
  }
  return `🐋 nearest hologram whale ${km(Math.hypot(w.x - p.x, w.z - p.z))} away, ${Math.round(w.y)} m up · drawn ${sys.whales.list.length} · glitched ${sys.whales.glitches} · whale go`;
}

registerAgentCommand('whale', whaleCmd, 'whale [go] · hologram whales (B23): 1 km wireframe whales swimming 400–900 m above the neon realm; go = 1.4 km off the nearest one\'s flank at its altitude, facing it (fly through it: it glitches apart, reassembles 20 s later)', { feature: NAME, aliases: ['whales'] });

registerAgentCommand('pyramid', pyramidCmd, 'pyramid [go [grand] | break [grand]] · neon pyramids (B23): the nearest one, a jump to a viewpoint in front of it (from the north: the retro sun behind it; grand = the 1.2 km Neon Grand Pyramid), or shatter it into glowing sticks', { feature: NAME, aliases: ['pyramids'] });

registerAgentState(NAME, () => sys?.state() ?? null);

// ─────────────────────────────── `target pyramid` (fly … target) ───────────────────────────────

const TARGET_WORDS = new Set(['pyramid', 'neon', 'grand', 'great', 'sun', 'gate', 'sungate', 'lightwell', 'well', 'ring', 'neon ring', 'the']);
let lastAim: { x: number; z: number; y: number } | null = null;

/** Neon things by phrase, only while a realm is within reach (else the wonders / places resolvers answer). */
function neonTarget(ctx: GameContext, words: readonly string[]): { x: number; z: number; name: string } | null {
  const w = words.map((x) => x.toLowerCase()).filter((x) => x && x !== 'the');
  if (!w.length || !w.every((x) => TARGET_WORDS.has(x))) return null;
  const q = w.join(' ');
  const r = refPoint(ctx);
  if (!r) return null;
  const p = focusAbs(ctx);
  if (Math.hypot(r.x - p.x, r.z - p.z) > 30000) return null; // the realm is far: let others answer "pyramid"
  if (q.includes('gate') || q.includes('lightwell') || q === 'well') {
    const g = nearestGrand(r.x, r.z, 3);
    const t = q.includes('gate') ? g?.gate : g?.well;
    if (!t) return null;
    lastAim = { x: t.ax, z: t.az, y: t.ay + (q.includes('gate') ? 120 : 400) };
    return { x: t.ax, z: t.az, name: q.includes('gate') ? 'Sun Gate' : 'Lightwell' };
  }
  if (q.includes('ring')) {
    const it = nearestItem(KIND_RING, p.x, p.z, 4);
    if (!it) return null;
    lastAim = { x: it.ax, z: it.az, y: it.ay + it.size2 };
    return { x: it.ax, z: it.az, name: 'neon ring' };
  }
  if (!q.includes('pyramid')) return null;
  const it = pickPyramid(ctx, w);
  if (!it) return null;
  lastAim = { x: it.ax, z: it.az, y: it.ay + it.size * 0.3 };
  return { x: it.ax, z: it.az, name: it.kind === KIND_GRAND ? 'Neon Grand Pyramid' : `neon pyramid (${Math.round(it.size)} m)` };
}

/**
 * TODO(Z00): a target / aim provider registry (asked by S01). Until then wrap `commands.findTarget` and
 * `towers.aimAt` at runtime, like the wonders do (ours is installed later, so it answers first; non-neon phrases
 * fall through).
 */
export function wrapNeonTargets(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __b23?: boolean }) | undefined;
  if (cmds && !cmds.__b23 && typeof cmds.findTarget === 'function') {
    const orig = cmds.findTarget.bind(cmds);
    cmds.findTarget = (words: readonly string[]) => {
      try {
        const t = neonTarget(ctx, words);
        if (t) return t;
      } catch {
        /* fall through */
      }
      return orig(words);
    };
    cmds.__b23 = true;
  }
  const tw = ctx.towers as (NonNullable<GameContext['towers']> & { __b23?: boolean }) | undefined;
  if (tw && !tw.__b23 && typeof tw.aimAt === 'function') {
    const oa = tw.aimAt.bind(tw);
    tw.aimAt = (ax: number, az: number) => {
      const l = lastAim;
      if (l && Math.abs(l.x - ax) < 60 && Math.abs(l.z - az) < 60) return l.y;
      return oa(ax, az);
    };
    tw.__b23 = true;
  }
}

registerCodex({
  id: 'B23',
  title: 'Neon realm',
  pitch: 'Eternal night, a glowing grid, five colour districts and explosions made of pure light. Any explosion of 30 m or more drops the bass: the realm flashes, the grid ripples out and the screen glitches. Blasts burn dark craters into the grid.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Neon realm, or Places → a colour district. Explode (X) or fire a big weapon to drop the bass.',
    pad: 'GOD → Teleport → Places → Neon realm districts. Any big explosion drops the bass.',
    phone: '☰ GOD → Teleport → Places → a Neon realm district. Any big explosion drops the bass.',
  },
  tryIt: 'biome go neon agl 600; district pink; fly jumbo agl 300 speed 160 target pyramid in 12',
});
