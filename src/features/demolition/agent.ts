import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import { F_NX, F_NZ, F_PX, F_PZ, K_CORE, K_PERIM } from '../citydamage/LiveBuilding';
import type { LotRec } from '../citydamage/lots';
import { compass, sideOf } from './Planner';
import { DEMO } from './config';
import type { Demolition, Target } from './Demolition';

export const DEMO_DOC =
  'demo target <nearest | tallest | ahead | crosshair | <lotId> [set S]> · demo place <slab N | low | mid | top | kink | all | floor N> <core | ring | corners | all | side N|E|S|W> · ' +
  'demo preset implode | topple <N|E|S|W> | kink · demo chain <n> (the n nearest towers, implosions, a left-to-right wave) · demo preview · demo arm · demo abort · demo status · demo clear · demo overlay on|off|auto';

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
    for (const pass of any ? [12] : [30, 12]) {
      for (const l of lots) {
        if (!ok(l) || l.top < pass) continue;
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
 * side (dir) = the bays on that half (centre projects ≥ −1 m along dir) + the cores; all = ring + core. Returns placed.
 */
export function placePattern(sys: Demolition, t: Target, slabs: number[], pattern: string, dir: { x: number; z: number } | null): number {
  sys.refresh(t, true);
  const g = t.lay;
  const lot = t.lot;
  let placed = 0;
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
  // cores first (the sequence fires them first too), then bays
  for (const pass of [K_CORE, K_PERIM]) {
    for (let i = 0; i < g.n; i++) {
      if (g.kind[i] !== pass || !g.alive(i) || !slabs.includes(g.slab[i])) continue;
      const si = g.sec[i];
      const s = lot.secs[si];
      let take = false;
      let want = 0;
      if (pass === K_CORE) {
        take = pattern === 'core' || pattern === 'all' || pattern === 'side';
        want = pattern === 'side' ? dirWant(si) || camWant(si) : camWant(si);
      } else if (pattern === 'ring' || pattern === 'all') {
        take = true;
      } else if (pattern === 'corners') {
        const ex = g.gx[i] === 0 || g.gx[i] === s.nx - 1, ez = g.gz[i] === 0 || g.gz[i] === s.nz - 1;
        take = ex && ez;
      } else if (pattern === 'side' && dir) {
        const px = g.px[i], pz = g.pz[i];
        const x = s.ax + s.cos * px + s.sin * pz, z = s.az - s.sin * px + s.cos * pz;
        take = (x - lot.ax) * dir.x + (z - lot.az) * dir.z >= -1;
        const w = dirWant(si);
        want = w && g.face[i] & w ? w : 0;
      }
      if (!take) continue;
      if (pass === K_PERIM && !want) want = sideOf(g, i, 0);
      const r = sys.add(t, i, want, false);
      if (r === 'ok') placed++;
      else if (r.startsWith('error') && r.includes('limit')) return placed;
    }
  }
  return placed;
}

/** Presets: implode (slab 0 core + every bay, the cores of the next 4 slabs), topple <dir> (slab 0's half + core), kink. */
export function preset(sys: Demolition, t: Target, kind: string, dirW?: string): string {
  sys.clearTarget(t);
  const lot = t.lot;
  const ns = lot.nSlabs;
  if (kind === 'implode' || kind === 'implosion') {
    placePattern(sys, t, [0], 'all', null);
    const ups: number[] = [];
    for (let j = 1; j < Math.min(ns, 5); j++) ups.push(j);
    if (ups.length) placePattern(sys, t, ups, 'core', null);
  } else if (kind === 'topple') {
    const d = dirOf(dirW) ?? dirOf('e')!;
    placePattern(sys, t, [0], 'side', d);
    // still standing in the preview? take the same half one slab up too
    if (sys.planOf(t, true).outcome === 'FIZZLE' && ns > 2) placePattern(sys, t, [1], 'side', d);
  } else if (kind === 'kink') {
    const k = kinkSlab(lot);
    placePattern(sys, t, [k], 'all', null);
    if (k + 1 < ns) placePattern(sys, t, [k + 1], 'core', null);
  } else return `error: preset implode | topple <N|E|S|W> | kink`;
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
      for (const lot of pick) {
        const t = sys.targetFor(lot);
        if (!t) break;
        t.order = 1000 + k++;
        out.push(preset(sys, t, 'implode').split(':')[0] + ` (${t.cs.n})`);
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
    case 'list':
      return sys.targets.filter((t) => t.cs.n > 0).map((t) => `${t.name} ${Math.round(t.lot.top)} m: ${t.cs.n} charges`).join(' · ') || 'no charges placed';
    default:
      return `error: unknown "demo ${sub}". ${DEMO_DOC}`;
  }
}
