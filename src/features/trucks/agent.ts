import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { TRUCKS } from './config';
import type { RigKind } from './defs';
import type { TruckSystem } from './TruckSystem';

/** V03 rig kinds playable now (the rest arrive with V03-b / -c). */
export const RIG_KINDS: RigKind[] = ['tanker', 'carrier', 'logs', 'container', 'flatbed', 'roadtrain', 'mixer', 'dump'];
/** Kinds an AI rig / convoy can pull (rigid trucks and the road train are player-only). */
export const AI_KINDS: RigKind[] = ['tanker', 'carrier', 'logs', 'container', 'flatbed'];
const LATER: Record<string, string> = {};

export const TRUCK_DOC =
  'truck tanker|carrier|logs|container|flatbed|roadtrain (become the Ferro Hauler semi with that trailer / the 53 m road train on the nearest road) · truck mixer | truck tipper (the rigid trucks) · truck convoy [N] [tanker|carrier|logs|container|flatbed] [speed V] (AI rigs ahead on the road, max 3, phone 1) · truck detach (unhitch: slowly = legs down, at speed it rolls on alone) · truck hitch (couple the loose trailer behind) · truck dump (the trailer function: carrier ramps / log stakes / container doors / flatbed chains: the steel coils roll off) · truck ignite (blow the trailer: the tanker ruptures, 45 m fireball, fire river) · truck buckle [side] [power 0.5–2.2] (break a container / flatbed / log trailer\'s back: it folds at the middle on a hinge for 1 s, then the halves part; yours (or the road train\'s flatbed), else the nearest one) · truck stats';

export function truckCommand(sys: TruckSystem, args: string[], ctx: GameContext): string {
  const sub = (args[0] ?? 'stats').toLowerCase();
  if (sub === 'stats' || sub === 'status') {
    const r = sys.player;
    return JSON.stringify({
      kind: sys.kind,
      hitched: !!r?.hitched,
      angleDeg: r ? Math.round((r.angle * 180) / Math.PI) : 0,
      legsDown: !!r?.legsDown,
      trailer: r ? { def: r.fv.def.id, alive: r.alive && !r.fv.dead, dp: Math.round(r.fv.dp), cargo: r.cargo?.loaded ?? 0 } : null,
      looseLogs: sys.logs?.loose ?? 0,
      rigs: sys.rigs.length,
      aiRigs: sys.ai.length,
      fireRiver: sys.river.burning,
      ...sys.stats,
    });
  }
  const becomeKind = sub === 'tipper' || sub === 'dumptruck' ? 'dump' : sub === 'dump' ? null : sub;
  if (becomeKind && (RIG_KINDS as string[]).includes(becomeKind)) {
    sys.snapToRoad = true;
    const id = `trucks.${becomeKind}`;
    const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
    if (cm.becomeNow) return cm.becomeNow(id);
    void ctx.control.become(id);
    return `becoming ${id}`;
  }
  if (LATER[sub]) return `error: the ${sub} rig arrives with ${LATER[sub]} (now: ${RIG_KINDS.join(', ')})`;
  if (sub === 'detach' || sub === 'unhitch') return sys.detachPlayer('manual');
  if (sub === 'hitch') return sys.player?.hitched ? 'already hitched' : sys.toggleHitch();
  if (sub === 'dump' || sub === 'pour' || sub === 'function' || sub === 'fn') return sys.rigid ? (sys.rigid.fn() || 'busy') : sys.cargoFn();
  if (sub === 'tip') return sys.rigid ? sys.rigid.fn() : 'error: drive the dump truck (truck dump… become trucks.dump)';
  if (sub === 'buckle' || sub === 'fold' || sub === 'break') {
    // V05-b/c: your trailer (or the road train's flatbed), else the nearest container / flatbed / log trailer that can fold
    const me = ctx.control.active.focus ?? ctx.engine.camera.position;
    const can = (r: (typeof sys.rigs)[number] | null): boolean => !!r?.buckle && !r.buckle.buckled && r.alive && !r.fv.dead;
    let best = sys.player && can(sys.player) ? sys.player : (sys.train.find(can) ?? null);
    let bd = Infinity;
    if (!best) {
      for (const r of sys.rigs) {
        if (!can(r)) continue;
        const d = r.fv.position.distanceToSquared(me);
        if (d < bd) (bd = d), (best = r);
      }
    }
    if (!best?.buckle) return 'error: no trailer that can buckle (truck container / flatbed / logs, or truck convoy 1 flatbed)';
    const pi = args.indexOf('power');
    const power = pi > 0 && Number.isFinite(Number(args[pi + 1])) ? Math.max(0.5, Math.min(2.2, Number(args[pi + 1]))) : 1.4;
    // a side fold: push the middle sideways (toward the trailer's left); else it rises
    const dir = args.includes('side') ? new THREE.Vector3(1, 0, 0).applyQuaternion(best.fv.quaternion) : null;
    return best.buckle.buckle(dir, power) ? `${best.fv.def.name}: buckled at the middle (${dir ? 'sideways V' : 'Λ'}); the hinge snaps in ${TRUCKS.buckleHold} s` : 'error: it can not buckle now (frozen, dead or already torn)';
  }
  if (sub === 'ignite' || sub === 'explode' || sub === 'boom') {
    const r = sys.player;
    if (!r || !r.alive || r.fv.dead) return 'error: no trailer to blow (truck tanker first)';
    r.fv.explode();
    return `${r.fv.def.name}: ruptured`;
  }
  if (sub === 'convoy' || sub === 'ai') {
    const n = Math.max(1, Math.min(8, Math.round(Number(args[1])) || 3));
    const k = (args.find((a, i) => i > 0 && (AI_KINDS as string[]).includes(a)) as RigKind | undefined) ?? 'mix';
    const si = args.indexOf('speed');
    const v = si > 0 ? Number(args[si + 1]) : NaN;
    const speed = Number.isFinite(v) ? Math.max(0, Math.min(40, v / (/kmh/.test(args[si + 2] ?? '') ? 3.6 : 1))) : 22;
    const made = sys.convoy(n, k, speed);
    return made ? `convoy: ${made} AI rig${made > 1 ? 's' : ''} ahead (${k}, ${Math.round(speed * 3.6)} km/h)${made < n ? ` (capped at ${made} on this quality)` : ''}` : 'error: no road ahead / no fleet';
  }
  return `error: usage: ${TRUCK_DOC}`;
}
