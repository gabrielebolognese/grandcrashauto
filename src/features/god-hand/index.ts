/**
 * T2-N04 · Hand of God (T2): a 120 m hand of light reaches down from the clouds; you ARE the hand. Grab a bus off the
 * highway or a jet out of the sky and throw it, flick cars like marbles, slap, press towers down, clap shockwaves.
 * Files: GodHand.ts (system: input, moves, grip / throw, the Playable), Hand.ts (kinematic body + 16 colliders),
 * HandMesh.ts (1 instanced draw for both hands + god ray + ground marker), Poses.ts (pose tables + skeleton),
 * Cam.ts (god camera high / low / orbit), Sound.ts, config.ts (CONFIG.features.godhand).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable } from '../../game/registry';
import { HAND_CAMS, type HandCamMode } from './Cam';
import { GH } from './config';
import { GodHand, type GodHandApi } from './GodHand';

const NAME = 'godhand';

declare module '../../game/contracts' {
  interface PlayerModes {
    godhand: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    godhand: GodHandApi;
  }
}

let sys: GodHand | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N04'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => {
    sys = new GodHand(ctx);
    ctx.features.godhand = sys;
    return sys;
  },
});

// the god camera: after the rig (it yields while the hand is on), before the director composes on top
registerFeature({
  name: 'godhandcam',
  slot: 'postCamera',
  order: -3,
  create: (ctx: GameContext) => ({
    name: 'godhandcam',
    init() {},
    update() {
      sys?.camera(ctx.engine.realDt);
    },
  }),
});

registerPlayable({
  id: 'god.hand',
  name: 'Hand of God',
  icon: '✋',
  group: 'Other',
  mode: 'godhand',
  feature: NAME,
  get: () => {
    if (!sys) throw new Error('the godhand feature is off');
    return sys.playable;
  },
});

registerGodItem({
  id: 'godhand.on',
  tab: 'world',
  section: 'God powers',
  label: 'Hand of God (F3)',
  icon: '✋',
  feature: NAME,
  kind: 'toggle',
  get: () => !!sys?.active,
  set: (v) => {
    if (!sys || v === sys.active) return;
    sys.toggle();
  },
  command: 'hand on',
});

registerGodItem({
  id: 'godhand.size',
  tab: 'world',
  section: 'God powers',
  label: 'Hand size (m)',
  icon: '📏',
  feature: NAME,
  kind: 'slider',
  min: 30,
  max: 400,
  step: 10,
  get: () => GH.size,
  set: (v) => {
    sys?.setSize(Number(v));
  },
  command: 'hand size 120',
});

registerCodex({
  id: 'T2-N04',
  title: 'Hand of God',
  pitch: 'Reach down. Pick it up. Put it somewhere worse.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'F3 (or Tab → Become → Hand of God) · the mouse moves the hand over anything · wheel = higher / lower · hold left = GRAB, let go = THROW with your swing (over a tower: the fist closes on its top and TWISTS IT OFF) · right click = FLICK · Q slap · hold E = PRESS (hold on a tower and it telescopes down) · Space CLAP (cars between the palms come out as crushed balls) · Shift = twice the size · G size steps · WASD pan · middle drag turn · V / B turn 45° · C camera high / low / orbit · X punch · F3 / R leave',
    pad: 'View → Become → Hand of God · right stick moves the hand · left stick pans · RT / LT raise / lower · hold RB = grab, let go = throw (swing the right stick) · LB flick · X slap · hold Y press · A clap · D-pad ↑ size · D-pad ← / → turn · R3 camera · B leave',
    phone: '☰ GOD → Become → Hand of God · one finger drags the hand (it hovers just above your finger) · two fingers pan, pinch = height · ✊ GRAB (hold, swipe + let go = throw) · 👆 FLICK · ✋ SLAP · ⬇ PRESS (hold) · 👏 CLAP · ✕ LEAVE',
  },
  actions: ['godhand.toggle', 'godhand.grab', 'godhand.flick', 'godhand.slap', 'godhand.press', 'godhand.clap', 'godhand.size', 'godhand.leave'],
  tryIt: 'teleport city; wait 1; hand on; wait 2; hand grab bus',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

const doc =
  'hand on|off · hand size N · hand at <ax> <az> [reach N] · hand reach N · hand grab [nearest|bus|car|truck|plane|people|crown] · ' +
  'hand throw <ax> <az>|<place> [speed kmh] · hand drop · hand flick [north|south|east|west|forward|back|left|right|at X Z] · ' +
  'hand slap · hand press [seconds] · hand clap · hand punch · hand cam high|low|orbit';

registerAgentCommand('hand', (w, _raw, ctx) => handCommand(w, ctx), doc, { feature: NAME, aliases: ['godhand'] });

function num(s: string | undefined): number {
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

function handCommand(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the godhand feature is off';
  const verb = w[0] ?? '';
  const need = () => (s.active ? null : 'error: the hand is not here: `hand on` first');
  switch (verb) {
    case '':
    case 'status':
      return JSON.stringify(s.json());
    case 'on':
      return s.active ? 'the hand is already here' : s.toggle();
    case 'off':
    case 'leave':
      return s.active ? s.leave() : 'the hand is not here';
    case 'toggle':
      return s.toggle();
    case 'size': {
      const v = num(w[1]);
      if (!Number.isFinite(v)) return `size ${Math.round(s.size)} m`;
      return s.setSize(v);
    }
    case 'reach':
    case 'height': {
      const v = num(w[1]);
      if (!Number.isFinite(v)) return `reach ${Math.round(s.reach)} m`;
      s.reach = THREE.MathUtils.clamp(v, GH.reachMin, GH.reachMax);
      return `reach ${Math.round(s.reach)} m`;
    }
    case 'at': {
      const e = need();
      if (e) return e;
      const x = num(w[1]);
      const z = num(w[2]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: hand at <ax> <az> [reach N]';
      const ri = w.indexOf('reach');
      const r = ri >= 0 ? num(w[ri + 1]) : NaN;
      return s.moveTo(x - ctx.origin.offset.x, z - ctx.origin.offset.z, Number.isFinite(r) ? r : undefined);
    }
    case 'grab':
      return need() ?? s.grab(w[1] ?? '');
    case 'drop':
    case 'release':
      return need() ?? s.release();
    case 'throw': {
      const e = need();
      if (e) return e;
      const si = w.indexOf('speed');
      const kmh = si >= 0 ? num(w[si + 1]) : NaN;
      const words = si >= 0 ? w.slice(1, si) : w.slice(1);
      if (!words.length) return s.release();
      let ax = num(words[0]);
      let az = num(words[1]);
      let name = `${ax} ${az}`;
      if (!Number.isFinite(ax) || !Number.isFinite(az)) {
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: no place "${words.join(' ')}"`;
        ax = t.x;
        az = t.z;
        name = t.name;
      }
      const ay = ctx.commands.aimAt(ax, az);
      return s.throwAt(ax - ctx.origin.offset.x, ay, az - ctx.origin.offset.z, Number.isFinite(kmh) ? kmh / 3.6 : 0, name);
    }
    case 'flick': {
      const e = need();
      if (e) return e;
      const d = new THREE.Vector3();
      const a = w[1] ?? '';
      if (a === 'at') {
        const x = num(w[2]) - ctx.origin.offset.x;
        const z = num(w[3]) - ctx.origin.offset.z;
        if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: hand flick at X Z';
        d.set(x, 0, z).sub(s.palm).setY(0);
      } else if (a === 'north') d.set(0, 0, -1);
      else if (a === 'south') d.set(0, 0, 1);
      else if (a === 'east') d.set(1, 0, 0);
      else if (a === 'west') d.set(-1, 0, 0);
      else if (a) {
        const y = s.cam.yaw;
        const fx = Math.sin(y);
        const fz = Math.cos(y);
        if (a === 'forward') d.set(fx, 0, fz);
        else if (a === 'back') d.set(-fx, 0, -fz);
        else if (a === 'right') d.set(-fz, 0, fx);
        else if (a === 'left') d.set(fz, 0, -fx);
        else return 'error: hand flick [north|south|east|west|forward|back|left|right|at X Z]';
      }
      return s.flick(a ? d : undefined);
    }
    case 'slap':
      return need() ?? s.slap();
    case 'press': {
      const e = need();
      if (e) return e;
      const v = num(w[1]);
      if (w[1] === 'off') return s.press(false);
      return s.pressFor(Number.isFinite(v) ? v : 2);
    }
    case 'clap':
      return need() ?? s.clap();
    case 'punch':
      return need() ?? s.punch();
    case 'cam':
    case 'camera': {
      const m = (w[1] ?? '') as HandCamMode;
      if (!HAND_CAMS.includes(m)) return `error: hand cam ${HAND_CAMS.join('|')}`;
      s.cam.set(m);
      return `🎥 hand cam ${m}`;
    }
    default:
      return `error: ${doc}`;
  }
}
