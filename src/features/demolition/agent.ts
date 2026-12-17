import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import { F_NX, F_NZ, F_PX, F_PZ, K_CORE, K_PERIM } from '../citydamage/LiveBuilding';
import type { LotRec } from '../citydamage/lots';
import { compass, sideOf } from './Planner';
import { DEMO, PER_CAP } from './config';
import type { Demolition, Target } from './Demolition';
import type { Destructible } from '../damage/Destructible';
import type { DestructibleHandle } from '../damage/types';
import { WallSystem } from '../biome-mega/walls';
import { Arcologies } from '../biome-mega/arcology';
import { STRUCT_KINDS, labelOf, structEligible } from './Structures';

export const DEMO_DOC =
  'demo target <nearest | tallest | ahead | crosshair | <lotId> [set S]> · demo place <slab N | low | mid | top | kink | all | floor N> <core | ring | corners | all | side N|E|S|W> · ' +
  'demo struct [nearest | crosshair | wall | arcology] [n] [tier N] (charges on a wall panel / arcology tier / any structure, enough to bring it down unless n) · ' +
  'demo preset implode | topple <N|E|S|W|nearest> | kink · demo chain <n> (the n nearest towers, implosions, a left-to-right wave) · demo preview · demo arm · demo abort · demo status · demo clear · demo overlay on|off|auto';

const _v = new THREE.Vector3();

/** Compass word → unit direction (ABSOLUTE x / z; north = −Z). */
function dirOf(w: string | undefined): { x: number; z: number } | null {
  switch ((w ?? '').toLowerCase()) {
    case 'n': case 'north': return { x: 0, z: -1 };
    case 's': case 'south': return { x: 0, z: 1 };
    case 'e': case 'east': return { x: 1, z: 0 };
    case 'w': case 'west': return { x: -1, z: 0 };
    case 'ne': return { x: Math.SQRT1_2, z: -Math.SQRT1_2 };
    case 'nw': return { x: -Math.SQRT1_2, z: -Math.SQRT1_2 };
    case 'se': return { x: Math.SQRT1_2, z: Math.SQRT1_2 };
    case 'sw': return { x: -Math.SQRT1_2, z: Math.SQRT1_2 };
    default: return null;
  }
}

/** Focus of the player (LOCAL). */
function focus(ctx: GameContext): THREE.Vector3 {
  return ctx.control?.active?.focus ?? ctx.engine.camera.position;
}

/** Pick a building: nearest tower, tallest, in view, under the crosshair or by id. */
export function pickLot(ctx: GameContext, sys: Demolition, words: string[]): LotRec | null {
  const cd = sys.cityDamage;
  if (!cd) return null;
  const q = (words[0] ?? 'nearest').toLowerCase();
  if (q === 'crosshair' || q === 'aim' || q === 'here') {
    if (!sys.aim()) return null;
    return sys.hoverLot;
  }
  const o = ctx.origin.offset;
  const f = focus(ctx);
  const fx = f.x + o.x, fz = f.z + o.z;
  const lots = cd.lots();
  const ok = (l: LotRec) => !l.ruined && !!l.handle && !l.live?.collapsing && l.nSlabs >= 2;
  if (q === 'tallest' || q === 'tall') {
    let best: LotRec | null = null;
    for (const l of lots) if (ok(l) && len2(l.ax - fx, l.az - fz) < 1500 && (!best || l.top > best.top)) best = l;
    return best;
  }
  if (q === 'ahead' || q === 'view') {
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_v);
    const hl = len2(_v.x, _v.z) || 1;
    const vx = _v.x / hl, vz = _v.z / hl;
    const cx = cam.position.x + o.x, cz = cam.position.z + o.z;
    let best: LotRec | null = null, bs = Infinity;
    for (const l of lots) {
      if (!ok(l) || l.top < 15) continue;
      const dx = l.ax - cx, dz = l.az - cz;
      const d = len2(dx, dz);
      if (d < 20 || d > 700) continue;
      const c = (dx * vx + dz * vz) / d;
      if (c < 0.8) continue;
      const sc = Math.acos(Math.min(1, c)) + d / 700;
      if (sc < bs) {
        bs = sc;
        best = l;
      }
    }
    return best;
  }
  if (q === 'nearest' || q === 'near' || q === 'tower') {
    const any = words.includes('any');
    let best: LotRec | null = null, bd = Infinity;
    // slender towers first (tall enough to topple: D03 wants the stack ≥ 1.1 × its width), then any tower, then anything
    for (const pass of any ? [12] : [-30, 30, 12]) {
      for (const l of lots) {
        if (!ok(l) || l.top < Math.abs(pass)) continue;
        if (pass < 0 && l.top < 1.3 * Math.max(l.w, l.d)) continue;
        const d = len2(l.ax - fx, l.az - fz);
        if (d < bd && d < 1500) {
          bd = d;
          best = l;
        }
      }
      if (best) break;
    }
    return best;
  }
  const id = parseInt(q, 10);
  if (!Number.isFinite(id)) return null;
  const si = words.indexOf('set');
  return cd.lotOf(si >= 0 ? (words[si + 1] ?? 'city') : 'city', id);
}

