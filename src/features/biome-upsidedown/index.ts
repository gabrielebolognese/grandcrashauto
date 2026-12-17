/**
 * B24 · Upside-down lands (T4) — the live module of the def src/terrain/biomes/defs/b24-upsidedown.ts (Codex 'B24').
 * West in the absurd ring the sky has a floor of its own: ceiling plates at 3–3.5 km (pure layout
 * src/terrain/gen/ceiling.ts), hanging mountains, hanging forests and inverted pastel cities pointing down at a gentle
 * meadow land; up-falls climb from spring pools into the plates. Feature `upsidedown` = `ctx.features.upsidedown`.
 * Commands: upsidedown · spike · invcity (+ `city go` / `city drop` through D02's city command) · upfall.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CEIL, meadowHeight, type CeilPeak, type CeilPlate } from '../../terrain/gen/ceiling';
import { noiseFor } from '../../terrain/gen/noise';
import { NAME } from './ceiling';
import { UpsideSystem } from './system';

declare module '../../game/features' {
  interface FeatureMap {
    upsidedown: UpsideSystem;
  }
}

let sys: UpsideSystem | null = null;
registerFeature({ name: NAME, ids: ['B24'], slot: 'postVehicle', order: 12, create: (ctx) => (sys = new UpsideSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────

const deg = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) % 360 + 360) % 360;
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

type How = 'car' | 'air' | 'jumbo' | 'hero';
function how(w: string[], def: How): How {
  if (w.includes('jumbo') || w.includes('airliner') || w.includes('747')) return 'jumbo';
  if (w.includes('air') || w.includes('jet') || w.includes('plane') || w.includes('viper') || w.includes('fly')) return 'air';
  if (w.includes('hero') || w.includes('float') || w.includes('hover')) return 'hero';
  if (w.includes('car') || w.includes('drive') || w.includes('ground')) return 'car';
  return def;
}

/** Teleport to an ABSOLUTE point facing a heading: car on the ground, air / jumbo at agl, hero floating at agl. */
function go(ctx: GameContext, x: number, z: number, heading: number, h: How, agl: number): string {
  const X = Math.round(x);
  const Z = Math.round(z);
  const H = Math.round(heading);
  if (h === 'air') return ctx.commands.exec(`teleport at ${X} ${Z} agl ${Math.round(agl)} heading ${H} speed 120 as plane.viper`);
  if (h === 'jumbo') return ctx.commands.exec(`teleport at ${X} ${Z} agl ${Math.round(agl)} heading ${H} speed 120 as plane.jumbo`);
  if (h === 'hero') return ctx.commands.exec(`teleport at ${X} ${Z} agl ${Math.round(agl)} heading ${H} as hero`);
  return ctx.commands.exec(`teleport at ${X} ${Z} exact heading ${H} as car`);
}

function ground(ax: number, az: number): number {
  return meadowHeight(noiseFor(sysSeed()), ax, az) + 20;
}
function sysSeed(): number {
  return sys?.ceil.seed ?? 0;
}

/** Peak choice by words: longest / mirror / nearest (default: the one ahead of the camera, else nearest). */
function pickPeak(S: UpsideSystem, w: string[]): CeilPeak | null {
  if (w.includes('longest') || w.includes('long')) return S.findPeak((p) => p.kind === 1) ?? S.findPeak(() => true);
  if (w.includes('mirror')) return S.findPeak((p) => p.kind === 2) ?? S.findPeak(() => true);
  if (w.includes('nearest') || w.includes('near') || !S.active) return S.findPeak(() => true);
  // ahead of the camera within 7 km beats nearest
  const cam = S.ctx.engine.camera;
  const o = S.ctx.origin.offset;
  const fwd = cam.getWorldDirection(new THREE.Vector3());
  const fl = len2(fwd.x, fwd.z) || 1;
  const cx = cam.position.x + o.x;
  const cz = cam.position.z + o.z;
  let best: CeilPeak | null = null;
  let bs = Infinity;
  for (const P of S.platesNearby()) {
    for (const pk of P.peaks) {
      if (pk.kind === 3 || S.ceil.dropped.has(pk.key)) continue;
      const dx = pk.ax - cx;
      const dz = pk.az - cz;
      const d = len2(dx, dz);
      const ahead = (dx * fwd.x + dz * fwd.z) / (fl * Math.max(1, d));
      const score = d - (d < 7000 ? 2000 * ahead : 0);
      if (score < bs) {
        bs = score;
        best = pk;
      }
    }
  }
  return best;
}

