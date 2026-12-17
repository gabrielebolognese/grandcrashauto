import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, registry, type Playable,
} from '../../game/registry';
import './config';
import { PinballSystem, PINBALL_DOC } from './PinballSystem';

/** T6-N06 · Pinball Valley: a 1.6 km pinball table on a hillside, your car is the ball (src/features/pinball). */
let sys: PinballSystem | null = null;

registerFeature({
  name: 'pinball', ids: ['T6-N06'], slot: 'postCamera', order: 9,
  create: (ctx) => {
    sys = new PinballSystem(ctx);
    return sys;
  },
});

registerPlace(() => {
  const f = sys?.mainFrame;
  if (!f) return [];
  // arrive below the flippers: the reset hook lifts the car into the plunger lane
  return [{
    id: 'pinball', name: 'Pinball Valley', icon: '🎱', category: 'site', feature: 'pinball',
    ax: f.ax - Math.sin(f.yaw) * 60, az: f.az - Math.cos(f.yaw) * 60, yaw: f.yaw,
    blurb: 'A 1.6 km pinball table on a hillside: your car is the ball (hold Space = plunger, Q / E = flippers, T = nudge)',
  }];
});

registerSpawnable({
  id: 'pinball.table', name: 'Pinball table (1.6 km, on legs)', icon: '🎱', group: 'Props', feature: 'pinball', cost: { bodies: 9, draws: 10 }, footprint: 400,
  spawn: (at, ctx) => {
    if (!sys) return null;
    const off = ctx.origin.offset;
    sys.build(at.position.x + off.x, at.position.z + off.z, at.yaw);
    const t = sys.slots[1];
    if (!t) return null;
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return sys?.slots[1] === t;
      },
      get position() {
        return sys?.slots[1] === t ? t.toWorld(0, 0, 0, pos) : null;
      },
      despawn: () => {
        if (sys?.slots[1] === t) sys.remove(1);
      },
    };
  },
});

registerPlayable({
  id: 'pinball.car', name: 'Pinball car (chrome ball)', icon: '🎱', group: 'Cars', mode: 'car', feature: 'pinball',
  get: (ctx) => {
    const core = registry.playable('car')?.get(ctx);
    if (!core) throw new Error('pinball: no core car playable');
    const p: Playable = {
      id: 'pinball.car', mode: 'car',
      enter(h) {
        core.enter(h);
        sys?.chromeOn(true);
      },
      exit() {
        sys?.chromeOn(false);
        return core.exit();
      },
      place: (h) => core.place(h),
      handoff: (out) => core.handoff(out),
      get focus() {
        return core.focus;
      },
      explode: () => core.explode?.(),
      reset: () => core.reset?.(),
      interact: () => core.interact?.() ?? false,
    };
    return p;
  },
});

const run = (c: string) => sys?.ctx.commands.run(c);
const S = 'Pinball';
registerGodItem({ id: 'pinball.go', tab: 'world', section: S, label: 'Pinball Valley: into the plunger lane', icon: '🎱', feature: 'pinball', kind: 'button', onPress: () => run('pinball go'), command: 'pinball go' });
registerGodItem({ id: 'pinball.multiball', tab: 'world', section: S, label: 'MULTIBALL (12 cars, buses, a fire truck)', icon: '🚌', feature: 'pinball', kind: 'button', onPress: () => run('pinball multiball'), command: 'pinball multiball 12' });
registerGodItem({ id: 'pinball.tilt', tab: 'world', section: S, label: 'TILT: collapse the table into the valley', icon: '⚠️', feature: 'pinball', kind: 'button', hold: 0.8, onPress: () => run('pinball tilt'), command: 'pinball tilt' });
registerGodItem({ id: 'pinball.restore', tab: 'world', section: S, label: 'Restore the table', icon: '🔧', feature: 'pinball', kind: 'button', onPress: () => run('pinball restore'), command: 'pinball restore' });
registerGodItem({ id: 'pinball.here', tab: 'world', section: S, label: 'Build a table right ahead', icon: '🏗️', feature: 'pinball', kind: 'button', onPress: () => run('pinball here'), command: 'pinball here' });
registerGodItem({
  id: 'pinball.ball', tab: 'world', section: S, label: 'Ball size', icon: '⚪', feature: 'pinball', kind: 'choice',
  options: [{ value: 'car', label: 'Car' }, { value: 'bus', label: 'Bus' }, { value: 'monster', label: 'Monster truck' }, { value: 'chrome', label: 'Chrome ball' }],
  get: () => {
    const id = sys?.ctx.control.active?.id ?? 'car';
    return id === 'fleet.bus' ? 'bus' : id === 'fleet.monster' ? 'monster' : id === 'pinball.car' ? 'chrome' : 'car';
  },
  set: (v) => run(`pinball ball ${String(v)}`),
  command: 'pinball ball bus',
});
registerGodItem({
  id: 'pinball.cam', tab: 'world', section: S, label: 'Table camera', icon: '🎥', feature: 'pinball', kind: 'choice',
  options: [{ value: 'chase', label: 'Chase' }, { value: 'table', label: 'Table (high, up the slope)' }, { value: 'flipper', label: 'Flipper (low)' }],
  get: () => 'chase', set: (v) => run(`pinball cam ${String(v)}`), command: 'pinball cam table',
});

registerCodex({
  id: 'T6-N06', title: 'Pinball Valley', pitch: 'A 1.6 km pinball table on a hillside. Your car is the ball.', category: 'Destruction', feature: 'pinball',
  controls: {
    pc: 'on the table: Q / E flippers (they also slide the lit top lanes) · hold Space in the plunger lane = plunger (release = launch) · T nudge (5 in 8 s = TILT) · C = chase / table / flipper cam · R = back to the plunger lane',
    pad: 'D-pad ← / → flippers · hold A (or B) in the plunger lane = plunger · L3 (left stick click) nudge · camera button cycles the table cams',
    phone: 'FLIP L 🟦 / FLIP R 🟥 · hold LAUNCH 🚀 in the plunger lane · NUDGE 💥 · 🎱 chip = table camera',
  },
  actions: ['pinball.nudge'],
  tryIt: 'pinball go; pinball shot loop',
});

registerAgentCommand('pinball', (args) => (sys ? sys.command(args) : 'error: pinball not created'), PINBALL_DOC, { feature: 'pinball' });
registerAgentState('pinball', () => (sys ? sys.stateJson : null));
