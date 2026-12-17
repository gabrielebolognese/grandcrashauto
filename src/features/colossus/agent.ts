import * as THREE from 'three';
import type { LotRec } from '../citydamage/lots';
import type { ColossusSystem } from './ColossusSystem';
import { COLOSSUS } from './config';
import { VIEWS } from './Cam';
import type { ColossusCam } from './types';

export const COLOSSUS_DOC =
  'colossus [here|parked] (become the 240 m bucket-wheel excavator: here = it unfolds where you are; parked = the one by the quarry east of the city) · ' +
  'colossus wheel on|off · colossus boom DEG (−14…22: below 0 the wheel digs) · colossus drive S [gear] (S seconds, negative = back; gear = 32 km/h god gear) · ' +
  'colossus turn left|right DEG · colossus eat [tallest|nearest] (face the tallest building within 400 m, wheel into its base, creep in sweeping the boom) · ' +
  'colossus spill (the whole belt rains off) · colossus drop (the runaway wheel) · colossus collapse (the whole machine falls, slow-mo) · colossus restore · ' +
  'colossus cam chase|cab|wheel|belt · colossus spawn [ahead N] (place it without driving) · colossus runaway [ahead N] (a loose 400 t wheel) · colossus horn · colossus stats · colossus exit';

const _p = new THREE.Vector3();

function become(sys: ColossusSystem): string {
  const ctx = sys.ctx;
  const ctl = ctx.control as unknown as { becomeNow?(id: string): string };
  if (ctl.becomeNow) {
    const r = ctl.becomeNow('colossus');
    if (r.startsWith('error')) return r;
  } else void ctx.control.become('colossus');
  return '';
}

function where(sys: ColossusSystem): string {
  const m = sys.machine;
  if (!m) return '';
  const o = sys.ctx.origin.offset;
  return `${Math.round(m.pos.x + o.x)} ${Math.round(m.pos.z + o.z)}`;
}

/** The tallest (or nearest) D02 building within 400 m of `from` + its facade point facing `from` (LOCAL). */
function pickLot(sys: ColossusSystem, from: THREE.Vector3, mode: string): { lot: LotRec; x: number; z: number } | null {
  const ctx = sys.ctx;
  const o = ctx.origin.offset;
  const cd = ctx.cityDamage as unknown as { lots?(): LotRec[] } | undefined;
  const lots = cd?.lots?.() ?? [];
  const fx = from.x + o.x, fz = from.z + o.z;
  let best: LotRec | null = null;
  let bs = -Infinity;
  for (const l of lots) {
    if (l.ruined || l.top < 10) continue;
    const dx = l.ax - fx, dz = l.az - fz;
    const lx = dx * l.cos - dz * l.sin, lz = dx * l.sin + dz * l.cos;
    const ex = Math.max(0, Math.abs(lx) - l.w / 2), ez = Math.max(0, Math.abs(lz) - l.d / 2);
    const fd = Math.sqrt(ex * ex + ez * ez);
    if (fd > 400) continue;
    const s = mode === 'nearest' ? -fd : l.top - fd * 0.05;
    if (s > bs) {
      bs = s;
      best = l;
    }
  }
  if (!best) return null;
  // the facade point nearest to `from`, then 1 m inside the wall
  const dx = fx - best.ax, dz = fz - best.az;
  const lx = THREE.MathUtils.clamp(dx * best.cos - dz * best.sin, -best.w / 2 + 1, best.w / 2 - 1);
  const lz = THREE.MathUtils.clamp(dx * best.sin + dz * best.cos, -best.d / 2 + 1, best.d / 2 - 1);
  const ax = best.ax + lx * best.cos + lz * best.sin, az = best.az - lx * best.sin + lz * best.cos;
  return { lot: best, x: ax - o.x, z: az - o.z };
}

function aheadPose(sys: ColossusSystem, w: string[], def: number): { position: THREE.Vector3; yaw: number } {
  const h = sys.ctx.control.handoff();
  const i = w.indexOf('ahead');
  const n = i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
  const d = Number.isFinite(n) ? n : def;
  return { position: new THREE.Vector3(h.position.x + Math.sin(h.yaw) * d, h.position.y, h.position.z + Math.cos(h.yaw) * d), yaw: h.yaw };
}

