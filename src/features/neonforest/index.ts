/**
 * B26 · Neon titan forest (feature `neonforest`, Codex B26): glowing trees 1–2 km tall in five colour groves under
 * the eternal neon night, on the road to the Neon Realm (ring 3, due south). Pods pop in chains, canopies shatter into
 * gliding petals, trunks fall for 30 s (D03) and land with a coloured shock ring as glowing logs; the Heart Tree
 * (3 km) has a core you can fly into. Sites: src/terrain/neontitan/gen.ts; ground / scatter / light rivers: the
 * biome def src/terrain/biomes/defs/b26-neontitan.ts; drawing, physics, felling: NeonForest.ts.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { heartCellJob, neonTitanIdx, NT, ntCandidate, ntCellJob, ntCellKnown, type NTSite } from '../../terrain/neontitan/gen';
import { warmRegionJob } from '../structures/warmRegion';
import { drain, lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { nearestDistrictOf } from '../../terrain/neon/districts';
import { NEON_DISTRICT_ICONS, NEON_DISTRICT_NAMES, neonDistrictIndex } from '../../terrain/neon/kit';
import { len2, len3 } from '../../core/math';
import { NF } from './config';
import { fetchCorridors } from '../../terrain/gen/carve';
import { registerChaosEvent } from '../chaos/registry';
import { GROVE, NeonForest } from './NeonForest';
import { Pollen } from './pollen';

const NAME = 'neonforest';
const TEST = typeof location !== 'undefined' && new URLSearchParams(location.search).has('nftest');

declare module '../../core/events' {
  interface GameEvents {
    /** B26: a neon titan landed (LOCAL point, height of the fallen part m, grove colour sRGB hex). */
    titanFell: { position: THREE.Vector3; height: number; color: number };
    /** B26: a chain of pods went off (LOCAL first pod, pods popped). */
    podChain: { position: THREE.Vector3; count: number };
    /** B26: something flew into the Heart Tree's core (LOCAL core centre). */
    'neonforest.heart': { position: THREE.Vector3 };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    neonforest: NeonForest;
  }
}

let sys: NeonForest | null = null;
let pollen: Pollen | null = null;

