import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace } from '../../game/registry';
import './config';
import './types';
import { CrashLabSystem, LAB_DOC } from './CrashLab';
import { CRASHLAB } from './config';
import { LAB_TARGETS } from './types';

/** T6-N02 · Crash Lab: rocket-sled anything into anything, 50 km/h to Mach 1 (src/features/crashlab). */
let sys: CrashLabSystem | null = null;

registerFeature({
  name: 'crashlab', ids: ['T6-N02'], slot: 'postCamera', order: 8,
  create: (ctx) => {
    sys = new CrashLabSystem(ctx);
    return sys;
  },
});

registerPlace(() => {
  // the background survey finishes a few seconds after boot (never forced here: terrain may not be up yet)
  const f = sys?.site;
  if (!f) return [];
  // arrive behind the launch ramp, facing down the rail
  const back = 60;
  return [{
    id: 'crashlab', name: 'Crash Lab', icon: '🧪', category: 'site', feature: 'crashlab',
    ax: f.ax - Math.sin(f.yaw) * back, az: f.az - Math.cos(f.yaw) * back, yaw: f.yaw,
    blurb: 'A 1.4 km rocket-sled rail into an impact hall: drive up the ramp onto the sled, hold Shift to fire (or `lab go`)',
  }];
});

const run = (c: string) => sys?.ctx.commands.run(c);

registerGodItem({ id: 'crashlab.go', tab: 'world', section: 'Crash Lab', label: 'Go to the Crash Lab (on the sled)', icon: '🧪', feature: 'crashlab', kind: 'button', onPress: () => run('lab go'), command: 'lab go' });
registerGodItem({ id: 'crashlab.fire', tab: 'world', section: 'Crash Lab', label: 'FIRE the sled', icon: '🚀', feature: 'crashlab', kind: 'button', onPress: () => run('lab fire'), command: 'lab fire' });
registerGodItem({ id: 'crashlab.next', tab: 'world', section: 'Crash Lab', label: 'NEXT: 2× the speed', icon: '⏩', feature: 'crashlab', kind: 'button', onPress: () => run('lab next'), command: 'lab next' });
registerGodItem({
  id: 'crashlab.speed', tab: 'world', section: 'Crash Lab', label: 'Sled speed (km/h)', icon: '💨', feature: 'crashlab', kind: 'slider',
  min: CRASHLAB.speed.min, max: CRASHLAB.speed.max, step: 1, get: () => sys?.speedKmh ?? CRASHLAB.speed.kmh,
  set: (v) => {
    if (!sys) return;
    const k = Number(v);
    // snap to the ladder when close (50 / 64 / 100 / 120 / 200 / 400 / 800 / Mach 1)
    const snap = CRASHLAB.speed.snaps.find((s) => Math.abs(s - k) <= Math.max(4, s * 0.04));
    sys.speedKmh = snap ?? Math.round(k);
  },
  command: 'lab speed 400',
});
registerGodItem({
  id: 'crashlab.target', tab: 'world', section: 'Crash Lab', label: 'Target', icon: '🎯', feature: 'crashlab', kind: 'choice',
  options: [
    { value: 'block', label: '90 t concrete block' }, { value: 'glass', label: 'Glass wall' }, { value: 'bus', label: 'Parked school bus' },
    { value: 'stack', label: '10-car stack' }, { value: 'tower', label: '40 m tower' }, { value: 'headon', label: 'Head-on sled (semi)' }, { value: 'world', label: 'Whatever is ahead (lab here)' },
  ],
  get: () => sys?.target ?? 'block', set: (v) => sys?.setTarget(String(v) as typeof LAB_TARGETS[number]), command: 'lab target bus',
});
registerGodItem({
  id: 'crashlab.payload', tab: 'world', section: 'Crash Lab', label: 'Payload', icon: '🚗', feature: 'crashlab', kind: 'choice',
  options: [
    { value: 'current', label: 'Current vehicle' }, { value: 'hatch', label: 'Family hatchback' }, { value: 'sedan', label: 'Sedan' }, { value: 'schoolbus', label: 'School bus (20 dummies)' },
    { value: 'semi', label: 'Semi truck' }, { value: 'monster', label: 'Monster truck' }, { value: 'tank', label: 'Tank' }, { value: 'micro', label: 'Micro car' }, { value: 'limo', label: 'Limousine' },
  ],
  get: () => (sys?.payload ?? 'current').replace('fleet.', ''), set: (v) => sys?.setPayload(String(v)), command: 'lab payload fleet.semi',
});
registerGodItem({
  id: 'crashlab.dummies', tab: 'world', section: 'Crash Lab', label: 'Crash-test dummies', icon: '🧍', feature: 'crashlab', kind: 'choice',
  options: [{ value: '0', label: 'none' }, { value: '2', label: '2' }, { value: '4', label: '4' }, { value: '20', label: 'bus-full (20)' }],
  get: () => String(sys?.dummies ?? 2), set: (v) => sys && (sys.dummies = Number(v) as 0 | 2 | 4 | 20), command: 'lab dummies 4',
});
registerGodItem({ id: 'crashlab.slowmo', tab: 'world', section: 'Crash Lab', label: 'Gate slow-mo (12 000 fps)', icon: '⏱️', feature: 'crashlab', kind: 'toggle', get: () => sys?.slowmo ?? true, set: (v) => sys && (sys.slowmo = !!v), command: 'lab slowmo off' });
registerGodItem({ id: 'crashlab.hud', tab: 'world', section: 'Crash Lab', label: 'High-speed camera look', icon: '🎞️', feature: 'crashlab', kind: 'toggle', get: () => sys?.hud ?? true, set: (v) => sys && (sys.hud = !!v), command: 'lab grade off' });
registerGodItem({ id: 'crashlab.here', tab: 'world', section: 'Crash Lab', label: 'Portable 800 m rail right here', icon: '🛤️', feature: 'crashlab', kind: 'button', onPress: () => run('lab here'), command: 'lab here' });

registerCodex({
  id: 'T6-N02', title: 'Crash Lab', pitch: 'Rocket-sled anything into anything, from 50 km/h to Mach 1, filmed at 12 000 fps.', category: 'Destruction', feature: 'crashlab',
  controls: {
    pc: 'drive up the ramp onto the sled (it locks) · hold Shift 1 s = 3-2-1 + FIRE · Space during the countdown = abort · Q target · E speed · hold S = leave the sled · R = reset the test · on the card: Shift = NEXT 2×',
    pad: 'hold BOOST = countdown + fire · SPECIAL1 target · SPECIAL2 speed · hold Y = reset · BOOST on the card = NEXT 2×',
    phone: 'on the sled: 🧪 chip (tap = speed, long-press = target) · hold 🚀 FIRE 1 s · card: NEXT 2× / AGAIN / CLOSE',
  },
  tryIt: 'lab go; lab speed 200; lab fire',
});

registerAgentCommand('lab', (args) => (sys ? sys.command(args) : 'error: crashlab not created'), LAB_DOC, { feature: 'crashlab', aliases: ['crashlab'] });
registerAgentState('crashlab', () => (sys ? sys.stateJson : null));
