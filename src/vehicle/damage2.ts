import type { GameContext } from '../game/contracts';
import { registerAgentState, registerCodex, registerGodItem } from '../game/registry';

/**
 * Damage 2.0 (T6 · V05) registrations: Codex, god-menu buttons, agent state. The model itself lives in Damage.ts
 * (zones), Panels.ts (hinged doors / hood / trunk) and PlayerVehicle (wheels off, D01 hits, crumple); the `wreck`
 * command is run by Tyres.ts → PlayerVehicle.wreckCommand. Owner: src/vehicle.
 */

let live: GameContext | null = null;

/** Called once by the player vehicle (god buttons need a context). */
export function bindDamage2(ctx: GameContext): void {
  live = ctx;
}

interface ZoneReader {
  wreckCommand?(sub: string, rest: string[]): string | null;
}

registerCodex({
  id: 'vehicle.damage2',
  title: 'Damage 2.0',
  pitch:
    'Cars crumple, lose doors and wheels, leak fuel, burn, and split in two. The body folds in where you hit it and stays folded; doors spring open and flap as you drive (brake and they swing wide, accelerate and they slam), then tear off; a popped hood flies up against the windshield at speed; a hard corner hit rips the wheel off and the car drops onto its sparking chassis.',
  category: 'Destruction',
  feature: 'vehicle',
  controls: {
    pc: 'Just crash (and shoot: bullets burst tyres). R repairs everything. Tab → Chaos → Vehicles → Wreck my car.',
    pad: 'Crash; RESET repairs. GOD → Chaos → Vehicles → Wreck my car.',
    phone: 'Crash; ↺ repairs. ☰ GOD → Chaos → Vehicles → Wreck my car.',
  },
  tryIt: 'car; teleport highway; wreck left 60; wreck front 70; gas 6; steer left 2 0.5; wait 4',
});

registerGodItem({
  id: 'vehicle.damage2.wreck',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Wreck my car (doors, hood, a wheel)',
  icon: '🚪',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    const v = live?.vehicle as unknown as ZoneReader | undefined;
    if (!v?.wreckCommand) return;
    v.wreckCommand('left', ['60']);
    v.wreckCommand('right', ['60']);
    v.wreckCommand('front', ['70']);
    v.wreckCommand('wheel', [Math.random() < 0.5 ? 'rl' : 'rr']);
  },
  command: 'wreck left 60; wreck right 60; wreck front 70; wreck wheel rr',
});

registerAgentState('vehicle.damage', (ctx) => {
  const v = ctx.vehicle as unknown as { damageZones?(): Record<string, number> };
  const s = ctx.vehicle.state;
  return {
    zones: v.damageZones?.() ?? {},
    hood: Math.round((s.hoodOpen ?? 0) * 100) / 100,
    wheelsOff: s.wheelsOff ?? 0,
    engine: s.engine ?? 0,
    leaking: Math.round(s.leaking ?? 0),
    split: !!s.split,
  };
});
