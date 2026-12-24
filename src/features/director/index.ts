/**
 * F03 · Director camera (T2): an invisible film crew. Big moments near you (blasts, plane crashes, mega jumps, meteors,
 * anything another feature announces with `bigMoment` or `ctx.director.request`) get filmed: anticipation or a low
 * track, the impact in slow motion, one cut to an orbit or a wide, then your camera back. O / pad DIRECTOR / the 🎬 chip.
 * Camera code: src/camera/director (Director.ts, Shots.ts); rig override: CameraRig.setOverride / lateUpdate.
 */
import type { DirectorApi } from '../../camera/director/Director';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { DirectorFeature } from './DirectorFeature';

const NAME = 'director';

declare module '../../game/features' {
  interface FeatureMap {
    director: DirectorApi;
  }
}

let sys: DirectorFeature | null = null;
// order 100: last in postCamera, after anything else that drives the camera
registerFeature({ name: NAME, ids: ['F03'], slot: 'postCamera', order: 100, create: (ctx) => (sys = new DirectorFeature(ctx)) });

registerCodex({
  id: 'F03',
  title: 'Director camera',
  pitch: 'An invisible film crew that never misses the big moment.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'O: director off → on → on + second angle · C or any camera drag hands the camera back at once · it takes over for big moments near you (mega jumps, blasts, plane crashes, meteors, falling giants: TIMBER → looking up → drop zone → crane up) · O while 👁 WATCH IT is up films that instead',
    pad: 'DIRECTOR (View + D-pad →): off → on → on + second angle · CAM hands the camera back',
    phone: '🎬 chip in the top bar: tap = on/off, long-press = settings (how often, impact slow-mo, second angle) · a one-finger drag on the screen hands the camera back',
  },
  actions: ['director.toggle'],
  tryIt: 'director on; car; teleport jump roll; turbo 3; gas 5',
  caption: { pc: 'O cycles the director · C takes the camera back', pad: 'View + D-pad → cycles the director', phone: 'Tap 🎬 in the top bar' },
  icon: '🎬',
});

registerGodItem({
  id: 'director.on', tab: 'world', section: 'Camera', label: 'Director camera', icon: '🎬', feature: NAME, kind: 'toggle',
  get: () => !!sys?.on, set: (v) => sys?.setMode(v ? 'on' : 'off', true), command: 'director on',
});
registerGodItem({
  id: 'director.freq', tab: 'world', section: 'Camera', label: 'Director: how often', icon: '🎞', feature: NAME, kind: 'choice',
  options: [{ value: 'low', label: 'Rarely' }, { value: 'normal', label: 'Normal' }, { value: 'high', label: 'Often' }],
  get: () => sys?.freq ?? 'normal', set: (v) => sys?.setFreq(v === 'low' || v === 'high' ? v : 'normal'), command: 'director freq normal',
});
registerGodItem({
  id: 'director.slowmo', tab: 'world', section: 'Camera', label: 'Director: impact slow-mo', icon: '🐢', feature: NAME, kind: 'toggle',
  get: () => sys?.slowmo ?? true, set: (v) => sys?.setSlowmo(!!v), command: 'director slowmo on',
});
registerGodItem({
  id: 'director.replay', tab: 'world', section: 'Camera', label: 'Director: second angle after each shot', icon: '🔁', feature: NAME, kind: 'toggle',
  get: () => sys?.mode === 'auto', set: (v) => sys?.setMode(v ? 'auto' : 'on', true), command: 'director auto',
});
registerGodItem({
  id: 'director.film', tab: 'world', section: 'Camera', label: 'Film this now', icon: '🎥', feature: NAME, kind: 'button',
  onPress: () => sys?.filmNow(),
  command: 'cam director',
});

registerAgentCommand(
  NAME,
  (args) => sys?.cmd(args) ?? 'error: the director is not running',
  'director on|off|auto · director freq low|normal|high · director slowmo on|off · director shot <anticipation|track|orbit|flyby|wide|top|witness> [at <where>] [for S] · director watch <where> [for S] · director giant [id] (film a falling giant: timber → looking up → drop zone → crane up) · director cancel — the director camera (F03): big moments get filmed (anticipation / low track → impact slow-mo → orbit or wide → home); "director off" = fully manual cameras',
  { feature: NAME },
);
registerAgentCommand(
  'cam',
  (args) => sys?.cmdCam(args) ?? 'error: the director is not running',
  'cam [next|chase|hood|orbit|cockpit|wing] · cam director [kind] [at <where>] [for S] = a director shot on the best subject now · cam frame [jets|planes|formation|n] [side|chase|below|front|above|zoom] [fill 0.5] = ride with a group of aircraft at that share of the frame (cam frame off)',
  { feature: NAME, aliases: ['camera'], override: true },
);
registerAgentState(NAME, () => sys?.json() ?? null);
registerBookmarkPart(NAME, () => sys?.bookmark() ?? '');
