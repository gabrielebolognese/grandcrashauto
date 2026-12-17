/**
 * T2-N03 · Time loops (T2). Record up to 8 takes (car, fleet vehicle, truck, plane / jet, the hero, on foot); every
 * loop replays your past takes as REAL on-rails vehicles / planes / people that go fully physical the instant anything
 * knocks them off their line, so you crash into your past selves.
 * Engine: src/replay/loops/ (TakeTrack: Float32 ring + Hermite · TakeRecorder · PastSelf: car / plane / character ·
 * Knock: probe + closing bodies · LoopRunner: phases, knock rules, paradox, director cuts · Visuals: ribbon + halos).
 * Feature: TimeLoops.ts (API, keys, chip, settings, command), View.ts + timeloops.css, Sound.ts, commands.ts, config.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerLoopCommands } from './commands';
import { LOOPS } from './config';
import { TimeLoops, type TimeLoopsApi } from './TimeLoops';

declare module '../../game/features' {
  interface FeatureMap {
    timeloops: TimeLoopsApi;
  }
}

const NAME = 'timeloops';
let sys: TimeLoops | null = null;

// postVehicle, after the fleet (order 0): our kinematic targets + recorded steering are written after its step
registerFeature({
  name: NAME,
  ids: ['T2-N03'],
  slot: 'postVehicle',
  order: 20,
  create: (ctx: GameContext) => {
    sys = new TimeLoops(ctx);
    ctx.features.timeloops = sys;
    return sys;
  },
});

registerLoopCommands(() => sys);
registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

registerCodex({
  id: 'T2-N03',
  title: 'Time loops',
  pitch: 'Be your own stunt crew. Then wreck it. Record a run, rewind, and drive alongside your past self: it is a REAL car on its old line until you hit it, then it crashes for real.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: ', (comma) = start a take (3-2-1, GO) · , again = end it · hold , = loop (rewind, every take plays again) · Tab → Time → Time loops: take list, watch, clear, rewind-the-world',
    pad: 'GOD → Time → Time loops (● REC, loop, watch, take list) · while recording: DIRECTOR = END TAKE',
    phone: '☰ GOD → Time → Time loops → ● REC · tap the red ■ STOP chip to end the take, hold it to loop · ⟲ chip = loop again',
  },
  actions: ['timeloops.take'],
  tryIt: 'car; teleport downtown; loops clear; loops take; wait 4; keys w 6; loops end; loops take; wait 4; turn 90; keys w 6; loops end; loops watch',
  caption: {
    pc: 'Two takes through the same crossroads, then hold , to loop',
    pad: 'Two takes through the same crossroads, then GOD → Time loops → Loop again',
    phone: 'Two takes through the same crossroads, then tap the ⟲ chip',
  },
  icon: '⟲',
});

// ── god menu: Time → Time loops ──
const SECTION = 'Time loops';
const later = (fn: () => string) => setTimeout(() => sys?.toast(fn()), 60);
registerGodItem({
  id: 'timeloops.rec', tab: 'time', section: SECTION, label: '● REC a take (again = end it)', icon: '⏺', feature: NAME, kind: 'button',
  onPress: () => later(() => sys?.runner.recording ? sys.endTake() : sys?.startTake() ?? ''), command: 'loops take',
});
registerGodItem({
  id: 'timeloops.go', tab: 'time', section: SECTION, label: 'Loop again (rewind, all takes play)', icon: '⟲', feature: NAME, kind: 'button',
  onPress: () => later(() => sys?.loop(false) ?? ''), command: 'loops go',
});
registerGodItem({
  id: 'timeloops.watch', tab: 'time', section: SECTION, label: 'Watch the loop (director cuts)', icon: '🎬', feature: NAME, kind: 'button',
  onPress: () => later(() => sys?.loop(true) ?? ''), command: 'loops watch',
});
registerGodItem({
  id: 'timeloops.panel', tab: 'time', section: SECTION, label: 'Take list (mute / solo / delete)', icon: '📋', feature: NAME, kind: 'button',
  onPress: () => setTimeout(() => sys?.view.togglePanel(true), 60), command: 'loops panel',
});
registerGodItem({
  id: 'timeloops.world', tab: 'time', section: SECTION, label: 'Rewind the world too', icon: '🏚', feature: NAME, kind: 'toggle',
  get: () => sys?.settings.world ?? true, set: (v) => sys?.setting('world', !!v), command: 'loops world on',
});
registerGodItem({
  id: 'timeloops.keep', tab: 'time', section: SECTION, label: 'Keep my spot (new takes start where you are)', icon: '📍', feature: NAME, kind: 'toggle',
  get: () => sys?.settings.keep ?? true, set: (v) => sys?.setting('keep', !!v), command: 'loops keep on',
});
registerGodItem({
  id: 'timeloops.paradox', tab: 'time', section: SECTION, label: 'Paradoxes', icon: '🌀', feature: NAME, kind: 'toggle',
  get: () => sys?.settings.paradox ?? true, set: (v) => sys?.setting('paradox', !!v), command: 'loops paradox on',
});
registerGodItem({
  id: 'timeloops.length', tab: 'time', section: SECTION, label: 'Take length limit (s)', icon: '⏱', feature: NAME, kind: 'slider',
  min: 10, max: LOOPS.maxSeconds, step: 5,
  get: () => sys?.settings.length ?? LOOPS.length, set: (v) => sys?.setting('length', Math.round(Number(v))), command: 'loops length 30',
});
registerGodItem({
  id: 'timeloops.clear', tab: 'time', section: SECTION, label: 'Clear all takes', icon: '🗑', feature: NAME, kind: 'button', hold: 1,
  onPress: () => later(() => sys?.clear() ?? ''), command: 'loops clear',
});
