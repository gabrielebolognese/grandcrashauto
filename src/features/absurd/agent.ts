import type { AbsurdKind, AbsurdSystem } from './AbsurdSystem';
import { ABSURD_KINDS } from './AbsurdSystem';

export const ABSURD_DOC =
  'absurd sled|jetcar|balltruck|plow|ball|sofa · become that toy on the nearest road · absurd special / special2 · the ' +
  'driven toy\'s V / G (sled chute, jet blast, swing, cut the chain, blade, launch the couch potatoes) · absurd stats → ' +
  'speed, mach, fuel, chain… · absurd boom (a sonic boom right here, for filming) · absurd balls [n] (n ≤ 8 riderless ' +
  'hamster balls dropped on the road ahead, bouncing back at you) · absurd balls pop|clear';

const ALIAS: Record<string, AbsurdKind> = {
  sled: 'sled', rocket: 'sled', comet: 'sled', jetcar: 'jetcar', jet: 'jetcar', ferro: 'jetcar', balltruck: 'balltruck',
  ball_truck: 'balltruck', wrecking: 'balltruck', bramble: 'balltruck', plow: 'plow', plough: 'plow', lumo: 'plow',
  ball: 'ball', hamster: 'ball', orbit: 'ball', sofa: 'sofa', couch: 'sofa',
};

export function absurdCommand(sys: AbsurdSystem, args: string[]): string {
  const w = (args[0] ?? 'stats').toLowerCase();
  const kind = ALIAS[w];
  if (kind) {
    try {
      return sys.become(kind);
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
  }
  const live = sys.live;
  switch (w) {
    case 'special':
    case 'v':
      if (!live?.onSpecial) return 'error: not driving an absurd vehicle with a special (absurd sled|jetcar|balltruck|plow|sofa)';
      live.onSpecial();
      return `${live.kind}: special`;
    case 'special2':
    case 'g':
      if (!live?.onSpecial2) return `error: ${live ? `the ${live.kind} has no special 2` : 'not driving an absurd vehicle'}`;
      live.onSpecial2();
      return `${live.kind}: special 2`;
    case 'balls':
    case 'avalanche': {
      const fb = sys.freeBalls;
      const a = (args[1] ?? '').toLowerCase();
      if (a === 'clear') {
        const n = fb.count;
        fb.clear();
        return `cleared ${n} free balls`;
      }
      if (a === 'pop') {
        const n = fb.count;
        fb.popAll();
        return `popped ${n} free balls`;
      }
      const n = a ? Number.parseInt(a, 10) : 5;
      return `${fb.avalanche(Number.isFinite(n) ? n : 5)} free balls dropped ahead`;
    }
    case 'boom':
      sys.boom(sys.ctx.vehicle.state.speedKmh);
      return 'boom';
    case 'stats':
    case 'status':
      return JSON.stringify(sys.stats());
    case 'list':
      return ABSURD_KINDS.join(' ');
    default:
      return `error: unknown "${w}". ${ABSURD_DOC}`;
  }
}
