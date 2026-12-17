import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import type { AnimalsSystem } from './AnimalsSystem';
import { BIRD_KIND } from './Birds';
import { ANIMALS } from './config';
import type { BirdKindName, HerdSpecies } from './types';
import { len2 } from '../../core/math';
import { SPECIES, SPECIES_WORDS } from './species';
import type { Herd } from './Herds';

/** `animals …` (C05 birds slice): spawn / list / knock / scatter / clear flocks. */
export const ANIMALS_DOC =
  'animals [list] · animals herd cows|pigs|sheep|horses|deer|striders|leapers|oxen|chickens [n] [here|ahead D|at <place|X Z>] ' +
  '(also: animals cows 40 …) · animals stampede [from X Z] · animals launch [speed] (the nearest herd flies) · animals calm · ' +
  'animals wild on|off · animals flock|murmuration [n] [...] (starlings) · animals gulls [n] [ground] [...] · animals geese [n] [...] · ' +
  'animals pigeons [n] [...] · animals scatter · animals knock [radius] [...] (birds fall out of the sky) · animals ambient on|off · ' +
  'animals clear [herds|birds]';

/** Default herd sizes per species (commands, spawn menu). */
export const HERD_SIZE: Record<HerdSpecies, number> = { cow: 24, horse: 12, pig: 14, sheep: 30, deer: 8, strider: 20, leaper: 24, ox: 18, chicken: 30 };

const _pos = new THREE.Vector3();

const KIND_WORDS: Record<string, BirdKindName> = {
  flock: 'starling', murmuration: 'starling', starlings: 'starling', starling: 'starling', birds: 'starling',
  gulls: 'gull', gull: 'gull', seagulls: 'gull', geese: 'goose', goose: 'goose', pigeons: 'pigeon', pigeon: 'pigeon',
};

/**
 * Where: `here`, `ahead D` (default per kind), `at <place | X Z>` (ABSOLUTE). Airborne players get flocks at their
 * own altitude ahead of them (fly straight into it). Returns LOCAL x/z + the player's altitude above that ground.
 */
function where(args: string[], ctx: GameContext, defAhead: number): { x: number; z: number; airY: number | null; yaw: number; name: string } | string {
  const me = playerPose(ctx);
  const ai = args.indexOf('at');
  if (ai >= 0) {
    const tg = ctx.commands.findTarget(args.slice(ai + 1));
    if (!tg) return `error: unknown target "${args.slice(ai + 1).join(' ')}" (places lists them, or at X Z)`;
    return { x: tg.x - ctx.origin.offset.x, z: tg.z - ctx.origin.offset.z, airY: null, yaw: me.yaw, name: tg.name };
  }
  let d = defAhead;
  if (args.includes('here')) d = 0;
  const hi = args.indexOf('ahead');
  if (hi >= 0) {
    const v = parseFloat(args[hi + 1] ?? '');
    if (Number.isFinite(v)) d = Math.max(0, Math.min(5000, v));
  }
  const x = me.position.x + me.forward.x * d, z = me.position.z + me.forward.z * d;
  let airY: number | null = null;
  if (ctx.game.state === 'driving') {
    const g = ctx.world.groundHeightAt(me.position.x, me.position.z);
    if (Number.isFinite(g) && me.position.y - g > 25) airY = me.position.y;
  }
  return { x, z, airY, yaw: me.yaw, name: d > 0 ? `${Math.round(d)} m ahead` : 'here' };
}

const num = (args: string[]): number | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (args[i - 1] === 'ahead' || args[i - 1] === 'at' || (i >= 2 && args[i - 2] === 'at')) continue;
    const v = parseFloat(args[i]);
    if (Number.isFinite(v) && /^\d/.test(args[i])) return v;
  }
  return undefined;
};

