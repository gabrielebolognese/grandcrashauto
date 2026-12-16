import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { registry, type PlayableDef, type SpawnableDef } from '../../game/registry';
import { BIOMES } from '../../terrain/biomes/registry';
import { RING_WORDS } from '../../terrain/biomes/types';
import { biomeSearchKm, findBiome as findBiomeSite } from '../../terrain/gen/field';

/**
 * G01 · SURPRISE ME: one seed → a place, a playable and a spawn burst that fit together, as a gca script (printed, so
 * a great surprise can be filmed again: `surprise 42`). Deterministic for a seed + build: places come from the biome
 * list searched from the world centre (never from where you are), registry lists are sorted by id.
 */

export interface Surprise {
  seed: number;
  title: string;
  script: string;
}

type Scene = 'ground' | 'air' | 'rain';

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const SKIP_SPAWN = /^(demo|test|debug|traffic)$/i;
const BOOM = /explos|fuel|tank|barrel|bomb|gas|propane|nuke|meteor|disaster|lightning/i;
const VEHICLE = /car|truck|vehicle|jet|plane|bus|tank/i;

/** Ground vehicles, air machines and characters, from the Become registry. */
function playablePools(): { ground: PlayableDef[]; air: PlayableDef[]; walkers: PlayableDef[] } {
  const all = registry.playables().slice().sort(byId);
  return {
    ground: all.filter((p) => !p.air && (p.group === 'Cars' || p.group === 'Trucks' || p.group === 'Machines')),
    air: all.filter((p) => !!p.air),
    walkers: all.filter((p) => p.group === 'Characters'),
  };
}

function spawnPools(): { boom: SpawnableDef[]; vehicles: SpawnableDef[]; meteors: SpawnableDef[]; any: SpawnableDef[] } {
  const all = registry.spawnables().slice().sort(byId).filter((s) => !SKIP_SPAWN.test(s.group) && !/\s/.test(s.id));
  return {
    boom: all.filter((s) => BOOM.test(s.group) || BOOM.test(s.id) || BOOM.test(s.name)),
    vehicles: all.filter((s) => VEHICLE.test(s.group) && !BOOM.test(s.group)),
    meteors: all.filter((s) => /meteor/i.test(s.id) && !/shower|swarm/i.test(s.id)),
    any: all,
  };
}

/** Nearest site of each biome to the world centre (pure search, not terrain's cache keyed by where you are). */
const centreSites = new Map<string, { ax: number; az: number } | null>();

function siteFromCentre(key: string, maxKm: number): { ax: number; az: number } | null {
  const k = `${CONFIG.game.seed}:${key}`;
  if (centreSites.has(k)) return centreSites.get(k) ?? null;
  let s: { ax: number; az: number } | null = null;
  try {
    const r = findBiomeSite(key, 0, 0, CONFIG.game.seed, maxKm * 1000);
    s = r && Number.isFinite(r.ax) && Number.isFinite(r.az) ? { ax: r.ax, az: r.az } : null;
  } catch {
    s = null;
  }
  centreSites.set(k, s);
  return s;
}

/** A biome site (ABSOLUTE) for the seed, searched from the world centre; ring ≥ 2 weighted ×3 (the weird is the show). */
function pickPlace(rng: Rng): { ax: number; az: number; name: string; icon: string; ring: number; heading: number } {
  const pool = BIOMES.map((d, i) => ({ d, i, w: d.ring >= 2 ? 3 : d.ring === 1 ? 2 : 1 }));
  for (let tries = 0; tries < 5 && pool.length; tries++) {
    const pick = rng.weighted(pool, pool.map((p) => p.w));
    const d = pick.d;
    const s = siteFromCentre(d.key, biomeSearchKm()); // T3 hook (IN rings ×10): ring 4 starts ~700 km out
    if (s) {
      // jitter inside the biome (seeded), face outward: deeper into the weirdness
      const j = d.centre ? 300 : 900;
      const ax = Math.round(s.ax + rng.range(-j, j));
      const az = Math.round(s.az + rng.range(-j, j));
      const heading = Math.round((((Math.atan2(ax, -az) * 180) / Math.PI) + 360 + rng.range(-35, 35)) % 360);
      return { ax, az, name: d.name, icon: d.icon, ring: d.ring, heading };
    }
    pool.splice(pool.indexOf(pick), 1);
  }
  return { ax: Math.round(rng.range(-250, 250)), az: Math.round(rng.range(-250, 250)), name: 'the start city', icon: '🏙', ring: 0, heading: rng.int(0, 359) };
}

