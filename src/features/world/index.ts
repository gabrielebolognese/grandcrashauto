/**
 * T3 · W02 · Weirdness rings — the god-menu / video-maker side of the biome field (src/terrain/gen/field.ts).
 * Terrain smooths the camera's biome and emits `biomeChanged` / `ringChanged` (src/terrain/events.ts); this feature
 * greets each new biome with a cinematic title card (a ring-coloured screen-edge glow when you cross into a new ring),
 * lists the 27 biomes in Teleport → Biomes (nearest site of each, arriving 400 m up), and adds the commands
 * `biome`, `biome list`, `biome go`, `ring` and gca.json().features.world. No per-frame work besides the seam.
 */
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { defineFeatureConfig, registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace, registry, type PlaceDef } from '../../game/registry';
import { BIOMES, biomeIndexOf } from '../../terrain/biomes/registry';
import { RING_WORDS } from '../../terrain/biomes/types';
import { findBiome, nearestBorderPoint, newBiomeMix, ringOfRadius, sampleBiome, warpedRadius } from '../../terrain/gen/field';
import '../../terrain/events';
import { BiomeCard } from './card';

const NAME = 'world';

const CFG = defineFeatureConfig(NAME, {
  /** Cinematic title card on every new biome (false: a plain toast instead). */
  card: true,
  cardMs: 3600,
  /** Default arrival height of `biome go` / Teleport → Biomes (m above the ground). */
  arriveAgl: 400,
});

// ─────────────────────────────── helpers ───────────────────────────────

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const deg3 = (d: number) => String(Math.round(((d % 360) + 360) % 360) % 360).padStart(3, '0');
/** Bearing (deg, 0 = north = −Z, 90 = east) of a direction. */
const bearing = (dx: number, dz: number) => ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
const ringWord = (k: number) => RING_WORDS[Math.max(0, Math.min(4, k))];

/** Player position, ABSOLUTE. */
function playerAbs(ctx: GameContext): { x: number; z: number } {
  const p = playerPose(ctx).position;
  const o = ctx.origin.offset;
  return { x: p.x + o.x, z: p.z + o.z };
}

/** Nearest site of a biome (Terrain's cached query when available). */
function siteOf(ctx: GameContext, key: string, ax: number, az: number, maxKm = 150): { ax: number; az: number; ring: number } | null {
  const t = ctx.terrain;
  if (t?.findBiome) return t.findBiome(key, ax, az, maxKm);
  const s = findBiome(key, ax, az, CONFIG.game.seed, maxKm * 1000);
  return s ? { ax: s.ax, az: s.az, ring: s.ring } : null;
}

/** A biome by id / key / part of its name ('b14', 'violet', 'salt'). */
function findDef(q: string): number {
  const i = biomeIndexOf(q);
  if (i >= 0) return i;
  const s = q.toLowerCase();
  return s.length >= 3 ? BIOMES.findIndex((d) => d.name.toLowerCase().includes(s) || d.key.includes(s)) : -1;
}

const MIX = newBiomeMix();

// ─────────────────────────────── the system ───────────────────────────────

