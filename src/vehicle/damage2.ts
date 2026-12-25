import type { GameContext } from '../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../game/registry';
import { FuelTrail } from './FuelTrail';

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
    'Cars crumple, lose doors and wheels, leak fuel, burn, and split in two. The body folds in where you hit it and stays folded; doors spring open and flap as you drive (brake and they swing wide, accelerate and they slam), then tear off; a popped hood flies up against the windshield at speed; a hard corner hit rips the wheel off and the car drops onto its sparking chassis. Traffic dies slowly too: white smoke from the hood, then black smoke and flames, limping on with its hazards blinking.',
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

registerGodItem({
  id: 'vehicle.damage2.leak',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Leak fuel (the fuse chase)',
  icon: '⛽',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    const v = live?.vehicle as unknown as ZoneReader | undefined;
    v?.wreckCommand?.('leak', []);
  },
  command: 'wreck leak',
});

registerGodItem({
  id: 'vehicle.damage2.fire',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Set my engine on fire',
  icon: '🔥',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    const v = live?.vehicle as unknown as ZoneReader | undefined;
    v?.wreckCommand?.('fire', []);
  },
  command: 'wreck fire',
});

registerGodItem({
  id: 'vehicle.damage2.split',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Split my car in two',
  icon: '✂️',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    const v = live?.vehicle as unknown as ZoneReader | undefined;
    v?.wreckCommand?.('split', []);
  },
  command: 'wreck split',
});

registerCodex({
  id: 'vehicle.split',
  title: 'Split in two',
  pitch:
    'One monstrous hit (about 190 km/h side-on into a pole or a tree, or anything past 380 damage points) tears the car in two between the axles: slow-mo, sparks, a fuel flash; you drive on in the front half dragging its torn edge, the rear half cartwheels behind you. Works on every generated car you drive too (Become any fleet car).',
  category: 'Destruction',
  feature: 'vehicle',
  controls: {
    pc: 'Floor it into a pole or a tree side-on (or Tab → Chaos → Vehicles → Split my car in two). R repairs.',
    pad: 'Ram a pole side-on at full speed (or GOD → Chaos → Vehicles → Split my car in two). RESET repairs.',
    phone: 'Ram a pole side-on at full speed (or ☰ GOD → Chaos → Vehicles → Split my car in two). ↺ repairs.',
  },
  tryIt: 'car; teleport highway; gas 6; wait 4; wreck split; wait 4',
});

registerCodex({
  id: 'vehicle.fuse',
  title: 'The fuse chase',
  pitch:
    'A ruptured tank draws a glossy fuel line on the road. One spark lights it (your own scraping bumper, a sparking rim, a shot, a blast, turbo flames) and the flame races along it at 12 m/s in both directions, chasing the car that drew it. Drive faster than the fire or blow up. The line lies on the road only: a car in the air draws nothing. For a pile-up without burning lines: Chaos → Vehicles → Crashes rupture fuel tanks (off), or Wipe fuel lines.',
  category: 'Destruction',
  feature: 'vehicle',
  controls: {
    pc: 'Rear or side crashes rupture the tank (or Tab → Chaos → Vehicles → Leak fuel). Shift (turbo) lights your own trail at the exhaust: then keep above 45 km/h. R repairs.',
    pad: 'Crash it open (or GOD → Chaos → Vehicles → Leak fuel); BOOST lights the trail. RESET repairs.',
    phone: 'Crash it open (or ☰ GOD → Chaos → Vehicles → Leak fuel); TURBO lights the trail. ↺ repairs.',
  },
  tryIt: 'car; teleport highway; wreck leak; gas 5; wait 4; wreck ignite',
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

// ─────────────────────────────── FR-0032: the fuel lines themselves ───────────────────────────────
const DOC_FUEL =
  'fuel [stats] | fuel clear | fuel leaks on|off: the fuel lines leaking cars draw on the road. `clear` removes every line now ' +
  '(wet, burning, burnt). `leaks off` = crashes and blasts rupture no tank, so a pile-up leaves no line and no flame racing along one ' +
  '(session only; `wreck leak` still works; a ruptured tanker still burns).';

function fuelStats(ctx: GameContext): { segments: number; burning: number; chains: number; leaks: boolean } {
  const f = FuelTrail.of(ctx);
  return { segments: f.segments, burning: f.burning, chains: f.chainCount, leaks: f.leaks };
}

function fuelCommand(args: string[], _raw: string, ctx: GameContext): string {
  const f = FuelTrail.of(ctx);
  const sub = (args[0] ?? 'stats').toLowerCase();
  if (sub === 'stats') return JSON.stringify(fuelStats(ctx));
  if (sub === 'clear' || sub === 'wipe') {
    const n = f.wipe();
    return n ? `${n} fuel line segment${n === 1 ? '' : 's'} wiped (wet, burning and burnt)` : 'no fuel lines';
  }
  if (sub === 'leaks' || sub === 'leak') {
    const w = (args[1] ?? '').toLowerCase();
    if (w === 'on' || w === 'off') f.leaks = w === 'on';
    else if (w) return 'error: fuel leaks on|off';
    return f.leaks
      ? 'fuel leaks on: rear hits and blasts rupture tanks, the cars draw fuel lines'
      : 'fuel leaks off: no crash or blast ruptures a tank (lines already on the road stay: fuel clear)';
  }
  return 'error: fuel stats | fuel clear | fuel leaks on|off';
}

registerAgentCommand('fuel', fuelCommand, DOC_FUEL, { feature: 'vehicle' });
registerAgentState('vehicle.fuel', fuelStats);

registerGodItem({
  id: 'vehicle.fuel.leaks',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Crashes rupture fuel tanks',
  icon: '⛽',
  feature: 'vehicle',
  kind: 'toggle',
  get: () => (live ? FuelTrail.of(live).leaks : true),
  set: (v) => {
    if (live) FuelTrail.of(live).leaks = !!v;
  },
  command: 'fuel leaks off',
});

registerGodItem({
  id: 'vehicle.fuel.clear',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Wipe fuel lines',
  icon: '🧽',
  feature: 'vehicle',
  kind: 'button',
  onPress: () => {
    if (!live) return;
    const n = FuelTrail.of(live).wipe();
    live.events.emit('toast', { text: n ? '🧽 Fuel lines wiped' : '🧽 No fuel lines', ms: 1400 });
  },
  command: 'fuel clear',
});
