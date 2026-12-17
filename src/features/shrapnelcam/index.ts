/**
 * T2-N12 · Shrapnel cam (T2): ride the debris. After a big blast a 🎥 RIDE prompt flashes (the director's offer
 * button: O / pad DIRECTOR / a tap) and `0` rides the most spectacular piece in flight, in slow motion, to its impact;
 * brackets on the other pieces = hop, a set-off blast nearby = chain, a postcard at the end. Shift+0 = bolted on.
 * Camera code: src/camera/shrapnel (Ride, Candidates, Brackets, Postcard, Sound).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { ACTION, ShrapnelCam, type ShrapnelApi } from './ShrapnelCam';

const NAME = 'shrapnelcam';

declare module '../../game/features' {
  interface FeatureMap {
    shrapnelcam: ShrapnelApi;
  }
}

let sys: ShrapnelCam | null = null;
// order 90: before the director (100), whose update composes the rig's override in lateUpdate()
registerFeature({ name: NAME, ids: ['T2-N12'], slot: 'postCamera', order: 90, create: (ctx) => (sys = new ShrapnelCam(ctx)) });

const TRY = 'teleport city; spawn crate.tnt x8 ahead 40; spawn car x4 ahead 45; wait 1.5; explode; wait 0.1; shrapnel ride best';

registerCodex({
  id: 'T2-N12',
  title: 'Shrapnel cam',
  pitch: 'Ride the debris. Car doors, tyres, engines, people.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: '0 = ride the best flying piece of the last big blast (or O while 🎥 RIDE flashes) · riding: click / J / 0 = hop to the bracket nearest the centre · mouse = look · wheel = distance · Shift+0 = bolted on (GoPro) · Esc / R / driving = end',
    pad: 'DIRECTOR (View + D-pad →) while 🎥 RIDE flashes · riding: RB / RT = hop · right stick = look · Y = bolted on · B = end',
    phone: 'Tap 🎥 RIDE after a big blast · tap a bracket = hop · drag = look · 🔩 = bolted on · ✕ = end',
  },
  actions: [ACTION],
  tryIt: TRY,
  caption: { pc: 'Blow something up, then press 0', pad: 'DIRECTOR when 🎥 RIDE flashes', phone: 'Tap 🎥 RIDE after a blast' },
  icon: '🎥',
});

registerGodItem({
  id: 'shrapnel.ride', tab: 'world', section: 'Camera', label: 'Shrapnel cam: ride the fastest thing in view', icon: '🎥', feature: NAME, kind: 'button',
  onPress: () => {
    const r = sys?.ride('best') ?? 'error: shrapnel cam is off';
    if (r.startsWith('error')) sys?.toast(r.slice(7));
  },
  command: 'shrapnel ride best',
});
registerGodItem({
  id: 'shrapnel.auto', tab: 'world', section: 'Camera', label: 'Shrapnel cam: auto-ride big blasts', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => !!sys?.auto, set: (v) => sys?.setAuto(!!v), command: 'shrapnel auto on',
});
registerGodItem({
  id: 'shrapnel.bolted', tab: 'world', section: 'Camera', label: 'Shrapnel cam: bolted on (GoPro)', icon: '🔩', feature: NAME, kind: 'toggle',
  get: () => !!sys?.boltedOn, set: (v) => sys?.setBolted(!!v), command: 'shrapnel bolted on',
});
registerGodItem({
  id: 'shrapnel.slowmo', tab: 'world', section: 'Camera', label: 'Shrapnel cam: slow motion', icon: '🐢', feature: NAME, kind: 'choice',
  options: [{ value: '0.15', label: 'Crawl' }, { value: '0.3', label: 'Slow' }, { value: '0.5', label: 'Half' }, { value: '1', label: 'Real time' }],
  get: () => String(sys?.level ?? 0.3), set: (v) => sys?.setLevel(parseFloat(String(v))), command: 'shrapnel slowmo 0.3',
});

registerAgentCommand(
  'shrapnel',
  (args) => sys?.cmd(args) ?? 'error: shrapnel cam is off',
  'shrapnel ride [best|fastest|biggest|person|wheel|<kind>] (ride a flying piece of the last big blast, else the fastest thing in view) · shrapnel hop [aim|nearest|fastest] · shrapnel end · shrapnel bolted on|off · shrapnel auto on|off · shrapnel slowmo <0.05..1> · shrapnel last (the postcard as JSON) — T2-N12 shrapnel cam',
  { feature: NAME, aliases: ['shrapnelcam', 'ridecam'] },
);
registerAgentState(NAME, () => sys?.json() ?? null);
