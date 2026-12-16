import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { CityDamage } from '../citydamage/CityDamage';
import type { LotRec } from '../citydamage/lots';
import { HEAVY } from './config';
import { NAMES } from './defs';
import type { HeavySystem } from './HeavySystem';
import { HEAVY_KINDS, type HeavyKind } from './types';

export const HEAVY_DOC =
  'machine tank|dozer|excavator|tractor|miner|behemoth (become it on the nearest road) · machine aim tallest|nearest|ahead|X Z|off (turret / arm / camera on it; X Z absolute) · ' +
  'machine fire [N] (N rounds, one per 3 s reload, each when the gun is on target) · machine exit (climb out: your car is beside it) · machine stats';

/** `machine …` (args lowercased, after the command word). */
export function heavyCommand(sys: HeavySystem, args: string[]): string {
  const ctx = sys.ctx;
  const sub = args[0] ?? 'stats';
  if ((HEAVY_KINDS as readonly string[]).includes(sub)) return sys.become(sub as HeavyKind);
  const m = sys.machine;
  switch (sub) {
    case 'aim': {
      const q = args[1] ?? 'tallest';
      if (q === 'off' || q === 'free' || q === 'crosshair') {
        sys.aimHold = null;
        return 'aim: the crosshair';
      }
      const t = aimTarget(sys, args.slice(1));
      if (!t) return `error: nothing to aim at for "${args.slice(1).join(' ')}" (tallest | nearest | ahead | X Z)`;
      sys.aimHold = t.hold;
      return `aiming at ${t.label}`;
    }
    case 'fire':
    case 'shoot': {
      if (!m || ctx.game.mode !== 'machine') return 'error: not in a machine (machine tank first)';
      if (!m.turret) return `error: the ${NAMES[m.kind][0]} has no gun (J digs / pushes with its tool)`;
      if (m.turret.dead) return 'error: the turret is gone';
      const n = THREE.MathUtils.clamp(parseInt(args[1] ?? '1', 10) || 1, 1, 20);
      sys.fireQueue = n;
      return `firing ${n} round${n > 1 ? 's' : ''} (${HEAVY.cannon.reload} s reload)`;
    }
    case 'exit':
    case 'out':
      return sys.leaveToCar() ? 'climbed out: your car is beside the machine' : 'error: not in a machine';
    case 'stats':
    case 'status': {
      const s = sys.stats;
      if (!m) return `no machine · shells ${s.shells} · penetrations ${s.penetrations} · crushed ${s.crushed} · quakes ${s.quakes}`;
      const fv = m.fv;
      const tur = m.turret;
      const hp = fv.destructible ? Math.max(0, Math.round(fv.destructible.hp)) : 0;
      return `${NAMES[m.kind][0]} · ${m.alive ? 'alive' : 'destroyed'} · hp ${hp} · ${Math.round(Math.abs(m.rig.speed) * 3.6)} km/h` +
        (tur ? ` · turret ${Math.round(THREE.MathUtils.radToDeg(tur.yaw))}° gun ${Math.round(THREE.MathUtils.radToDeg(tur.pitch))}° · reload ${m.reloadLeft(sys.now) > 0 ? 'loading' : 'ready'}` : '') +
        ` · shells ${s.shells} · penetrations ${s.penetrations} · crushed ${s.crushed} · quakes ${s.quakes}`;
    }
    default:
      return `error: unknown "machine ${sub}". ${HEAVY_DOC}`;
  }
}

/** A building / point to aim at: ABSOLUTE x/z (held across origin shifts), LOCAL y. */
function aimTarget(sys: HeavySystem, w: string[]): { hold: { ax: number; y: number; az: number }; label: string } | null {
  const ctx = sys.ctx;
  const o = ctx.origin.offset;
  const fv = sys.machine?.fv;
  const from = fv?.alive ? fv.position : ctx.engine.camera.position;
  const fx = from.x + o.x, fz = from.z + o.z;
  const q = w[0] ?? 'tallest';
  const nx = parseFloat(w[0] ?? ''), nz = parseFloat(w[1] ?? '');
  if (Number.isFinite(nx) && Number.isFinite(nz)) {
    let y = from.y + 10;
    try {
      y = ctx.world.groundHeightAt(nx - o.x, nz - o.z) + 8;
    } catch {
      /* keep */
    }
    return { hold: { ax: nx, y, az: nz }, label: `${Math.round(nx)} ${Math.round(nz)}` };
  }
  const cd = ctx.cityDamage as unknown as CityDamage | undefined;
  const lots: LotRec[] = cd?.lots?.() ?? [];
  let best: LotRec | null = null;
  let score = -Infinity;
  const cam = ctx.engine.camera;
  const dir = cam.getWorldDirection(new THREE.Vector3());
  const hl = len2(dir.x, dir.z) || 1;
  for (const l of lots) {
    if (l.ruined || l.top < 6) continue;
    const d = len2(l.ax - fx, l.az - fz);
    if (d < 25 || d > 1200) continue;
    let s: number;
    if (q === 'nearest' || q === 'near') s = -d;
    else if (q === 'ahead' || q === 'view') {
      const c = ((l.ax - fx) * dir.x + (l.az - fz) * dir.z) / (d * hl);
      if (c < 0.8) continue;
      s = c * 2 - d / 600;
    } else s = l.top - d / 60; // tallest (near ones win ties)
    if (s > score) {
      score = s;
      best = l;
    }
  }
  if (!best) return null;
  return { hold: { ax: best.ax, y: best.y + best.top * 0.45, az: best.az }, label: `the ${Math.round(best.top)} m building ${Math.round(len2(best.ax - fx, best.az - fz))} m away` };
}
