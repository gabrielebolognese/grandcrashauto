/**
 * C07 · Skydive, parachute, wingsuit (owner T8). Feature 'skydive' (slot postCamera: after the walker, which runs the
 * fall through `walker.fallHook` = SkydiveSystem). Jump out of anything: the door of a flying airliner / jumbo (F at
 * the door, passengers follow in a ring), Become → On foot in the air, `jump agl 3000 [at <place>]`, off any roof or
 * cliff (a base jump). Freefall → Space wingsuit → Space / G chute → flare (S) and stand it up; or don't: splat.
 * F any time = a plane again right here. Commands, HUD slots, Codex and gca.json().features.skydive live here.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { Walker } from '../../walk/Walker';
import { SKY } from './config';
import { SkydiveSystem } from './Skydive';
import './types';

const NAME = 'skydive';
let sys: SkydiveSystem | null = null;

const MODES = ['foot', 'plane'] as const;

registerFeature({
  name: NAME,
  ids: ['C07'],
  slot: 'postCamera',
  create: (ctx) => {
    const s = (sys = new SkydiveSystem(ctx));
    const inp = ctx.input;
    const falling = () => s.phase === 'freefall' || s.phase === 'wingsuit';
    inp.registerAction('skydive.chute', { label: 'Skydive: pull the chute (Space in the wingsuit)', keys: ['KeyG'], modes: ['foot'], when: falling });
    inp.registerAction('skydive.cut', { label: 'Skydive: cut away the canopy (also X)', pad: ['SPECIAL1'], modes: ['foot'], when: () => s.phase === 'canopy' });
    const ui = ctx.ui;
    const sky = () => s.phase !== 'off';
    ui.addButton({ id: 'skydive.wingsuit', slot: 'r1', label: 'WINGSUIT', icon: '🦅', modes: MODES, touchOnly: true, priority: 5, visible: () => s.phase === 'freefall', onPress: () => s.primary() });
    ui.addButton({ id: 'skydive.chute', slot: 'r2', label: 'CHUTE', icon: '🪂', modes: MODES, touchOnly: true, priority: 5, visible: falling, action: 'skydive.chute' });
    ui.addButton({ id: 'skydive.dive', slot: 'r3', label: 'DIVE', icon: '⬇', modes: MODES, touchOnly: true, priority: 5, visible: () => s.phase === 'freefall', onHold: (d) => (s.touchDive = d) });
    ui.addButton({ id: 'skydive.cut', slot: 'r4', label: 'CUT', icon: '✂', modes: MODES, touchOnly: true, priority: 5, visible: () => s.phase === 'canopy', action: 'skydive.cut' });
    ui.addButton({ id: 'skydive.plane', slot: 'r5', label: 'PLANE', icon: '✈', modes: MODES, touchOnly: true, priority: 5, visible: sky, onPress: () => s.becomePlane() });
    ui.addButton({
      id: 'skydive.door', slot: 'context', label: 'JUMP OUT', icon: '🪂', modes: ['plane'], priority: 6,
      visible: () => !!(ctx.walker as unknown as Walker).canDoorJump, onPress: () => (ctx.walker as unknown as Walker).doorJump?.(),
    });
    const chip = ui.addButton({ id: 'skydive.alt', slot: 'chip', label: '', icon: '🪂', modes: MODES, priority: 6, visible: sky, onPress: () => s.primary() });
    s.setAltChip(chip);
    return s;
  },
});

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

const KEYWORDS = new Set(['agl', 'at', 'formation', 'here']);

/** jump [agl N] [at <place…>] [formation [N]] */
function jump(args: string[], ctx: GameContext): string {
  const s = sys;
  const w = ctx.walker as unknown as Walker;
  if (!s || !w) return 'error: skydiving is not available';
  if (ctx.game.state !== 'driving') ctx.game.play();
  const ai = args.indexOf('agl');
  const agl = ai >= 0 ? parseFloat(args[ai + 1] ?? '') : NaN;
  const ti = args.indexOf('at');
  const words: string[] = [];
  if (ti >= 0) for (let i = ti + 1; i < args.length && !KEYWORDS.has(args[i]); i++) words.push(args[i]);
  const fi = args.indexOf('formation');
  const nForm = fi >= 0 ? Math.max(1, Math.min(SKY.formation.max, parseInt(args[fi + 1] ?? '', 10) || SKY.formation.max)) : 0;
  const plain = !Number.isFinite(agl) && !words.length;
  if (plain) {
    // in a flying cabin: out the door (the passengers follow from big planes)
    if (w.mode === 'cabin' && w.doorJump(true)) return 'out the door: freefall';
    const P = ctx.planes;
    if (ctx.game.mode === 'plane' && P.active && !P.crashed && !w.active && P.visual?.cabin && !P.state.onGround) {
      if (w.start({ quiet: true }) && w.doorJump(true)) return 'out the door: freefall';
    }
    if (w.mode === 'fall') return s.phase === 'off' ? 'already falling' : `already skydiving (${s.phase})`;
    // flying something else: bail out at its height and speed (it flies on, empty)
    const h = ctx.control.handoff();
    if (!h.grounded && h.agl > 30) {
      if (!s.toFoot()) return 'error: could not get out';
      if (nForm) s.startFormation(nForm);
      return `bailed out at ${Math.round(h.agl)} m`;
    }
  }
  // teleport into the sky (default 3 km) over a place or right here
  const A = Number.isFinite(agl) ? Math.max(30, Math.min(40000, agl)) : 3000;
  let x: number, z: number, name = '';
  if (words.length) {
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: no place called "${words.join(' ')}" (try "places")`;
    x = t.x - ctx.origin.offset.x;
    z = t.z - ctx.origin.offset.z;
    name = t.name;
  } else {
    const h = ctx.control.handoff();
    x = h.position.x;
    z = h.position.z;
  }
  const yaw = ctx.control.handoff().yaw;
  if (!s.toFoot()) return 'error: could not become on foot';
  if (!w.enterWorld) return 'error: the walker cannot enter the world';
  const pos = new THREE.Vector3(x, groundAt(ctx, x, z) + A, z);
  w.enterWorld(pos, new THREE.Vector3(Math.sin(yaw) * 2, 0, Math.cos(yaw) * 2), yaw);
  const n = nForm ? s.startFormation(nForm) : 0;
  return `jumping from ${Math.round(A)} m${name ? ` over ${name}` : ''}${n ? ` with ${n} companions` : ''}: Space wingsuit, G chute, F plane`;
}

registerAgentCommand('jump', (args, _raw, ctx) => jump(args, ctx), 'jump [agl N] [at <place>] [formation [N]] · skydive: out the door of a flying cabin, bail out, or start falling N m up (default 3000)', { feature: NAME });
registerAgentCommand('wingsuit', () => (sys?.openWingsuit() ? 'wingsuit open' : `error: not in freefall (${sys?.phase ?? 'off'})`), 'wingsuit · open the wingsuit (in freefall)', { feature: NAME });
registerAgentCommand('chute', () => (sys?.pull() ? 'chute out' : `error: not falling (${sys?.phase ?? 'off'})`), 'chute · pull the parachute (freefall / wingsuit)', { feature: NAME, aliases: ['parachute'] });
registerAgentCommand(
  'flare',
  (args) => {
    if (!sys || sys.phase !== 'canopy') return 'error: no canopy out';
    sys.hold.flare = Math.max(0.2, parseFloat(args[0] ?? '') || 3);
    return `flare ${sys.hold.flare} s (soft below 8 m)`;
  },
  'flare [s] · brake the canopy (S); below 8 m it flares into a soft landing',
  { feature: NAME },
);
registerAgentCommand('cutaway', () => (sys?.cutAway() ? 'canopy cut away: freefall' : 'error: no canopy out'), 'cutaway · cut the canopy away (it flutters off), back to freefall', { feature: NAME, aliases: ['cut'] });
registerAgentCommand(
  'skydive',
  (args) => {
    const s = sys;
    if (!s) return 'error: skydiving is not available';
    const sub = args[0] ?? 'status';
    const n = parseFloat(args[1] ?? '');
    switch (sub) {
      case 'status':
        return JSON.stringify(s.state());
      case 'dive':
        s.hold.dive = Number.isFinite(n) ? n : 4;
        return `head-down dive ${s.hold.dive} s`;
      case 'track':
        s.hold.track = Number.isFinite(n) ? n : 4;
        return `tracking forward ${s.hold.track} s`;
      case 'steer':
      case 'bank': {
        const dir = args[1];
        if (dir !== 'left' && dir !== 'right') return 'error: skydive steer left|right [s]';
        s.hold.steer = dir === 'right' ? 1 : -1;
        s.hold.steerT = parseFloat(args[2] ?? '') || 2;
        return `steer ${dir} ${s.hold.steerT} s`;
      }
      case 'plane':
        return s.becomePlane() ? 'a plane again' : 'error: not falling';
      case 'formation':
        return `${s.startFormation(Number.isFinite(n) ? n : SKY.formation.max)} companions`;
      default:
        return 'error: skydive status | dive [s] | track [s] | steer left|right [s] | plane | formation [n]';
    }
  },
  'skydive status | dive [s] | track [s] | steer left|right [s] | plane | formation [n]',
  { feature: NAME },
);
registerAgentState(NAME, () => sys?.state() ?? { phase: 'off' });
registerCodex({
  id: 'C07',
  title: 'Skydive & wingsuit',
  pitch: 'Jump out of anything, fly a wingsuit through canyons, open the chute or don\'t.',
  category: 'People',
  feature: NAME,
  controls: {
    pc: 'In a flying cabin: F at the door jumps · falling: WASD steer / track, mouse look, Shift dive, Space wingsuit → chute, G chute · canopy: A/D turn, S brake / flare below 8 m, X cut away · F = a plane again',
    pad: 'Left stick steer · A (BOOST) dive · RT (UP) wingsuit → chute · LT / stick back flare · D-pad (SPECIAL1) or Y cut away · INTERACT = plane',
    phone: 'Walk stick steers · WINGSUIT · CHUTE · DIVE (hold) · CUT · ✈ PLANE · JUMP OUT at a cabin door · drag to look',
  },
  actions: ['skydive.chute', 'skydive.cut'],
  tryIt: 'jump agl 2500 at relief.canyon',
});