const plural = (n: number, s: string) => (n > 1 ? `${n} × ${s}` : s);

export function pickSurprise(ctx: GameContext, seed: number): Surprise {
  // G13: 1 surprise in 4 is a ready-made Try this! disaster (own stream: the other seeds keep their scenes)
  const tr = ctx.features.trythis;
  if (tr) {
    const pr = Rng.from(seed >>> 0, 0x7a13);
    const list = tr.list();
    if (list.length && pr.chance(0.25)) {
      const p = pr.pick(list);
      return { seed, title: `${p.icon} Try this! · ${p.title}`, script: p.command };
    }
  }
  const rng = Rng.from(seed >>> 0, 0x60d1);
  const P = playablePools();
  const S = spawnPools();
  // scene: what fits the registries we have (air needs an air playable, rain needs something to rain)
  const scenes: Scene[] = [];
  const weights: number[] = [];
  if (P.ground.length) (scenes.push('ground'), weights.push(4));
  if (P.air.length) (scenes.push('air'), weights.push(4));
  if (S.vehicles.length || S.boom.length) (scenes.push('rain'), weights.push(2));
  const scene: Scene = scenes.length ? rng.weighted(scenes, weights) : 'ground';
  const place = pickPlace(rng);
  const lines: string[] = [];
  let who = 'You';
  let agl = 0;
  if (scene === 'air') {
    const p = rng.pick(P.air);
    agl = rng.pick([500, 800, 1500, 3000, 3000, 10000]);
    agl = Math.max(agl, Math.ceil((p.minAgl ?? 0) / 100) * 100);
    who = p.name;
    lines.push(`become ${p.id} agl ${agl}`);
    const sp = p.cruise ? ` speed ${Math.round(p.cruise)}` : '';
    lines.push(`teleport at ${place.ax} ${place.az} agl ${agl} heading ${place.heading}${sp}`);
  } else {
    const pool = scene === 'rain' && P.walkers.length && rng.chance(0.5) ? P.walkers : P.ground.length ? P.ground : P.walkers;
    const p = pool.length ? rng.pick(pool) : null;
    if (p) {
      who = p.name;
      lines.push(`become ${p.id}`);
    }
    lines.push(`teleport at ${place.ax} ${place.az} heading ${place.heading}`);
  }
  lines.push('wait 2');
  // the burst
  let what = '';
  const boomFirst = scene !== 'rain' || rng.chance(0.4);
  const src = boomFirst ? (S.boom.length ? S.boom : S.vehicles) : S.vehicles.length ? S.vehicles : S.boom;
  const nonMeteor = src.filter((s) => !/meteor/i.test(s.id));
  const burst = nonMeteor.length ? rng.pick(nonMeteor) : src.length ? rng.pick(src) : S.any.length ? rng.pick(S.any) : null;
  if (burst) {
    const n = scene === 'rain' ? rng.pick([10, 15, 20, 25]) : rng.pick([5, 8, 10, 12, 16, 20]);
    const where = scene === 'rain' ? 'sky' : scene === 'air' ? `ahead ${Math.round(Math.min(2600, Math.max(450, agl * 1.4)))}` : `ahead ${rng.pick([70, 90, 110, 140])}`;
    lines.push(`spawn ${burst.id} x${n} ${where}`);
    what = plural(n, burst.name);
  }
  // the extra: a meteor already on its way (sometimes)
  if (S.meteors.length && rng.chance(scene === 'air' ? 0.55 : 0.35)) {
    const m = rng.pick(S.meteors);
    lines.push('wait 1');
    lines.push(`spawn ${m.id} ahead ${scene === 'air' ? Math.round(Math.min(3000, Math.max(600, agl * 1.6))) : rng.pick([220, 300, 400])}`);
    what = what ? `${what} + ${m.name}` : m.name;
  }
  const height = agl >= 1000 ? `${(agl / 1000).toFixed(agl % 1000 ? 1 : 0)} km above` : agl > 0 ? `${agl} m above` : 'in';
  const title = `${who} ${height} ${place.icon} ${place.name} (ring ${place.ring} ${RING_WORDS[Math.max(0, Math.min(4, place.ring))]})${what ? ` · ${what}` : ''}`;
  return { seed, title, script: lines.join('; ') };
}
