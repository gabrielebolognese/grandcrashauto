/**
 * F08 · Slow-mo button (T2): bullet time anywhere (K / ⏱ chip / pad SLOWMO), freeze (Shift+K), auto slow-mo for huge
 * moments, after-image ghosts, a bullet-time grade and lens. See docs/part4/F08.md and SlowMo.ts.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { SLOWMO } from './config';
import { SlowMo, type SlowMoApi } from './SlowMo';

const NAME = 'slowmo';

declare module '../../game/features' {
  interface FeatureMap {
    slowmo: SlowMoApi;
  }
}

let sys: SlowMo | null = null;
registerFeature({ name: NAME, ids: ['F08'], slot: 'postCamera', create: (ctx) => (sys = new SlowMo(ctx)) });

registerCodex({
  id: 'F08',
  title: 'Slow-mo',
  pitch: 'Bullet time anywhere, with full camera control.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'K bullet time (10 %) · Shift+K freeze ⇄ crawl · Alt + mouse wheel sets the speed 0–50 % while it runs · drag to swing the camera round the moment',
    pad: 'SLOWMO (View + D-pad ←): tap = on/off · with LT held = freeze ⇄ crawl · hold ½ s = speed sheet (D-pad ↑/↓ or the stick scrub the speed live, A keep, B cancel) · rumble + heartbeat in your hands',
    phone: '⏱ chip in the top bar: tap = on/off, long-press = speed sheet (freeze, 5 %, 10 %, 25 %, 50 %, auto slow-mo)',
  },
  actions: ['slowmo.toggle'],
  tryIt: 'fly jumbo target wizard in 8; wait 7.5; bullettime on 0.1',
  caption: { pc: 'Press K for bullet time · Shift+K freezes', pad: 'View + D-pad ← = bullet time', phone: 'Tap ⏱ in the top bar' },
  icon: '⏱',
});

registerGodItem({
  id: 'slowmo.on', tab: 'time', section: 'Slow motion', label: 'Bullet time', icon: '⏱', feature: NAME, kind: 'toggle',
  get: () => !!sys?.on, set: (v) => (v ? sys?.start() : sys?.stop()), command: 'bullettime on',
});
registerGodItem({
  id: 'slowmo.speed', tab: 'time', section: 'Slow motion', label: 'Bullet-time speed', icon: '🐢', feature: NAME, kind: 'slider',
  min: 0, max: SLOWMO.maxScale, step: 0.01, get: () => (sys ? (sys.frozen ? 0 : sys.target) : SLOWMO.scale), set: (v) => sys?.setSpeed(Number(v)),
  command: 'bullettime on 0.1',
});
registerGodItem({
  id: 'slowmo.freeze', tab: 'time', section: 'Slow motion', label: 'Freeze time', icon: '🧊', feature: NAME, kind: 'button',
  onPress: () => sys?.toggleFreeze(), command: 'bullettime freeze',
});
registerGodItem({
  id: 'slowmo.auto', tab: 'time', section: 'Slow motion', label: 'Automatic slow-mo (off = never on its own)', icon: '🎞', feature: NAME, kind: 'toggle',
  get: () => !!sys?.auto, set: (v) => sys?.setAuto(!!v), command: 'autoslowmo on',
});

registerAgentCommand(
  'bullettime',
  (args) => sys?.cmdBulletTime(args) ?? 'error: slow-mo is not running',
  'bullettime on|off [scale 0..0.5] · bullettime <scale> · bullettime freeze [seconds] — bullet time: the camera keeps full speed; `wait` counts game time (it stops during a freeze)',
  { feature: NAME },
);
registerAgentCommand('autoslowmo', (args) => sys?.cmdAuto(args) ?? 'error: slow-mo is not running', 'autoslowmo on|off — off = the game never slows down on its own (blasts, crashes, waves, dams, replays…); slowmo / bullettime / timescale still work', {
  feature: NAME,
});
registerAgentState(NAME, () => sys?.json() ?? null);
registerBookmarkPart(NAME, () => sys?.bookmark() ?? '');