export function runAnimals(sys: AnimalsSystem | null, args: string[], ctx: GameContext): string {
  const b = sys?.birdsSys;
  if (!sys || !b) return 'error: animals not running';
  const w0 = (args[0] ?? 'list').toLowerCase();
  const H = sys.herdsSys;
  if (w0 === 'list' || w0 === 'stats') {
    const lines = [`birds: ${b.alive} alive / ${b.used} (budget ${b.budget()}) · ${b.flocks.length} flock(s) · knocked ${b.stats.knocked} · hits ${b.stats.hits} · strikes ${b.stats.strikes} (engines on fire ${b.stats.engineFires}) · ambient ${ANIMALS.ambient ? 'on' : 'off'}`];
    const me = playerPose(ctx);
    if (H) {
      const S = H.stats;
      lines.push(`herds: ${H.herds.length} · ${H.total} animals (budget ${H.budget()}) · flying ${H.ragdolls} · launched ${S.launched} · car hits ${S.carHits} · stampedes ${S.stampedes} · fences ${S.fences} · people bowled ${S.people} · coops ${S.coops} · longest flight ${S.record} m · wild ${ANIMALS.wild ? 'on' : 'off'}`);
      for (const h of H.herds) {
        const i = H.info(h);
        const d = len2(h.mx - me.position.x, h.mz - me.position.z);
        lines.push(`  herd #${i.id} ${i.count} ${SPECIES[i.species].plural} · ${Math.round(d)} m away · at ${i.ax} ${i.az}${i.stampede ? ' · STAMPEDE' : ''}${i.flying ? ` · ${i.flying} flying` : ''}${i.owner ? ` · ${i.owner}` : ''}`);
      }
    }
    for (const f of b.flocks) {
      const i = b.info(f);
      const d = len2(f.p.cx - me.position.x, f.p.cz - me.position.z);
      lines.push(`  #${i.id} ${i.kind} ${i.alive}/${i.count} · ${Math.round(d)} m away · at ${i.ax} ${i.az} · ${f.state === 'air' ? `${Math.round(f.p.cy)} m up` : f.state}${i.ambient ? ' · ambient' : ''}${f.leaving ? ' · leaving' : ''}`);
    }
    return lines.join('\n');
  }
  if (w0 === 'clear') {
    const what = (args[1] ?? '').toLowerCase();
    const nh = what === 'birds' ? 0 : H?.clear(what === 'herds' || what === '' ? true : true) ?? 0;
    const n = what === 'herds' ? 0 : b.flocks.length;
    if (what !== 'herds') b.clear();
    return `cleared ${n} flock(s), ${nh} herd(s)`;
  }
  if (w0 === 'wild') {
    const v = (args[1] ?? '').toLowerCase();
    ANIMALS.wild = v === 'off' ? false : v === 'on' ? true : !ANIMALS.wild;
    return `wild herds ${ANIMALS.wild ? 'on' : 'off'}`;
  }
  if (w0 === 'calm') {
    if (!H) return 'error: herds not running';
    H.standAll();
    for (const h of H.herds) h.stampT = Math.min(h.stampT, 0.01);
    return `${H.herds.length} herd(s) calmed down`;
  }
  if (w0 === 'stampede') {
    if (!H) return 'error: herds not running';
    const me = playerPose(ctx);
    let fx = me.position.x, fz = me.position.z;
    const fi = args.indexOf('from');
    if (fi >= 0) {
      const tg = ctx.commands.findTarget(args.slice(fi + 1));
      if (!tg) return `error: unknown point "${args.slice(fi + 1).join(' ')}" (from X Z or a place)`;
      fx = tg.x - ctx.origin.offset.x;
      fz = tg.z - ctx.origin.offset.z;
    }
    const near = nearestHerds(H.herds, me.position.x, me.position.z, 450);
    if (!near.length) return 'error: no herd within 1.5 km (animals herd cows 40 first)';
    for (const h of near) H.stampede(h, fi >= 0 ? fx : me.position.x, fi >= 0 ? fz : me.position.z, 1);
    return `${near.length} herd(s) stampeding (${near.reduce((n, h) => n + h.members.length, 0)} animals)`;
  }
  if (w0 === 'launch' || w0 === 'fly') {
    if (!H) return 'error: herds not running';
    const me = playerPose(ctx);
    const near = nearestHerds(H.herds, me.position.x, me.position.z, 0);
    if (!near.length) return 'error: no herd nearby (animals herd cows 40 first)';
    const h = near[0];
    const sp = Math.max(4, Math.min(60, num(args.slice(1)) ?? 16));
    _pos.set(h.mx, (H.y[h.members[0]] ?? 0) - 2, h.mz);
    const n = H.launchAt(_pos, Math.max(h.r * 1.4, 12), sp);
    ctx.fx.dust?.(_pos, 2.5);
    return `${n} ${SPECIES[h.species].plural} launched at ~${Math.round(sp)} m/s`;
  }
  if (w0 === 'rain' || w0 === 'drop') {
    if (!H) return 'error: herds not running';
    const rest = args.slice(1);
    const species = SPECIES_WORDS[(rest[0] ?? 'cows').toLowerCase()] ?? 'cow';
    const hi = rest.indexOf('high');
    const high = hi >= 0 && Number.isFinite(parseFloat(rest[hi + 1] ?? '')) ? Math.max(5, Math.min(2000, parseFloat(rest[hi + 1]))) : 70;
    const words = hi >= 0 ? rest.filter((_, k) => k !== hi && k !== hi + 1) : rest;
    const n = Math.max(1, Math.min(40, Math.round(num(words) ?? 8)));
    const at = where(words, ctx, 45);
    if (typeof at === 'string') return at;
    const top = Math.max(at.airY ?? -Infinity, H.groundAt(at.x, at.z) + high);
    let got = 0;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * (6 + n * 1.2);
      _pos.set(at.x + Math.cos(a) * d, top + Math.random() * 25, at.z + Math.sin(a) * d);
      const h = H.spawnLoose(species, _pos.x, _pos.y, _pos.z, Math.cos(a) * 2, -2 - Math.random() * 4, Math.sin(a) * 2, 'rain');
      if (h) got++;
    }
    if (!got) return `error: no room for more animals (budget ${H.budget()}: animals clear herds)`;
    return `${got} ${SPECIES[species].plural} falling from ${Math.round(high)} m ${at.name}`;
  }
  const herdWord = w0 === 'herd' || w0 === 'herds' ? (args[1] ?? 'cows').toLowerCase() : w0;
  const species = SPECIES_WORDS[herdWord];
  if (species && (w0 === 'herd' || w0 === 'herds' || !KIND_WORDS[w0])) {
    if (!H) return 'error: herds not running';
    const rest = args.slice(w0 === 'herd' || w0 === 'herds' ? 2 : 1);
    const n = Math.max(1, Math.min(400, Math.round(num(rest) ?? HERD_SIZE[species])));
    const at = where(rest, ctx, species === 'chicken' ? 18 : 60);
    if (typeof at === 'string') return at;
    const sp = SPECIES[species];
    _pos.set(at.x, H.groundAt(at.x, at.z), at.z);
    const h = H.add({ species, count: n, center: _pos, owner: 'command', seed: Math.floor(Math.random() * 1e9) });
    if (!h) return `error: no room for more animals (budget ${H.budget()}, ${H.total} used: animals clear herds)`;
    const i = H.info(h);
    return `herd #${i.id}: ${i.count} ${sp.plural} ${at.name} (at ${i.ax} ${i.az})${i.count < n ? ` · capped by the budget ${H.budget()}` : ''}`;
  }
  if (w0 === 'ambient') {
    const v = (args[1] ?? '').toLowerCase();
    ANIMALS.ambient = v === 'off' ? false : v === 'on' ? true : !ANIMALS.ambient;
    if (!ANIMALS.ambient) for (let i = b.flocks.length - 1; i >= 0; i--) if (b.flocks[i].ambient) b.remove(b.flocks[i]);
    return `ambient bird life ${ANIMALS.ambient ? 'on' : 'off'}`;
  }
  if (w0 === 'scatter') {
    const me = playerPose(ctx);
    let n = 0;
    for (const f of b.flocks) if (b.burst(f, f.p.cx + (me.position.x - f.p.cx) * 0.2, f.p.cy - 10, f.p.cz + (me.position.z - f.p.cz) * 0.2, 1)) n++;
    return `${n} flock(s) scattered`;
  }
  if (w0 === 'knock') {
    const at = where(args.slice(1), ctx, 0);
    if (typeof at === 'string') return at;
    const r = num(args.slice(1)) ?? 80;
    let cx = at.x, cy = 0, cz = at.z;
    if (!args.includes('at') && !args.includes('ahead') && !args.includes('here')) {
      // nearest flock
      let best = Infinity;
      for (const f of b.flocks) {
        const d = len2(f.p.cx - at.x, f.p.cz - at.z);
        if (f.alive > 0 && d < best) {
          best = d;
          cx = f.p.cx;
          cz = f.p.cz;
          cy = f.state === 'air' ? f.p.cy : f.p.groundY;
        }
      }
      if (!Number.isFinite(best)) return 'error: no flock to knock (animals flock first)';
    } else cy = (at.airY ?? b.groundAt(cx, cz)) + 40;
    _pos.set(cx, cy, cz);
    const n = b.knock(_pos, r, 0.6, 'command');
    return `${n} bird(s) knocked out of the sky (radius ${Math.round(r)} m)`;
  }
  const kind = KIND_WORDS[w0];
  if (!kind) return `error: ${ANIMALS_DOC}`;
  const K = BIRD_KIND[kind];
  const rest = args.slice(1);
  const n = Math.max(1, Math.round(num(rest) ?? K.count));
  const at = where(rest, ctx, kind === 'pigeon' ? 35 : kind === 'gull' ? 120 : kind === 'goose' ? 450 : 260);
  if (typeof at === 'string') return at;
  const ground = kind === 'pigeon' ? !rest.includes('air') : rest.includes('ground') || rest.includes('beach');
  const gy = b.groundAt(at.x, at.z);
  let x = at.x, z = at.z, heading = at.yaw;
  let y = gy + K.alt;
  if (at.airY !== null && !ground) y = Math.max(gy + 30, at.airY);
  if (kind === 'goose') {
    // the V crosses in front of you from one side
    const rx = -Math.cos(at.yaw), rz = Math.sin(at.yaw);
    const sgn = Math.random() < 0.5 ? 1 : -1;
    x += rx * 600 * sgn;
    z += rz * 600 * sgn;
    heading = Math.atan2(-rx * sgn, -rz * sgn);
    if (at.airY === null) y = b.groundAt(x, z) + K.alt;
  }
  _pos.set(x, y, z);
  const f = b.add({ kind, position: _pos, count: n, ground, heading });
  if (!f) return `error: no room for more birds (budget ${b.budget()}, ${b.used} used: animals clear)`;
  const i = b.info(f);
  return `${kind === 'starling' ? 'murmuration' : kind} #${i.id}: ${f.count} bird(s) ${ground ? 'on the ground' : `${Math.round(y - gy)} m up`} ${at.name} (at ${i.ax} ${i.az})${f.count < n ? ` · capped by the budget ${b.budget()}` : ''}`;
}

/** Herds within `r` of (x, z) LOCAL (0 = the nearest one within 1.5 km), nearest first. */
function nearestHerds(herds: Herd[], x: number, z: number, r: number): Herd[] {
  const l = herds
    .filter((h) => h.members.length)
    .map((h) => ({ h, d: len2(h.mx - x, h.mz - z) }))
    .filter((e) => e.d < 1500)
    .sort((a, b) => a.d - b.d);
  if (!l.length) return [];
  if (r <= 0) return [l[0].h];
  const within = l.filter((e) => e.d < r + e.h.r).map((e) => e.h);
  return within.length ? within : [l[0].h];
}
