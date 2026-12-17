import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { LotRec } from '../citydamage/lots';
import type { Crane } from './Crane';
import type { CraneSystem } from './CraneSystem';

export const CRANE_DOC =
  'crane go [nearest] (become the nearest crawler crane: a site\'s, else one spawned ahead) · crane tower (the tower crane) · ' +
  'crane spawn [crawler|tower|site] [ahead N] · crane aim tallest|nearest|ahead|X Z (slew + boom + cable to frame it; X Z absolute) · ' +
  'crane swing S (pump S seconds) · crane cable M (8–35 m) · crane cut (cut the cable: the ball flies) · crane lift car|block|bundle ' +
  '(tower: hook it and hoist it to the top) · crane drop (tower: release) · crane stats (swing m/s, hits, flight) · crane exit · crane restore';

const _p = new THREE.Vector3();

function active(sys: CraneSystem, kind?: 'crawler' | 'tower'): Crane | null {
  const c = sys.cab.crane;
  if (c && sys.cab.active && (!kind || c.kind === kind)) return c;
  const at = sys.ctx.control?.active?.focus ?? sys.ctx.engine.camera.position;
  return sys.nearest(kind ?? null, at, 400);
}

/** Become a crane of that kind: the nearest one (any distance), else a new one ahead. */
function go(sys: CraneSystem, kind: 'crawler' | 'tower'): string {
  const ctx = sys.ctx;
  const at = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const c = sys.nearest(kind, at, 1e7);
  if (c) sys.cab.prefer = c;
  const ctl = ctx.control as unknown as { becomeNow?(id: string): string };
  const r = ctl.becomeNow ? ctl.becomeNow(`cranes.${kind}`) : (void ctx.control.become(`cranes.${kind}`), '');
  if (r.startsWith('error')) return r;
  const now = sys.cab.crane;
  if (!now) return 'error: no crane';
  const o = ctx.origin.offset;
  return `in the ${kind === 'crawler' ? 'Rook Pendulum crawler crane' : 'Skyhook T-60 tower crane'} at ${Math.round(now.position.x + o.x)} ${Math.round(now.position.z + o.z)}${now.site >= 0 ? ' (construction site)' : ''}`;
}

/** A building / point to aim at (LOCAL). */
function target(sys: CraneSystem, from: THREE.Vector3, w: string[]): { x: number; y: number; z: number; label: string } | null {
  const ctx = sys.ctx;
  const o = ctx.origin.offset;
  const nx = parseFloat(w[0] ?? ''), nz = parseFloat(w[1] ?? '');
  if (Number.isFinite(nx) && Number.isFinite(nz)) {
    const x = nx - o.x, z = nz - o.z;
    return { x, y: sys.groundAt(x, z) + 6, z, label: `${Math.round(nx)} ${Math.round(nz)}` };
  }
  const q = w[0] ?? 'tallest';
  const cd = ctx.cityDamage as unknown as { lots?(): LotRec[] } | undefined;
  const lots = cd?.lots?.() ?? [];
  const fx = from.x + o.x, fz = from.z + o.z;
  const cam = ctx.engine.camera.getWorldDirection(_p);
  let best: LotRec | null = null;
  let bs = -Infinity;
  for (const l of lots) {
    if (l.ruined || l.top < 6) continue;
    const dx = l.ax - fx, dz = l.az - fz;
    const d = Math.sqrt(dx * dx + dz * dz);
    // footprint distance (the facade the ball can reach)
    const lx = dx * l.cos - dz * l.sin, lz = dx * l.sin + dz * l.cos;
    const ex = Math.max(0, Math.abs(lx) - l.w / 2), ez = Math.max(0, Math.abs(lz) - l.d / 2);
    const fd = Math.sqrt(ex * ex + ez * ez);
    if (fd < 4 || fd > 60) continue; // within the boom's swing
    let s: number;
    if (q === 'nearest' || q === 'near') s = -fd;
    else if (q === 'ahead') {
      const c = (dx * cam.x + dz * cam.z) / (d * (Math.sqrt(cam.x * cam.x + cam.z * cam.z) || 1));
      if (c < 0.6) continue;
      s = c * 2 - fd / 60;
    } else s = l.top - fd * 0.4;
    if (s > bs) {
      bs = s;
      best = l;
    }
  }
  if (!best) return null;
  // the nearest facade point, at a third of its height (≤ 12 m up)
  const dx = fx - best.ax, dz = fz - best.az;
  const lx = THREE.MathUtils.clamp(dx * best.cos - dz * best.sin, -best.w / 2 + 0.5, best.w / 2 - 0.5);
  const lz = THREE.MathUtils.clamp(dx * best.sin + dz * best.cos, -best.d / 2 + 0.5, best.d / 2 - 0.5);
  const ax = best.ax + lx * best.cos + lz * best.sin, az = best.az - lx * best.sin + lz * best.cos;
  return { x: ax - o.x, y: best.y + Math.min(12, Math.max(4, best.top * 0.35)), z: az - o.z, label: `the ${Math.round(best.top)} m building` };
}

