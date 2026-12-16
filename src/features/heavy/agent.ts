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
  'machine blade down|up (dozer) · machine plough down|up (tractor) · machine dig [N] (excavator: N strokes at the aim, default the building ahead) · machine dump (miner: tips the bed, 70 boulders) · machine jump (behemoth: a hydraulic leap, the landing quakes) · ' +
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
    case 'blade':
    case 'plough':
    case 'plow': {
      const w = args[1];
      return sys.toggleTool(w === 'down' || w === 'lower' ? true : w === 'up' || w === 'raise' ? false : undefined);
    }
    case 'dig': {
      if (!m || ctx.game.mode !== 'machine' || !m.arm) return 'error: not in the excavator (machine excavator first)';
      const n = THREE.MathUtils.clamp(parseInt(args[1] ?? '3', 10) || 3, 1, 12);
      // no held aim yet: the building in front of the machine
      if (!sys.aimHold) {
        const t = aimTarget(sys, ['ahead'], true) ?? aimTarget(sys, ['nearest'], true);
        if (t) sys.aimHold = { ax: t.hold.ax, y: t.hold.y, az: t.hold.az };
      }
      m.arm.autoDig = n;
      m.arm.strokes = 0;
      return `digging ${n} stroke${n > 1 ? 's' : ''} (≈ ${Math.round(n * 4.4)} s)`;
    }
    case 'dump':
    case 'jump':
    case 'leap': {
      const id = (ctx.vehicle as { defId?: string | null }).defId;
      if (ctx.game.mode !== 'car' || (id !== 'miner' && id !== 'behemoth')) return 'error: drive the Ferro Colossus (machine miner: dump) or the Rook Behemoth (machine behemoth: jump) first';
      ctx.input.tap('fleet.special');
      return id === 'miner' ? 'dumping the bed (70 boulders)' : 'the behemoth jumps';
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

/**
 * A building / point to aim at: ABSOLUTE x/z (held across origin shifts), LOCAL y. `facade` (digging): the nearest
 * point of the building's footprint at 4 m up, distances measured to the footprint (a wall you stand at counts).
 */
function aimTarget(sys: HeavySystem, w: string[], facade = false): { hold: { ax: number; y: number; az: number }; label: string } | null {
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
    const d = facade ? footDist(l, fx, fz) : len2(l.ax - fx, l.az - fz);
    if ((!facade && d < 25) || d > 1200) continue;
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
  if (facade) {
    // the closest point of the footprint, 4 m up, half a metre inside the wall
    const dx = fx - best.ax, dz = fz - best.az;
    const lx = THREE.MathUtils.clamp(dx * best.cos - dz * best.sin, -best.w / 2 + 0.5, best.w / 2 - 0.5);
    const lz = THREE.MathUtils.clamp(dx * best.sin + dz * best.cos, -best.d / 2 + 0.5, best.d / 2 - 0.5);
    const x = best.ax + lx * best.cos + lz * best.sin, z = best.az - lx * best.sin + lz * best.cos;
    return { hold: { ax: x, y: best.y + Math.min(4, best.top * 0.5), az: z }, label: `the facade of the ${Math.round(best.top)} m building ${Math.round(footDist(best, fx, fz))} m away` };
  }
  return { hold: { ax: best.ax, y: best.y + best.top * 0.45, az: best.az }, label: `the ${Math.round(best.top)} m building ${Math.round(len2(best.ax - fx, best.az - fz))} m away` };
}

/** Distance (m) from (x, z) ABSOLUTE to a lot's yawed footprint (0 inside). */
function footDist(l: LotRec, x: number, z: number): number {
  const dx = x - l.ax, dz = z - l.az;
  const lx = dx * l.cos - dz * l.sin, lz = dx * l.sin + dz * l.cos;
  const ox = Math.max(0, Math.abs(lx) - l.w / 2), oz = Math.max(0, Math.abs(lz) - l.d / 2);
  return Math.sqrt(ox * ox + oz * oz);
}