export function colossusCommand(sys: ColossusSystem, args: string[]): string {
  const w = args.map((a) => String(a).toLowerCase());
  const verb = w[0] ?? 'here';
  const ctx = sys.ctx;
  const need = (): string | null => {
    if (!sys.ensureBuilt()) return 'error: the Colossus could not be built';
    if (!sys.exists || !sys.machine) return 'error: no Colossus yet (colossus here)';
    return null;
  };
  switch (verb) {
    case 'here':
    case 'go':
    case 'become': {
      sys.ensureBuilt();
      const r = become(sys);
      if (r) return r;
      return `in the Colossus BW-1 at ${where(sys)} · W/S crawl, A/D turn, Space/Ctrl boom, V wheel, T spill, hold G drop`;
    }
    case 'parked': {
      sys.ensureBuilt();
      const P = COLOSSUS.parked;
      sys.spawn({ position: sys.parkedLocal(_p).clone(), yaw: P.yaw });
      if (sys.machine) sys.machine.unfold = 1;
      // board it where it stands: Become hands over our position, so go there first
      const h = ctx.control.handoff();
      h.position.copy(sys.machine!.pos);
      h.yaw = P.yaw;
      try {
        ctx.control.place(h);
      } catch {
        /* control */
      }
      const r = become(sys);
      if (r) return r;
      return `in the parked Colossus by the quarry at ${where(sys)}`;
    }
    case 'spawn': {
      sys.ensureBuilt();
      sys.spawn(aheadPose(sys, w, 160));
      return `the Colossus unfolds at ${where(sys)} (colossus here to drive it)`;
    }
    case 'runaway': {
      const p = aheadPose(sys, w, 40);
      const r = sys.spawnRunaway(p.position, p.yaw);
      return r ? 'a 400 t wheel rolls' : 'error: no wheel';
    }
    case 'wheel': {
      const e = need();
      if (e) return e;
      const on = w[1] !== 'off';
      sys.wheel(on);
      return `wheel ${sys.machine!.wheelOn ? 'ON' : 'off'}`;
    }
    case 'boom': {
      const e = need();
      if (e) return e;
      const d = parseFloat(w[1] ?? '');
      if (!Number.isFinite(d)) return 'error: colossus boom DEG';
      sys.boom(d);
      return `boom → ${THREE.MathUtils.clamp(d, COLOSSUS.boom.minDeg, COLOSSUS.boom.maxDeg)}°`;
    }
    case 'drive': {
      const e = need();
      if (e) return e;
      const s = parseFloat(w[1] ?? '5');
      const m = sys.machine!;
      m.driveT = Math.abs(Number.isFinite(s) ? s : 5);
      m.driveDir = s < 0 ? -1 : 1;
      m.driveGod = w.includes('gear') || w.includes('god') || w.includes('fast');
      sys.eat = null;
      return `crawling ${m.driveDir > 0 ? 'forward' : 'back'} ${m.driveT} s${m.driveGod ? ' in god gear' : ''}`;
    }
    case 'turn': {
      const e = need();
      if (e) return e;
      const m = sys.machine!;
      const deg = parseFloat(w[2] ?? w[1] ?? '45');
      const d = (Number.isFinite(deg) ? Math.abs(deg) : 45) * (Math.PI / 180);
      m.yawAim = m.yaw + (w[1] === 'right' ? -d : d);
      return `turning ${w[1] === 'right' ? 'right' : 'left'} ${Math.round(d * 57.3)}°`;
    }
    case 'eat': {
      sys.ensureBuilt();
      if (!sys.exists) sys.spawn(null);
      const m = sys.machine;
      if (!m) return 'error: no Colossus';
      const t = pickLot(sys, m.pos, w[1] ?? 'tallest');
      if (!t) return 'error: no standing building within 400 m (teleport downtown first)';
      const r = sys.startEat(t.lot, t.x, t.z);
      if (r.startsWith('error')) return r;
      return `eating the ${Math.round(t.lot.top)} m building: the wheel bites its base, the boom sweeps the face`;
    }
    case 'spill': {
      const e = need();
      if (e) return e;
      const n = sys.belt?.belt ?? 0;
      sys.spill();
      return `spilled ${n} pieces`;
    }
    case 'drop':
      return sys.dropWheel();
    case 'collapse':
    case 'fall':
      return sys.collapse();
    case 'restore':
    case 'reset':
      sys.restoreWhole(true);
      return 'the Colossus stands whole again';
    case 'cam':
    case 'camera': {
      const v = (w[1] ?? 'chase') as ColossusCam;
      if (!VIEWS.includes(v)) return `error: colossus cam ${VIEWS.join('|')}`;
      sys.setCam(v);
      return `camera: ${v}`;
    }
    case 'exit':
    case 'out':
      void ctx.control.become('car');
      return 'back in the car';
    case 'horn':
      sys.horn();
      return 'HOOOONK · HOOOONK';
    case 'stats':
      return JSON.stringify(sys.stats);
    default:
      return `error: unknown "${verb}". ${COLOSSUS_DOC}`;
  }
}