function peakName(pk: CeilPeak): string {
  return pk.kind === 1 ? 'the Longest Spike' : pk.kind === 2 ? 'the Mirror Hill spike' : 'a hanging peak';
}

/** Teleport beside a peak: air / jumbo between its tip and the meadow, car under it, hero at the tip. */
function goPeak(ctx: GameContext, pk: CeilPeak, h: How): string {
  const g = ground(pk.ax, pk.az);
  const back = h === 'car' ? pk.rootR + 700 : 2600;
  const a = pk.yaw + 1.1;
  const x = pk.ax + Math.cos(a) * back;
  const z = pk.az + Math.sin(a) * back;
  const agl = h === 'car' ? 0 : h === 'hero' ? Math.max(120, pk.tipY - g - 120) : Math.max(150, (pk.tipY - g) * 0.5);
  return go(ctx, x, z, deg(pk.ax - x, pk.az - z), h, agl);
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC_UPSIDE =
  "upsidedown [status | go [air|jumbo|hero|car] | restore] — B24 Upside-down lands (ring 4, west): status; go = a jet (default; jumbo = a 747, hero = floating, car = on the meadow) 2.6 km from the nearest hanging peak, flying between its tip and the meadow; restore = every spike hangs again, every inverted city hangs again. See also: spike, invcity (city go / city drop), upfall";

function upsideCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the upside-down lands are not running';
  const sub = args[0] ?? 'status';
  const w = args.slice(1);
  if (sub === 'status' || sub === 'info') return JSON.stringify(S.status());
  if (sub === 'restore' || sub === 'repair') {
    S.restore();
    return '🙃 every spike hangs again, every inverted city hangs again';
  }
  if (sub === 'go' || sub === 'goto' || sub === 'fly') {
    const pk = S.findPeak(() => true);
    if (!pk) return 'error: no upside-down lands within reach';
    const rep = goPeak(ctx, pk, how(w, 'air'));
    return rep.startsWith('error') ? rep : `🙃 under the ceiling: ${peakName(pk)} hangs ${km(pk.len)} from a plate at ${km(pk.rootY)}, its tip ${km(pk.tipY - ground(pk.ax, pk.az))} above the meadow · ${rep}`;
  }
  return `error: upsidedown ${sub}? (${DOC_UPSIDE})`;
}

const DOC_SPIKE =
  'spike [drop [nearest|longest|mirror] | go [air|jumbo|hero|car] [longest|mirror] | status] — the hanging peaks (stalactites 0.6–2.4 km long): drop = its root snaps with a crack that echoes off the ceiling, the spike falls, impales the meadow tip-first (blast, shockwave, crater, dust ring, slow motion when you are close), snaps, and the rest topples sideways and slams down (from far away: it drops as soon as you arrive); default = the one ahead of the camera, else the nearest; go = fly to it (air default). Weapons do it too: blast the root (the top 10 %)';

function spikeCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the upside-down lands are not running';
  const sub = args[0] ?? 'drop';
  const w = args.slice(1);
  if (sub === 'status') return JSON.stringify({ hanging: S.ceil.stats.peaks, dropped: S.ceil.dropped.size, live: S.drops.stats.live, impacts: S.drops.stats.impacts });
  if (sub === 'go' || sub === 'goto') {
    const pk = pickPeak(S, w.includes('longest') || w.includes('mirror') ? w : ['nearest']);
    if (!pk) return 'error: no hanging peak within reach (biome go upsidedown)';
    const rep = goPeak(ctx, pk, how(w, 'air'));
    return rep.startsWith('error') ? rep : `🙃 ${peakName(pk)}: ${km(pk.len)} long, ${km(pk.rootR * 2)} wide at the root · ${rep}`;
  }
  if (sub === 'drop' || sub === 'fall' || sub === 'break') {
    if (!S.active) {
      S.queueSpike(w);
      return '🙃 a hanging peak will drop as soon as you are under the ceiling (biome go upsidedown)';
    }
    const pk = pickPeak(S, w);
    if (!pk) return 'error: no hanging peak within reach (biome go upsidedown)';
    S.dropPeak(pk);
    const f = S.focus();
    return `🙃 ${peakName(pk)} (${km(pk.len)}) ${km(len2(pk.ax - f.x, pk.az - f.z))} away breaks loose: impact in ~${Math.round(Math.sqrt((2 * (pk.tipY - ground(pk.ax, pk.az))) / (9.81 * 1.25)))} s`;
  }
  return `error: spike ${sub}? (${DOC_SPIKE})`;
}

