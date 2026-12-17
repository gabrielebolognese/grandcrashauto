/**
 * T2-N11 · Tilt: put the world on a hinge. Gravity swings away from straight down (a critically damped spring on a
 * tilt vector), every dynamic Rapier body follows through `CONFIG.physics.gravityDir` (T2 hook in core Physics.step),
 * the world wakes (sleepers, parked cars, lamps, traffic), people ragdoll (T2 hook in C03's step), towers on the low
 * side go over, upside down hangs everything at the sky ceiling, and the camera's horizon rolls with gravity
 * (CameraRig.setTilt). Files: Tilt.ts (system + input), Zones.ts (tilt zones), Sound.ts, Trackball.ts (touch pad),
 * orientation.ts (phone tilt), config.ts (`CONFIG.features.tilt` = TL). 0 draw calls (DOM + fx pools only).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { TL } from './config';
import { Tilt, type TiltApi } from './Tilt';

const NAME = 'tilt';

declare module '../../game/features' {
  interface FeatureMap {
    tilt: TiltApi;
  }
}

let sys: Tilt | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N11'],
  slot: 'preVehicle',
  create: (ctx: GameContext) => {
    sys = new Tilt(ctx);
    ctx.features.tilt = sys;
    return sys;
  },
});

// ─────────────────────────────── god menu: World → Tilt ───────────────────────────────
const SEC = 'Tilt';
/** A menu card arms Tilt: the pad chord follows it, touch screens get the trackball. */
function arm(s: Tilt): void {
  if (s.ctx.quality.isMobile || matchMedia?.('(pointer: coarse)').matches) s.trackball(true);
}
function card(fn: (s: Tilt) => string): () => void {
  return () => {
    const s = sys;
    if (!s) return;
    arm(s);
    s.toast(fn(s));
  };
}
registerGodItem({ id: 'tilt.tip', tab: 'world', section: SEC, label: 'Tip 35°', icon: '↘', feature: NAME, kind: 'button', onPress: card((s) => s.set(35, s.cameraHeading())), command: 'tilt 35 forward' });
registerGodItem({ id: 'tilt.side', tab: 'world', section: SEC, label: 'Sideways 90°', icon: '⟂', feature: NAME, kind: 'button', onPress: card((s) => s.set(90, s.cameraHeading(true))), command: 'tilt 90 right' });
registerGodItem({ id: 'tilt.flip', tab: 'world', section: SEC, label: 'Upside down', icon: '⤒', feature: NAME, kind: 'button', onPress: card((s) => s.set(180, s.cameraHeading())), command: 'tilt 180' });
registerGodItem({ id: 'tilt.globe', tab: 'world', section: SEC, label: 'Snow globe', icon: '🌐', feature: NAME, kind: 'button', onPress: card((s) => s.snowGlobe()), command: 'tilt shake' });
registerGodItem({ id: 'tilt.level', tab: 'world', section: SEC, label: 'Level', icon: '⚖', feature: NAME, kind: 'button', onPress: card((s) => s.level()), command: 'tilt level' });
registerGodItem({
  id: 'tilt.phone', tab: 'world', section: SEC, label: 'Tilt with my phone', icon: '📱', feature: NAME, kind: 'toggle',
  get: () => !!sys?.phoneOn,
  set: (v) => {
    const s = sys;
    if (!s) return;
    // the permission prompt needs this tap's user gesture: ask right here, not on a timer
    void s.phone(!!v).then((r) => s.toast(r));
  },
  command: 'tilt phone on',
});
registerGodItem({ id: 'tilt.ball', tab: 'world', section: SEC, label: 'Trackball', icon: '🎛', feature: NAME, kind: 'toggle', get: () => !!sys?.trackballOn, set: (v) => sys?.trackball(!!v), command: 'tilt ball on' });
registerGodItem({ id: 'tilt.horizon', tab: 'world', section: SEC, label: 'Horizon follows gravity', icon: '🎥', feature: NAME, kind: 'toggle', get: () => TL.horizon, set: (v) => sys && (sys.horizon = !!v), command: 'tilt horizon off' });
registerGodItem({
  id: 'tilt.zone', tab: 'world', section: SEC, label: 'Tilt zone ahead', icon: '🌀', feature: NAME, kind: 'button',
  onPress: card((s) => zoneAhead(s, 90, TL.zoneR, TL.zoneAngle, NaN)),
  command: 'tilt zone ahead 90',
});
registerGodItem({ id: 'tilt.zonesClear', tab: 'world', section: SEC, label: 'Clear tilt zones', icon: '✖', feature: NAME, kind: 'button', onPress: card((s) => s.clearZones()), command: 'tilt zones clear' });

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N11',
  title: 'Tilt',
  pitch: 'Tip the world. Watch the city slide.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'hold 6 + move the mouse (or WASD / arrows) to tilt: push forward = the world falls away from you · release = the tilt stays · tap 6 = LEVEL · Shift+6 = snow globe · mouse wheel while 6 is held = 0° / 15° / 35° / 60° / 90° / 180° · the ⊾ chip in the top bar = level',
    pad: 'View + RB (POWER) when Tilt was the last god power: hold + LEFT stick = tilt, release keeps it, double-tap = level, View + RB + LT = snow globe',
    phone: '☰ GOD → World → Tilt: ↘ Tip 35°, ⟂ Sideways 90°, ⤒ Upside down, 🌐 Snow globe, ⚖ Level, 📱 Tilt with my phone · the trackball (drag = tilt, double-tap = level) · ⚖ LEVEL while tilted · on the map: 🌀 Tilt zone here',
  },
  actions: ['god.power'],
  tryIt: 'teleport city; wait 1; tilt 35 forward; wait 5; tilt 180; wait 4; tilt level',
  caption: { pc: 'Hold 6, push the mouse forward, let go', pad: 'View + RB, push the left stick', phone: '☰ → World → Tilt → ↘ Tip 35°' },
  icon: '⊾',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

