/**
 * F12 · Replay 2.0 (T2): every big crash again, like TV. The recorder + player live in src/replay (Tracks.ts,
 * AutoEdit.ts, AutoReplay.ts, Export.ts; Replay.ts dispatches classic plane passes vs the auto edit); this feature
 * owns the REPLAY prompt, the "Auto replay" setting, the replay HUD / title card / export, the `replay` command
 * (old syntax kept), the agent state and the Codex entry.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { Replay2Feature, type AutoMode } from './Replay2Feature';

const NAME = 'replay2';

let sys: Replay2Feature | null = null;
// order 101: after the director (order 100), so the rig's late pass composes the blend back once per frame
registerFeature({ name: NAME, ids: ['F12'], slot: 'postCamera', order: 101, create: (ctx) => (sys = new Replay2Feature(ctx)) });

registerCodex({
  id: 'F12',
  title: 'Replay 2.0',
  pitch: 'Every big crash, again, like TV: chase, ground, slow-mo, top.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'after a big crash: Enter (6 s prompt) or Tab → World → Camera → Replay · in a replay: C next angle (C C in the ground shot = again, closer) · Space / Esc skip · S save · E export a WebM',
    pad: 'after a big crash: INTERACT (6 s prompt) · in a replay: CAM next angle · INTERACT skip · SPECIAL1 (D-pad ←) save · SPECIAL2 (D-pad →) export',
    phone: '🎬 REPLAY button for 6 s after a big crash · in a replay: NEXT · SAVE · EXPORT (then SHARE) · tap anywhere skips',
  },
  actions: ['replay2.prompt'],
  tryIt: 'replay auto on; car; teleport jump roll; turbo 3; gas 5; wait 7; replay',
  caption: { pc: 'Crash big, then Enter', pad: 'Crash big, then X', phone: 'Crash big, then tap 🎬 REPLAY' },
  icon: '🎬',
});

registerGodItem({
  id: 'replay2.play', tab: 'world', section: 'Camera', label: 'Replay the last big moment', icon: '🎬', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && !sys.playNow()) sys.cmd(['start']);
  },
  command: 'replay',
});
registerGodItem({
  id: 'replay2.auto', tab: 'world', section: 'Camera', label: 'Auto replay', icon: '🔁', feature: NAME, kind: 'choice',
  options: [
    { value: 'off', label: 'Off' },
    { value: 'director', label: 'With the director' },
    { value: 'on', label: 'After every big crash' },
  ],
  get: () => sys?.auto ?? 'director',
  set: (v) => sys?.setAuto(v === 'off' || v === 'on' ? (v as AutoMode) : 'director'),
  command: 'replay auto on',
});
registerGodItem({
  id: 'replay2.saved', tab: 'world', section: 'Camera', label: 'Play saved replay 1', icon: '💾', feature: NAME, kind: 'button',
  onPress: () => void sys?.cmd(['saved', '1']),
  command: 'replay saved 1',
});

registerAgentCommand(
  'replay',
  (args) => sys?.cmd(args) ?? 'error: replay is not running',
  'replay · replay next|restart|stop (old syntax) · replay closer (the impact again at 0.1× from 4 m) · replay quick (4 s) · replay angle auto|chase|ground|top|side|orbit|witness|classic · replay auto on|off|director · replay save · replay saved [N] · replay export (live play only) — F12: after any big moment (car, hero, chaos) an auto-edited replay: chase → ground (0.25× on the hit) → top (ghost trail) → title card; planes keep the classic passes',
  { feature: NAME, override: true },
);
registerAgentState(NAME, () => sys?.json() ?? null);