/** Slab indices from a word list (0-based slabs; floor N = the slab holding floor N). */
function slabsOf(lot: LotRec, w: string[]): number[] | null {
  const ns = lot.nSlabs;
  const a = (w[0] ?? 'low').toLowerCase();
  if (a === 'all') return Array.from({ length: ns }, (_, i) => i);
  if (a === 'low' || a === 'base') return ns > 1 ? [0, 1] : [0];
  if (a === 'mid') return [Math.floor(ns / 2)];
  if (a === 'top') return [ns - 1];
  if (a === 'kink') return [kinkSlab(lot)];
  if (a === 'floor') {
    const n = parseInt(w[1] ?? '', 10);
    if (!Number.isFinite(n)) return null;
    return [Math.max(0, Math.min(ns - 1, lot.slabAt(lot.floorMid(n))))];
  }
  if (a === 'slab') return slabsOf(lot, w.slice(1));
  const n = parseInt(a, 10);
  if (!Number.isFinite(n)) return null;
  return [Math.max(0, Math.min(ns - 1, n))];
}

/** The first slab at ≥ 50 % of the height (a KINK preset: above DEMO.kinkK). */
function kinkSlab(lot: LotRec): number {
  const want = Math.max(DEMO.kinkK + 0.08, 0.5) * lot.top;
  for (let j = 0; j < lot.nSlabs; j++) if (lot.slabY[j] >= want) return j;
  return Math.max(0, lot.nSlabs - 2);
}

/**
 * Put charges on a target: slabs × pattern. core = the cores of those slabs; ring = every perimeter bay; corners;
 * side (dir) = the bays on that half (centre projects ≥ −1 m along dir) + the cores; all = ring + core. At most
 * `budget` charges: cores first, then the bays; when the bays don't all fit they are picked evenly round the building
 * (by angle), so what is left still stands balanced (an implosion stays an implosion). Returns placed.
 */