registerBookmarkPart(NAME, () => {
  const s = sys;
  if (!s) return '';
  const lines: string[] = [];
  const a = Math.round(s.targetAngle);
  if (a > 0) lines.push(`tilt ${a} heading ${Math.round(s.targetHeading)}`);
  for (const z of s.zones) lines.push(`tilt zone at ${z.ax} ${z.az} r ${z.r} angle ${z.angle} heading ${z.heading}`);
  if (!TL.horizon) lines.push('tilt horizon off');
  return lines.join('\n');
});

// ─────────────────────────────── map: 🌀 Tilt zone here ───────────────────────────────
registerMapAction({
  id: 'tilt.here',
  label: '🌀 Tilt zone here',
  icon: '🌀',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 36,
  toast: 'all',
  aliases: ['tilt', 'tiltzone'],
  doc: 'a tilt zone (120 m, gravity 90° sideways toward your camera heading) on the spot: everything loose inside falls along the ground',
  run: (t: MapTarget) => {
    const s = sys;
    if (!s) return 'error: the tilt feature is off';
    return s.zone(t.ax, t.az, TL.zoneR, TL.zoneAngle, NaN);
  },
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'tilt <angle> [heading <deg> | toward <place> | forward | back | left | right] [seconds S] (0 = level, 180 = upside down; ' +
  'heading = compass, 0 north) · tilt level [seconds] · tilt shake [seconds] (snow globe) · tilt zone here | ahead N | at <ax> <az> ' +
  '[r R] [angle A] [heading H] · tilt zones clear · tilt horizon on|off · tilt phone on|off · tilt ball on|off · tilt (state)';

registerAgentCommand('tilt', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['tip'] });

interface Mods {
  heading: number;
  seconds: number;
  r: number;
  angle: number;
  words: string[];
}

function mods(s: Tilt, ctx: GameContext, w: string[]): Mods | string {
  const m: Mods = { heading: NaN, seconds: NaN, r: NaN, angle: NaN, words: [] };
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    const nx = Number(w[i + 1]);
    if ((x === 'heading' || x === 'dir' || x === 'h') && Number.isFinite(nx)) (m.heading = nx), i++;
    else if ((x === 'seconds' || x === 's' || x === 'over' || x === 'in') && Number.isFinite(nx)) (m.seconds = nx), i++;
    else if ((x === 'r' || x === 'radius') && Number.isFinite(nx)) (m.r = nx), i++;
    else if (x === 'angle' && Number.isFinite(nx)) (m.angle = nx), i++;
    else if (x === 'forward' || x === 'ahead' || x === 'away') m.heading = s.cameraHeading();
    else if (x === 'back' || x === 'toward-me' || x === 'backward') m.heading = s.cameraHeading() + 180;
    else if (x === 'right') m.heading = s.cameraHeading(true);
    else if (x === 'left') m.heading = s.cameraHeading(true) + 180;
    else if (x === 'north' || x === 'n') m.heading = 0;
    else if (x === 'east' || x === 'e') m.heading = 90;
    else if (x === 'south') m.heading = 180;
    else if (x === 'west' || x === 'w') m.heading = 270;
    else if (x === 'toward' || x === 'towards' || x === 'to') {
      const rest = w.slice(i + 1).filter((y) => !['seconds', 's', 'over', 'in'].includes(y) && !Number.isFinite(Number(y)));
      const t = ctx.commands.findTarget(rest);
      if (!t) return `error: no place "${rest.join(' ')}"`;
      const me = s.me(new THREE.Vector3());
      const o = ctx.origin.offset;
      const dx = t.x - (me.x + o.x), dz = t.z - (me.z + o.z);
      m.heading = (Math.atan2(dx, -dz) * 180) / Math.PI;
      // keep a trailing "seconds N"
      const si = w.indexOf('seconds', i + 1);
      if (si > 0 && Number.isFinite(Number(w[si + 1]))) m.seconds = Number(w[si + 1]);
      break;
    } else m.words.push(x);
  }
  return m;
}