registerFeature({
  name: NAME,
  ids: ['B26'],
  slot: 'postVehicle',
  order: 2,
  create(ctx: GameContext) {
    sys = new NeonForest(ctx);
    pollen = new Pollen(ctx, sys);
    const heart = new HeartTrigger(ctx, sys);
    let testT = TEST ? 0 : -1;
    sys.onUpdate = (dt) => {
      pollen?.update(dt);
      heart.update(dt);
      // ?nftest: the whole chain after autostart (goto → pods → fell → pollen)
      if (testT >= 0 && ctx.game.state === 'driving' && (testT += dt) > 1.5) {
        testT = -1;
        console.info('[neonforest] nftest:', ctx.commands.run('neonforest goto pink air 500 wraith; wait 5; podpop nearest; wait 2; neonforest petals; fell nearest; wait 1; neonforest pollen here; wait 2; neonforest status'));
      }
    };
    const s = sys;
    const baseInit = s.init.bind(s);
    s.init = () => {
      baseInit();
      pollen?.init();
    };
    const baseDispose = s.dispose.bind(s);
    s.dispose = () => {
      pollen?.dispose();
      baseDispose();
    };
    ctx.ui.addButton({
      id: 'neonforest.fell', slot: 'context', label: 'FELL TITAN', icon: '🌠', modes: 'all', priority: 12,
      visible: () => fellReady(ctx),
      onPress: () => say(ctx, fellCommand(['aim'], ctx)),
    });
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

const HEART_COL = new THREE.Color(1, 0.6, 0.95);
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const _f = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();

function say(ctx: GameContext, text: string): void {
  ctx.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
}

function focusAbs(ctx: GameContext): { x: number; y: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, y: f.y, z: f.z + ctx.origin.offset.z };
}

let fellCheckT = 0;
let fellOk = false;
/** The phone FELL button: shown in the forest while a standing titan is within 2.5 km and none is falling. */
function fellReady(ctx: GameContext): boolean {
  const now = performance.now();
  if (now - fellCheckT < 900) return fellOk;
  fellCheckT = now;
  fellOk = false;
  if (!sys || !sys.active || sys.forestWeight < 0.4 || sys.stats.falling > 0) return false;
  const p = focusAbs(ctx);
  const t = sys.nearest(p.x, p.z);
  fellOk = !!t && len2(t.s.ax - p.x, t.s.az - p.z) < 2500;
  return fellOk;
}

/** A titan lattice cell: memo hit = free, a miss (terrain probes) yields after it (lazy places steps). */
function* cellJob(i: number, j: number): Generator<void, NTSite | null, void> {
  const k = ntCellKnown(i, j);
  if (k !== undefined) return k;
  if (!ntCandidate(i, j)) return null;
  // ASK-T1-mxr2b6m4: the highway region is warmed in slices before the cell's corridor test
  const s = yield* ntCellJob(i, j, warmRegionJob);
  yield;
  return s;
}

/**
 * Titans of a grove colour (or the Heart Tree) near an ABSOLUTE point: the loaded records first, else a lattice
 * search around the nearest forest site (≤ ~600 cells: commands drain it, the places list steps it in ctx.tasks).
 */
function findSite(ctx: GameContext, col: number, heart: boolean): { site: NTSite; other: NTSite | null } | null {
  return drain(findSiteJob(ctx, col, heart, focusAbs(ctx)));
}

function* findSiteJob(ctx: GameContext, col: number, heart: boolean, p: { x: number; z: number }): Generator<void, { site: NTSite; other: NTSite | null } | null, void> {
  if (heart) {
    if (sys?.heart && len2(sys.heart.ax - p.x, sys.heart.az - p.z) < 60000) return { site: sys.heart, other: null };
    const from = forestFrom(ctx, p);
    yield;
    if (!from) return null;
    const C = NT.heartCell;
    let best: NTSite | null = null;
    let bd = Infinity;
    const hi0 = Math.floor(from.x / C);
    const hj0 = Math.floor(from.z / C);
    for (let r = 0; r <= 4 && !best; r++)
      for (let di = -r; di <= r; di++)
        for (let dj = -r; dj <= r; dj++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const h = yield* heartCellJob(hi0 + di, hj0 + dj, warmRegionJob);
          yield;
          if (!h) continue;
          const d = len2(h.ax - from.x, h.az - from.z);
          if (d < bd) {
            bd = d;
            best = h;
          }
        }
    return best ? { site: best, other: null } : null;
  }
  // loaded records
  if (sys && sys.active) {
    const t = sys.nearest(p.x, p.z, true, col);
    if (t && len2(t.s.ax - p.x, t.s.az - p.z) < 12000) return { site: t.s, other: yield* partnerJob(t.s) };
  }
  const from = forestFrom(ctx, p);
  yield;
  if (!from) return null;
  let cx = from.x;
  let cz = from.z;
  if (col >= 0) {
    // B23's district field: the nearest grove of that colour inside the forest, then its nearest titan
    const idx = neonTitanIdx();
    const d = nearestDistrictOf(col, from.x, from.z, DOUT, CONFIG.game.seed, (x, z) => weightOf(sampleBiome(x, z, CONFIG.game.seed, MIX), idx) > 0.6);
    yield;
    if (d < 0) return null;
    cx = DOUT.x;
    cz = DOUT.z;
  }
  const C = NT.cell;
  const ci = Math.floor(cx / C);
  const cj = Math.floor(cz / C);
  let best: NTSite | null = null;
  let bd = Infinity;
  for (let r = 0; r <= 6 && !best; r++)
    for (let di = -r; di <= r; di++)
      for (let dj = -r; dj <= r; dj++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        const s = yield* cellJob(ci + di, cj + dj);
        if (!s || (col >= 0 && s.col !== col)) continue;
        const d = len2(s.ax - cx, s.az - cz);
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
  return best ? { site: best, other: yield* partnerJob(best) } : null;
}
const MIX = newBiomeMix();
const DOUT = { x: 0, z: 0, i: 0, j: 0 };

/** A neighbour titan (any colour) 400–1600 m away: the jet threads between the two. */
function* partnerJob(s: NTSite): Generator<void, NTSite | null, void> {
  let best: NTSite | null = null;
  let bd = Infinity;
  for (let di = -2; di <= 2; di++)
    for (let dj = -2; dj <= 2; dj++) {
      if (!di && !dj) continue;
      const o = yield* cellJob(s.i + di, s.j + dj);
      if (!o) continue;
      const d = len2(o.ax - s.ax, o.az - s.az);
      if (d < 400 || d > 1600) continue;
      const score = Math.abs(d - 900) + (o.col === s.col ? 0 : 250);
      if (score < bd) {
        bd = score;
        best = o;
      }
    }
  return best;
}

/** Where to look for the forest: the focus when the forest is around, else the nearest B26 site (ABSOLUTE). */
function forestFrom(ctx: GameContext, p: { x: number; z: number }): { x: number; z: number } | null {
  if (sys && sys.active && sys.forestWeight > 0.3) return { x: p.x, z: p.z };
  const r = ctx.terrain?.findBiome?.(NT.key, p.x, p.z);
  return r ? { x: r.ax, z: r.az } : null;
}

/** Arrival pose between two giants: 1.8 km out, heading through the gap (or at the trunk's flank). ABSOLUTE. */
function approach(s: NTSite, o: NTSite | null, air: boolean): { x: number; z: number; heading: number } {
  if (air && o) {
    const mx = 0.5 * (s.ax + o.ax);
    const mz = 0.5 * (s.az + o.az);
    let ux = o.ax - s.ax;
    let uz = o.az - s.az;
    const l = Math.max(1, len2(ux, uz));
    ux /= l;
    uz /= l;
    const px = -uz;
    const pz = ux;
    const x = mx - px * 1800;
    const z = mz - pz * 1800;
    return { x, z, heading: (((Math.atan2(px, -pz) * 180) / Math.PI) % 360 + 360) % 360 };
  }
  const a = (s.seed % 6283) / 1000;
  const d = air ? 2200 : s.R0 + 380;
  const x = s.ax + Math.cos(a) * d;
  const z = s.az + Math.sin(a) * d;
  return { x, z, heading: (((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI) % 360 + 360) % 360 };
}

// ─────────────────────────────── commands ───────────────────────────────

function neonforestCommand(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the neon titan forest is not running';
  const sub = args[0] ?? 'status';
  if (sub === 'status' || sub === 'info') {
    const st = sys.status();
    const p = focusAbs(ctx);
    const t = sys.nearest(p.x, p.z);
    return JSON.stringify({ ...st, nearest: t ? { id: t.s.id, grove: GROVE[t.s.col], height: Math.round(t.s.H), dist: Math.round(len2(t.s.ax - p.x, t.s.az - p.z)) } : null, pollen: pollen?.status() ?? null });
  }
  if (sub === 'goto' || sub === 'go') {
    const w = args.slice(1);
    const heart = w.includes('heart');
    let col = -1;
    for (const x of w) {
      const k = x === 'violet' || x === 'uv' ? 4 : neonDistrictIndex(x);
      if (k >= 0) col = k;
    }
    const ground = w.includes('ground') || w.includes('car') || w.includes('foot');
    const air = !ground;
    let agl = heart ? 1200 : 400;
    for (let i = 0; i < w.length; i++) {
      const v = parseFloat(w[i]);
      if (Number.isFinite(v) && v > 20 && v < 20000 && w[i - 1] !== 'speed') agl = v;
    }
    const si = w.indexOf('speed');
    const speed = si >= 0 ? parseFloat(w[si + 1] ?? '') : NaN;
    const found = findSite(ctx, col, heart);
    if (!found) return 'error: no neon titan forest found (it is in ring 3, due south: biome go neontitan)';
    const { site, other } = found;
    let x: number;
    let z: number;
    let heading: number;
    if (heart) {
      // face the core from 2.4 km, level with it
      const a = (site.seed % 6283) / 1000;
      x = site.ax + Math.cos(a) * 2400;
      z = site.az + Math.sin(a) * 2400;
      heading = (((Math.atan2(site.ax - x, -(site.az - z)) * 180) / Math.PI) % 360 + 360) % 360;
      if (!w.some((v) => Number.isFinite(parseFloat(v)))) agl = NT.coreY * site.H;
    } else ({ x, z, heading } = approach(site, other, air));
    const as = w.includes('wraith') || w.includes('jet') ? ' as plane.wraith' : w.includes('car') ? ' as car' : '';
    const spd = Number.isFinite(speed) ? speed : as ? 250 : 0;
    const rep = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} ${air ? `agl ${Math.round(agl)}` : 'alt ground'} heading ${Math.round(heading)}${spd > 0 ? ` speed ${Math.round(spd)}` : ''}${as}`);
    if (rep.startsWith('error')) return rep;
    const what = heart ? '💗 the Heart Tree (3 km, a glowing core at 60 % height: fly into it)' : `${NEON_DISTRICT_ICONS[site.col]} the ${NEON_DISTRICT_NAMES[site.col]} grove · titan ${site.id} (${Math.round(site.H)} m)`;
    return `🌠 Neon titan forest: ${what} · ${air ? `${Math.round(agl)} m up${other && !heart ? ', heading between two giants' : ''}` : 'on the forest floor, facing its trunk'}`;
  }
  if (sub === 'pollen' || sub === 'storm') return pollen ? pollen.trigger(args[1] === 'here') : 'error: no pollen';
  if (sub === 'pods' || sub === 'pod' || sub === 'pop') return podsCommand(args.slice(sub === 'pop' ? 1 : args[1] === 'pop' ? 2 : 1), ctx);
  if (sub === 'heart') {
    sys.pulseHeart();
    return '💗 the Heart Tree beats: a wave of light runs through the forest';
  }
  if (sub === 'restore' || sub === 'regrow') {
    sys.restoreAll();
    return '🌱 every neon titan stands again';
  }
  if (sub === 'petals' || sub === 'shatter') {
    const p = focusAbs(ctx);
    const t = sys.nearest(p.x, p.z);
    if (!t) return 'error: no titan near';
    let k = 0;
    for (let i = 0; i < t.tiers.length; i++) if (!t.tierGone[i]) k = i;
    const n = sys.shedTier(t, k, Math.random() * 6.283, 12, false);
    return `🌸 tier ${k} of titan ${t.s.id} sheds ${n} petals (they glide down for half a minute)`;
  }
  if (sub === 'list') {
    const p = focusAbs(ctx);
    const list = [...sys.trees.values()].sort((a, b) => len2(a.s.ax - p.x, a.s.az - p.z) - len2(b.s.ax - p.x, b.s.az - p.z)).slice(0, 8);
    return list.map((t) => `${t.s.id} ${GROVE[t.s.col]} ${Math.round(t.s.H)} m ${km(len2(t.s.ax - p.x, t.s.az - p.z))}${t.s.heart ? ' HEART' : ''}${t.state ? ' (down)' : ''}`).join('\n') || 'no titans loaded';
  }
  return `error: ${DOC_NF}`;
}

/** Tree nearest the camera's view ray (within 4 km), else the nearest. */
function aimed(ctx: GameContext): ReturnType<NeonForest['nearest']> {
  if (!sys) return null;
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  const o = ctx.origin.offset;
  let best = null;
  let bs = Infinity;
  for (const t of sys.trees.values()) {
    if (t.state !== 0) continue;
    _c.set(t.s.ax - o.x - cam.position.x, 0, t.s.az - o.z - cam.position.z);
    const dist = len2(_c.x, _c.z);
    if (dist > 5000) continue;
    const fwd = _c.x * _d.x + _c.z * _d.z;
    if (fwd < 0) continue;
    const lat = Math.abs(_c.x * _d.z - _c.z * _d.x) / Math.max(1e-3, len2(_d.x, _d.z));
    const score = lat + dist * 0.15;
    if (score < bs) {
      bs = score;
      best = t;
    }
  }
  if (best) return best;
  const p = focusAbs(ctx);
  return sys.nearest(p.x, p.z);
}

function fellCommand(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon titan forest is not running';
  const w = args;
  const p = focusAbs(ctx);
  let t = null;
  const q = w[0];
  if (!q || q === 'nearest' || q === 'near' || q === 'titan') t = sys.nearest(p.x, p.z);
  else if (q === 'aim' || q === 'that' || q === 'ahead') t = aimed(ctx);
  else if (q === 'heart') t = sys.heart ? sys.trees.get(sys.heart.key) ?? null : null;
  else t = sys.byId(q);
  if (!t) return 'error: no standing neon titan near (neonforest goto <colour> first)';
  let dir: THREE.Vector3 | null = null;
  const ti = w.indexOf('towards') >= 0 ? w.indexOf('towards') : w.indexOf('toward');
  if (ti >= 0) {
    const x = parseFloat(w[ti + 1] ?? '');
    const z = parseFloat(w[ti + 2] ?? '');
    if (Number.isFinite(x) && Number.isFinite(z)) dir = new THREE.Vector3(x - t.s.ax, 0, z - t.s.az);
    else if (w[ti + 1] === 'me' || w[ti + 1] === 'camera') dir = new THREE.Vector3(p.x - t.s.ax, 0, p.z - t.s.az);
    else if (w[ti + 1] === 'road' || w[ti + 1] === 'highway') {
      const r = nearestRoad(t.s.ax, t.s.az, 2200);
      if (!r) return 'error: no highway within 2.2 km of that titan (fell nearest towards <x> <z>)';
      dir = new THREE.Vector3(r.x - t.s.ax, 0, r.z - t.s.az);
    }
  }
  const di = w.indexOf('dir');
  if (di >= 0) {
    const deg = parseFloat(w[di + 1] ?? '');
    if (Number.isFinite(deg)) {
      const r = (deg * Math.PI) / 180;
      dir = new THREE.Vector3(Math.sin(r), 0, -Math.cos(r));
    }
  }
  return sys.fell(t, dir);
}

/** Nearest highway point to an ABSOLUTE point within `reach` m (the pure corridor network), or null. */
function nearestRoad(x: number, z: number, reach: number): { x: number; z: number; d: number } | null {
  let best: { x: number; z: number; d: number } | null = null;
  for (const g of fetchCorridors(x - reach, z - reach, x + reach, z + reach)) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((x - g.ax) * dx + (z - g.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = g.ax + dx * t;
    const qz = g.az + dz * t;
    const d = len2(qx - x, qz - z);
    if (d <= reach && (!best || d < best.d)) best = { x: qx, z: qz, d };
  }
  return best;
}

function podsCommand(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: the neon titan forest is not running';
  if (args[0] && args[0] !== 'nearest' && args[0] !== 'near') return 'error: podpop [nearest]';
  const cam = ctx.engine.camera.position;
  const o = ctx.origin.offset;
  return sys.popNearest(cam.x + o.x, cam.y, cam.z + o.z);
}

const DOC_NF =
  'neonforest [status | goto <pink|green|cyan|orange|violet|heart> [air|ground] [agl N] [speed S] [wraith|car] | list | pods pop | petals | pollen [here] | heart | restore] · ' +
  'the neon titan forest (B26, ring 3 due south, eternal night): 1–2 km glowing trees in five colour groves. goto = teleport between two giants of that colour (air) or onto the forest floor (ground)';

registerAgentCommand(NAME, (a, r, ctx) => neonforestCommand(a, r, ctx), DOC_NF, { feature: NAME, aliases: ['neontitans'] });
registerAgentCommand('fell', (a, _r, ctx) => fellCommand(a, ctx), 'fell [nearest | aim | heart | <id>] [towards <x> <z> | towards me | towards road | dir <deg>] · fell a neon titan: it topples for ~30 s (D03), lands with a coloured shock ring and leaves a glowing log (towards road = across the nearest highway)', { feature: NAME });
// `pods` belongs to the violet forest (B14): ours is `podpop` (+ `neonforest pods pop`)
registerAgentCommand('podpop', (a, _r, ctx) => podsCommand(a[0] === 'pop' ? a.slice(1) : a, ctx), 'podpop [nearest] · pop the neon seed pod nearest the camera: its whole branch goes off in a chain of neon blasts and the bare branch drops its petals (also: neonforest pods pop)', { feature: NAME });

registerAgentState(NAME, () => (sys ? { ...sys.status(), pollen: pollen?.status() ?? null } : null));

// ─────────────────────────────── places ───────────────────────────────

// ASK-T1-mxr31e5j: answered from the cache; a new region is searched in ctx.tasks steps after the arrival (lazyPlaces)
function* nfPlaceSteps(ctx: GameContext, ax: number, az: number): PlaceSteps {
  const p = { x: ax, z: az };
  const list: PlaceDef[] = [];
  for (let k = 0; k < 5; k++) {
    const f = yield* findSiteJob(ctx, k, false, p);
    if (!f) continue;
    const a = approach(f.site, f.other, true);
    list.push({
      id: `neonforest.${GROVE[k]}`, name: `Neon titan forest · ${NEON_DISTRICT_NAMES[k]} grove`, icon: NEON_DISTRICT_ICONS[k], category: 'biome', feature: NAME,
      ax: a.x, az: a.z, ring: 3, blurb: '1–2 km glowing trees under the eternal neon night. Fly between them, then knock one down.',
      arrive: { agl: 400, speed: 250, heading: a.heading },
    });
  }
  const h = yield* findSiteJob(ctx, -1, true, p);
  if (h) {
    const s = h.site;
    const a = (s.seed % 6283) / 1000;
    const x = s.ax + Math.cos(a) * 2400;
    const z = s.az + Math.sin(a) * 2400;
    list.push({
      id: 'neonforest.heart', name: 'Neon titan forest · the Heart Tree', icon: '💗', category: 'biome', feature: NAME, ax: x, az: z, ring: 3,
      blurb: 'A 3 km mother tree with a glowing core at 60 % of its height. Fly into the core.',
      arrive: { agl: Math.round(NT.coreY * s.H), speed: 120, heading: (((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI) % 360 + 360) % 360 },
    });
  }
  return list;
}
let placesSeed = CONFIG.game.seed;
const nfPlaces = lazyPlaces({
  feature: NAME,
  reuse: 8000,
  ready: () => {
    if (placesSeed !== CONFIG.game.seed) {
      placesSeed = CONFIG.game.seed;
      nfPlaces.invalidate();
    }
    return true;
  },
  steps: nfPlaceSteps,
});
registerPlace(nfPlaces);

// ─────────────────────────────── Codex + god menu ───────────────────────────────

registerCodex({
  id: 'B26',
  title: 'Neon titan forest',
  pitch: 'Glowing trees two kilometres tall. Fly between them. Then knock one down. Five colour groves under the eternal neon night: shoot a seed pod and its whole branch goes off in a chain, hit a canopy and its petals glide down for half a minute, hit a trunk hard enough (three big missiles, a jet, a nuke) and it falls for 30 seconds, lands with a coloured shock ring and stays as a glowing log. The Heart Tree has a core you can fly into.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Fly, drive, shoot or bomb (weapons, crashes). Tab → Teleport → Neon titan forest (groves by colour, Heart Tree). Tab → Chaos → Fell the nearest titan.',
    pad: 'GOD → Teleport → Neon titan forest · GOD → Chaos → Fell the nearest titan.',
    phone: '☰ GOD → Teleport → Neon titan forest · ☰ → Chaos → Fell nearest titan · the FELL TITAN button near a giant.',
  },
  tryIt: 'neonforest goto pink air 400 wraith speed 250; wait 10; fell aim',
});

const GOD: { id: string; label: string; icon: string; run: (ctx: GameContext) => string }[] = [
  { id: 'neonforest.fell', label: 'Fell the nearest titan', icon: '🌠', run: (ctx) => fellCommand(['nearest'], ctx) },
  { id: 'neonforest.fellAim', label: 'Fell the titan you look at', icon: '🎯', run: (ctx) => fellCommand(['aim'], ctx) },
  { id: 'neonforest.pods', label: 'Pop the nearest pod branch', icon: '💥', run: (ctx) => podsCommand([], ctx) },
  { id: 'neonforest.pollen', label: 'Pollen storm across the road', icon: '🌼', run: () => (pollen ? pollen.trigger(true) : 'error: no pollen') },
  { id: 'neonforest.heart', label: 'Fly to the Heart Tree', icon: '💗', run: (ctx) => neonforestCommand(['goto', 'heart'], '', ctx) },
];
for (const g of GOD) {
  registerGodItem({
    id: g.id, tab: 'chaos', section: 'Neon titan forest', label: g.label, icon: g.icon, feature: NAME, kind: 'button',
    onPress: () => {
      const ctx = sys?.ctx;
      if (ctx) say(ctx, g.run(ctx));
    },
    command: g.id === 'neonforest.fell' ? 'fell nearest' : g.id === 'neonforest.fellAim' ? 'fell aim' : g.id === 'neonforest.pods' ? 'podpop nearest' : g.id === 'neonforest.pollen' ? 'neonforest pollen here' : 'neonforest goto heart',
  });
}

// ─────────────────────────────── chaos (F06): titanfall ───────────────────────────────

/** A standing titan 500–3,000 m from the player, in front if possible (null = none). */
function chaosTitan(ctx: GameContext): ReturnType<NeonForest['nearest']> {
  if (!sys) return null;
  const p = focusAbs(ctx);
  ctx.engine.camera.getWorldDirection(_d);
  let best = null;
  let bs = -Infinity;
  for (const t of sys.trees.values()) {
    if (t.state !== 0 || t.s.heart) continue;
    const dx = t.s.ax - p.x;
    const dz = t.s.az - p.z;
    const d = len2(dx, dz);
    if (d < 500 || d > 3000) continue;
    const score = (dx * _d.x + dz * _d.z) / d - Math.abs(d - 1400) / 2500 + Math.random() * 0.4;
    if (score > bs) {
      bs = score;
      best = t;
    }
  }
  return best;
}

registerChaosEvent({
  id: 'titanfall',
  title: 'A neon titan falls',
  icon: '🌠',
  feature: NAME,
  weight: 3,
  minLevel: 1,
  cooldown: 75,
  favour: false,
  needs: () => !!sys && sys.active && sys.forestWeight > 0.4 && sys.stats.falling < 2,
  place: (ctx, _req, out) => {
    const t = chaosTitan(ctx);
    if (!t) return false;
    const o = ctx.origin.offset;
    const f = focusAbs(ctx);
    out.position.set(t.s.ax - o.x, t.s.ay, t.s.az - o.z);
    out.dir.set(t.s.ax - f.x, 0, t.s.az - f.z).normalize();
    out.road = null;
    out.water = false;
    out.dist = len2(t.s.ax - f.x, t.s.az - f.z);
    out.near = false;
    out.label = `in the ${NEON_DISTRICT_NAMES[t.s.col]} grove`;
    return true;
  },
  headline: (w) => `A neon titan is coming down ${km(w.dist)} away, ${w.label}`,
  run: (ctx, where) => {
    if (!sys) return null;
    const o = ctx.origin.offset;
    const t = sys.nearest(where.position.x + o.x, where.position.z + o.z);
    if (!t) return null;
    const r = sys.fell(t, null);
    if (r.startsWith('error')) return null;
    return { duration: 40, position: where.position };
  },
});

// ─────────────────────────────── the Heart Tree's core ───────────────────────────────

/**
 * Fly into the Heart Tree's core: the forest answers. Slow-mo, a white-hot flash, the core's light runs out through
 * every titan as a ring (shader wave, 2.4 km/s), camera shake, every pod within 3 km pops in a cascade.
 */
class HeartTrigger {
  private t = 0;
  private slow = 0;
  private cool = 0;
  constructor(private ctx: GameContext, private nf: NeonForest) {}
  update(dt: number): void {
    const ctx = this.ctx;
    const real = ctx.engine.realDt ?? dt;
    if (this.slow > 0) {
      this.slow -= real;
      if (this.slow <= 0) ctx.game.holdTimeScale('neonforest.heart', null);
    }
    this.cool -= real;
    this.t -= dt;
    if (this.t > 0) return;
    this.t = 0.1;
    const core = this.nf.heartCore(_c);
    if (!core) return;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const f = ctx.control?.active?.focus ?? cam;
    const r = NT.coreR * NF.heart.trigger;
    const dCam = len3(cam.x + o.x - core.x, cam.y - core.y, cam.z + o.z - core.z);
    const dF = len3(f.x + o.x - core.x, f.y - core.y, f.z + o.z - core.z);
    if (Math.min(dCam, dF) > r || this.cool > 0) return;
    this.cool = NF.heart.cooldown;
    const p = _f.set(core.x - o.x, core.y, core.z - o.z);
    this.nf.pulseHeart();
    ctx.game.holdTimeScale('neonforest.heart', 0.3);
    this.slow = 1.6;
    try {
      ctx.cameraRig.shake(0.8, 1.4);
    } catch {
      /* camera */
    }
    try {
      (ctx.fx as unknown as { flash?: (x: number, y: number, z: number, peak: number, decay: number, dist: number, delay?: number, r?: number, g?: number, b?: number) => void }).flash?.(p.x, p.y, p.z, 14, 1.2, 3000, 0, 1, 0.85, 1);
    } catch {
      /* fx */
    }
    this.nf.colorRing(p, HEART_COL, 2400);
    // the realm's bass drop (flash, surge, glitch) + its sub-bass sweep
    try {
      ctx.features.neon?.drop(p, 220);
    } catch {
      /* realm off */
    }
    ctx.events.emit('neon.sfx', { kind: 'drop', gain: 1 });
    ctx.events.emit('neonforest.heart', { position: p.clone() });
    ctx.events.emit('toast', { text: '💗 You flew into the Heart Tree · the whole forest answers' });
    // every pod within 3 km goes off in a cascade, nearest first
    const cx = core.x;
    const cz = core.z;
    let n = 0;
    for (const t of this.nf.trees.values()) {
      if (t.state !== 0 || len2(t.s.ax - cx, t.s.az - cz) > 3000 || ++n > 6) continue;
      const d = len2(t.s.ax - cx, t.s.az - cz);
      this.nf.later(0.4 + d / NF.heart.waveSpeed, () => {
        const L = this.nf.layout(t);
        if (!L.pods.length) return;
        // light the first pod of each branch: the branches chain by themselves
        const seen = new Set<number>();
        for (let k = 0; k < L.pods.length; k++) {
          if (seen.has(L.pods[k].cl)) continue;
          seen.add(L.pods[k].cl);
          this.nf.popPod(t, k);
        }
      });
    }
  }
}
