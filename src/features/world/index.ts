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
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registry, type PlaceDef } from '../../game/registry';
import { BIOMES, biomeIndexOf } from '../../terrain/biomes/registry';
import { RING_WORDS, type BiomeDef } from '../../terrain/biomes/types';
import * as THREE from 'three';
import { biomeSearchKm, findBiome, nearestBorderPoint, newBiomeMix, ringOfRadius, sampleBiome, warpedRadius } from '../../terrain/gen/field';
import '../../terrain/events';
import { BiomeCard } from './card';
import { neonDistrictKeyAt } from '../../terrain/neon/districts'; // T4 hook (B23): world.district
import { NEON_BIOME_KEYS } from '../../terrain/neon/kit';

const NAME = 'world';

const CFG = defineFeatureConfig(NAME, {
  /** Cinematic title card on every new biome (false: a plain toast instead). */
  card: true,
  cardMs: 3600,
  /** Default arrival height of `biome go` / Teleport → Biomes (m above the ground). */
  arriveAgl: 400,
  /** W03 reality wave start: slow-mo scale and how long it holds (real s). */
  waveSlowmo: 0.35,
  waveSlowmoS: 0.9,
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

/** Nearest site of a biome (Terrain's cached query when available). Default reach: every ring. */
function siteOf(ctx: GameContext, key: string, ax: number, az: number, maxKm = biomeSearchKm()): { ax: number; az: number; ring: number } | null {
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
  private slowT = 0;
  private v = new THREE.Vector3();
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
      ctx.events.on('biomeForced', (e) => this.onForced(e.key, e.name, e.wave)),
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

  /** W03: the reality wave starts: a breath of slow-mo, a flash where you stand, a headline. */
  private onForced(key: string, name: string, wave: boolean): void {
    const d = key ? BIOMES[biomeIndexOf(key)] : null;
    const text = d ? `${d.icon} REALITY REWRITE → ${d.name.toUpperCase()}` : '🌍 REALITY RESTORED';
    this.ctx.events.emit('toast', { text, ms: 3200 });
    if (!wave) return;
    const cam = this.ctx.engine.camera.position;
    this.ctx.fx.flash?.(cam.x, cam.y, cam.z, 3, 0.8, 900);
    this.ctx.fx.dust(this.v.set(cam.x, Math.max(0, cam.y - 20), cam.z), 3, d ? d.farColor : 0x9ee0c8);
    if (CFG.waveSlowmo < 1) {
      this.ctx.game.holdTimeScale('world.wave', CFG.waveSlowmo);
      this.slowT = CFG.waveSlowmoS;
    }
  }

  uiUpdate(realDt: number): void {
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('world.wave', null);
    }
  }

  update(): void {}

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale('world.wave', null);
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

// ─────────────────────────────── Teleport → Biomes: the ring borders ───────────────────────────────
// Since the ×10 rings the borders are 40 / 120 / 300 / 700 km out: one entry per ring lands you just past its nearest
// border (outside the blend band, so it is fully the new ring), 400 m up, facing outward. Cached until you move 20 km
// (a border search is ~4 ms).
const RING_ICONS = ['🏙', '🌋', '🔮', '🍭', '🌌'];
const ringPlaces: { x: number; z: number; list: PlaceDef[] } = { x: NaN, z: NaN, list: [] };

registerPlace(Object.assign((ctx: GameContext): PlaceDef[] => {
  if (!ctx.game || !ctx.origin) return [];
  const p = playerAbs(ctx);
  if (ringPlaces.list.length && Math.hypot(p.x - ringPlaces.x, p.z - ringPlaces.z) < 20000) return ringPlaces.list;
  const R = CONFIG.terrain.rings;
  const out: PlaceDef[] = [];
  for (let k = 1; k <= 4; k++) {
    const b = nearestBorderPoint(k - 1, p.x, p.z);
    const len = Math.hypot(b.x, b.z) || 1;
    const push = R.widths[k - 1] / 2 + 2000;
    const ax = b.x + (b.x / len) * push;
    const az = b.z + (b.z / len) * push;
    out.push({
      id: `ring.${k}`,
      name: `Ring ${k} · ${ringWord(k)}`,
      icon: RING_ICONS[k],
      category: 'biome',
      feature: NAME,
      ax,
      az,
      ring: k,
      blurb: `just past the ${Math.round(R.radii[k - 1] / 1000)} km border · ${km(Math.hypot(ax - p.x, az - p.z))} at ${deg3(bearing(ax - p.x, az - p.z))}°`,
      arrive: { agl: CFG.arriveAgl, heading: Math.round(bearing(b.x, b.z)) },
    });
  }
  ringPlaces.x = p.x;
  ringPlaces.z = p.z;
  ringPlaces.list = out;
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
  const forced = CONFIG.terrain.rings.force ? ` · FORCED (biome force off)` : '';
  return `biome: ${A.name} (${A.id}) · ring ${A.ring} ${ringWord(A.ring)} · ${share} · ${km(Math.hypot(p.x, p.z))} from the city${stray}${forced}\n${look(A)}`;
}

/** W03: the def's look in one line (ground style, snow line, models, live module, sky / weather hints). */
function look(d: BiomeDef): string {
  const models = Object.keys(d.models ?? {});
  const scatter = d.scatter.length ? `${d.scatter.length} scatter rules` : 'temperate scatter';
  const parts = [
    `ground ${d.groundStyle}`,
    `snow line ${d.snowLine === null ? 'never' : `${d.snowLine} m`}`,
    scatter,
    models.length ? `models ${models.join(', ')}` : '',
    d.clusters.length ? `clusters ${d.clusters.map((c) => c.id).join(', ')}` : '',
    `explosions ${d.explosionStyle}`,
    d.particles ? `particles ${d.particles.kind}` : '',
    d.live ? `live module ${d.live}` : '',
  ].filter(Boolean);
  return `look: ${parts.join(' · ')}`;
}

/** W03: biome force <key|off> [wave] */
function force(args: string[], ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.forceBiome) return 'error: terrain has no biome forcing';
  const q = args[0];
  const wave = args.includes('wave');
  if (!q) return `forced: ${CONFIG.terrain.rings.force || 'off'} · biome force <key|off> [wave]`;
  const off = q === 'off' || q === 'normal' || q === 'none';
  const idx = off ? -1 : findDef(q);
  if (!off && idx < 0) return `error: no biome "${q}". Known: ${BIOMES.map((d) => d.key).join(', ')}`;
  const r = t.forceBiome(off ? null : BIOMES[idx].key, wave);
  if (!r.ok) return `error: ${r.error}`;
  const W = CONFIG.terrain.biomes.wave;
  return off
    ? `the world is normal again${wave ? ` · reality wave at ${(W.speed / 1000).toFixed(1)} km/s` : ''}`
    : `the whole world is now ${r.name}${wave ? ` · reality wave racing out at ${(W.speed / 1000).toFixed(1)} km/s (full view in ~${Math.round(6000 / W.speed)} s)` : ' (regenerating as it streams)'} · biome force off to undo`;
}

/** W03: biome models — model keys built so far, instances drawn now. */
function models(ctx: GameContext): string {
  const list = ctx.terrain?.biomeModels?.() ?? [];
  if (!list.length) return 'biome models: none built yet (temperate scatter only). Try: biome force testgarden wave';
  const drawn = list.filter((m) => m.instances > 0);
  const lines = [`biome models: ${list.length} built, ${drawn.length} drawn now`];
  for (const m of list) lines.push(`${m.key} · ${m.instances} drawn · ${m.buckets} bucket${m.buckets === 1 ? '' : 's'} · ${Math.round(m.tris / 1000)}k tris`);
  return lines.join('\n');
}

function list(ctx: GameContext): string {
  const p = playerAbs(ctx);
  const lines = [`${BIOMES.length} biomes · nearest site from you (biome go <key|id> [agl N] [jet|car|hero]):`];
  for (const d of BIOMES) {
    const s = siteOf(ctx, d.key, p.x, p.z);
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
  const s = siteOf(ctx, d.key, p.x, p.z);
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
  if (sub === 'force' || sub === 'turn') return force(args.slice(1), ctx);
  if (sub === 'models' || sub === 'model') return models(ctx);
  const idx = findDef(sub);
  if (idx >= 0) {
    const d = BIOMES[idx];
    const p = playerAbs(ctx);
    const s = siteOf(ctx, d.key, p.x, p.z);
    return `${d.icon} ${d.name} (${d.id}, ${d.key}) · ring ${d.ring} ${ringWord(d.ring)} · home bearing ${deg3(d.homeBearingDeg)}° · ${s ? `nearest ${km(Math.hypot(s.ax - p.x, s.az - p.z))} at ${deg3(bearing(s.ax - p.x, s.az - p.z))}° (abs ${Math.round(s.ax)} ${Math.round(s.az)})` : d.weight > 0 ? 'none within reach' : 'never placed (force it)'} · biome go ${d.key}\n${look(d)}`;
  }
  return 'error: biome [list | go <key|id> [agl N] [jet|car|hero] | force <key|off> [wave] | models | <key>]';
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

registerAgentCommand('biome', biomeCmd, 'biome [list | go <key|id> [agl N] [jet|car|hero] | force <key|off> [wave] | models | <key>] · where you are in the weirdness rings (and the biome\'s look), the 27 biomes with their nearest site, a jump to any of them (default: 400 m up in a jet), turning the whole world into one biome (wave = the 2 km/s reality wave) and the biome models drawn now', { feature: NAME, aliases: ['biomes'] });
// ─────────────────────────────── W03-b · solid scatter ───────────────────────────────

const _sc = new THREE.Vector3();

/** scatter [char [r] | break [r] [kind] | colliders on|off] */
function scatterCmd(args: string[], _raw: string, ctx: GameContext): string {
  const t = ctx.terrain;
  if (!t?.scatterInfo) return 'error: terrain not ready';
  const sub = args[0] ?? '';
  const p = playerPose(ctx).position;
  if (sub === 'char' || sub === 'burn') {
    const r = Math.max(5, Math.min(400, Number(args[1]) || 60));
    const n = t.charTrees?.(_sc.copy(p), r) ?? 0;
    return n ? `${n} trees within ${r} m stand charred now (D05 calls this as fire burns through)` : `no standing trees within ${r} m`;
  }
  if (sub === 'break' || sub === 'blast') {
    const r = Math.max(2, Math.min(300, Number(args[1]) || 30));
    const kind = args[2] ?? 'explosion';
    const n = t.breakAt?.(_sc.copy(p), r, kind, kind === 'impact' ? 40 : 60) ?? 0;
    return `${n} things broke within ${r} m (${kind}): trees topple, houses pancake, turbines fall with their rotors, crystals shatter, candy pops`;
  }
  if (sub === 'colliders') {
    const on = args[1] !== 'off';
    CONFIG.terrain.scatter.colliders.on = on;
    return `scatter colliders ${on ? 'on' : 'off (you drive through trees again)'}`;
  }
  const s = t.scatterInfo();
  if (!s) return 'error: terrain not ready';
  const fire = (ctx as unknown as { fire?: unknown }).fire ? 'D05 fire spread' : 'burning patches (D05 not landed yet)';
  const S = CONFIG.terrain.scatter;
  return [
    `scatter colliders: ${s.colliders} live within ${s.radius} m · ${s.built} built · ${s.hits} hits · ${s.broken} broken through · ${s.wobbles} wobbles · ${s.brokenThings} things broken in the world`,
    `break through: Δv > ${S.colliders.breakDv} m/s × toughness (pine 1, house 3, turbine 7) · drive-through fences / bushes / hay above ${S.touch.speed} m/s · trees ignite above ${S.igniteSpeed} m/s → ${fire}`,
    'scatter char [r] · scatter break [r] [explosion|impact|fire|bullet] · scatter colliders on|off',
  ].join('\n');
}

registerAgentCommand('scatter', scatterCmd, 'scatter [char [r] | break [r] [kind] | colliders on|off] · solid nature: trunk / box / hull colliders near you (hit them fast and they go down, a fast car ploughs through), drive-through fences, fire on fast hits, char or break everything around you', { feature: NAME, aliases: ['nature'] });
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
    forced: CONFIG.terrain.rings.force || null,
    wave: CONFIG.terrain.biomes.forceWave.radius >= 0 ? Math.round(CONFIG.terrain.biomes.forceWave.radius) : null,
    look: A ? { ground: A.groundStyle, snowLine: A.snowLine, explosions: A.explosionStyle, live: A.live ?? null } : null,
    // T4 hook (B23): the neon colour district under the player (null outside the neon biomes)
    district: A && NEON_BIOME_KEYS.includes(A.key) ? neonDistrictKeyAt(p.x, p.z) : null,
    scatter: ctx.terrain?.scatterInfo?.() ?? null,
  };
});

// ─────────────────────────────── W03 · God → World → Turn the world into… ───────────────────────────────

registerGodItem({
  id: 'world.turnInto',
  tab: 'world',
  section: 'Biomes',
  label: 'Turn the world into…',
  icon: '🌀',
  feature: NAME,
  kind: 'choice',
  options: [{ value: '', label: '🌍 Normal' }, ...BIOMES.map((d) => ({ value: d.key, label: `${d.icon} ${d.name}` }))],
  get: () => CONFIG.terrain.rings.force,
  set: (v) => {
    const ctx = sys?.ctx;
    const t = ctx?.terrain;
    if (!t?.forceBiome) return;
    const key = String(v ?? '');
    t.forceBiome(key || null, true); // the cinematic way: always with the reality wave
  },
  command: 'biome force <key|off> wave',
});

// ─────────────────────────────── Codex ───────────────────────────────

registerCodex({
  id: 'W02',
  title: 'Weirdness rings',
  pitch: 'Realistic at home, absurd at the edge: distance and direction choose the world, at a huge scale. Farms and forests for 40 km around the city, alps and volcanoes from 40 km (right across the Halcyon Sea in the south and west), violet forests and crystal fields from 120 km, titan trees and neon from 300 km, the absurd beyond 700 km. Each border past 120 km is a seam of rock spires begging to be ploughed through. Getting there: Teleport → Biomes or the map (instant), or a long flight.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → Teleport → Biomes',
    pad: 'No new buttons · GOD → Teleport → Biomes',
    phone: 'No new buttons · ☰ GOD → Teleport → Biomes · the map colours the ground by biome',
  },
  tryIt: 'day; weather clear; biome go B14 agl 300',
});

registerCodex({
  id: 'W03',
  title: 'Biomes',
  pitch: '27 worlds, each with its own look, sound and way to break: crystals shatter, candy pops, voxel forests tumble. And the surprise: turn the whole world into any biome and watch a shimmering reality wave race out from you at 2 km/s, popping everything it rewrites.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · Tab → World → Turn the world into… (pick a biome, or Normal)',
    pad: 'No new buttons · GOD → World → Turn the world into…',
    phone: 'No new buttons · ☰ GOD → World → Turn the world into… (list with biome icons)',
  },
  tryIt: 'day; biome force testgarden wave; fly viper agl 200 speed 200',
});

registerCodex({
  id: 'W03-b',
  title: 'Solid nature',
  pitch: 'Trees, farmhouses, barns, wind turbines, boulders, crystals and candy are solid now. Bump one slowly and you stop; hit it fast and it goes down: pines topple the way you hit them, houses pancake in a cloud of planks, turbines fall with their rotors still spinning, crystals shatter, jelly blocks bounce you back. Fences, bushes and hay bales burst as you drive through, and fast crashes set trees and barns on fire.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys · drive (W / arrows) into a forest, a farm or a wind farm · turbo (Shift) to plough through',
    pad: 'No new buttons · RT drive, A turbo into the trees',
    phone: 'No new buttons · the drive stick + TURBO into the trees',
  },
  tryIt: 'day; weather clear; biome go forest car; wait 2; scatter',
});