export function placePattern(sys: Demolition, t: Target, slabs: number[], pattern: string, dir: { x: number; z: number } | null, budget = 1e9): number {
  sys.refresh(t, true);
  const g = t.lay;
  const lot = t.lot;
  let placed = 0;
  // never past the limits (the even pick below needs to know the real room)
  budget = Math.min(budget, Math.min(PER_CAP, Math.round(DEMO.maxPerBuilding)) - t.cs.n, Math.round(DEMO.maxTotal) - sys.total);
  if (budget <= 0) return 0;
  const camWant = (si: number) => {
    // a core charge sits on the core face toward the camera
    const s = lot.secs[si];
    const cam = sys.ctx.engine.camera.position, o = sys.ctx.origin.offset;
    const dx = cam.x + o.x - s.ax, dz = cam.z + o.z - s.az;
    const lx = s.cos * dx - s.sin * dz, lz = s.sin * dx + s.cos * dz;
    return Math.abs(lx) / Math.max(0.1, s.w) > Math.abs(lz) / Math.max(0.1, s.d) ? (lx > 0 ? F_PX : F_NX) : lz > 0 ? F_PZ : F_NZ;
  };
  const dirWant = (si: number) => {
    if (!dir) return 0;
    const s = lot.secs[si];
    const lx = s.cos * dir.x - s.sin * dir.z, lz = s.sin * dir.x + s.cos * dir.z;
    return Math.abs(lx) > Math.abs(lz) ? (lx > 0 ? F_PX : F_NX) : lz > 0 ? F_PZ : F_NZ;
  };
  const put = (i: number, want: number): boolean => {
    if (placed >= budget) return false;
    const r = sys.add(t, i, want, false);
    if (r === 'ok') placed++;
    return !(r.startsWith('error') && r.includes('limit'));
  };
  // cores first (the sequence fires them first too)
  if (pattern === 'core' || pattern === 'all' || pattern === 'side') {
    for (let i = 0; i < g.n; i++) {
      if (g.kind[i] !== K_CORE || !g.alive(i) || !slabs.includes(g.slab[i])) continue;
      const si = g.sec[i];
      if (!put(i, pattern === 'side' ? dirWant(si) || camWant(si) : camWant(si))) return placed;
    }
  }
  if (pattern === 'core') return placed;
  // then the bays
  const cand: number[] = [];
  const want: number[] = [];
  const ang: number[] = [];
  for (let i = 0; i < g.n; i++) {
    if (g.kind[i] !== K_PERIM || !g.alive(i) || !slabs.includes(g.slab[i])) continue;
    const si = g.sec[i];
    const s = lot.secs[si];
    const px = g.px[i], pz = g.pz[i];
    const x = s.ax + s.cos * px + s.sin * pz, z = s.az - s.sin * px + s.cos * pz;
    let w = 0;
    if (pattern === 'corners') {
      const ex = g.gx[i] === 0 || g.gx[i] === s.nx - 1, ez = g.gz[i] === 0 || g.gz[i] === s.nz - 1;
      if (!(ex && ez)) continue;
    } else if (pattern === 'side') {
      if (!dir || (x - lot.ax) * dir.x + (z - lot.az) * dir.z < -1) continue;
      const dw = dirWant(si);
      w = dw && g.face[i] & dw ? dw : 0;
    } else if (pattern !== 'ring' && pattern !== 'all') continue;
    cand.push(i);
    want.push(w || sideOf(g, i, 0));
    ang.push(Math.atan2(z - lot.az, x - lot.ax) + g.slab[i] * 0.01);
  }
  const room = Math.max(0, budget - placed);
  if (cand.length <= room) {
    for (let k = 0; k < cand.length; k++) if (!put(cand[k], want[k])) return placed;
    return placed;
  }
  // evenly round the building
  const idx = cand.map((_, k) => k).sort((a, b) => ang[a] - ang[b]);
  for (let j = 0; j < room; j++) {
    const k = idx[Math.floor((j * idx.length) / room)];
    if (!put(cand[k], want[k])) return placed;
  }
  return placed;
}

/** Toward the nearest real neighbour within reach of the fall (the domino setup), null = none. */
function neighbourDir(sys: Demolition, lot: LotRec): { x: number; z: number } | null {
  const cd = sys.cityDamage;
  if (!cd) return null;
  let best: LotRec | null = null, bd = Infinity;
  for (const l of cd.lots()) {
    if (l === lot || l.ruined || l.top < 12) continue;
    const d = len2(l.ax - lot.ax, l.az - lot.az);
    if (d < 4 || d > Math.max(60, lot.top * 1.1)) continue;
    const sc = d - Math.min(20, l.top * 0.15);
    if (sc < bd) {
      bd = sc;
      best = l;
    }
  }
  if (!best) return null;
  const dx = best.ax - lot.ax, dz = best.az - lot.az;
  const l = len2(dx, dz) || 1;
  return { x: dx / l, z: dz / l };
}

