/**
 * G15 · Free camera & photo mode (T2). F2: the HUD folds away, time slows / freezes, fly a camera anywhere (real time,
 * exact lens 8–120°, dutch roll, depth of field, film looks, masks, screenshots); T: the drone orbits what you control
 * while you keep crashing; B: the bullet-time sweep around the nearest explosion. See docs/part4/G15.md.
 * Files: Photo.ts (controller, input, time, focus leash, sweep, screenshot), Grade.ts (the one grading / DOF pass),
 * View.ts + photo.css (DOM), Sweep.ts, sound.ts, commands.ts; cameras in src/camera/FreeCam.ts + DroneCam.ts.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { cmdDrone, cmdFreecam, cmdPhoto, cmdShot } from './commands';
import './config';
import { FILTERS } from './Grade';
import { Photo, type PhotoApi, type TrackAngle } from './Photo';

const NAME = 'photomode';

declare module '../../game/features' {
  interface FeatureMap {
    photomode: PhotoApi;
  }
}

let sys: Photo | null = null;

registerFeature({
  name: NAME,
  ids: ['G15'],
  // after the walker / missiles / heroes drove the camera, before the director's lateUpdate (order 100)
  slot: 'postCamera',
  order: 40,
  create: (ctx) => {
    sys = new Photo(ctx);
    ctx.features.photomode = sys;
    return sys;
  },
});

registerCodex({
  id: 'G15',
  title: 'Free camera & photo mode',
  pitch: 'Freeze the moment, fly through it, frame it, shoot it.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'F2 free cam (HUD off, time 10 %) · WASD fly, Q/E down/up, mouse look (click to lock), wheel speed, Shift ×5, Ctrl ×0.2 · Space pause time, − / = slower / faster · Z / V zoom (8–120°), Alt + mouse = dutch roll · F focus on the crosshair, hold right mouse + wheel = focus · H panel (filters, DOF, masks, grain) · Enter screenshot · B bullet-time sweep · T drone · L tracking shot: the camera rides beside / behind / in front of you / low while you walk or drive (wheel = distance, PgUp / PgDn = height) · left click = your last spawn at the crosshair · F2 back',
    pad: 'GOD → World → Camera → Free cam · left stick move, right stick look, RT / LT up / down, A fast · RB screenshot · LB + RB = last spawn at the crosshair · LB + D-pad ↑/↓ zoom, ←/→ focus · D-pad ← pause time · D-pad → drone · R3 exit · Camera → Tracking shot: you drive, the camera follows (R3 stops it)',
    phone: '☰ GOD → World → Camera → Free cam / Drone · left thumb moves, drag the right half to look, pinch = zoom, two-finger drag up / down = rise / fall · right column: 📸 shot · ⏯ time (long-press: speeds, sweep, 🎯 tracking shot: the stick then walks / drives you) · ⚙ panel · 🛸 drone · ✕ exit',
  },
  actions: ['photo.toggle'],
  tryIt: 'car; teleport highway; wait 2; blast huge ahead 300; wait 0.4; photo time 0; freecam at ahead 230 up 25 look ahead 300 up 20; photo filter tealorange; photo letterbox 2.39',
  caption: { pc: 'F2 free cam · B sweep · Enter 📸', pad: 'GOD → World → Camera → Free cam', phone: '☰ → World → Camera → Free cam' },
  icon: '📷',
});

// ── god menu: World → Camera ──
registerGodItem({
  id: 'photo.free', tab: 'world', section: 'Camera', label: 'Free cam (photo mode)', icon: '🎥', feature: NAME, kind: 'toggle',
  get: () => sys?.mode === 'free', set: (v) => sys?.setMode(v ? 'free' : 'off'), command: 'freecam on',
});
registerGodItem({
  id: 'photo.track', tab: 'world', section: 'Camera', label: 'Tracking shot (camera follows you)', icon: '🎯', feature: NAME, kind: 'choice',
  options: [
    { value: 'off', label: 'Off' }, { value: 'side', label: 'Side' }, { value: 'behind', label: 'Behind' },
    { value: 'front', label: 'Front' }, { value: 'low', label: 'Low angle' },
  ],
  get: () => sys?.trackAngle ?? 'off', set: (v) => sys?.trackUi(v as TrackAngle | 'off'), command: 'freecam track me side',
});
registerGodItem({
  id: 'photo.drone', tab: 'world', section: 'Camera', label: 'Drone (orbits you while you play)', icon: '🛸', feature: NAME, kind: 'toggle',
  get: () => sys?.mode === 'drone', set: (v) => sys?.setMode(v ? 'drone' : 'off'), command: 'drone on',
});
registerGodItem({
  id: 'photo.panel', tab: 'world', section: 'Camera', label: 'Photo: filters, lens, masks', icon: '📷', feature: NAME, kind: 'button',
  onPress: () => {
    if (!sys) return;
    if (sys.mode === 'off') sys.setMode('free');
    sys.view.panel(true);
  },
  command: 'photo panel',
});
registerGodItem({
  id: 'photo.filter', tab: 'world', section: 'Camera', label: 'Film look', icon: '🎞', feature: NAME, kind: 'choice',
  options: FILTERS.map((f) => ({ value: f.id, label: `${f.icon} ${f.label}` })),
  get: () => sys?.grade.params.filter ?? 'none', set: (v) => sys?.setFilter(String(v)), command: 'photo filter noir',
});
registerGodItem({
  id: 'photo.sweep', tab: 'world', section: 'Camera', label: 'Bullet-time sweep', icon: '⏱', feature: NAME, kind: 'button',
  onPress: () => sys?.sweep(), command: 'sweep',
});
registerGodItem({
  id: 'photo.shot', tab: 'world', section: 'Camera', label: 'Screenshot', icon: '📸', feature: NAME, kind: 'button',
  onPress: () => void sys?.shot(), command: 'shot',
});

// ── video maker ──
const off = 'error: photo mode is not running';
registerAgentCommand('freecam', (a) => (sys ? cmdFreecam(sys, a) : off),
  'freecam on|off · freecam at <X Y Z | X Z | ahead N | me | place> [up H] [look <…>] [fov F] [roll D] [snap] · freecam look <…> · freecam move <dx dy dz | forward N up N right N> over S · freecam track me [side|left|behind|front|low] [dist 6] [up 1.7] [smooth 0.3] [fov F] [over S] · freecam track off · freecam speed V — the photo free camera (HUD off, flies on real time)',
  { feature: NAME, aliases: ['fcam'] });
registerAgentCommand('photo', (a) => (sys ? cmdPhoto(sys, a) : off),
  'photo filter <none|warm|noir|tealorange|vintage|neon|toytown|thermal> · photo fov F · photo dof <focus m|auto|off> [f/N] · photo tilt on|off · photo letterbox 2.39|1.85|4:3|9:16|off · photo time 0..1 · photo exposure EV · photo vignette 0..1 · photo grain 0..1 · photo roll D · photo panel · photo reset · photo off',
  { feature: NAME });
registerAgentCommand('drone', (a) => (sys ? cmdDrone(sys, a) : off),
  'drone [on|off] [radius R] [height H] [spin W] — the drone orbits what you control (you keep playing)', { feature: NAME });
registerAgentCommand('sweep', () => sys?.sweep() ?? off, 'sweep — bullet-time sweep: time freezes, the camera flies 360° around the nearest explosion in 4 s, then 10 % and back', { feature: NAME, aliases: ['bulletsweep'] });
registerAgentCommand('shot', (a) => (sys ? cmdShot(sys, a) : off), 'shot [2x] [nosave] — screenshot (PNG, cropped to the photo mask; downloads it, phones share it)', { feature: NAME, aliases: ['screenshot'] });
registerAgentState(NAME, () => sys?.json() ?? null);
