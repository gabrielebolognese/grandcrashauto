/**
 * T2-N05 · Rewind (T2): hold `.` / pad View+LB / the ⏪ chip and the LIVE world runs backwards (up to 20 s, 10 s on
 * phones): cars, debris, wreck pieces, planes, your car un-explodes, buildings / glass pop back whole, fireballs shrink;
 * release = the world branches from that instant with the velocities it had, and a gold echo of the undone future
 * plays for 3 s. Engine: src/replay/rewind/ (BodyRing, Rewinder, Undo, Echo, Grade, Sound). See docs/part4/T2-N05.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { REWIND } from './config';
import { RewindFeature, type RewindApi } from './Rewind';

declare module '../../game/features' {
  interface FeatureMap {
    rewind: RewindApi;
  }
}

const NAME = 'rewind';
let sys: RewindFeature | null = null;

// preVehicle order 5: bodies are posed before anything that moves reads them
registerFeature({
  name: NAME,
  ids: ['T2-N05'],
  slot: 'preVehicle',
  order: 5,
  create: (ctx: GameContext) => {
    sys = new RewindFeature(ctx);
    ctx.features.rewind = sys;
    return sys;
  },
});

registerCodex({
  id: 'T2-N05',
  title: 'Rewind',
  pitch: 'Undo the apocalypse. Then do it again, better. Hold it and the live world runs backwards: the fireball shrinks into the car, the tower rebuilds out of its dust. Let go and time branches from that instant, with a gold echo of the future you just erased.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'hold . (period) = rewind (1× → 4×), release = resume · while held: mouse wheel = scrub 0.1 s (parks the tape) · right click = branch now · R = the oldest moment · Tab → Time → Rewind: buffer 5 / 10 / 20 s, world / only me, echo',
    pad: 'hold View + LB = rewind, release = resume · while held: right stick ← / → = scrub slower / forward · Y = the oldest moment',
    phone: 'hold the ⏪ chip in the top bar = rewind, release = resume · slide the finger left / right while holding = scrub speed',
  },
  actions: ['rewind.hold'],
  tryIt: 'teleport city; spawn fleet.tanker ahead 50; wait 1; x; wait 2; rewind 3',
  caption: { pc: 'Hold . to rewind · let go to branch', pad: 'Hold View + LB to rewind', phone: 'Hold ⏪ in the top bar' },
  icon: '⏪',
});

// ── god menu: Time → Rewind ──
const SECTION = 'Rewind';
const later = (fn: () => void) => setTimeout(fn, 60);
registerGodItem({
  id: 'rewind.back3', tab: 'time', section: SECTION, label: 'Rewind 3 seconds', icon: '⏪', feature: NAME, kind: 'button',
  onPress: () => later(() => {
    const r = sys?.command(['3']) ?? '';
    if (r.startsWith('error')) sys?.toast(r);
  }),
  command: 'rewind 3',
});
registerGodItem({
  id: 'rewind.length', tab: 'time', section: SECTION, label: 'Rewind buffer', icon: '📼', feature: NAME, kind: 'choice',
  options: [
    { value: '5', label: '5 s' },
    { value: '10', label: '10 s' },
    { value: '20', label: '20 s' },
  ],
  get: () => String(sys?.rw.settings.length ?? REWIND.length), set: (v) => sys?.setLength(Number(v)), command: 'rewind length 20',
});
registerGodItem({
  id: 'rewind.world', tab: 'time', section: SECTION, label: 'Rewind the world (off = only me)', icon: '🌍', feature: NAME, kind: 'toggle',
  get: () => sys?.rw.settings.world ?? true, set: (v) => sys?.setWorld(!!v), command: 'rewind world on',
});
registerGodItem({
  id: 'rewind.echo', tab: 'time', section: SECTION, label: 'Echo of the undone future', icon: '👻', feature: NAME, kind: 'toggle',
  get: () => sys?.rw.settings.echo ?? true, set: (v) => sys?.setEcho(!!v), command: 'rewind echo on',
});

registerAgentCommand(
  'rewind',
  (args) => sys?.command(args) ?? 'error: rewind is off (?no=rewind)',
  'rewind N (run the world N s back, then it branches) · rewind hold [speed S] (rewind until `rewind stop`) · rewind stop [nobranch] (release: branch here; nobranch = back to now) · ' +
    'rewind to N (scrub to N s back and hold) · rewind oldest · rewind length 5|10|20 · rewind world on|off (off = only you) · rewind echo on|off · rewind clear · `rewind` = status. ' +
    'While rewinding the game time stands still (`wait` waits real time only after the branch).',
  { feature: NAME },
);
registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));