/**
 * Presets: implode (slab 0 core + every bay, then the cores of the next 4 slabs: the pops running up the building),
 * topple <dir | nearest> (slab 0's half + core), kink. `budget` = max charges (chains share the world limit).
 */
export function preset(sys: Demolition, t: Target, kind: string, dirW?: string, budget = 1e9): string {
  sys.clearTarget(t);
  const lot = t.lot;
  const ns = lot.nSlabs;
  if (kind === 'implode' || kind === 'implosion') {
    const n0 = placePattern(sys, t, [0], 'all', null, budget);
    const ups: number[] = [];
    for (let j = 1; j < Math.min(ns, 5); j++) ups.push(j);
    if (ups.length && n0 < budget) placePattern(sys, t, ups, 'core', null, budget - n0);
  } else if (kind === 'topple') {
    const d = dirOf(dirW) ?? neighbourDir(sys, lot) ?? dirOf('e')!;
    placePattern(sys, t, [0], 'side', d);
    // still standing in the preview? take the same half one slab up too
    if (sys.planOf(t, true).outcome === 'FIZZLE' && ns > 2) placePattern(sys, t, [1], 'side', d);
  } else if (kind === 'kink') {
    const k = kinkSlab(lot);
    placePattern(sys, t, [k], 'all', null);
    if (k + 1 < ns) placePattern(sys, t, [k + 1], 'core', null);
  } else return `error: preset implode | topple <N|E|S|W|nearest> | kink`;
  const p = sys.planOf(t, true);
  sys.current = t;
  return `${t.name} (${Math.round(lot.top)} m, ${ns} slabs): ${t.cs.n} charges · predicted ${p.outcome}${p.topple ? ' → ' + compass(p.dx, p.dz) : ''}${p.failSlab >= 0 ? ` (slab ${p.failSlab} fails at step ${p.failStep + 1}/${p.steps})` : ''}`;
}

