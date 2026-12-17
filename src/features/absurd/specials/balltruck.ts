import type { GameContext } from '../../../game/contracts';
import type { AbsurdHost, ToyHook } from '../types';
import type { Wrecker } from '../Wrecker';

/**
 * V07 · Bramble Swing (special 'absurd.balltruck'): the truck side of the wrecking ball (Wrecker owns the bodies, a cut
 * ball outlives the hook; AbsurdSystem steps it with the driven chassis). V = SWING toward where the camera looks,
 * G = CUT the chain (G again = a new ball).
 */
export function ballTruckHook(ctx: GameContext, host: AbsurdHost, wrecker: Wrecker): ToyHook {
  const label: [string, string] = ['SWING', 'CUT'];
  const icon: [string, string] = ['🔨', '✂️'];
  let speed = 0;
  return {
    kind: 'balltruck',
    label,
    icon,
    onSpecial: () => {
      if (!wrecker.attached) return;
      wrecker.swing();
      host.event('swing', 1);
    },
    onSpecial2: () => {
      if (wrecker.attached) {
        wrecker.cutChain();
        host.event('cut', 1);
        ctx.events.emit('toast', { text: '✂️ Chain cut: 4 tonnes, flying free' });
      } else {
        const ch = ctx.vehicle.chassis;
        if (ch) wrecker.attach(ch, host.drivenScale());
      }
    },
    fixedUpdate() {
      speed = ctx.vehicle.state.velocity.length();
    },
    update() {
      label[1] = wrecker.attached ? 'CUT' : 'NEW BALL';
      icon[1] = wrecker.attached ? '✂️' : '⚫';
      if (host.meterDue()) host.meter('🔨', -1, `${Math.round(speed * 3.6)} km/h · ball ${Math.round(wrecker.speedNow * 3.6)} km/h · ${wrecker.hits} hits`);
    },
    stats() {
      return { speedKmh: Math.round(speed * 3.6), ...wrecker.stats() };
    },
  };
}
