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
import { NEON_CFG } from './config';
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
    'neon [status | sky on|off|auto | bpm N | burns clear] · district <pink|green|cyan|orange|uv> · drop [boom]',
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
  for (let d = 20; d <= 4000; d += d < 400 ? 10 : 40) {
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

registerAgentCommand('neon', neonCmd, 'neon [status | sky on|off|auto | bpm N | burns clear] · the neon realm (B23): where it is, your colour district, the sky (eternal night adapter), the beat, bass drops and grid burns', { feature: NAME });
registerAgentCommand('district', districtCmd, 'district [pink|green|cyan|orange|uv] [agl N] · the neon realm\'s colour districts: no argument = the one you are in; a colour = teleport into it, 300 m up, facing the retro sun', { feature: NAME, aliases: ['districts'] });
registerAgentCommand('drop', dropCmd, 'drop [boom] · force a neon bass drop at the crosshair: white-magenta flash, the grid ripples out at 300 m/s, everything pulses, the screen glitches (boom = with a huge neon blast)', { feature: NAME });

registerAgentState(NAME, () => sys?.state() ?? null);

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
  tryIt: 'biome go neon agl 600; wait 3; district pink; wait 2; drop boom',
});