export function demoCommand(ctx: GameContext, sys: Demolition, args: string[]): string {
  const sub = (args[0] ?? 'status').toLowerCase();
  const rest = args.slice(1);
  sys.touch();
  switch (sub) {
    case 'status':
    case 'info':
      return JSON.stringify(sys.json());
    case 'target': {
      const lot = pickLot(ctx, sys, rest);
      if (!lot) return 'error: no building found (demo target nearest | tallest | ahead | crosshair | <lotId>)';
      const t = sys.targetFor(lot);
      if (!t) return 'error: too many wired buildings (demo clear)';
      sys.current = t;
      sys.refresh(t, true);
      const sel = sys.selectWeapon();
      return `target ${t.name}: ${Math.round(lot.top)} m, ${lot.nSlabs} slabs, ${t.lay.n} chunks, ${t.cs.n} charges${sel ? ' · charges in hand' : ''}`;
    }
    case 'place': {
      const t = sys.current;
      if (!t) return 'error: no target (demo target nearest)';
      if (sys.phase !== 'plan') return 'error: a sequence is running';
      const pi = rest.findIndex((w) => ['core', 'ring', 'corners', 'all', 'side'].includes(w));
      const slabW = pi > 0 ? rest.slice(0, pi) : pi === 0 ? ['low'] : rest;
      const pattern = pi >= 0 ? rest[pi] : 'all';
      const slabs = slabsOf(t.lot, slabW.length ? slabW : ['low']);
      if (!slabs) return 'error: demo place <slab N | low | mid | top | kink | all | floor N> <core | ring | corners | all | side N|E|S|W>';
      const dir = pattern === 'side' ? dirOf(rest[pi + 1]) : null;
      if (pattern === 'side' && !dir) return 'error: side needs a direction: N, E, S or W';
      const n = placePattern(sys, t, slabs, pattern, dir);
      const p = sys.planOf(t, true);
      return `placed ${n} on ${t.name} slabs ${slabs.join(',')} (${pattern}${dir ? ' ' + rest[pi + 1].toUpperCase() : ''}) · ${t.cs.n} charges · predicted ${p.outcome}${p.topple ? ' → ' + compass(p.dx, p.dz) : ''}`;
    }
    case 'preset': {
      let t = sys.current;
      if (!t) {
        const lot = pickLot(ctx, sys, ['nearest']);
        t = lot ? sys.targetFor(lot) : null;
      }
      if (!t) return 'error: no target (demo target nearest)';
      if (sys.phase !== 'plan') return 'error: a sequence is running';
      sys.selectWeapon();
      return preset(sys, t, (rest[0] ?? 'implode').toLowerCase(), rest[1]);
    }
    case 'chain': {
      if (sys.phase !== 'plan') return 'error: a sequence is running';
      const n = Math.max(1, Math.min(12, parseInt(rest[0] ?? '6', 10) || 6));
      const cd = sys.cityDamage;
      if (!cd) return 'error: destructible cities not ready';
      const o = ctx.origin.offset;
      const f = focus(ctx);
      const fx = f.x + o.x, fz = f.z + o.z;
      const towers = cd.lots().filter((l) => !l.ruined && !!l.handle && !l.live?.collapsing && l.top >= 30 && l.nSlabs >= 2 && len2(l.ax - fx, l.az - fz) < 900);
      towers.sort((a, b) => len2(a.ax - fx, a.az - fz) - len2(b.ax - fx, b.az - fz));
      const pick = towers.slice(0, n);
      if (!pick.length) return 'error: no towers within 900 m (teleport downtown)';
      // wave order: left to right as the camera sees them
      const cam = ctx.engine.camera;
      cam.getWorldDirection(_v);
      const rx = -_v.z, rz = _v.x;
      pick.sort((a, b) => (a.ax * rx + a.az * rz) - (b.ax * rx + b.az * rz));
      const out: string[] = [];
      let k = 0;
      // the world limit shared out (an evenly trimmed ring still implodes)
      for (const lot of pick) {
        const t = sys.targetFor(lot);
        if (!t) break;
        t.order = 1000 + k++;
        const left = pick.length - (k - 1);
        const budget = Math.max(4, Math.floor((DEMO.maxTotal - sys.total + t.cs.n) / Math.max(1, left)));
        out.push(preset(sys, t, 'implode', undefined, budget).split(':')[0] + ` (${t.cs.n})`);
        if (sys.total >= DEMO.maxTotal) break;
      }
      sys.selectWeapon();
      return `chain: ${out.length} towers wired left → right: ${out.join(', ')} · ${sys.total} charges · then: demo arm`;
    }
    case 'preview': {
      const t = sys.current;
      if (!t || !t.cs.n) return 'error: no charges (demo preset implode)';
      const p = sys.planOf(t, true);
      sys.preview(4);
      return `preview ${t.name}: ${p.outcome}${p.topple ? ' → ' + compass(p.dx, p.dz) : ''}${p.failSlab >= 0 ? ` · slab ${p.failSlab} fails at step ${p.failStep + 1}/${p.steps}` : ' · nothing fails'}${p.unbalanced ? ' · drifts' : ''} · ${p.broken} chunks broken · ${sys.planner.lastMs.toFixed(3)} ms`;
    }
    case 'arm':
    case 'go':
    case 'fire':
      return sys.arm();
    case 'abort':
      if (sys.phase !== 'countdown') return 'error: no countdown running';
      sys.abort('ABORTED');
      return 'aborted (charges stay)';
    case 'clear':
      return `cleared ${sys.clearAll()} charges`;
    case 'overlay': {
      const v = (rest[0] ?? '').toLowerCase();
      sys.overlayForce = v === 'on' ? true : v === 'off' ? false : null;
      return `overlay ${sys.overlayForce === null ? 'auto (charges in hand / preview / commands)' : sys.overlayForce ? 'on' : 'off'}`;
    }
    case 'struct':
    case 'structure':
    case 'wall':
    case 'arcology':
      return structCommand(ctx, sys, sub === 'wall' || sub === 'arcology' ? [sub, ...rest] : rest);
    case 'list':
      return sys.targets.filter((t) => t.cs.n > 0).map((t) => `${t.name} ${Math.round(t.lot.top)} m: ${t.cs.n} charges`).join(' · ') || 'no charges placed';
    default:
      return `error: unknown "demo ${sub}". ${DEMO_DOC}`;
  }
}