function zoneAhead(s: Tilt, n: number, r: number, angle: number, heading: number): string {
  const ctx = s.ctx;
  const me = s.me(new THREE.Vector3());
  const h = (s.cameraHeading() * Math.PI) / 180;
  const o = ctx.origin.offset;
  return s.zone(me.x + o.x + Math.sin(h) * n, me.z + o.z - Math.cos(h) * n, r, angle, heading);
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the tilt feature is off';
  const verb = w[0] ?? '';
  const mm = mods(s, ctx, w.slice(1));
  if (typeof mm === 'string') return mm;
  const m = mm;
  const num = Number(verb);
  if (verb !== '' && Number.isFinite(num)) {
    const h = Number.isFinite(m.heading) ? m.heading : s.targetAngle > 1 ? s.targetHeading : s.cameraHeading();
    return s.set(num, h, { seconds: Number.isFinite(m.seconds) ? m.seconds : undefined });
  }
  switch (verb) {
    case '':
    case 'status':
    case 'state':
      return JSON.stringify(s.json());
    case 'level':
    case 'flat':
    case 'off':
    case '0': {
      const sec = Number(m.words[0]);
      return s.level(Number.isFinite(m.seconds) ? m.seconds : Number.isFinite(sec) && sec > 0 ? sec : undefined);
    }
    case 'shake':
    case 'globe':
    case 'snowglobe': {
      const sec = Number(m.words[0]);
      return s.snowGlobe(Number.isFinite(m.seconds) ? m.seconds : Number.isFinite(sec) && sec > 0 ? sec : undefined);
    }
    case 'upside':
    case 'flip':
      return s.set(180, Number.isFinite(m.heading) ? m.heading : s.cameraHeading(), { seconds: Number.isFinite(m.seconds) ? m.seconds : undefined });
    case 'zone': {
      const where = m.words[0] ?? 'ahead';
      const r = Number.isFinite(m.r) ? m.r : TL.zoneR;
      const a = Number.isFinite(m.angle) ? m.angle : TL.zoneAngle;
      if (where === 'here' || where === 'me') {
        const me = s.me(new THREE.Vector3());
        const o = ctx.origin.offset;
        return s.zone(me.x + o.x, me.z + o.z, r, a, m.heading);
      }
      if (where === 'ahead') return zoneAhead(s, Number(m.words[1]) || 90, r, a, m.heading);
      if (where === 'at') {
        const ax = Number(m.words[1]), az = Number(m.words[2]);
        if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: tilt zone at <ax> <az> [r R] [angle A] [heading H]';
        return s.zone(ax, az, r, a, m.heading);
      }
      if (where === 'clear' || where === 'off') return s.clearZones();
      return `error: ${DOC}`;
    }
    case 'zones':
      return m.words[0] === 'clear' || m.words[0] === 'off' ? s.clearZones() : JSON.stringify(s.zones);
    case 'horizon':
      s.horizon = m.words[0] !== 'off';
      return s.horizon ? '🎥 the horizon follows gravity' : '🎥 the camera stays level: the world slides by itself';
    case 'phone':
      if (m.words[0] === 'off') {
        void s.phone(false);
        return '📱 phone tilt off';
      }
      void s.phone(true).then((r) => s.toast(r));
      return '📱 asking for the tilt sensor…';
    case 'ball':
    case 'trackball':
      s.trackball(m.words[0] !== 'off');
      return s.trackballOn ? '🎛 trackball on (drag = tilt, double-tap = level)' : 'trackball off';
    default:
      return `error: ${DOC}`;
  }
}
