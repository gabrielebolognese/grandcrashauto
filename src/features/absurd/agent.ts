import type { AbsurdKind, AbsurdSystem } from './AbsurdSystem';
import { ABSURD_KINDS } from './AbsurdSystem';

export const ABSURD_DOC =
  'absurd sled|jetcar|balltruck|plow|ball|sofa · become that toy on the nearest road · absurd special / special2 · the ' +
  'driven toy\'s V / G (sled chute, jet blast, swing, cut the chain, blade, launch the couch potatoes) · absurd stats → ' +
  'speed, mach, fuel, chain… · absurd boom (a sonic boom right here, for filming)';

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