const DOC_CITY =
  'invcity [go [air|hero|car] | drop | status] (also `city go` / `city drop`) — the inverted cities: 30–80 pastel towers hanging roof-down from a ceiling plate on anchor pylons, windows shining DOWN at night. go = a jet (air) or the hero (hero, floating) 500 m under its roofs, or a car on the meadow below (default car); drop = every anchor pylon snaps in a wave from the centre: the blocks fall 2–3 km roof-first, 0.2–1.5 s apart, and impale the meadow (from far away: as soon as you arrive). Weapons: shoot the pylons (both of a block → it falls)';

function cityCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the upside-down lands are not running';
  const sub = args[0] ?? 'go';
  const w = args.slice(1);
  if (sub === 'status') return JSON.stringify({ cities: S.cities.stats.cities, towers: S.cities.stats.towers, falling: S.cities.stats.falling, handles: S.cities.stats.handles });
  const P = S.findCity();
  if (!P || !P.city) return 'error: no inverted city within reach (biome go upsidedown)';
  const C = P.city;
  if (sub === 'drop' || sub === 'fall' || sub === 'rain') {
    if (!S.active) {
      S.queueCity();
      return '🙃 the nearest inverted city will drop as soon as you are under the ceiling';
    }
    S.prime(S.focus().x, S.focus().z);
    const c = S.cities.cities.get(P.key) ?? S.cities.nearest(C.ax, C.az);
    if (!c) return 'error: the inverted city is not loaded yet (go closer: invcity go)';
    const n = S.cities.drop(c);
    return n ? `🙃 ${C.name}: ${n} blocks lose their anchors, ${c.blocks.reduce((s, b) => s + b.B.towers.length, 0)} towers rain down roof-first` : `🙃 ${C.name} has already fallen (upsidedown restore)`;
  }
  if (sub === 'go' || sub === 'goto' || sub === 'under') {
    const h = how(w, 'car');
    const deck = P.under - 60;
    let tall = 0;
    for (const b of C.blocks) for (const t of b.towers) tall = Math.max(tall, t.h);
    const roofs = deck - CEIL.deckT - tall;
    const g = ground(C.ax, C.az);
    const back = h === 'car' ? C.R + 450 : h === 'hero' ? C.R * 0.4 : C.R + 2200;
    const a = C.yaw + 0.7;
    const x = C.ax + Math.cos(a) * back;
    const z = C.az + Math.sin(a) * back;
    const agl = Math.max(150, roofs - 500 - g);
    const rep = go(ctx, x, z, deg(C.ax - x, C.az - z), h, agl);
    const n = C.blocks.reduce((s, b) => s + b.towers.length, 0);
    return rep.startsWith('error') ? rep : `🙃 ${C.name}: ${n} towers hanging roof-down ${km(roofs - g)} above the meadow (invcity drop / city drop) · ${rep}`;
  }
  return `error: invcity ${sub}? (${DOC_CITY})`;
}

const DOC_UPFALL =
  'upfall [go [car|air|hero] | status] — up-falls: waterfalls flowing UP from spring pools into the ceiling. go car (default) = a car 120 m from the nearest pool facing it: drive in (gas) and the current lifts you 150–250 m up the water, then lets go; air = a jet flying at the ribbon; hero = floating beside it';

function upfallCmd(args: string[], ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: the upside-down lands are not running';
  const sub = args[0] ?? 'go';
  const w = args.slice(1);
  if (sub === 'status') return JSON.stringify({ ribbons: S.ups.stats.ribbons, riders: S.ups.stats.riders, lifted: S.ups.stats.lifted });
  if (sub === 'go' || sub === 'goto' || sub === 'ride') {
    const f = S.focus();
    let sp = S.active ? S.ups.nearest(f.x, f.z)?.s ?? null : null;
    if (!sp) sp = S.findSpring();
    if (!sp) return 'error: no up-fall within reach (biome go upsidedown)';
    const h = how(w, 'car');
    const back = h === 'car' ? sp.r + 85 : h === 'hero' ? 90 : 1500;
    const a = (sp.tone * 6.28) % 6.28;
    const x = sp.ax + Math.cos(a) * back;
    const z = sp.az + Math.sin(a) * back;
    const rep = go(ctx, x, z, deg(sp.ax - x, sp.az - z), h, h === 'air' ? 250 : 60);
    return rep.startsWith('error') ? rep : `💦 an up-fall climbing ${km(sp.topY - sp.rim)} into the ceiling${h === 'car' ? ': gas, drive into its foot' : ''} · ${rep}`;
  }
  return `error: upfall ${sub}? (${DOC_UPFALL})`;
}