export function craneCommand(sys: CraneSystem | null, args: string[], ctx: GameContext): string {
  if (!sys) return 'error: cranes not created';
  const sub = args[0] ?? 'stats';
  switch (sub) {
    case 'go':
    case 'crawler':
      return go(sys, 'crawler');
    case 'tower':
      return go(sys, 'tower');
    case 'spawn': {
      const kind = args[1] === 'tower' || args[1] === 'site' ? args[1] : 'crawler';
      const i = args.indexOf('ahead');
      const dist = i >= 0 ? parseFloat(args[i + 1] ?? '') || 40 : 40;
      const cam = ctx.engine.camera;
      const f = ctx.control?.active?.focus ?? cam.position;
      const dir = cam.getWorldDirection(_p);
      dir.y = 0;
      if (dir.lengthSq() < 1e-4) dir.set(0, 0, 1);
      dir.normalize();
      const x = f.x + dir.x * dist, z = f.z + dir.z * dist;
      const yaw = Math.atan2(dir.x, dir.z);
      if (kind === 'site') {
        const id = sys.addSite({ position: new THREE.Vector3(x, sys.groundAt(x, z), z), yaw });
        return id >= 0 ? `construction site #${id} ${dist} m ahead` : 'error: no room for a site here';
      }
      const c = sys.spawn(kind, x, z, yaw);
      return c ? `${kind} crane ${dist} m ahead (crane ${kind === 'tower' ? 'tower' : 'go'} to climb in)` : 'error: could not spawn';
    }
    case 'aim': {
      const c = active(sys);
      if (!c) return 'error: no crane near (crane go)';
      const t = target(sys, c.position, args.slice(1));
      if (!t) return `error: nothing to aim at for "${args.slice(1).join(' ')}" (tallest | nearest | ahead | X Z)`;
      c.aimAt(t.x, t.y, t.z);
      return `slewing toward ${t.label} (${Math.round(c.position.distanceTo(_p.set(t.x, c.position.y, t.z)))} m)`;
    }
    case 'swing':
    case 'pump': {
      const c = active(sys);
      if (!c) return 'error: no crane near (crane go)';
      const s = THREE.MathUtils.clamp(parseFloat(args[1] ?? '') || 6, 0.2, 60);
      c.pumpFor(s);
      return `pumping the swing for ${s} s`;
    }
    case 'cable':
    case 'hook': {
      const c = active(sys);
      if (!c) return 'error: no crane near (crane go)';
      const m = parseFloat(args[1] ?? '');
      if (!Number.isFinite(m)) return 'error: crane cable <metres>';
      c.cableTo(m);
      return `cable → ${m} m`;
    }
    case 'cut':
    case 'release':
    case 'drop': {
      const c = active(sys, sub === 'cut' ? undefined : 'tower') ?? active(sys);
      if (!c) return 'error: no crane near (crane go)';
      return c.primary();
    }
    case 'lift': {
      const c = active(sys, 'tower');
      if (!c || !c.lift) return 'error: no tower crane near (crane tower)';
      return c.lift(args[1] ?? 'car');
    }
    case 'exit':
    case 'out':
      if (!sys.cab.active) return 'error: not in a crane';
      void ctx.control.become('car');
      return 'climbed out';
    case 'restore':
      sys.restoreAll();
      return 'cranes restored';
    case 'stats':
    case 'status': {
      const c = active(sys);
      const s = c ? c.stats() : {};
      return JSON.stringify({ ...s, cuts: sys.cuts, freeBalls: sys.free.length, flight: Math.round(Math.max(sys.bestFlight, ...sys.free.map((b) => b.flight))), cranes: sys.cranes.length, sites: sys.siteList.length });
    }
    default:
      return `error: unknown "crane ${sub}". ${CRANE_DOC}`;
  }
}
