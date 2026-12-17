import * as THREE from 'three';
import type { BikeSystem } from './BikeSystem';
import { BIKE_SPECS } from './defs';
import { BIKE_KINDS, type BikeKind } from './types';

export const BIKES_DOC =
  'bike sport|scooter|dirt|cruiser|quad (ride it from the nearest road) · bike wheelie [S] (hold the wheelie S s, default 2) · bike stoppie [S] · ' +
  'bike flip back|fwd (in the air; on the ground it hops first) · bike nitro [S] · bike bail (jump off: the bike runs on) · bike eject (thrown off) · ' +
  'bike back (back on the bike) · bike spawn <kind> [xN] (parked ahead) · bike stats (speed, airborne, flips, ejected…)';

const num = (s: string | undefined, d: number) => {
  const v = parseFloat(s ?? '');
  return Number.isFinite(v) ? v : d;
};

/** `bike …` (args lowercased, after the command word). */
export function bikeCommand(sys: BikeSystem, args: string[]): string {
  const sub = args[0] ?? 'stats';
  if ((BIKE_KINDS as readonly string[]).includes(sub)) return sys.become(sub as BikeKind);
  const r = sys.ride;
  const riding = !!r && sys.ctx.game.mode === 'bike';
  switch (sub) {
    case 'stats':
    case 'status':
      return JSON.stringify(sys.stats);
    case 'wheelie': {
      if (!riding) return 'error: not on a bike (bike sport first)';
      const s = Math.max(0.2, Math.min(20, num(args[1], 2)));
      sys.forceBack = s;
      return `wheelie ${s} s (add gas for a higher one)`;
    }
    case 'stoppie': {
      if (!riding) return 'error: not on a bike';
      const s = Math.max(0.2, Math.min(10, num(args[1], 1.2)));
      sys.forceFwd = s;
      return `stoppie ${s} s`;
    }
    case 'flip': {
      if (!riding) return 'error: not on a bike';
      const back = (args[1] ?? 'back') !== 'fwd' && args[1] !== 'front' && args[1] !== 'forward';
      return sys.flip(back);
    }
    case 'nitro':
    case 'turbo': {
      if (!riding) return 'error: not on a bike';
      const s = Math.max(0.2, Math.min(20, num(args[1], 2)));
      sys.forceNitro = s;
      return `nitro ${s} s`;
    }
    case 'bail':
      if (!riding) return 'error: not on a bike';
      return sys.bail();
    case 'eject':
    case 'crash': {
      if (!riding || !r) return 'error: not on a bike';
      const v = new THREE.Vector3().copy(r.fv.preVel);
      if (v.lengthSq() < 25) v.set(0, 0, 1).applyQuaternion(r.fv.quaternion).multiplyScalar(12);
      sys.eject('crash', v);
      return 'thrown off';
    }
    case 'back':
    case 'reset':
    case 'on':
      if (!r) return 'error: no bike';
      sys.backOn();
      return 'back on the bike';
    case 'spawn': {
      const kind = (args[1] ?? 'sport') as BikeKind;
      if (!BIKE_SPECS[kind]) return `error: unknown bike "${args[1]}" (${BIKE_KINDS.join(' | ')})`;
      const xn = args.find((a) => /^x\d+$/.test(a));
      const n = Math.max(1, Math.min(6, xn ? parseInt(xn.slice(1), 10) : 1));
      const ctx = sys.ctx;
      const h = ctx.control.handoff();
      let made = 0;
      for (let i = 0; i < n; i++) {
        const side = (i - (n - 1) / 2) * 1.6;
        const yaw = h.yaw;
        const p = new THREE.Vector3(h.position.x + Math.sin(yaw) * 8 - Math.cos(yaw) * side, 0, h.position.z + Math.cos(yaw) * 8 + Math.sin(yaw) * side);
        try {
          p.y = ctx.world.groundHeightAt(p.x, p.z);
        } catch {
          p.y = h.position.y;
        }
        if (sys.spawnParked(kind, { position: p, yaw: yaw + Math.PI / 2, how: 'command' })) made++;
      }
      return `${made} × ${BIKE_SPECS[kind].name} parked ahead`;
    }
    default:
      return `error: unknown "bike ${sub}". ${BIKES_DOC}`;
  }
}