registerAgentCommand('upsidedown', (a, _r, ctx) => upsideCmd(a, ctx), DOC_UPSIDE, { feature: NAME, aliases: ['upsidedownlands', 'ceiling'] });
registerAgentCommand('spike', (a, _r, ctx) => spikeCmd(a, ctx), DOC_SPIKE, { feature: NAME, aliases: ['spikes', 'stalactite'] });
registerAgentCommand('invcity', (a, _r, ctx) => cityCmd(a, ctx), DOC_CITY, { feature: NAME, aliases: ['invertedcity', 'invcities'] });
registerAgentCommand('upfall', (a, _r, ctx) => upfallCmd(a, ctx), DOC_UPFALL, { feature: NAME, aliases: ['upfalls'] });

registerAgentState('upsidedown', () => (sys ? sys.status() : null));

// ─────────────────────────────── places, targets, aim ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
registerPlace(
  lazyPlaces({ feature: NAME, reuse: 10000, ready: (ctx) => !!sys && !!ctx.terrain?.findBiome, steps: function* (): PlaceSteps {
    const S = sys;
    const list: PlaceDef[] = [];
    if (!S) return list;
    try {
      const plates = S.platesNearby();
      const add = (id: string, name: string, icon: string, x: number, z: number, tx: number, tz: number, blurb: string, agl: number) =>
        list.push({ id: `upsidedown.${id}`, name: `Upside-down lands · ${name}`, icon, category: 'biome', feature: NAME, ax: x, az: z, ring: 4, blurb, arrive: { agl, heading: Math.round(deg(tx - x, tz - z)) } });
      const city = plates.find((P) => P.city);
      if (city?.city) {
        const C = city.city;
        add('inverted-city', `Inverted City (${C.name})`, '🏙️', C.ax + C.R + 2200, C.az, C.ax, C.az, 'Pastel towers hanging roof-down from a ceiling plate 3 km up. Shoot the anchor pylons (or `invcity drop`): the blocks rain down.', Math.max(300, city.under - 700 - ground(C.ax, C.az)));
        const cath = plates.find((P) => P.city?.blocks.some((b) => b.cathedral));
        if (cath?.city) add('cathedral', 'The Inverted Cathedral', '⛪', cath.city.ax + 1800, cath.city.az + 600, cath.city.ax, cath.city.az, 'A 400 m spire pointing down at the meadow from the heart of an inverted city.', Math.max(300, cath.under - 900 - ground(cath.city.ax, cath.city.az)));
      }
      yield;
      const pk = S.findPeak(() => true);
      if (pk) add('hanging-peak', 'Hanging Peak', '🙃', pk.ax + 2600, pk.az, pk.ax, pk.az, 'A mountain hanging upside down from the ceiling: fly between its tip and the meadow, or blast its root.', Math.max(150, (pk.tipY - ground(pk.ax, pk.az)) * 0.5));
      yield;
      const lg = S.findPeak((p) => p.kind === 1);
      if (lg) add('longest-spike', 'The Longest Spike', '📍', lg.ax + 3000, lg.az, lg.ax, lg.az, 'A 2.4 km stalactite of rock. Drop it: `spike drop longest`.', Math.max(150, (lg.tipY - ground(lg.ax, lg.az)) * 0.5));
      yield;
      const mh = S.findPeak((p) => p.kind === 2);
      if (mh) add('mirror-hill', 'Mirror Hill', '⛰️', mh.ax + 1600, mh.az, mh.ax, mh.az, 'A hill right under a hanging peak: tip to tip 262 m. Drive up it and look up.', 0);
      yield;
      const sp = S.findSpring();
      if (sp) add('upfall', 'Up-fall', '💦', sp.ax + 140, sp.az, sp.ax, sp.az, 'A waterfall flowing UP into the ceiling. Drive into its foot: it carries you 200 m up.', 0);
    } catch {
      /* no terrain yet */
    }
    return list;
  } }),
);