const _found: DestructibleHandle[] = [];
const _c = new THREE.Vector3();

/** `demo struct …`: wire the nearest (or aimed) wall panel / arcology tier / structure. */
function structCommand(ctx: GameContext, sys: Demolition, w: string[]): string {
  if (sys.phase !== 'plan') return 'error: a sequence is running';
  const dmg = ctx.damage;
  if (!dmg) return 'error: destruction core not ready';
  const words = w.map((x) => x.toLowerCase());
  const pick = words.find((x) => ['nearest', 'crosshair', 'aim', 'here', 'wall', 'arcology', 'any'].includes(x)) ?? 'nearest';
  const ti = words.indexOf('tier');
  const tier = ti >= 0 ? Math.max(1, parseInt(words[ti + 1] ?? '1', 10) || 1) - 1 : -1;
  const nWord = words.find((x, i) => /^\d+$/.test(x) && words[i - 1] !== 'tier');
  let h: Destructible | null = null;
  let part = -1;
  if (pick === 'crosshair' || pick === 'aim' || pick === 'here') {
    sys.aim();
    const hv = sys.structs.hover;
    if (!hv.on || !hv.h) return 'error: no structure under the crosshair (aim at a wall panel or an arcology)';
    h = hv.h;
    part = hv.part;
  } else {
    const f = focus(ctx);
    const m = dmg.query(f, 1500, _found, STRUCT_KINDS);
    let best = Infinity;
    for (let i = 0; i < m; i++) {
      const c = _found[i];
      if (!structEligible(c)) continue;
      const own = c.spec.owner;
      if (pick === 'wall' && !(own instanceof WallSystem)) continue;
      if (pick === 'arcology' && !(own instanceof Arcologies)) continue;
      const d = c.closest(f.x, f.y, f.z, _c);
      if (d < best) {
        best = d;
        h = c;
      }
    }
    _found.length = 0;
    if (!h) return `error: no ${pick === 'any' || pick === 'nearest' ? 'structure' : pick} within 1.5 km (wall go · or the Megastructure wastes for arcologies)`;
  }
  const parts = h.spec.parts;
  if (tier >= 0 && parts && parts.length) part = Math.min(tier, parts.length - 1);
  else if (part < 0 && parts && parts.length && h.spec.owner instanceof Arcologies) part = 0;
  const need = sys.structs.needed(h, part);
  const n = Math.max(1, Math.min(12, nWord ? parseInt(nWord, 10) : need + 1));
  const placed = sys.structs.wire(h, part, n, focus(ctx), sys.total - sys.structs.n);
  if (!placed) return 'error: charge limit reached (demo clear)';
  sys.selectWeapon();
  sys.touch(30);
  sys.preview(4);
  return `wired ${placed} charges on ${labelOf(sys.structs.list[sys.structs.n - 1]?.kind ?? 'structure', part, h)} (${need} needed) → ${sys.structs.verdictLine()} · then: demo arm`;
}