class WorldSystem implements FeatureSystem {
  readonly name = NAME;
  private card: BiomeCard | null = null;
  private offs: (() => void)[] = [];
  /** A card waiting for the driving state (biome changes on the title screen / in menus). */
  private pending: { key: string; geoRing: number } | null = null;
  private geoRing = -1;
  private cardRing = -1;
  last: { key: string; prev: string | null; ring: number; at: number } | null = null;

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    try {
      this.card = new BiomeCard();
    } catch {
      this.card = null; // no DOM (headless): toasts only
    }
    this.offs.push(
      ctx.events.on('biomeChanged', (e) => this.onBiome(e.key, e.prev)),
      ctx.events.on('ringChanged', (e) => {
        this.geoRing = e.ring;
      }),
      ctx.events.on('stateChanged', (e) => {
        if (e.to === 'driving' && this.pending) {
          const p = this.pending;
          this.pending = null;
          this.present(p.key, p.geoRing);
        }
        if (e.to === 'title' || e.to === 'menu' || e.to === 'garage') this.card?.hide();
      }),
    );
  }

  private onBiome(key: string, prev: string | null): void {
    const ring = BIOMES[biomeIndexOf(key)]?.ring ?? 0;
    this.last = { key, prev, ring, at: Math.round(performance.now()) };
    const geo = this.geoRing >= 0 ? this.geoRing : (this.ctx.terrain as { ringHere?: number }).ringHere ?? ring;
    if (this.ctx.game.state !== 'driving') {
      this.pending = { key, geoRing: geo };
      return;
    }
    this.present(key, geo);
  }

  private present(key: string, geoRing: number): void {
    const i = biomeIndexOf(key);
    const d = BIOMES[i];
    if (!d) return;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const distKm = Math.hypot(cam.x + o.x, cam.z + o.z) / 1000;
    const ringChanged = this.cardRing >= 0 && geoRing !== this.cardRing;
    this.cardRing = geoRing;
    if (CFG.card && this.card) {
      const word = d.ring > geoRing ? `${ringWord(d.ring)} · outlier` : ringWord(d.ring);
      this.card.show({ name: d.name, ring: d.ring, ringWord: word, color: d.farColor, distKm, ringChanged }, CFG.cardMs);
    } else {
      this.ctx.events.emit('toast', { text: `${d.icon} ${d.name.toUpperCase()} · ring ${d.ring} · ${ringWord(d.ring)}`, ms: 2600 });
    }
  }

  update(): void {}

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.card?.dispose();
    this.card = null;
  }
}

let sys: WorldSystem | null = null;
registerFeature({ name: NAME, ids: ['W02'], slot: 'postCamera', create: (ctx) => (sys = new WorldSystem(ctx)) });

// ─────────────────────────────── Teleport → Biomes ───────────────────────────────

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  const out: PlaceDef[] = [];
  for (const d of BIOMES) {
    const s = siteOf(ctx, d.key, p.x, p.z);
    if (!s) continue;
    const out0 = bearing(s.ax, s.az); // arrive facing outward: deeper into the weirdness
    out.push({
      id: `biome.${d.key}`,
      name: d.name,
      icon: d.icon,
      category: 'biome',
      feature: NAME,
      ax: s.ax,
      az: s.az,
      ring: d.ring,
      blurb: `${d.id} · ring ${d.ring} ${ringWord(d.ring)} · ${km(Math.hypot(s.ax - p.x, s.az - p.z))} at ${deg3(bearing(s.ax - p.x, s.az - p.z))}°`,
      arrive: { agl: CFG.arriveAgl, heading: d.centre ? 0 : Math.round(out0) },
    });
  }
  return out;
}, { feature: NAME }));

// ─────────────────────────────── video-maker commands ───────────────────────────────

function here(ctx: GameContext): string {
  const p = playerAbs(ctx);
  const m = sampleBiome(p.x, p.z, CONFIG.game.seed, MIX);
  const A = BIOMES[m.a];
  const B = BIOMES[m.b];
  const Cc = BIOMES[m.c];
  const rw = warpedRadius(p.x, p.z);
  const geo = ringOfRadius(rw);
  const others = [m.t > 0.005 && B && B !== A ? `${Math.round(m.t * 100)} % ${B.name}` : '', m.u > 0.005 && Cc && Cc !== B ? `${Math.round(m.u * 100)} % ${Cc.name}` : ''].filter(Boolean);
  const share = others.length ? `${Math.round((1 - m.t - m.u) * 100)} % (${others.join(', ')})` : '100 %';
  const stray = A.ring > geo ? ` · an outlier from ring ${A.ring} inside ring ${geo}` : '';
  return `biome: ${A.name} (${A.id}) · ring ${A.ring} ${ringWord(A.ring)} · ${share} · ${km(Math.hypot(p.x, p.z))} from the city${stray}`;
}