registerTargetProvider((words) => {
  const S = sys;
  if (!S || !words.length) return null;
  const w0 = words[0];
  if (w0 === 'spike' || w0 === 'stalactite' || (w0 === 'hanging' && words[1] === 'peak') || (w0 === 'peak' && S.near)) {
    const pk = pickPeak(S, words.slice(1));
    return pk ? { x: pk.ax, z: pk.az, name: peakName(pk) } : null;
  }
  if (w0 === 'invcity' || (w0 === 'inverted' && words[1] === 'city')) {
    const P = S.findCity();
    return P?.city ? { x: P.city.ax, z: P.city.az, name: P.city.name } : null;
  }
  if (w0 === 'upfall') {
    const sp = S.findSpring();
    return sp ? { x: sp.ax, z: sp.az, name: 'the up-fall' } : null;
  }
  return null;
}, NAME);

registerAimProvider((ax, az) => {
  const S = sys;
  if (!S || !S.active) return null;
  // a homing plane aims at a peak's root (the breakable part), or under an inverted city's roofs
  const pk = S.ceil.nearestPeak(ax, az);
  if (pk && len2(pk.ax - ax, pk.az - az) < pk.rootR) return pk.rootY - pk.len * 0.1;
  const P = S.findCity();
  if (P?.city && len2(P.city.ax - ax, P.city.az - az) < P.city.R) return P.under - 80;
  return null;
}, NAME);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const GOD: { id: string; label: string; icon: string; command: string }[] = [
  { id: 'upsidedown.fly', label: 'Fly under the ceiling', icon: '🙃', command: 'upsidedown go air' },
  { id: 'upsidedown.jumbo', label: 'Thread a jumbo between the peaks', icon: '✈️', command: 'upsidedown go jumbo' },
  { id: 'upsidedown.spike', label: 'Drop a hanging peak', icon: '📍', command: 'spike drop' },
  { id: 'upsidedown.longest', label: 'Drop the Longest Spike', icon: '🗻', command: 'spike drop longest' },
  { id: 'upsidedown.city', label: 'Under an inverted city (hero)', icon: '🏙️', command: 'invcity go hero' },
  { id: 'upsidedown.cityfall', label: 'Rain of buildings (city drop)', icon: '🏚️', command: 'invcity drop' },
  { id: 'upsidedown.upfall', label: 'Ride an up-fall (car)', icon: '💦', command: 'upfall go car' },
  { id: 'upsidedown.restore', label: 'Restore the ceiling', icon: '♻️', command: 'upsidedown restore' },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id,
    tab: 'chaos',
    section: 'Upside-down lands',
    label: g.label,
    icon: g.icon,
    feature: NAME,
    kind: 'button',
    command: g.command,
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, ctx.commands.exec(g.command));
    },
  });
}

registerCodex({
  id: 'B24',
  title: 'Upside-down lands',
  pitch:
    'Mountains and cities hanging from the sky: drop them on the meadow below. West in the absurd ring the sky has a floor of its own: ceiling plates 2–8 km wide float at 3–3.5 km, and from their undersides hang whole landscapes upside down. Mountains point down like 1–2 km stalactites (the Longest Spike: 2.4 km), forests grow downward, and inverted cities of pastel towers hang roof-first on anchor pylons, their windows shining DOWN at night. Shafts of sunlight fall through the gaps between the plates onto a gentle meadow of soft hills, glow caps in the shade and lakes, where waterfalls flow UP: white ribbons of water climbing into the hanging mountains. Gravity stays normal: it just looks insane, especially from a plane threading between the hanging peaks. Blast the root of a hanging peak and it detaches with a crack that echoes off the ceiling, drops, and impales the meadow tip-first: a blast, a shockwave, a crater and a dust ring, then the rest of the spike snaps and topples sideways, slamming down along its whole length (drive up the fallen spike afterwards). Shoot an inverted city\'s anchor pylons (or rain them all at once) and its blocks fall 2–3 km roof-first like a rain of buildings, impaling the meadow and splashing into the lakes. Drive into the foot of an up-fall and the current lifts your car 200 m up the water, then lets go. Mirror Hill: a hill right under a hanging peak, tip to tip 262 m.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Upside-down lands, or Places → Inverted City / Hanging Peak / Up-fall / The Longest Spike / Mirror Hill / The Inverted Cathedral. Tab → Chaos → Upside-down lands → Drop a hanging peak / Rain of buildings / Ride an up-fall. Weapons: blast a spike\'s root, shoot a city\'s pylons.',
    pad: 'GOD → Teleport → Places → Inverted City · GOD → Chaos → Upside-down lands.',
    phone: '☰ GOD → Teleport → Places → Inverted City · ☰ → Chaos → Upside-down lands.',
  },
  tryIt: 'time 19:00; invcity go air; wait 3; invcity drop',
});

// ─────────────────────────────── re-exports for the system ───────────────────────────────

export type { CeilPlate };
