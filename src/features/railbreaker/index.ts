/**
 * T6-N04 · Railbreaker: a 400 m armoured freight whose gantry lays its own track 14 m ahead of the nose wherever you
 * steer. Tight bends at speed concertina the wagons, CUT runs it off the end of the line, blasts tear gaps, the gantry
 * ploughs through buildings / cars / trees, and 20 s after you leave it a ghost R03 freight runs YOUR line.
 * ctx.features.railbreaker (Breaker), player mode 'breaker', Become ▸ Machines ▸ Railbreaker.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand,
  registerAgentState,
  registerCodex,
  registerGodItem,
  registerPlayable,
  registerSpawnable,
} from '../../game/registry';
import { Breaker } from './Breaker';
import { CAM_VIEWS } from './Cam';
import './config';
import type { BreakerCam, BreakerPreset } from './types';

let sys: Breaker | null = null;
let live: GameContext | null = null;

const PRESETS: BreakerPreset[] = ['freight', 'tankers', 'cars', 'monster'];

const DOC = [
  'breaker [here] · become the Railbreaker here, heading where the camera looks (a fresh line)',
  'breaker <place> · teleport there, then become it (e.g. breaker canyon)',
  'breaker steer <-1..1> [for <s>] · steer the gantry (+ = right); without `for` it holds',
  'breaker gas <0..1> · throttle (negative = brake) · breaker overdrive on|off · breaker cut [on|off]',
  'breaker preset freight|tankers|cars|monster · breaker wagons <n> (+n at the tail, max 60)',
  'breaker ghost · a freight runs your line (off its end) · breaker lift · breaker cam chase|gantry|side|tail',
  'breaker explode · breaker reset · breaker status',
].join('\n');

const SUBS = new Set(['here', 'steer', 'gas', 'throttle', 'overdrive', 'od', 'cut', 'preset', 'wagons', 'ghost', 'lift', 'cam', 'camera', 'status', 'explode', 'reset', 'spawn']);

function onOff(w: string | undefined, def: boolean): boolean {
  if (w === undefined) return def;
  return !(w === 'off' || w === '0' || w === 'false' || w === 'no');
}

function command(args: string[]): string {
  const s = sys;
  const ctx = live;
  if (!s || !ctx) return 'error: railbreaker not created';
  const a = args[0] ?? 'here';
  if (!SUBS.has(a)) {
    // a place: teleport, then become it
    const where = args.join(' ');
    ctx.commands.run(`teleport ${where}; wait 1.5; breaker here`);
    return `teleporting to ${where}, then the Railbreaker`;
  }
  const n = Number(args[1]);
  switch (a) {
    case 'here':
    case 'spawn': {
      if (s.controlled && ctx.game.mode === 'breaker') {
        s.spawn(ctx.control.active.focus ?? undefined);
        return 'railbreaker respawned here';
      }
      void ctx.control.become('railbreaker');
      return 'becoming the Railbreaker (W gas, A/D steer, Space CUT, Shift OVERDRIVE)';
    }
    case 'steer': {
      if (!Number.isFinite(n)) return 'error: breaker steer <-1..1> [for <s>]';
      const fi = args.indexOf('for');
      const t = fi > 0 ? Number(args[fi + 1]) : 0;
      s.steer(n, Number.isFinite(t) ? t : 0);
      return `gantry steer ${n}${t > 0 ? ` for ${t} s` : ''}`;
    }
    case 'gas':
    case 'throttle':
      if (!Number.isFinite(n)) return 'error: breaker gas <0..1>';
      s.throttle(n);
      return `throttle ${n}`;
    case 'overdrive':
    case 'od': {
      const on = onOff(args[1], true);
      s.setOverdrive(on ? true : null);
      return `overdrive ${on ? 'ON (300 km/h)' : 'off'}`;
    }
    case 'cut': {
      const on = onOff(args[1], true);
      s.setAgentCut(on ? true : null);
      if (!on) s.cut(false);
      return on ? 'CUT: the gantry stops laying' : 'laying again';
    }
    case 'preset': {
      const p = (args[1] ?? '') as BreakerPreset;
      if (!PRESETS.includes(p)) return `error: breaker preset ${PRESETS.join('|')}`;
      return s.preset(p);
    }
    case 'wagons':
      if (!Number.isFinite(n) || n < 1) return 'error: breaker wagons <n>';
      return s.addWagons(Math.round(n));
    case 'ghost':
      return s.ghost();
    case 'lift':
      return s.lift();
    case 'cam':
    case 'camera': {
      const v = (args[1] ?? '') as BreakerCam;
      if (!CAM_VIEWS.includes(v)) return `error: breaker cam ${CAM_VIEWS.join('|')}`;
      s.setView(v);
      return `camera ${v}`;
    }
    case 'explode':
      s.explodeLoco();
      return 'loco blown';
    case 'reset':
      s.reset();
      return 'back to the start of the line';
    case 'status':
      return JSON.stringify(s.state());
  }
  return 'error: ' + DOC;
}

registerFeature({
  name: 'railbreaker',
  ids: ['T6-N04'],
  slot: 'postCamera',
  create: (ctx) => {
    live = ctx;
    sys = new Breaker(ctx);
    sys.cmd = command;
    return sys;
  },
});

registerPlayable({
  id: 'railbreaker', name: 'Railbreaker', icon: '🛤️', group: 'Machines', mode: 'breaker', feature: 'railbreaker',
  get: () => {
    if (!sys) throw new Error('railbreaker not created');
    return sys.playable();
  },
});

registerSpawnable({
  id: 'railbreaker.train', name: 'Railbreaker (driverless)', icon: '🛤️', group: 'Vehicles', feature: 'railbreaker', cost: { bodies: 25, draws: 14 }, footprint: 30,
  spawn: (at) => {
    const s = sys;
    if (!s) return null;
    s.spawn(at.position, at.yaw);
    if (!s.controlled) s.autopilot = true;
    const L = s.units[0];
    return {
      get alive() {
        return !!sys && sys.alive && sys.units[0] === L;
      },
      get position() {
        return sys && sys.units[0] === L ? L.car.pos : null;
      },
      despawn: () => {
        if (sys && sys.units[0] === L && !sys.controlled) sys.despawn();
      },
    };
  },
});

registerCodex({
  id: 'T6-N04', title: 'Railbreaker', category: 'Vehicles', feature: 'railbreaker',
  pitch: 'A freight train that lays its own track wherever you steer. Draw a bend too tight and watch 24 wagons fold. The gantry on the nose drops sleepers and rails 14 m ahead of you: across fields, through the city, up a pass (it notches the hill), over gullies and lakes on trestles and pontoons. Every wagon follows the line you drew: swerve hard at speed and the wagons concertina, tankers going off one after another, car flats throwing their cars, hoppers dumping gravel. Hold CUT at a canyon lip and the whole train pours off the end, the camera hanging on the edge. Twenty seconds after you leave it, a ghost freight rolls onto YOUR line and follows every bend you drew, including the one that ends in mid-air.',
  controls: {
    pc: 'Tab ▸ Become ▸ Machines ▸ Railbreaker · W / S throttle / brake · A / D steer the gantry · hold Space = CUT · Shift = OVERDRIVE (300 km/h) · H horn · G +6 wagons · C camera (chase / gantry / side / tail) · X blow the loco · R back to the start · F jump out',
    pad: 'GOD ▸ Become ▸ Machines ▸ Railbreaker · left stick X steer · RT / LT throttle / brake · A overdrive · B (hold) CUT · D-pad ← +6 wagons · R3 camera · L3 horn',
    phone: '☰ ▸ Become ▸ Machines ▸ Railbreaker · move stick (X steer, Y throttle) · ✂️ CUT (hold) · 🔥 OVERDRIVE (hold) · 🚃 +WAGONS',
  },
  actions: ['railbreaker.cut', 'railbreaker.wagons', 'railbreaker.horn'],
  tryIt: 'breaker here; breaker gas 1; wait 5; breaker steer -1 for 2',
});

registerAgentCommand('breaker', (args) => command(args), DOC, { feature: 'railbreaker', aliases: ['railbreaker'] });

registerAgentState('railbreaker', () => {
  const s = sys;
  if (!s) return null;
  return { ...s.stats };
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.exec(cmd).replace(/^error: /, '⚠️ ').slice(0, 150), ms: 2600 });
};
registerGodItem({ id: 'railbreaker.become', tab: 'world', section: 'Railbreaker', label: 'Drive the Railbreaker here', icon: '🛤️', feature: 'railbreaker', kind: 'button', onPress: god('breaker here'), command: 'breaker here' });
registerGodItem({ id: 'railbreaker.ghost', tab: 'world', section: 'Railbreaker', label: 'Ghost train on my line', icon: '👻', feature: 'railbreaker', kind: 'button', onPress: god('breaker ghost'), command: 'breaker ghost' });
registerGodItem({ id: 'railbreaker.lift', tab: 'world', section: 'Railbreaker', label: 'Lift all laid track', icon: '🧹', feature: 'railbreaker', kind: 'button', onPress: god('breaker lift'), command: 'breaker lift' });
registerGodItem({
  id: 'railbreaker.preset', tab: 'world', section: 'Railbreaker', label: 'Consist', icon: '🚃', feature: 'railbreaker', kind: 'choice',
  options: [
    { value: 'freight', label: 'Freight (24)' },
    { value: 'tankers', label: 'Tankers only' },
    { value: 'cars', label: 'Car carriers' },
    { value: 'monster', label: '60-wagon monster' },
  ],
  get: () => sys?.preset_ ?? 'freight',
  set: (v) => {
    if (sys && PRESETS.includes(v as BreakerPreset)) sys.preset(v as BreakerPreset);
  },
  command: 'breaker preset monster',
});
registerGodItem({ id: 'railbreaker.concertina', tab: 'chaos', section: 'Trains', label: 'Railbreaker concertina', icon: '🪗', feature: 'railbreaker', kind: 'button', onPress: god('breaker here; breaker gas 1; breaker overdrive on; wait 6; breaker steer -1 for 1.5'), command: 'breaker here; breaker gas 1; breaker overdrive on; wait 6; breaker steer -1 for 1.5' });