function list(ctx: GameContext): string {
  const p = playerAbs(ctx);
  const lines = [`${BIOMES.length} biomes · nearest site from you (biome go <key|id> [agl N] [jet|car|hero]):`];
  for (const d of BIOMES) {
    const s = siteOf(ctx, d.key, p.x, p.z, d.ring >= 4 ? 220 : 150);
    const where = s ? `${km(Math.hypot(s.ax - p.x, s.az - p.z))} at ${deg3(bearing(s.ax - p.x, s.az - p.z))}°` : 'none within reach';
    lines.push(`${d.id} ${d.icon} ${d.name} (${d.key}) · ring ${d.ring} ${ringWord(d.ring)} · ${where}`);
  }
  return lines.join('\n');
}

function go(args: string[], ctx: GameContext): string {
  const q = args[0];
  if (!q) return 'error: biome go <key|id> [agl N] [jet|car|hero] — "biome list" shows them';
  const idx = findDef(q);
  if (idx < 0) return `error: no biome "${q}". Known: ${BIOMES.map((d) => d.key).join(', ')}`;
  const d = BIOMES[idx];
  const ai = args.indexOf('agl');
  const aglArg = ai >= 0 ? parseFloat(args[ai + 1] ?? '') : NaN;
  const want = args.includes('car') ? 'car' : args.includes('hero') ? 'hero' : args.includes('foot') || args.includes('walk') ? 'foot' : 'jet';
  const p = playerAbs(ctx);
  const s = siteOf(ctx, d.key, p.x, p.z, d.ring >= 4 ? 220 : 150);
  if (!s) return `error: no ${d.name} found within reach`;
  let id = want;
  let note = '';
  if (want === 'jet') {
    // the Viper fighter (T7 jets: playable plane.viper); the private jet before it existed
    id = ['plane.viper', 'jet.viper', 'plane.bizjet'].find((p) => registry.playable(p)) ?? 'plane.bizjet';
    if (id === 'plane.bizjet') note = ' (no Viper in the hangar: private jet)';
  } else if (want === 'hero' && !registry.playable('hero')) {
    id = 'foot';
    note = ' (no hero yet: on foot)';
  }
  const air = id !== 'car' && id !== 'foot';
  const agl = Number.isFinite(aglArg) ? Math.max(0, aglArg) : air ? CFG.arriveAgl : 0;
  const heading = d.centre ? 0 : Math.round(bearing(s.ax, s.az));
  const out: string[] = [];
  if (ctx.control.active.id !== id) {
    const r = ctx.commands.exec(`become ${id}${air ? ` agl ${Math.round(agl)}` : ''}`);
    if (r.startsWith('error')) return r;
  }
  const r = ctx.commands.exec(`teleport at ${Math.round(s.ax)} ${Math.round(s.az)} agl ${Math.round(agl)} heading ${heading}`);
  if (r.startsWith('error')) return r;
  out.push(`${d.icon} ${d.name} (${d.id}) · ring ${d.ring} ${ringWord(d.ring)} · ${km(Math.hypot(s.ax - p.x, s.az - p.z))} away at ${deg3(bearing(s.ax - p.x, s.az - p.z))}° · arriving ${agl > 0.5 ? `${Math.round(agl)} m up` : 'on the ground'}, heading ${deg3(heading)}${note}`);
  return out.join('\n');
}

