import type { GameContext } from '../../game/contracts';
import type { RigKind } from './defs';
import type { TruckSystem } from './TruckSystem';

/** V03 rig kinds playable now (the rest arrive with V03-b / -c). */
export const RIG_KINDS: RigKind[] = ['tanker', 'carrier', 'logs', 'container'];
const LATER: Record<string, string> = { mixer: 'V03-c', dump: 'V03-c', roadtrain: 'V03-c' };

export const TRUCK_DOC =
  'truck tanker|carrier|logs|container (become the Ferro Hauler semi with that trailer on the nearest road) · truck detach (unhitch: slowly = legs down, at speed it rolls on alone) · truck hitch (couple the loose trailer behind) · truck dump (the trailer function: carrier ramps / log stakes / container doors) · truck ignite (blow the trailer: the tanker ruptures, 45 m fireball, fire river) · truck stats';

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
      fireRiver: sys.river.burning,
      ...sys.stats,
    });
  }
  if ((RIG_KINDS as string[]).includes(sub)) {
    sys.snapToRoad = true;
    const id = `trucks.${sub}`;
    const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
    if (cm.becomeNow) return cm.becomeNow(id);
    void ctx.control.become(id);
    return `becoming ${id}`;
  }
  if (LATER[sub]) return `error: the ${sub} rig arrives with ${LATER[sub]} (now: ${RIG_KINDS.join(', ')})`;
  if (sub === 'detach' || sub === 'unhitch') return sys.detachPlayer('manual');
  if (sub === 'hitch') return sys.player?.hitched ? 'already hitched' : sys.toggleHitch();
  if (sub === 'dump' || sub === 'function' || sub === 'fn') return sys.cargoFn();
  if (sub === 'ignite' || sub === 'explode' || sub === 'boom') {
    const r = sys.player;
    if (!r || !r.alive || r.fv.dead) return 'error: no trailer to blow (truck tanker first)';
    r.fv.explode();
    return `${r.fv.def.name}: ruptured`;
  }
  if (sub === 'convoy') return 'error: AI convoys arrive with V03-b';
  return `error: usage: ${TRUCK_DOC}`;
}