function biomeCmd(args: string[], _raw: string, ctx: GameContext): string {
  const sub = args[0];
  if (!sub || sub === 'here') return here(ctx);
  if (sub === 'list' || sub === 'all') return list(ctx);
  if (sub === 'go' || sub === 'goto' || sub === 'tp' || sub === 'teleport') return go(args.slice(1), ctx);
  const idx = findDef(sub);
  if (idx >= 0) {
    const d = BIOMES[idx];
    const p = playerAbs(ctx);
    const s = siteOf(ctx, d.key, p.x, p.z, d.ring >= 4 ? 220 : 150);
    return `${d.icon} ${d.name} (${d.id}, ${d.key}) · ring ${d.ring} ${ringWord(d.ring)} · home bearing ${deg3(d.homeBearingDeg)}° · ${s ? `nearest ${km(Math.hypot(s.ax - p.x, s.az - p.z))} at ${deg3(bearing(s.ax - p.x, s.az - p.z))}° (abs ${Math.round(s.ax)} ${Math.round(s.az)})` : 'none within reach'} · biome go ${d.key}`;
  }
  return 'error: biome [list | go <key|id> [agl N] [jet|car|hero] | <key>]';
}

function ringCmd(_args: string[], _raw: string, ctx: GameContext): string {
  const p = playerAbs(ctx);
  const R = CONFIG.terrain.rings;
  const rw = warpedRadius(p.x, p.z);
  const k = ringOfRadius(rw);
  const parts = [`ring ${k} (${ringWord(k)}) · ${km(Math.hypot(p.x, p.z))} from the city`];
  if (k < 4) {
    const b = nearestBorderPoint(k, p.x, p.z);
    parts.push(`next border ${Math.round(R.radii[k] / 1000)} km at bearing ${deg3(b.bearingDeg)} in ${km(b.dist)} (into ring ${k + 1}, ${ringWord(k + 1)})`);
  } else parts.push('endless: no outer border');
  if (k > 0) {
    const b = nearestBorderPoint(k - 1, p.x, p.z);
    parts.push(`inner border ${Math.round(R.radii[k - 1] / 1000)} km at bearing ${deg3(b.bearingDeg)} in ${km(b.dist)}`);
  }
  return parts.join(' · ');
}

registerAgentCommand('biome', biomeCmd, 'biome [list | go <key|id> [agl N] [jet|car|hero] | <key>] · where you are in the weirdness rings, the 27 biomes with their nearest site, and a jump to any of them (default: 400 m up in a jet)', { feature: NAME, aliases: ['biomes'] });
registerAgentCommand('ring', ringCmd, 'ring · your distance ring (0 realistic … 4 absurd) and the nearest borders', { feature: NAME, aliases: ['rings'] });

registerAgentState(NAME, (ctx) => {
  if (!ctx.origin) return null;
  const p = playerAbs(ctx);
  const m = sampleBiome(p.x, p.z, CONFIG.game.seed, MIX);
  const A = BIOMES[m.a];
  const B = BIOMES[m.b];
  const cam = ctx.terrain?.biomeHere?.();
  return {
    biome: A?.key ?? null,
    name: A?.name ?? null,
    id: A?.id ?? null,
    ring: ringOfRadius(warpedRadius(p.x, p.z)),
    mix: { a: A?.key ?? null, b: B?.key ?? null, t: +m.t.toFixed(3), c: BIOMES[m.c]?.key ?? null, u: +m.u.toFixed(3) },
    distKm: +(Math.hypot(p.x, p.z) / 1000).toFixed(1),
    camera: cam ? { biome: cam.key, weight: +cam.weight.toFixed(2) } : null,
    lastChange: sys?.last ?? null,
    seam: (ctx.terrain as { seamInfo?: () => unknown } | undefined)?.seamInfo?.() ?? null,
  };
});

// ─────────────────────────────── Codex ───────────────────────────────

registerCodex({
  id: 'W02',
  title: 'Weirdness rings',
  pitch: 'Realistic at home, absurd at the edge: distance and direction choose the world. Farms and forests near the city, alps and volcanoes by 12 km, violet forests and crystal fields by 30, titan trees and neon by 70, then the absurd. Each border is a seam of rock spires begging to be ploughed through.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → Teleport → Biomes',
    pad: 'No new buttons · GOD → Teleport → Biomes',
    phone: 'No new buttons · ☰ GOD → Teleport → Biomes · the map colours the ground by biome',
  },
  tryIt: 'day; weather clear; biome go B14 agl 300',
});
